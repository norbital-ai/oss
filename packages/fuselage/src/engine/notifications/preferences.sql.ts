// The notification preferences' statements (`preferences.ts`), each built whole from its inputs and described against
// the schema by `preferences.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** A channel switched on for a member. */
export const switchOnSql = (member: string, channel: string): Sql => ({
	text: `INSERT INTO fus_notification_preferences (member, channel) VALUES ($1, $2)
ON CONFLICT (member, channel) DO NOTHING`,
	params: [member, channel]
});

/** A channel switched off for a member. */
export const switchOffSql = (member: string, channel: string): Sql => ({
	text: 'DELETE FROM fus_notification_preferences WHERE member = $1 AND channel = $2',
	params: [member, channel]
});

/** A member's link code for a connection, in place of the one before it. */
export const linkCodeSql = (
	code: string,
	member: string,
	connection: string,
	expires_at: string
): Sql => ({
	text: `INSERT INTO fus_channel_link_code (code, member, integration, expires_at) VALUES ($1, $2, $3, $4::timestamptz)
ON CONFLICT (member, integration) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at`,
	params: [code, member, connection, expires_at]
});

/** A live code of a connection used up: whose it was, and their language. */
export const useCodeSql = (code: string, integration: string, now: string): Sql => ({
	text: `WITH used AS (DELETE FROM fus_channel_link_code WHERE code = $1 AND integration = $2 AND expires_at > $3::timestamptz RETURNING member)
SELECT used.member, u.preferences->>'locale' AS locale FROM used JOIN sys_user u ON u.id = used.member`,
	params: [code, integration, now]
});

/** An account on a connection taken from whoever but `member` held it. */
export const unlinkOthersSql = (integration: string, handle: string, member: string): Sql => ({
	text: 'DELETE FROM fus_channel_link WHERE integration = $1 AND handle = $2 AND member <> $3',
	params: [integration, handle, member]
});

/** A member's account on a connection. */
export const linkSql = (member: string, integration: string, handle: string, now: string): Sql => ({
	text: `INSERT INTO fus_channel_link (member, integration, handle, linked_at) VALUES ($1, $2, $3, $4::timestamptz)
ON CONFLICT (member, integration) DO UPDATE SET handle = excluded.handle, linked_at = excluded.linked_at`,
	params: [member, integration, handle, now]
});

/** The read behind a member's channels: one row for an active staff member, none for anyone else. */
export const channelsRead = (member: string): Sql => ({
	text: `SELECT u.email, u.phone, u.telegram, u.slack, u.discord,
	coalesce((SELECT jsonb_agg(p.channel) FROM fus_notification_preferences p WHERE p.member = u.id), '[]'::jsonb) AS switched,
	coalesce((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'integration', i.integration, 'notifies', i.notifies, 'linked', l.handle) ORDER BY i.name, i.id)
		FROM sys_integration i LEFT JOIN fus_channel_link l ON l.integration = i.id AND l.member = u.id
		WHERE i.owner IS NULL AND (i.notifies OR EXISTS (SELECT 1 FROM fus_notification_preferences p WHERE p.member = u.id AND p.connection = i.id))), '[]'::jsonb) AS connections
FROM sys_user u WHERE u.id = $1 AND u.active AND u.kind = 'staff'`,
	params: [member]
});
