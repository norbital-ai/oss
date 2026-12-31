// The run executor's statements (`executor.ts`), each built whole from its inputs and described against the schema by
// `executor.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { GuestOutcome } from '../contracts.ts';
import type { Commit } from '../db/captured.ts';
import type { ScheduleIntent } from '../services.ts';
import { caseSql, Chain } from '../write/sql.ts';
import type { RunAttempt, RunError } from './attempt.ts';
import { DISABLED_ERROR_SQL, isDisabledSql } from './disabled.ts';
import {
	ATTEMPT,
	continuedRun,
	goesOn,
	settledRun,
	TAKES,
	type AttemptEnd
} from './leases.kernel.ts';
import { inState, runPiece, type Row } from './rows.ts';
import { scheduleChanges } from './schedules.ts';
import { iso } from './time.ts';
import { timerCurrent } from './timers.ts';

/** Row `s` is one of `rows`, held by the attempt this generation runs: each by its key, never a scan of the run table. */
const heldBy = (c: Chain, rows: readonly Row[]): string => {
	const held = c.p(
		Object.fromEntries(rows.map((row) => [row.id, ATTEMPT.map((column) => row[column])]))
	);
	return [
		inState(TAKES.held, 's.'),
		`s.id = ANY(ARRAY(SELECT jsonb_object_keys(${held}::jsonb)))`,
		...ATTEMPT.map((column, at) => `s.${column} = (${held}::jsonb->s.id->>${at})::int`)
	].join(' AND ');
};
/** SQL over a held row `s`: what `decide` answers for its automation turned on or off. */
const byOff = (decide: (off: boolean) => string): string =>
	caseSql([['off', isDisabledSql('s.automation')]], (held) => decide(held.has('off')));

/** Runs a close cut: each stays running under its error, or stops if its automation is turned off. */
export const interruptedCommit = (rows: readonly Row[], message: string, at: string): Commit => {
	const c = new Chain(),
		atIso = `${c.p(at)}::timestamptz`,
		error = `${c.p({ code: 'interrupted', message })}::jsonb`;
	const set = (column: (state: 'running' | 'stopped') => string) =>
		byOff((off) => column(goesOn('running', off)));
	runPiece(
		c,
		'interrupted',
		`UPDATE sys_run s SET
				state = ${set((state) => `'${state}'`)},
				key = ${set((state) => (state === 'stopped' ? 'NULL' : 's.key'))},
				finished_at = ${set((state) => (state === 'stopped' ? atIso : 's.finished_at'))},
				error = ${set((state) => (state === 'stopped' ? DISABLED_ERROR_SQL : error))}
				WHERE ${heldBy(c, rows)}`,
		{ returning: 's.id, s.state' }
	);
	return {
		chain: c,
		select: `(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM interrupted WHERE state = 'stopped') AS stopped`
	};
};

/** The lease of each of `rows` renewed. */
export const leaseSql = (rows: readonly Row[], at: string): Sql => {
	const c = new Chain();
	return {
		text: `UPDATE sys_run s SET started_at = ${c.p(at)}::timestamptz WHERE ${heldBy(c, rows)}`,
		params: c.params
	};
};

/**
 * An attempt that ended: its rows settled as `settledRun` says of `end` and the `attempts` the run may use, and the
 * schedules it staged, each due when `dues` says. `admitted` (SQL) holds when the attempt still had its rows to settle.
 */
export const settleCommit = (
	rows: readonly Row[],
	head: Row,
	outcome: GuestOutcome,
	{
		end,
		attempts,
		at,
		due,
		error,
		result,
		schedules,
		dues
	}: {
		readonly end: AttemptEnd;
		readonly attempts: number;
		readonly at: number;
		readonly due: number | null;
		readonly error: RunError | null;
		readonly result: RunAttempt;
		readonly schedules: readonly ScheduleIntent[] | undefined;
		readonly dues: ReadonlyMap<ScheduleIntent, number>;
	},
	admitted: string
): Commit => {
	const settles = (off: boolean) => settledRun(end, head.attempts, attempts, off);
	const c = new Chain();
	// only this attempt settles its row: a stopped run, or one its lease handed to a later attempt, stays as it is
	const stateSql = c.p(settles(false)),
		errorSql = `${c.p(error)}::jsonb`,
		finishedSql = `${c.p(iso(at))}::timestamptz`,
		dueSql = `coalesce(${c.p(due === null ? null : iso(due))}::timestamptz, s.due_at)`;
	const set = (column: (state: ReturnType<typeof settledRun>) => string) =>
		byOff((off) => column(settles(off)));
	runPiece(
		c,
		'done',
		`UPDATE sys_run s SET state = ${set((next) => (next === 'stopped' ? `'stopped'` : stateSql))}, key = ${set((next) => (next === 'stopped' ? 'NULL' : 's.key'))}, output = ${c.p(outcome.kind === 'ok' ? JSON.stringify(outcome.output) : null)}::jsonb, error = ${set((next) => (next === 'stopped' ? DISABLED_ERROR_SQL : errorSql))}, finished_at = ${set((next) => (next === 'queued' ? 'NULL' : finishedSql))}, due_at = ${set((next) => (next === 'stopped' ? 's.due_at' : dueSql))}, results = s.results || jsonb_build_array(${c.p(result)}::jsonb) WHERE ${heldBy(c, rows)}`,
		{ returning: 's.id, s.state, s.due_at' }
	);
	if (!schedules?.length) return { chain: c, select: '' };
	if (head.trigger?.kind === 'system' && head.trigger.cause === 'time')
		c.assert(
			timerCurrent(c, { id: head.id, attempt: head.attempts, records: head.trigger.records }),
			'fingerprint',
			null,
			admitted
		);
	const next = scheduleChanges(c, schedules, at, admitted, (s, due) => dues.get(s) ?? due);
	return { chain: c, select: `${next}::text AS next_queued` };
};

/** A scan that yielded: queued again from none of its attempts, or stopped if its automation is turned off. */
export const continuedCommit = (rows: readonly Row[], at: string): Commit => {
	const c = new Chain(),
		atIso = `${c.p(at)}::timestamptz`;
	const set = (column: (next: ReturnType<typeof continuedRun>) => string) =>
		byOff((off) => column(continuedRun(off)));
	runPiece(
		c,
		'continued',
		`UPDATE sys_run s SET
				state = ${set((next) => `'${next.state}'`)},
				key = ${set((next) => (next.state === 'stopped' ? 'NULL' : 's.key'))},
				attempts = ${set((next) => (next.attempts === 'kept' ? 's.attempts' : String(next.attempts)))},
				started_at = ${set((next) => (next.state === 'stopped' ? 's.started_at' : 'NULL'))},
				finished_at = ${set((next) => (next.state === 'stopped' ? atIso : 'NULL'))},
				error = ${set((next) => (next.state === 'stopped' ? DISABLED_ERROR_SQL : 's.error'))},
				due_at = ${set((next) => (next.state === 'stopped' ? 's.due_at' : atIso))}
			WHERE ${heldBy(c, rows)}`,
		{ returning: 's.id, s.state' }
	);
	return {
		chain: c,
		select: `(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM continued WHERE state = 'stopped') AS stopped`
	};
};

/** A time trigger's run none of whose records is still due. */
export const skippedCommit = (rows: readonly Row[], at: string): Commit => {
	const c = new Chain();
	runPiece(
		c,
		'skipped',
		`UPDATE sys_run s SET state='skipped',
						finished_at=${c.p(at)}::timestamptz
						WHERE ${heldBy(c, rows)}`
	);
	return { chain: c, select: '' };
};
