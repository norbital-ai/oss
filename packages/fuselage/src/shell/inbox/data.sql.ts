// The inbox's own reads (`data.ts`), each built whole from its inputs and described against the schema by
// `data.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../../engine/db/sql.ts';
import { INBOX_LIMIT } from '../../engine/notifications/rows.ts';

/** A member's latest notices: an inbox notice is one row per member, fanned out when it was written; the member reads their own. */
export const noticesSql = (member: string): Sql =>
	sql(
		`SELECT id, source, title, body, link, recipient->'i18n' AS i18n, at::text AS at, read_at IS NOT NULL AS read FROM sys_notification WHERE member = $1
		ORDER BY at DESC LIMIT ${INBOX_LIMIT}`,
		member
	);
/** How many of a member's notices are unread. */
export const unreadSql = (member: string): Sql =>
	sql(
		'SELECT count(*)::int AS unread FROM sys_notification WHERE member = $1 AND read_at IS NULL',
		member
	);
