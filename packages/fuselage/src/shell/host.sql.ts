// The shell host's own reads (`host.ts`), each built whole from its inputs and described against the schema by
// `host.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** A member's name. */
export const memberNameSql = (member: string): Sql => ({
	text: 'SELECT name FROM sys_user WHERE id = $1',
	params: [member]
});

/** A member's name and the workspace's. */
export const bootNamesSql = (member: string): Sql => ({
	text: `SELECT u.name, (SELECT name FROM sys_workspace) AS workspace_name FROM sys_user u WHERE u.id = $1`,
	params: [member]
});

/** The assistant's stored settings. */
export const agentConfigSql = (): Sql => ({
	text: "SELECT value FROM sys_config WHERE key = 'agent'",
	params: []
});

/** The member an integration instance belongs to, none for the workspace's own. */
export const instanceOwnerSql = (instance: string): Sql => ({
	text: 'SELECT owner::text AS owner FROM sys_integration WHERE id = $1',
	params: [instance]
});
