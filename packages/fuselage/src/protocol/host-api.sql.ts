// The Host API's own statement (`host-api.ts`), built whole from its inputs and described against the schema by
// `host-api.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** Unpairs every instance of an integration not among `requests`, and drops its credentials. */
export const unpairSql = (requests: readonly string[]): Sql => ({
	text: `WITH requests AS (SELECT jsonb_array_elements_text($1::jsonb) AS name), gone AS (DELETE FROM fus_credential c USING sys_integration i WHERE c.instance = i.id AND i.integration NOT IN (SELECT name FROM requests)) UPDATE sys_integration SET epoch = NULL, status = '{"state":"unpaired","account":null}'::jsonb WHERE integration NOT IN (SELECT name FROM requests)`,
	params: [JSON.stringify(requests)]
});
