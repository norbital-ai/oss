// The push notices' statements (`push.ts`), described against the schema by `push.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { PushBody } from '../../protocol/schema.ts';

/** One device of `user`'s, forgotten. */
export const unsubscribeSql = (user: string, endpoint: string): Sql => ({
	text: `DELETE FROM fus_push_subscriptions WHERE "user" = $1 AND endpoint = $2`,
	params: [user, endpoint]
});

/** One device of `user`'s, taken from whoever held its endpoint before. */
export const subscribeSql = (
	id: string,
	user: string,
	body: Exclude<PushBody, { readonly remove: true }>
): Sql => ({
	text: `WITH gone AS (DELETE FROM fus_push_subscriptions WHERE endpoint = $3) INSERT INTO fus_push_subscriptions (id, "user", endpoint, keys, kind) VALUES ($1, $2, $3, $4::jsonb, $5)`,
	params: [id, user, body.endpoint, JSON.stringify(body.keys), body.kind ?? 'web']
});

/** The notices to push, once per device of their member. */
export const pushNoticesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT n.id, n.title, n.body, n.link, n.recipient->'i18n' AS i18n, u.preferences->>'locale' AS locale, s.kind, s.endpoint, s.keys FROM sys_notification n JOIN fus_push_subscriptions s ON s."user" = n.member JOIN sys_user u ON u.id = n.member AND u.active WHERE n.id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) ORDER BY s."user"`,
	params: [JSON.stringify(ids)]
});
