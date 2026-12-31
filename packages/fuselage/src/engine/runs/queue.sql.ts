// The run queue's own statement (`queue.ts`), described against the schema by `queue.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** A running run's input narrowed to what its retry still owes. */
export const retryOnlySql = (
	run: string,
	ids: readonly string[],
	settled?: { readonly sent: number; readonly failed: number }
): Sql => ({
	text: `UPDATE sys_run SET input = $2::jsonb WHERE id = $1 AND state = 'running'`,
	params: [run, JSON.stringify({ ids, settled })]
});
