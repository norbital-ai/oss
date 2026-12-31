// The integration links' statements (`links.ts`), each built whole from its inputs and described against the schema by
// `links.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** `sys_config`: when a link last began to reconcile, so a line that outlives its generations still does so once a day. */
const reconciledKey = (instance: string) => `links.reconciled:${instance}`;

/** One instance as its link reads it. */
export const rowSql = (instance: string): Sql => ({
	text: `SELECT integration, owner, active, status, import_start, EXISTS (SELECT 1 FROM fus_credential c WHERE c.instance = i.id) AS stored FROM sys_integration i WHERE i.id = $1`,
	params: [instance]
});

/** A link that begins to reconcile, at `now`. */
export const reconcilingSql = (instance: string, now: string): Sql => ({
	text: `INSERT INTO sys_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
	params: [reconciledKey(instance), now]
});

/** When a link last began to reconcile. */
export const reconciledSql = (instance: string): Sql => ({
	text: 'SELECT value FROM sys_config WHERE key = $1',
	params: [reconciledKey(instance)]
});

/** The active instances that hold the credential `name`. */
export const holdingSql = (name: string): Sql => ({
	text: `SELECT i.id, i.integration FROM sys_integration i WHERE i.active AND EXISTS (SELECT 1 FROM fus_credential c WHERE c.instance = i.id AND c.name = $1) ORDER BY i.id`,
	params: [name]
});

/** Every instance. */
export const instancesSql = (): Sql => ({
	text: 'SELECT id FROM sys_integration ORDER BY id',
	params: []
});

/** The threads seen on an instance, the latest first. */
export const seenThreadsSql = (instance: string): Sql => ({
	text: `SELECT thread, kind, title, sender, sender_name, last_at::text AS last_at
										   FROM fus_seen_thread WHERE instance = $1 ORDER BY last_at DESC LIMIT 200`,
	params: [instance]
});

/** The threads an instance's conversations keep, each with its latest sender. */
export const storedThreadsSql = (instance: string): Sql => ({
	text: `SELECT c.thread, coalesce(c.kind, 'dm') AS kind, c.title,
										   (SELECT m.sender FROM sys_message m WHERE m.conversation = c.id AND m.direction = 'inbound' ORDER BY m.seq DESC LIMIT 1) AS sender,
										   (SELECT m.sender_name FROM sys_message m WHERE m.conversation = c.id AND m.direction = 'inbound' ORDER BY m.seq DESC LIMIT 1) AS sender_name,
										   c.updated_at::text AS last_at
										   FROM sys_conversation c WHERE c.integration = $1 AND c.thread IS NOT NULL ORDER BY c.updated_at DESC LIMIT 200`,
	params: [instance]
});

/** The member whose own account an instance is, if any. */
export const ownerSql = (instance: string): Sql => ({
	text: 'SELECT owner::text AS owner FROM sys_integration WHERE id = $1',
	params: [instance]
});
