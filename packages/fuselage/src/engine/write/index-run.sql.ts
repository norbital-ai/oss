// The index run's statements (`index-run.ts`), each built whole from its inputs and described against the schema by
// `index-run.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import { LIMITS, type QueuedRun } from '../contracts.ts';
import type { Commit } from '../db/captured.ts';
import { enqueue } from '../runs/queue.ts';
import { Chain } from './sql.ts';

/** Queues the run that goes on from this one's cursor. */
export const continueCommit = (
	automation: string,
	input: QueuedRun['input'],
	at: string
): Commit => {
	const c = new Chain();
	enqueue(c, [
		{
			automation,
			input,
			due_at: at,
			cause: 'continue',
			depth: 0
		}
	]);
	return { chain: c, select: '' };
};

/** The next rows of `model` after `after` whose vector `column` is missing; `key` is the primary key's type. */
export const pendingSql = (model: string, column: string, key: string, after: string): Sql => ({
	text: `SELECT id::text AS id, revision FROM ${q(model)} WHERE ${q(column)} IS NULL${after === '' ? '' : ` AND id > $1::${key}`} ORDER BY id LIMIT ${LIMITS.writeChunk}`,
	params: after === '' ? [] : [after]
});

/** Writes the vectors of a page: a row written since it was read carries its own act's vector. */
export const vectorsSql = (
	model: string,
	column: string,
	key: string,
	set: readonly { readonly id: string; readonly revision: number; readonly v: string }[]
): Sql => ({
	text: `UPDATE ${q(model)} t SET ${q(column)} = v.v::vector FROM jsonb_to_recordset($1::jsonb) AS v(id text, revision int, v text) WHERE t.id = v.id::${key} AND t.revision = v.revision AND t.${q(column)} IS NULL RETURNING t.id`,
	params: [JSON.stringify(set)]
});
