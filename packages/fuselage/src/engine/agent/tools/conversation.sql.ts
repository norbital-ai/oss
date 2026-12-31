// The statement of `wait` (`conversation.ts`), built whole from its inputs and described against the schema by
// `conversation.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { RUN_VIEW_COLUMNS } from '../../runs/rows.ts';

/** The runs `ids` as their viewers read them. */
export const runsSql = (ids: readonly string[]): Sql => ({
	text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`,
	params: [JSON.stringify(ids)]
});
