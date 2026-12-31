// The completion notice's statements (`completion-notice.ts`), described by `completion-notice.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** The conversation's row changed, though none of its own columns did. */
export const touchSql = (conversation: string): Sql =>
	sql('UPDATE sys_conversation SET updated_at = now() WHERE id = $1', conversation);

/** The member's completion notice of the conversation, on. */
export const subscribeSql = (conversation: string, member: string): Sql =>
	sql(
		`INSERT INTO fus_conversation_notify (conversation, member, created_at) VALUES ($1, $2, now())
				ON CONFLICT (conversation, member) DO UPDATE SET created_at = now()`,
		conversation,
		member
	);

/** The member's completion notice of the conversation, off. */
export const unsubscribeSql = (conversation: string, member: string): Sql =>
	sql(
		'DELETE FROM fus_conversation_notify WHERE conversation = $1 AND member = $2',
		conversation,
		member
	);
