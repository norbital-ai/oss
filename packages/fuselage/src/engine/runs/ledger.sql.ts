// A fired cron's statement (`ledger.ts`), described against the schema by `ledger.verify.sql.ts`.
import type { Commit } from '../db/captured.ts';
import { Chain } from '../write/sql.ts';
import { enqueue } from './queue.ts';
import type { Row } from './rows.ts';

/** A cron slot's running row, unless the slot already has one; `n` counts what was written. */
export const slotCommit = (run: Row, now: string): Commit => {
	const c = new Chain();
	const inserted = enqueue(
		c,
		{
			select: `SELECT ${c.p(run.id)}::text AS id, ${c.p(run.automation)}::text AS automation, ${c.p(run.due_at)}::timestamptz AS due_at, 'cron'::text AS cause, ${c.p(run.trigger)}::jsonb AS trigger, 0 AS depth, 'running'::text AS state, 1 AS attempts, ${c.p(now)}::timestamptz AS started_at`
		},
		{ conflict: 'keep' }
	);
	return { chain: c, select: `(SELECT count(*) FROM ${inserted})::int AS n` };
};
