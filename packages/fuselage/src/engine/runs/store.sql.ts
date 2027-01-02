// The run store's statements (`store.ts`), each built whole from its inputs and described against the schema by
// `store.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { interrupted, resumeInterrupted, TURN_RUN } from '../agent/turns.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueueBackfills, missingBackfills, SYNC_BACKFILL } from '../sync/backfill.ts';
import { caseSql, Chain } from '../write/sql.ts';
import { DISABLED_ERROR_SQL, isDisabledSql } from './disabled.ts';
import {
	leaseCut,
	LOST_LEASES,
	lostRun,
	RUN_LEASE_MS,
	TAKES,
	type LostRun
} from './leases.kernel.ts';
import { PRUNE } from './prune.ts';
import { DRAIN_KEY_PREFIX, next_due } from './queue.ts';
import { inState, RUN_VIEW_COLUMNS, runPiece } from './rows.ts';
import { iso } from './time.ts';
import { queueTranslations, translationDue } from './translation.ts';

/** How many queued runs of one platform automation with no capacity of its own a claim takes at once; they run one after another. */
const PLATFORM_BATCH = 1000;
/**
 * The stored input one claim takes at most, past its first run: its runs come back as one value, which PostgreSQL holds
 * many times over while it builds it (an effect's input holds its write's whole images).
 */
const CLAIM_BYTES = 1 << 20;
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
const BUSY = `SELECT automation, count(*)::int AS n FROM sys_run WHERE state = 'running' GROUP BY automation`;
const visitors = (alias: string) => `coalesce(${alias}.trigger ? 'visitor', false)`;
/** Queued runs with room per automation: up to its capacity where it has one, else its whole batch while none runs. */
const room = (c: Chain, capacities: Readonly<Record<string, number>>, alias: string) =>
	`CASE WHEN ${c.p(capacities)}::jsonb ? ${alias}.automation THEN (${c.p(capacities)}::jsonb ->> ${alias}.automation)::int - coalesce(b.n, 0)
		WHEN coalesce(b.n, 0) = 0 THEN ${PLATFORM_BATCH} ELSE 0 END`;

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

/** Whether a boot has anything to settle (`dirty`), when the queue next has work, and the environment last served. */
export const bootCheckSql = (m: EngineManifest, now: string): Sql => {
	const check = new Chain(),
		checkAt = check.p(now),
		missingBackfill = missingBackfills(m, check);
	return {
		text: `SELECT (EXISTS (SELECT 1 FROM sys_run WHERE state = 'running')
				OR EXISTS (SELECT 1 FROM sys_conversation c WHERE c.status = 'running' AND c.run IS NOT NULL)
				OR ${interrupted(checkAt)}
				OR ${missingBackfill}
				OR ${translationDue(m, check)}) AS dirty,
				least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer))::text AS next,
				(SELECT value FROM sys_config WHERE key = '${SCOPE_KEY}') AS scope`,
		params: check.params
	};
};

/**
 * A copy of another environment: what ran or waited to answer there belongs to it, and stops here; so do its
 * conversations, so a run or note that reaches one starts no turn here (only a person's own post there does).
 */
export const inheritedCommit = (now: string): Commit => {
	const c = new Chain(),
		at = c.p(now);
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
	return { chain: c, select: '' };
};

/** The environment this database now serves. */
export const scopeSql = (scope: string): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${SCOPE_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		scope
	);

/** A boot's one statement: every running attempt is lost, stale conversations settle, and what was owed is queued again. */
export const bootCommit = (m: EngineManifest, now: string): Commit => {
	const c = new Chain(),
		at = c.p(now);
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
	const resumed = resumeInterrupted(c, now);
	enqueueBackfills(m, c, now);
	queueTranslations(m, c, now);
	return {
		chain: c,
		select: `least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'), (SELECT min(due_at) FROM fus_timer), (SELECT min(due_at) FROM lost WHERE state = 'queued'), (SELECT min(due_at) FROM ${resumed}), ${next_due(c)})::text AS next,
					${LOST} AS failed,
					${LOST_STOPPED} AS stopped,
					(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM released) AS released`
	};
};

/**
 * One statement takes the due runs with room: per automation, the earliest up to its room (a window over the queue,
 * locked rows skipped), a waiting run whose deadline passed among them, in due order while the inputs taken stay under
 * `CLAIM_BYTES` (`more`: it left due runs with room); it also hands back each attempt whose lease ran out. A run
 * someone not signed in caused comes after every other due run. `next`: when more is due that this tick may take, which
 * after a cleanup (`pruned`) is none of the next one.
 */
export const claimCommit = (
	m: EngineManifest,
	capacities: Readonly<Record<string, number>>,
	now: number,
	pruned: boolean
): Commit => {
	const c = new Chain(),
		due = c.p(iso(now)),
		authored = c.p(Object.keys(m.automations)),
		taken = `(NOT ${c.p(pruned)} OR q.automation <> ${c.p(PRUNE)})`;
	lost(c, due, `started_at <= ${c.p(iso(leaseCut(now)))}::timestamptz`);
	c.cte(
		'admitted',
		`WITH busy AS (${BUSY}),
				ranked AS (SELECT q.id, q.automation, q.due_at, v.visitor, pg_column_size(q.input) + coalesce(pg_column_size(q.trigger), 0) AS bytes,
					row_number() OVER (PARTITION BY q.automation ORDER BY v.visitor, q.due_at, q.id) AS n
					FROM sys_run q CROSS JOIN LATERAL (SELECT ${visitors('q')} AS visitor) v
					WHERE q.state = 'queued' AND q.due_at <= ${due}::timestamptz
					AND ${taken})
				SELECT r.id, sum(r.bytes) OVER (ORDER BY r.visitor, r.due_at, r.id) - r.bytes AS before
				FROM ranked r LEFT JOIN busy b ON b.automation = r.automation WHERE r.n <= ${room(c, capacities, 'r')}`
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
	return {
		chain: c,
		select: `(SELECT coalesce(jsonb_agg((to_jsonb(x) - '__fuselage_capture') || jsonb_build_object('due_at', x.due_at::text) ORDER BY ${visitors('x')}, x.due_at, x.id), '[]'::jsonb) FROM claimed x) AS runs,
				${LOST} AS failed,
				${LOST_STOPPED} AS stopped,
				EXISTS (SELECT 1 FROM admitted WHERE before >= ${CLAIM_BYTES}) AS more,
				least(
					(SELECT min(q.due_at) FROM sys_run q LEFT JOIN post_busy b ON b.automation = q.automation
						WHERE q.state = 'queued' AND q.due_at < 'infinity' AND ${taken}
							AND q.id NOT IN (SELECT id FROM claimed)
							AND ${room(c, capacities, 'q')} > 0),
					(SELECT min(due_at) FROM fus_timer),
					(SELECT min(l.due_at) FROM lost l LEFT JOIN post_busy b ON b.automation = l.automation
						WHERE l.state = 'queued' AND ${room(c, capacities, 'l')} > 0),
					least(
						(SELECT min(s.started_at) FROM sys_run s WHERE s.state = 'running' AND s.id NOT IN (SELECT id FROM lost)),
						(SELECT min(started_at) FROM claimed)
					) + interval '${RUN_LEASE_MS} milliseconds'
				)::text AS next`
	};
};

/**
 * When a claim next has work: the earliest queued run or armed timer with room, or the earliest lease to run
 * out. A run whose automation has no room is no reason to wake; its turn comes when the run ahead of it settles or
 * loses its lease (a crashed one: at its lease's end).
 */
export const nextSql = (capacities: Readonly<Record<string, number>>): Sql => {
	const c = new Chain();
	return {
		text: `WITH busy AS (${BUSY}) SELECT least(
				(SELECT min(q.due_at) FROM sys_run q LEFT JOIN busy b ON b.automation = q.automation WHERE q.state = 'queued' AND q.due_at < 'infinity' AND ${room(c, capacities, 'q')} > 0),
				(SELECT min(due_at) FROM fus_timer),
				(SELECT min(started_at) FROM sys_run WHERE state = 'running') + interval '${RUN_LEASE_MS} milliseconds')::text AS next`,
		params: c.params
	};
};

/** One run as its viewers read it. */
export const viewSql = (id: string): Sql =>
	sql(`SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`, id);

/** A run someone stops, while it can still be stopped. */
export const stopCommit = (id: string, now: string): Commit => {
	const c = new Chain();
	c.params.push(id, now);
	runPiece(
		c,
		'stopped',
		`UPDATE sys_run SET state = 'stopped',
				key = CASE WHEN automation = ${c.p(SYNC_BACKFILL)} THEN key ELSE NULL END,
				finished_at = $2::timestamptz, error = jsonb_build_object('code', 'stopped', 'message', 'The run was stopped.')
				WHERE id = $1 AND ${inState(TAKES.stop)}`,
		{ returning: RUN_VIEW_COLUMNS }
	);
	return {
		chain: c,
		select:
			"(SELECT coalesce(jsonb_agg(to_jsonb(s) - '__fuselage_capture'), '[]'::jsonb) FROM stopped s) AS rows"
	};
};
