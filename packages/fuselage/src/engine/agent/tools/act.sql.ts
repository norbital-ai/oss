// The statement of a script's writes (`act.ts`), built whole from its inputs and described against the schema by
// `act.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The runs the effects of a write of `ids` queued, still to end. */
export const queuedRunsSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, automation FROM sys_run
		WHERE state IN ('queued', 'running') AND cause = 'effect'
		AND input -> 'ids' ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});
