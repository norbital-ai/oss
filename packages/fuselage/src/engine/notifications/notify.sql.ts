// The notices' statements (`notify.ts`), each built whole from its inputs and described against the schema by
// `notify.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { capturedFields } from '../db/captured.ts';

/** The attachments of these notices. */
export const attachmentsSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, coalesce(attachments, '[]'::jsonb) AS attachments FROM sys_notification WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});

/** Every converted notice in one statement, each only while it still holds the attachments read. */
export const convertedSql = (
	converted: readonly {
		readonly id: string;
		readonly attachments: Json;
		readonly before: Json;
	}[]
): Sql => ({
	text: `UPDATE sys_notification n SET attachments = v.attachments FROM jsonb_to_recordset($1::jsonb) AS v(id text, attachments jsonb, before jsonb)
	WHERE n.id = v.id AND n.attachments = v.before RETURNING ${capturedFields("'sys_notification'")}`,
	params: [JSON.stringify(converted)]
});

/** Each of these notices on each connection switched on for its member, with the member's addresses there. */
export const deliveriesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT n.id, n.member, coalesce(nullif(u.name, ''), u.email, u.id) AS name, n.title, n.body, n.link, n.recipient->'i18n' AS i18n,
	coalesce(n.attachments, '[]'::jsonb) AS attachments, i.id AS connection, i.name AS connection_name, i.integration, i.notifies, i.state,
	u.email, u.phone, u.telegram, u.slack, u.discord, l.handle AS linked, u.preferences->>'locale' AS locale
FROM sys_notification n
JOIN sys_user u ON u.id = n.member AND u.active
JOIN fus_notification_preferences p ON p.member = n.member AND p.connection IS NOT NULL
JOIN sys_integration i ON i.id = p.connection
LEFT JOIN fus_channel_link l ON l.member = n.member AND l.integration = i.id
WHERE n.id IN (SELECT jsonb_array_elements_text($1::jsonb))
ORDER BY n.id, i.id`,
	params: [JSON.stringify(ids)]
});
