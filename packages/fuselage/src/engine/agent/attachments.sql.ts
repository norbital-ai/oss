// The statements that read a message's stored files (`attachments.ts`), described by `attachments.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** The files among `ids` that `member` uploaded to a conversation. */
export const uploadedSql = (ids: readonly string[], member: string): Sql =>
	sql(
		`SELECT id, name, mime, size, sha256 FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND field IN ('sys_conversation.inputs', 'sys_conversation.outputs') AND created_by = $2`,
		JSON.stringify(ids),
		member
	);

/** Where one file's bytes are, and what they are. */
export const contentSql = (id: string): Sql =>
	sql('SELECT key, mime FROM sys_file WHERE id = $1', id);

/** The conversation files among `ids`, with where their bytes are. */
export const mediaSql = (ids: readonly string[]): Sql =>
	sql(
		"SELECT id, name, mime, size, key FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND field IN ('sys_conversation.inputs','sys_conversation.outputs')",
		JSON.stringify(ids)
	);
