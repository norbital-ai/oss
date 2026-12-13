// Captured run-state mutations and authorized native commands.
import { Clock, Deferred, Effect, Option, PubSub, Schema } from 'effect';
import type { Authority } from '../contracts.ts';
import { TURN_RUN } from '../agent/turns.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { makeParking } from '../parking.ts';
import { Deadlines, Live, Manifest, RunEnds } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { PRUNE } from './prune.ts';
import { DRAIN_KEY_PREFIX, next_due } from './queue.ts';
import { canInspectRun, RowSchema, RunViewRow, RUN_VIEW_COLUMNS, run_view, runPiece } from './rows.ts';
import { iso } from './time.ts';
import { RUN_LEASE_MS } from './executor.ts';
import { FailedRun, type makeRunsFailed } from './failed.ts';
import { enqueueBackfills, retainedBackfills, SYNC_BACKFILL } from '../sync/backfill.ts';
import { syncs_of } from '../sync/index.ts';

/** How many queued runs of one platform automation a claim takes at once; they run one after another. */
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
/** SQL: the runs a statement's `lost` piece failed (`FailedRun`). */
const LOST = `(SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'automation', automation, 'message', error->>'message')), '[]'::jsonb) FROM lost WHERE state = 'failed')`;
const BootResult = Schema.Struct({
	...CapturedResult.fields,
	next: Schema.NullOr(Schema.String),
	failed: Schema.Array(FailedRun),
	released: Schema.Array(Schema.String)
});
const ClaimResult = Schema.Struct({
	...CapturedResult.fields,
	runs: Schema.Array(RowSchema),
	failed: Schema.Array(FailedRun),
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
	failed: Effect.Success<typeof makeRunsFailed>
) {
	const m = yield* Manifest, db = yield* TenantDb, live = yield* Live, deadlines = yield* Deadlines, ends = yield* RunEnds;
	/**
	 * Running rows `where` names lost their attempt: each goes back to the queue, or fails once it has lost 3 leases. A
	 * close that interrupted a run is no lost lease (only a crash writes no `interrupted`): restarts cannot use up its
	 * three. A handed-off request's work lived in its generation's memory: it is not run again (the person asks again).
	 * `over`: the CPU budget the last generation overran, which a run would only overrun again.
	 */
	const lost = (c: Chain, at: string, where: string, over: string = 'NULL') => {
		const closed = `error->>'code' = 'interrupted'`,
			fails = `((${over}::text IS NOT NULL AND automation <> '${TURN_RUN}') OR cause = 'handoff' OR (leases >= 3 AND ${closed} IS NOT TRUE))`;
		return runPiece(c,
			'lost',
			`UPDATE sys_run SET leases = leases + CASE WHEN ${closed} THEN 0 ELSE 1 END, due_at = ${at}::timestamptz, state = CASE WHEN ${fails} THEN 'failed' ELSE 'queued' END, finished_at = CASE WHEN ${fails} THEN ${at}::timestamptz END, error = CASE WHEN ${over}::text IS NOT NULL THEN jsonb_build_object('code', 'cpu_budget', 'message', ${over}::text) WHEN cause = 'handoff' THEN '{"code":"lost_lease","message":"The host was lost before the request answered."}'::jsonb WHEN ${closed} THEN NULL WHEN leases < 3 THEN error ELSE '{"code":"lost_lease","message":"The run lost its lease 3 times."}'::jsonb END WHERE state = 'running' AND (${where})`,
			{ returning: 'id, automation, state, due_at, error' }
		);
	};
	const ended = Effect.fn('Runs.ended')(function* (runs: readonly FailedRun[]) {
		if (runs.length === 0) return;
		yield* PubSub.publish(ends, runs.map((run) => run.id));
		yield* failed.lost(runs);
	});
	const boot = Effect.fn('Runs.boot')(function* (overran?: string, scope: string = '') {
			const now = yield* Clock.currentTimeMillis,
				nowIso = iso(now),
				writeSyncs = [...syncs_of(m).values()].filter((s) => s.write),
				check = new Chain(),
				checkAt = check.p(nowIso);
			let missingBackfill = 'false';
			if (writeSyncs.length > 0) {
				const retained = check.cte('retained_backfills', retainedBackfills(m, check));
				const pairs = writeSyncs
					.map(
						(s) =>
							`(i.integration = ${check.p(s.definition)} AND NOT EXISTS (SELECT 1 FROM ${retained} r WHERE r.input ->> 'instance' = i.id::text AND r.input ->> 'sync' = ${check.p(s.name)} AND r.input ->> 'after' IS NULL AND r.input ->> 'replay_of' IS NULL))`
					)
					.join(' OR ');
				missingBackfill = `EXISTS (SELECT 1 FROM sys_integration i WHERE i.active AND (${pairs}))`;
			}
			const checkSelect = `(EXISTS (SELECT 1 FROM sys_run WHERE state = 'running')
				OR EXISTS (SELECT 1 FROM sys_conversation c WHERE c.status = 'running' AND (c.run IS NOT NULL OR (c.lease_until < ${checkAt}::timestamptz AND NOT EXISTS (SELECT 1 FROM sys_run r WHERE r.automation = '${TURN_RUN}' AND r.state IN ('queued', 'running') AND r.input->>'conversation' = c.id::text))))
				OR ${missingBackfill}) AS dirty,
				least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer))::text AS next,
				(SELECT value FROM sys_config WHERE key = '${SCOPE_KEY}') AS scope`;
			const checked = yield* db.one(
				BootCheck,
				writeSyncs.length === 0 ? { text: `SELECT ${checkSelect}`, params: check.params } : check.sql(checkSelect)
			);
			const held = Option.isSome(checked) ? checked.value.scope : null,
				copied = scope !== '' && held !== null && held !== scope;
			if (scope !== '' && held !== scope) {
				// a copy of another environment: what ran or waited to answer there belongs to it, and stops here; so do its
				// conversations, so a run or note that reaches one starts no turn here (only a person's own post there does)
				if (copied) {
					const c = new Chain(),
						at = c.p(nowIso);
					runPiece(c,
						'inherited',
						`UPDATE sys_run SET state = 'stopped', finished_at = ${at}::timestamptz, error = '{"code":"copied","message":"It was in flight in the environment this one was copied from, and goes on there."}'::jsonb
						WHERE state = 'running' OR (state = 'queued' AND automation = '${TURN_RUN}')`,
						{ returning: 'id' }
					);
					capturePiece(c,
						'stopped',
						'sys_conversation',
						`UPDATE sys_conversation c SET status = 'stopped', lease_until = NULL WHERE c.status <> 'stopped'`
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
			lost(c, at, 'true', c.p(overran ?? null));
			// no inference outlives its generation: its transcript (a conversation with a run, never a turn's) stops reading as running
			capturePiece(c,
				'inferred',
				'sys_conversation',
				`UPDATE sys_conversation c SET status = 'idle' WHERE c.status = 'running' AND c.run IS NOT NULL`
			);
			// a turn no run answers any more, or that lost its run some other way: its conversation takes input again, and
			// never reads as running forever
			capturePiece(c,
				'released',
				'sys_conversation',
				`UPDATE sys_conversation c SET status = 'idle', lease_until = NULL WHERE c.status = 'running' AND (c.id::text IN (SELECT r.input->>'conversation' FROM sys_run r JOIN lost l ON l.id = r.id WHERE l.state = 'failed' AND r.automation = '${TURN_RUN}') OR (c.lease_until < ${at}::timestamptz AND NOT EXISTS (SELECT 1 FROM sys_run r WHERE r.automation = '${TURN_RUN}' AND r.state IN ('queued', 'running') AND r.input->>'conversation' = c.id::text)))`
			);
			enqueueBackfills(m, c, nowIso);
			const result = yield* nativeCommit(db.write, live.publish, c,
				BootResult,
					`least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer), (SELECT min(due_at) FROM lost WHERE state = 'queued'), ${next_due(c)})::text AS next,
					${LOST} AS failed,
					(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM released) AS released`
			);
			yield* ended(result.failed);
			yield* deadlines.settle(result.next);
			return result.released;
		});
	/** Queued runs with room per automation: an authored one's declared concurrency, a platform one's whole batch while none runs. */
	const room = (c: Chain, alias: string) =>
		`CASE WHEN ${c.p(capacities)}::jsonb ? ${alias}.automation THEN (${c.p(capacities)}::jsonb ->> ${alias}.automation)::int - coalesce(b.n, 0)
		WHEN coalesce(b.n, 0) = 0 THEN ${PLATFORM_BATCH} ELSE 0 END`;
	const busy = `SELECT automation, count(*)::int AS n FROM sys_run WHERE state = 'running' GROUP BY automation`;
	/**
	 * One statement takes the due runs with room: per automation, the earliest up to its room (a window over the queue,
	 * locked rows skipped), a waiting run whose deadline passed among them, in due order while the inputs taken stay under
	 * `CLAIM_BYTES` (`more`: it left due runs with room); it also hands back each attempt whose lease ran out.
	 */
	const claim = Effect.fn('Runs.claim')(function* (now: number, pruned: boolean = false) {
			const empty: { readonly runs: readonly (typeof RowSchema.Type)[]; readonly next: string | null | undefined; readonly more: boolean } = {
				runs: [],
				next: undefined,
				more: false
			};
			if (parking.parked) return empty;
			const c = new Chain(),
				due = c.p(iso(now)),
				authored = c.p(Object.keys(m.automations));
			lost(c, due, `started_at <= ${due}::timestamptz - interval '${RUN_LEASE_MS} milliseconds'`);
			c.cte(
				'admitted',
				`WITH busy AS (${busy}),
				ranked AS (SELECT q.id, q.automation, q.due_at, pg_column_size(q.input) + coalesce(pg_column_size(q.trigger), 0) AS bytes, row_number() OVER (PARTITION BY q.automation ORDER BY q.due_at, q.id) AS n
					FROM sys_run q WHERE q.state = 'queued' AND q.due_at <= ${due}::timestamptz
					AND (NOT ${c.p(pruned)} OR q.automation <> ${c.p(PRUNE)}))
				SELECT r.id, sum(r.bytes) OVER (ORDER BY r.due_at, r.id) - r.bytes AS before
				FROM ranked r LEFT JOIN busy b ON b.automation = r.automation WHERE r.n <= ${room(c, 'r')}`
			);
			runPiece(c,
				'claimed',
				`WITH queue_head AS MATERIALIZED (SELECT q.id FROM sys_run q JOIN admitted a ON a.id = q.id
					WHERE a.before < ${CLAIM_BYTES} AND q.state = 'queued' AND q.due_at <= ${due}::timestamptz FOR UPDATE OF q SKIP LOCKED)
				UPDATE sys_run q SET state = 'running', attempts = q.attempts + 1, started_at = ${due}::timestamptz,
					run_key = coalesce(q.key, q.run_key),
					key = CASE WHEN q.automation IN (SELECT jsonb_array_elements_text(${authored}::jsonb)) OR starts_with(q.key, '${DRAIN_KEY_PREFIX}') THEN NULL ELSE q.key END
				WHERE q.id IN (SELECT id FROM queue_head) AND q.state = 'queued'`,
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
			const result = yield* nativeCommit(db.write, live.publish, c,
				ClaimResult,
				`(SELECT coalesce(jsonb_agg((to_jsonb(x) - '__fuselage_capture') || jsonb_build_object('due_at', x.due_at::text) ORDER BY x.due_at, x.id), '[]'::jsonb) FROM claimed x) AS runs,
				${LOST} AS failed,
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
			const answer: { readonly runs: readonly (typeof RowSchema.Type)[]; readonly next: string | null | undefined; readonly more: boolean } = {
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
			if (Option.isNone(found) || !canInspectRun(authority, found.value))
				return Option.none();
			const c = new Chain();
			c.params.push(id, iso(yield* Clock.currentTimeMillis));
			runPiece(c, 'stopped', `UPDATE sys_run SET state = 'stopped',
				key = CASE WHEN automation = ${c.p(SYNC_BACKFILL)} THEN key ELSE NULL END,
				finished_at = $2::timestamptz, error = jsonb_build_object('code', 'stopped', 'message', 'The run was stopped.')
				WHERE id = $1 AND state IN ('queued', 'running')`,
				{ returning: RUN_VIEW_COLUMNS });
			const result = yield* nativeCommit(db.write, live.publish, c,
				StopResult,
				"(SELECT coalesce(jsonb_agg(to_jsonb(s) - '__fuselage_capture'), '[]'::jsonb) FROM stopped s) AS rows");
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
