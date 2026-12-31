// The data routes' own statements (`http.ts`), each built whole from its inputs and described against the schema by
// `http.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { capturedFields } from '../engine/db/captured.ts';

/** Marks a member's unread notices read: `all` of them, or those `ids` name. */
export const markReadSql = (
	member: string,
	all: boolean,
	ids: readonly string[],
	now: string
): Sql => ({
	text: `UPDATE sys_notification SET read_at = $4::timestamptz WHERE member = $1 AND ($2::boolean OR id IN (SELECT jsonb_array_elements_text($3::jsonb))) AND read_at IS NULL RETURNING ${capturedFields("'sys_notification'")}`,
	params: [member, all, ids, now]
});

/** Where the last `n` messages of a conversation start. */
export const tailSql = (conversation: string, n: number): Sql => ({
	text: 'SELECT seq::text AS seq FROM sys_message WHERE conversation = $1 ORDER BY seq DESC OFFSET $2 LIMIT 1',
	params: [conversation, Math.floor(n) - 1]
});
