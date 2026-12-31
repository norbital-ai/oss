// The envoy configuration's statement (`spec.ts`), built whole from its inputs and described against the schema by
// `spec.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** One active envoy's configuration. */
export const envoySql = (id: string): Sql => ({
	text: 'SELECT name, audience, task, policies, group_messages, delegation, triage, triage_scope, dm FROM sys_envoy WHERE id = $1::uuid AND active',
	params: [id]
});

/** The active envoys' read: a caller with reads of its own sends it in the same trip, and answers with `activeEnvoysOf`. */
export const activeEnvoysSql = (): Sql => ({
	text: 'SELECT id, name FROM sys_envoy WHERE active ORDER BY name, id',
	params: []
});
