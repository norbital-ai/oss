// Captured run-state mutations and authorized native commands.
import { Clock, Deferred, Effect, Option, PubSub, Schema } from 'effect';
import type { Authority } from '../contracts.ts';
import { interrupted, resumeInterrupted, TURN_RUN } from '../agent/turns.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { makeParking } from '../parking.ts';
import { Deadlines, Live, Manifest, RunEnds } from '../services.ts';
import { caseSql, Chain } from '../write/sql.ts';
import { PRUNE } from './prune.ts';
import { DISABLED_ERROR_SQL, isDisabledSql } from './disabled.ts';
import { DRAIN_KEY_PREFIX, next_due } from './queue.ts';
import {
	leaseCut,
	LOST_LEASES,
	lostRun,
	RUN_LEASE_MS,
	TAKES,
	type LostRun
} from './leases.kernel.ts';
import {
	canInspectRun,
	inState,
	RowSchema,
	RunViewRow,
	RUN_VIEW_COLUMNS,
	run_view,
	runPiece
} from './rows.ts';
import { iso } from './time.ts';
import { FailedRun, type makeRunsEnded } from './ended.ts';
import { queueTranslations, translationDue } from './translation.ts';
import { enqueueBackfills, missingBackfills, SYNC_BACKFILL } from '../sync/backfill.ts';

/** How many queued runs of one platform automation with no capacity of its own a claim takes at once; they run one after another. */
const PLATFORM_BATCH = 1000;
/**
 * The stored input one claim takes at most, past its first run: its runs come back as one value, which PostgreSQL holds
 * many times over while it builds it (an effect's input holds its write's whole images).
 */
const CLAIM_BYTES = 1 << 20;
const BootCheck = Schema.Struct({
	dirty: Schema.Boolean,
	next: Schema.NullOr(Schema.String),
	scope: Schema.NullOr(Schema.String)
});
/** The environment this database last served (`<tenant>/<environment>`): another one's copy holds that one's work in flight. */
const SCOPE_KEY = 'runs.scope';
/** SQL: the runs a statement's `lost` piece failed (`FailedRun`) or settled to `'stopped'` because disabled. */
const LOST = `(SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'automation', automation, 'message', error->>'message')), '[]'::jsonb) FROM lost WHERE state = 'failed')`;
const LOST_STOPPED = `(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM lost WHERE state = 'stopped')`;
/** SQL: the error a lost attempt leaves its run (`lostRun`). */
const LOST_ERROR: Readonly<Record<LostRun['error'], string>> = {
	off: DISABLED_ERROR_SQL,
	host_lost: `'{"code":"lost_lease","message":"The host was lost before the request answered."}'::jsonb`,
	spent: `'{"code":"lost_lease","message":"The run lost its lease ${LOST_LEASES} times."}'::jsonb`,
	none: 'NULL',
	kept: 'error'
};
const BootResult = Schema.Struct({
	...CapturedResult.fields,
	next: Schema.NullOr(Schema.String),
	failed: Schema.Array(FailedRun),
	stopped: Schema.Array(Schema.String),
	released: Schema.Array(Schema.String)
});
const ClaimResult = Schema.Struct({
	...CapturedResult.fields,
	runs: Schema.Array(RowSchema),
	failed: Schema.Array(FailedRun),
	stopped: Schema.Array(Schema.String),
	next: Schema.NullOr(Schema.String),
	more: Schema.Boolean
});
const StopResult = Schema.Struct({
	...CapturedResult.fields,
	rows: Schema.Array(RunViewRow)
});

export const makeRunStore = Effect.fn('Runs.store')(function* (
	parking: Pick<ReturnType<typeof makeParking>, 'parked'>,
	capacities: Readonly<Record<string, number>>,
	halts: Map<string, Deferred.Deferred<void>>,
	stopping: Set<string>,
	failed: Effect.Success<typeof makeRunsEnded>
) {
	const m = yield* Manifest,
		db = yield* TenantDb,
		live = yield* Live,
		deadlines = yield* Deadlines,
		ends = yield* RunEnds;
	/**
	 * Running rows `where` names lost their attempt: each moves as `lostRun` says. Only a crash writes no `interrupted`, so
	 * a close that interrupted a run is told from a lost lease.
	 */
	const lost = (c: Chain, at: string, where: string) => {
		const set = (column: (next: LostRun) => string) =>
			caseSql(
				[
					['off', isDisabledSql('automation')],
					['handoff', `cause = 'handoff'`],
					['closed', `error->>'code' = 'interrupted'`],
					['spent', `leases >= ${LOST_LEASES}`]
				],
				(run) => column(lostRun(run))
			);
		return runPiece(
			c,
			'lost',
			`UPDATE sys_run SET state = ${set((next) => `'${next.state}'`)}, leases = leases + ${set((next) => (next.counts ? '1' : '0'))},
				due_at = ${at}::timestamptz, key = ${set((next) => (next.state === 'stopped' ? 'NULL' : 'key'))},
				finished_at = ${set((next) => (next.state === 'queued' ? 'NULL' : `${at}::timestamptz`))}, error = ${set((next) => LOST_ERROR[next.error])}
				WHERE ${inState(TAKES.held)} AND (${where})`,
			{ returning: 'id, automation, state, due_at, error' }
		);
	};
	const ended = Effect.fn('Runs.ended')(function* (runs: readonly FailedRun[]) {
		if (runs.length === 0) return;
		yield* PubSub.publish(
			ends,
			runs.map((run) => run.id)
		);
		yield* failed.lost(runs);
	});
	const boot = Effect.fn('Runs.boot')(function* (scope: string = '') {
		const now = yield* Clock.currentTimeMillis,
			nowIso = iso(now),
			check = new Chain(),
			checkAt = check.p(nowIso),
			missingBackfill = missingBackfills(m, check);
		const checkSelect = `(EXISTS (SELECT 1 FROM sys_run WHERE state = 'running')
				OR EXISTS (SELECT 1 FROM sys_conversation c WHERE c.status = 'running' AND c.run IS NOT NULL)
				OR ${interrupted(checkAt)}
				OR ${missingBackfill}
				OR ${translationDue(m, check)}) AS dirty,
				least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer))::text AS next,
				(SELECT value FROM sys_config WHERE key = '${SCOPE_KEY}') AS scope`;
		const checked = yield* db.one(BootCheck, {
			text: `SELECT ${checkSelect}`,
			params: check.params
		});
		const held = Option.isSome(checked) ? checked.value.scope : null,
			copied = scope !== '' && held !== null && held !== scope;
		if (scope !== '' && held !== scope) {
			// a copy of another environment: what ran or waited to answer there belongs to it, and stops here; so do its
			// conversations, so a run or note that reaches one starts no turn here (only a person's own post there does)
			if (copied) {
				const c = new Chain(),
					at = c.p(nowIso);
				runPiece(
					c,
					'inherited',
					`UPDATE sys_run SET state = 'stopped', finished_at = ${at}::timestamptz, error = '{"code":"copied","message":"It was in flight in the environment this one was copied from, and goes on there."}'::jsonb
						WHERE state = 'running' OR (state = 'queued' AND automation = '${TURN_RUN}')`,
					{ returning: 'id' }
				);
				capturePiece(
					c,
					'stopped',
					'sys_conversation',
					`UPDATE sys_conversation c SET status = 'stopped', lease_turn = NULL WHERE c.status <> 'stopped'`
				);
				yield* nativeCommit(db.write, live.publish, c, CapturedResult);
			}
			yield* db.write(
				sql(
					`INSERT INTO sys_config (key, value) VALUES ('${SCOPE_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					scope
				)
			);
		}
		if (Option.isSome(checked) && !checked.value.dirty && !copied) {
			yield* deadlines.settle(checked.value.next);
			return [];
		}
		const c = new Chain(),
			at = c.p(nowIso);
		lost(c, at, 'true');
		// no inference outlives its generation: its transcript (a conversation with a run, never a turn's) stops reading as running
		capturePiece(
			c,
			'inferred',
			'sys_conversation',
			`UPDATE sys_conversation c SET status = 'idle' WHERE c.status = 'running' AND c.run IS NOT NULL`
		);
		// a turn whose run failed for good: its conversation takes input again, and never reads as running forever
		capturePiece(
			c,
			'released',
			'sys_conversation',
			`UPDATE sys_conversation c SET status = 'idle', lease_turn = NULL WHERE c.status = 'running' AND c.id IN (SELECT r.input->>'conversation' FROM sys_run r WHERE r.id = ANY(ARRAY(SELECT l.id FROM lost l WHERE l.state = 'failed')) AND r.automation = '${TURN_RUN}')`
		);
		const resumed = resumeInterrupted(c, nowIso);
		enqueueBackfills(m, c, nowIso);
		queueTranslations(m, c, nowIso);
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			c,
			BootResult,
			`least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer), (SELECT min(due_at) FROM lost WHERE state = 'queued'), (SELECT min(due_at) FROM ${resumed}), ${next_due(c)})::text AS next,
					${LOST} AS failed,
					${LOST_STOPPED} AS stopped,
					(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM released) AS released`
		);
		yield* ended(result.failed);
		if (result.stopped.length > 0) yield* PubSub.publish(ends, result.stopped);
		yield* deadlines.settle(result.next);
		return result.released;
	});
	/** Queued runs with room per automation: up to its capacity where it has one, else its whole batch while none runs. */
	const room = (c: Chain, alias: string) =>
		`CASE WHEN ${c.p(capacities)}::jsonb ? ${alias}.automation THEN (${c.p(capacities)}::jsonb ->> ${alias}.automation)::int - coalesce(b.n, 0)
		WHEN coalesce(b.n, 0) = 0 THEN ${PLATFORM_BATCH} ELSE 0 END`;
	const busy = `SELECT automation, count(*)::int AS n FROM sys_run WHERE state = 'running' GROUP BY automation`;
	const visitors = (alias: string) => `coalesce(${alias}.trigger ? 'visitor', false)`;
	/**
	 * One statement takes the due runs with room: per automation, the earliest up to its room (a window over the queue,
	 * locked rows skipped), a waiting run whose deadline passed among them, in due order while the inputs taken stay under
	 * `CLAIM_BYTES` (`more`: it left due runs with room); it also hands back each attempt whose lease ran out. A run
	 * someone not signed in caused comes after every other due run.
	 */
	const claim = Effect.fn('Runs.claim')(function* (now: number, pruned: boolean = false) {
		const empty: {
			readonly runs: readonly (typeof RowSchema.Type)[];
			readonly next: string | null | undefined;
			readonly more: boolean;
		} = {
			runs: [],
			next: undefined,
			more: false
		};
		if (parking.parked) return empty;
		const c = new Chain(),
			due = c.p(iso(now)),
			authored = c.p(Object.keys(m.automations));
		lost(c, due, `started_at <= ${c.p(iso(leaseCut(now)))}::timestamptz`);
		c.cte(
			'admitted',
			`WITH busy AS (${busy}),
				ranked AS (SELECT q.id, q.automation, q.due_at, v.visitor, pg_column_size(q.input) + coalesce(pg_column_size(q.trigger), 0) AS bytes,
					row_number() OVER (PARTITION BY q.automation ORDER BY v.visitor, q.due_at, q.id) AS n
					FROM sys_run q CROSS JOIN LATERAL (SELECT ${visitors('q')} AS visitor) v
					WHERE q.state = 'queued' AND q.due_at <= ${due}::timestamptz
					AND (NOT ${c.p(pruned)} OR q.automation <> ${c.p(PRUNE)}))
				SELECT r.id, sum(r.bytes) OVER (ORDER BY r.visitor, r.due_at, r.id) - r.bytes AS before
				FROM ranked r LEFT JOIN busy b ON b.automation = r.automation WHERE r.n <= ${room(c, 'r')}`
		);
		runPiece(
			c,
			'claimed',
			`WITH queue_head AS MATERIALIZED (SELECT q.id FROM sys_run q JOIN admitted a ON a.id = q.id
					WHERE a.before < ${CLAIM_BYTES} AND ${inState(TAKES.claim, 'q.')} AND q.due_at <= ${due}::timestamptz FOR UPDATE OF q SKIP LOCKED)
				UPDATE sys_run q SET state = 'running', attempts = q.attempts + 1, started_at = ${due}::timestamptz,
					run_key = coalesce(q.key, q.run_key),
					key = CASE WHEN q.automation IN (SELECT jsonb_array_elements_text(${authored}::jsonb)) OR starts_with(q.key, '${DRAIN_KEY_PREFIX}') THEN NULL ELSE q.key END
				WHERE q.id IN (SELECT id FROM queue_head) AND ${inState(TAKES.claim, 'q.')}`,
			{ returning: 'q.*' }
		);
		c.cte(
			'post_busy',
			`SELECT automation, count(*)::int AS n FROM (
					SELECT automation FROM sys_run WHERE state = 'running' AND id NOT IN (SELECT id FROM lost)
					UNION ALL
					SELECT automation FROM claimed
				) r GROUP BY automation`
		);
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			c,
			ClaimResult,
			`(SELECT coalesce(jsonb_agg((to_jsonb(x) - '__fuselage_capture') || jsonb_build_object('due_at', x.due_at::text) ORDER BY ${visitors('x')}, x.due_at, x.id), '[]'::jsonb) FROM claimed x) AS runs,
				${LOST} AS failed,
				${LOST_STOPPED} AS stopped,
				EXISTS (SELECT 1 FROM admitted WHERE before >= ${CLAIM_BYTES}) AS more,
				least(
					(SELECT min(q.due_at) FROM sys_run q LEFT JOIN post_busy b ON b.automation = q.automation
						WHERE q.state = 'queued' AND q.due_at < 'infinity'
							AND q.id NOT IN (SELECT id FROM claimed)
							AND ${room(c, 'q')} > 0),
					(SELECT min(due_at) FROM fus_timer),
					(SELECT min(l.due_at) FROM lost l LEFT JOIN post_busy b ON b.automation = l.automation
						WHERE l.state = 'queued' AND ${room(c, 'l')} > 0),
					least(
						(SELECT min(s.started_at) FROM sys_run s WHERE s.state = 'running' AND s.id NOT IN (SELECT id FROM lost)),
						(SELECT min(started_at) FROM claimed)
					) + interval '${RUN_LEASE_MS} milliseconds'
				)::text AS next`
		);
		yield* ended(result.failed);
		if (result.stopped.length > 0) yield* PubSub.publish(ends, result.stopped);
		const answer: {
			readonly runs: readonly (typeof RowSchema.Type)[];
			readonly next: string | null | undefined;
			readonly more: boolean;
		} = {
			runs: result.runs,
			next: result.next,
			more: result.more
		};
		return answer;
	});
	/**
	 * When a claim next has work: the earliest queued run or armed timer with room, or the earliest lease to run
	 * out. A run whose automation has no room is no reason to wake; its turn comes when the run ahead of it settles or
	 * loses its lease (a crashed one: at its lease's end).
	 */
	const next = Effect.gen(function* () {
		const c = new Chain();
		return yield* db.value(Schema.NullOr(Schema.String), {
			text: `WITH busy AS (${busy}) SELECT least(
				(SELECT min(q.due_at) FROM sys_run q LEFT JOIN busy b ON b.automation = q.automation WHERE q.state = 'queued' AND q.due_at < 'infinity' AND ${room(c, 'q')} > 0),
				(SELECT min(due_at) FROM fus_timer),
				(SELECT min(started_at) FROM sys_run WHERE state = 'running') + interval '${RUN_LEASE_MS} milliseconds')::text AS next`,
			params: c.params
		});
	});
	const view = (authority: Authority, id: string) =>
		db
			.one(RunViewRow, {
				text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`,
				params: [id]
			})
			.pipe(
				Effect.map((row) =>
					Option.flatMap(row, (value) => Option.fromNullishOr(run_view(authority, value)))
				)
			);
	const stop = Effect.fn('Runs.stop')(function* (authority: Authority, id: string) {
		const found = yield* db.one(RunViewRow, {
			text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`,
			params: [id]
		});
		if (Option.isNone(found) || !canInspectRun(authority, found.value)) return Option.none();
		const c = new Chain();
		c.params.push(id, iso(yield* Clock.currentTimeMillis));
		runPiece(
			c,
			'stopped',
			`UPDATE sys_run SET state = 'stopped',
				key = CASE WHEN automation = ${c.p(SYNC_BACKFILL)} THEN key ELSE NULL END,
				finished_at = $2::timestamptz, error = jsonb_build_object('code', 'stopped', 'message', 'The run was stopped.')
				WHERE id = $1 AND ${inState(TAKES.stop)}`,
			{ returning: RUN_VIEW_COLUMNS }
		);
		const result = yield* nativeCommit(
			db.write,
			live.publish,
			c,
			StopResult,
			"(SELECT coalesce(jsonb_agg(to_jsonb(s) - '__fuselage_capture'), '[]'::jsonb) FROM stopped s) AS rows"
		);
		if (result.rows.length > 0) {
			const halt = halts.get(id);
			if (halt !== undefined) {
				stopping.add(id);
				yield* Deferred.succeed(halt, undefined);
			}
			yield* PubSub.publish(ends, [id]);
		}
		return Option.fromNullishOr(run_view(authority, result.rows[0] ?? found.value));
	});
	return { boot, claim, next, view, stop };
});
