// The MCP servers' statement (`mcp.ts`), built whole from its inputs and described against the schema by
// `mcp.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The connected servers: the workspace's and, where `allowPersonal`, `personalOwner`'s own; or the one with id `only`. */
export const connectedSql = (
	allowPersonal: boolean,
	personalOwner: string | null,
	only: string | undefined
): Sql => ({
	text: `SELECT id::text AS id, name, integration, owner::text AS owner, configuration FROM sys_integration
			WHERE state = 'connected'
			  AND ((integration = 'mcp' AND owner IS NULL)
			    OR ($1::boolean AND integration = 'personal_mcp' AND owner = $2::text))
			  AND ($3::text IS NULL OR id = $3::text)
			ORDER BY (owner IS NOT NULL), name, id`,
	params: [allowPersonal, personalOwner, only ?? null]
});
