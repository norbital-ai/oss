// The log reader's statements (`log-read.ts`), each built whole from its inputs and described against the schema by
// `log-read.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The names people, envoys and connections have now, by id. */
export const namesSql = (ids: readonly string[]): Sql => ({
	text: `WITH asked AS (SELECT jsonb_array_elements_text($1::jsonb) AS id)
			SELECT u.id::text AS id, coalesce(nullif(u.name, ''), u.email) AS name FROM sys_user u JOIN asked ON asked.id = u.id::text
			UNION ALL SELECT e.id::text, e.name FROM sys_envoy e JOIN asked ON asked.id = e.id::text
			UNION ALL SELECT i.id::text, i.name FROM sys_integration i JOIN asked ON asked.id = i.id::text`,
	params: [JSON.stringify(ids)]
});
/** The connections an id or a name asks for. */
export const connectionsSql = (asked: string): Sql => ({
	text: `SELECT i.id::text AS id, i.owner::text AS owner FROM sys_integration i
			WHERE i.id::text = $1 OR lower(i.name) = lower($1) OR i.integration = $1 ORDER BY i.id`,
	params: [asked]
});
