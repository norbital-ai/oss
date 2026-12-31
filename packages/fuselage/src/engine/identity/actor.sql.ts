// Actor resolution's statements (`actor.ts`), each built whole from its inputs and described against the schema by
// `actor.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { gates_sql, open_sql } from '../approvals/sql.ts';
import type { Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineManifest } from '../manifest.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import { identityHistory, identityPiece, IdentityStatement, jsonb } from './session.ts';
import { memberTeams } from './teams.ts';

/** The record a matched member holds from now on (`party`), while it is still the one they were read with (`was`). */
export const bindCommit = (
	user: string,
	party: Json,
	was: Json,
	now: Date,
	writes: readonly WriteTrigger[]
): Commit => {
	const s = new IdentityStatement();
	identityPiece(
		s,
		'bound',
		'sys_user',
		`UPDATE sys_user SET party = ${s.p(jsonb(party))}::jsonb, revision = revision + 1
	WHERE id = ${s.p(user)} AND party IS NOT DISTINCT FROM ${s.p(jsonb(was))}::jsonb`
	);
	identityHistory(s, 'sys_user', 'bound', now, `member:${user}`, writes, 0);
	return { chain: s, select: "(SELECT (n->>'revision')::int FROM bound) AS revision" };
};
/** A member's row, with the teams they hold at `at` where the workspace declares memberships. */
export const memberSql = (
	workspace: EngineManifest['workspace'],
	userId: string,
	at: number
): Sql =>
	sql(
		`SELECT u.id, u.email, u.phone, u.kind, u.active, u.admin, u.team, u.party, u.signup, u.revision
			${workspace.memberships === undefined ? '' : ', ' + memberTeams(workspace, '$2') + ' AS granted_teams'}
			FROM sys_user u WHERE u.id = $1`,
		userId,
		...(workspace.memberships === undefined ? [] : [new Date(at).toISOString()])
	);
/** The records of the open approval requests a member of the teams `direct` may decide. */
export const heldSql = (id: string, direct: readonly string[]): Sql =>
	sql(
		`SELECT DISTINCT r ->> 'collection' AS collection, r ->> 'id' AS id
			FROM fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
			WHERE ${open_sql('a.state')} AND a.requestor <> $1 AND a.requestor_user IS DISTINCT FROM $2
			AND (a.route -> 'superseded_by' ?| ARRAY(SELECT jsonb_array_elements_text($3::jsonb)) OR EXISTS (
				SELECT 1 FROM jsonb_array_elements(a.route -> 'steps') AS step(s) CROSS JOIN LATERAL jsonb_array_elements(${gates_sql('s')}) AS gate(g)
				WHERE g -> 'teams' ?| ARRAY(SELECT jsonb_array_elements_text($3::jsonb)) OR g -> 'users' ? $2))
			ORDER BY 1, 2 LIMIT 2000`,
		`member:${id}`,
		id,
		JSON.stringify(direct)
	);
/** A live API key's team and revision. */
export const keySql = (keyId: string): Sql =>
	sql('SELECT id, team, revision FROM sys_api_key WHERE id = $1 AND revoked_at IS NULL', keyId);
/** The revision of a live channel that still serves an envoy. */
export const channelSql = (instance: string, envoy: string): Sql =>
	sql(
		`SELECT (i.revision + ec.revision)::int AS revision
			FROM sys_integration i
			JOIN sys_envoy_channel ec ON ec.integration = i.id AND ec.envoy = $2::uuid
			WHERE i.id = $1 AND i.active AND i.owner IS NULL AND ec.active`,
		instance,
		envoy
	);
