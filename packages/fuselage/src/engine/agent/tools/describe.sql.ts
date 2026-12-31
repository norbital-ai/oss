// The statements of `describe_workspace` (`describe.ts`), each built whole from its inputs and described against the
// schema by `describe.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The shared connections and the envoys each serves: of one provider, one instance or one envoy where given. */
export const sharedConnectionsSql = (
	provider: string | undefined,
	instance: string | undefined,
	envoy: string | undefined
): Sql => ({
	text: `SELECT i.id, i.name, i.integration,
		i.state,
		coalesce((SELECT array_agg(ec.envoy::text ORDER BY ec.envoy) FROM sys_envoy_channel ec
			WHERE ec.integration = i.id AND ec.active), ARRAY[]::text[]) AS envoys
		FROM sys_integration i WHERE i.owner IS NULL
			AND ($1::text IS NULL OR i.integration = $1)
			AND ($2::text IS NULL OR i.id = $2)
			AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM sys_envoy_channel ec
				WHERE ec.integration = i.id AND ec.active AND ec.envoy::text = $3))
		ORDER BY i.name, i.id`,
	params: [provider ?? null, instance ?? null, envoy ?? null]
});

/** Every envoy. */
export const envoysSql = (): Sql => ({
	text: 'SELECT id, name, audience, task, policies, group_messages, delegation, triage, triage_scope, dm, active, revision FROM sys_envoy ORDER BY name',
	params: []
});

/** Every envoy's channels. */
export const envoyChannelsSql = (): Sql => ({
	text: 'SELECT id, envoy, integration, scope, group_messages, active, revision FROM sys_envoy_channel ORDER BY envoy, integration',
	params: []
});

/** Every team and the policies it holds. */
export const teamsSql = (): Sql => ({
	text: 'SELECT id::text AS id, name, policies FROM sys_team ORDER BY name, id',
	params: []
});

/** The workspace's MCP servers. */
export const mcpInstancesSql = (): Sql => ({
	text: "SELECT id::text AS id, name, integration, owner, configuration FROM sys_integration WHERE integration = 'mcp' AND owner IS NULL ORDER BY name, id",
	params: []
});
