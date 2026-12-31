// The SMS notices' statements (`sms.ts`), described against the schema by `sms.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The notices to text, each with its member's name, number and language. */
export const smsNoticesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT n.id, n.title, n.body, n.link, n.recipient->'i18n' AS i18n, coalesce(nullif(u.name, ''), u.id) AS name, u.phone, u.preferences->>'locale' AS locale
FROM sys_notification n
JOIN sys_user u ON u.id = n.member AND u.active
WHERE n.id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
ORDER BY u.id, n.id`,
	params: [JSON.stringify(ids)]
});

/** The workspace's name. */
export const smsWorkspaceSql = (): Sql => ({
	text: 'SELECT name FROM sys_workspace LIMIT 1',
	params: []
});
