// The statements of `read_file` (`read-file.ts`), each built whole from its inputs and described against the schema by
// `read-file.verify.sql.ts`.
import { REFERENCE, type Sql } from '@norbital-ai/host-api';

/** A person's newest chat files of that exact name. */
export const versionsSql = (member: string | null, name: string): Sql => ({
	text: `SELECT id, size, sha256, created_at FROM sys_file
					WHERE created_by = $1 AND name = $2 AND mime <> $3
					AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs')
					ORDER BY created_at DESC, id DESC LIMIT 16`,
	params: [member, name, REFERENCE.mime]
});

/** The files people attached to a conversation. */
export const attachedSql = (conversation: string): Sql => ({
	text: `SELECT i - 'message' AS file FROM sys_conversation c, jsonb_array_elements(c.inputs) i WHERE c.id = $1`,
	params: [conversation]
});
