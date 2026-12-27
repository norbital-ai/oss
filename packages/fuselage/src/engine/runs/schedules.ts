// Calls and durable runs stage the same ordered operations. Only the successful settlement writes them.
import { sha256_hex } from '@norbital-ai/store';
import type { QueuedRun } from '../contracts.ts';
import type { ScheduleIntent, StagedSchedule } from '../services.ts';
import type { RawDb } from '@norbital-ai/host-api';
import { fingerprintAsserts, type Chain, type ReadGuards } from '../write/sql.ts';
import { isDisabledSql } from './disabled.ts';
import { enqueue, next_due } from './queue.ts';
import { runPiece } from './rows.ts';
import { iso, schedule_due_at } from './time.ts';

/** The trigger carries the author's key. The unique index also serves platform queues and has a bounded key size. */
export const scheduleKey = (automation: string, key: string) => `fuselage.schedule:${automation}:${sha256_hex(key)}`;

// A computed deadline still depends on the native reads since the previous confirmed act.
// Use the same locking and fingerprint boundary as a guarded act, only when such reads exist.
export function scheduleWrite(c: Chain, db: RawDb, reads: ReadGuards | undefined, when: string): RawDb['write'] {
	if (reads === undefined) return db.write;
	if (reads.inconsistent) c.assert('false', 'fingerprint', null, when);
	fingerprintAsserts(c, reads.fingerprints, when);
	return reads.tables.length === 0 ? db.write
		: (sql) => db.write(sql, { tables: reads.tables, mode: 'SHARE ROW EXCLUSIVE' });
}

export const scheduleConflict = (error: { readonly sqlstate?: string; readonly message: string }) =>
	error.sqlstate === 'BA001' && error.message.split(' ')[0] === 'fingerprint';
export const staleSchedule = {
	kind: 'refused', code: 'conflict', message: 'The data used to schedule this work changed before commit.'
} as const;

type Choice = { insert: QueuedRun; update?: QueuedRun; replace: boolean; version?: string };
type Cancel = Extract<ScheduleIntent, { kind: 'cancel' }>;

/** Reduce against both possible initial states. A keep followed by earliest can have different winners
 * for an empty and an occupied key. PostgreSQL decides which applies while holding the conflicting row. */
export function scheduleChanges(
	c: Chain,
	intents: readonly ScheduleIntent[],
	now: number,
	when: string,
	adjust?: (s: StagedSchedule, due: number) => number
): string {
	const keyed = new Map<string, Choice | Cancel>();
	const rows: QueuedRun[] = [];
	for (const s of intents) {
		if (s.kind === 'cancel') {
			keyed.set(scheduleKey(s.automation, s.key), s);
			continue;
		}
		const key = s.key === undefined ? undefined : scheduleKey(s.automation, s.key);
		const due = schedule_due_at(now, s.at, s.grainSeconds);
		const row: QueuedRun = {
			automation: s.automation, input: s.input, due_at: iso(adjust?.(s, due) ?? due),
			...(key === undefined ? {} : { key }), cause: 'schedule', depth: s.depth,
			actor: s.actor, starter: s.starter, trigger: s.trigger
		};
		if (key === undefined) {
			rows.push(row);
			continue;
		}
		const prev = keyed.get(key);
		if (s.conflict === 'replace') {
			keyed.set(key, { insert: row, update: row, replace: true });
		} else if (prev && 'kind' in prev && prev.version !== null) {
			// Only treat the key as cleared if we can still cancel the observed version.
			keyed.set(key, { insert: row, update: row, replace: true, version: prev.version });
		} else if (!prev || 'kind' in prev) {
			keyed.set(key, { insert: row, ...(s.conflict === 'keep' ? {} : { update: row }), replace: false });
		} else if (s.conflict === 'earliest') {
			if (row.due_at < prev.insert.due_at) prev.insert = row;
			if (!prev.update || row.due_at < prev.update.due_at) prev.update = row;
		}
	}
	const cancellations: { key: string; version: string }[] = [];
	const keep: QueuedRun[] = [], earliest: QueuedRun[] = [];
	const alternate: Record<string, QueuedRun> = {};
	const versions: Record<string, string> = {};
	for (const [key, choice] of keyed) {
		if ('kind' in choice) {
			if (choice.version !== null) cancellations.push({ key, version: choice.version });
		} else if (choice.replace) {
			rows.push(choice.insert);
			if (choice.version !== undefined) versions[key] = choice.version;
		} else if (!choice.update) keep.push(choice.insert);
		else {
			earliest.push(choice.insert);
			if (choice.insert !== choice.update) alternate[key] = choice.update;
		}
	}

	const changed: string[] = [];
	if (cancellations.length) {
		// each key's run by its key: a join may hash the whole run table
		const observed = c.p(Object.fromEntries(cancellations.map(({ key, version }) => [key, version])));
		changed.push(runPiece(c, 'cancelled_schedules',
			`DELETE FROM sys_run s WHERE s.key=ANY(ARRAY(SELECT jsonb_object_keys(${observed}::jsonb)))
			AND s.id || ':' || s.xmin::text=${observed}::jsonb->>s.key AND s.state='queued' AND s.attempts=0 AND ${when}`,
			{ returning: 's.id' }));
	}
	const enabledWhen = `(${when}) AND NOT ${isDisabledSql("r.j->>'automation'")}`;
	if (rows.length) changed.push(enqueue(c, rows, { when: enabledWhen, conflict: 'schedule_replace', versions }));
	if (keep.length) changed.push(enqueue(c, keep, { when: enabledWhen, conflict: 'keep' }));
	if (earliest.length) changed.push(enqueue(c, earliest, { when: enabledWhen, conflict: 'schedule_earliest', alternate }));
	// An updating CTE sees the old snapshot. Exclude its old deadlines and add back its RETURNING rows.
	const except = changed.length ? ` AND id NOT IN (${changed.map((name) => `SELECT id FROM ${name}`).join(' UNION ALL ')})` : '';
	return `least((SELECT min(due_at) FROM sys_run WHERE state='queued'${except}), (SELECT min(due_at) FROM fus_timer), ${next_due(c)})`;
}
