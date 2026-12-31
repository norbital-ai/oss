// The statement of `read_messages` (`recall.ts`), built whole from its inputs and described against the schema by
// `recall.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The inputs of the conversations `ids`. */
export const conversationInputsSql = (ids: readonly string[]): Sql => ({
	text: 'SELECT id, inputs FROM sys_conversation WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
	params: [JSON.stringify(ids)]
});
