// The statements of `connect` (`connect.ts`), each built whole from its inputs and described against the schema by
// `connect.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The connection `id` as `member` reaches it: their own, or where `shared` the workspace's; of `integration` if given. */
export const connectionSql = (
	id: string,
	member: string,
	shared: boolean,
	integration: string | undefined
): Sql => ({
	text: `SELECT id, integration, owner, state, status->>'error' AS error
			FROM sys_integration WHERE id = $1 AND (owner = $2 OR (owner IS NULL AND $3))
			AND ($4::text IS NULL OR integration = $4)`,
	params: [id, member, shared, integration ?? null]
});

/** The name of a shared connection. */
export const sharedConnectionNameSql = (record: string): Sql => ({
	text: 'SELECT name FROM sys_integration WHERE owner IS NULL AND id::text = $1',
	params: [record]
});

/** The connection of an envoy's active channel on `integration`. */
export const envoyChannelSql = (envoy: string, integration: string): Sql => ({
	text: 'SELECT i.id FROM sys_envoy_channel ec JOIN sys_integration i ON i.id = ec.integration WHERE ec.envoy::text = $1 AND i.integration = $2 AND ec.active ORDER BY i.id LIMIT 1',
	params: [envoy, integration]
});
