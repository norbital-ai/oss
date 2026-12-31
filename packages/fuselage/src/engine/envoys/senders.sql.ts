// The envoy senders' statements (`senders.ts`), each built whole from its inputs and described against the schema by
// `senders.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import { sql } from '../db/sql.ts';
import { memberTeams } from '../identity/teams.ts';
import type { EngineManifest } from '../manifest.ts';
import { CANONICAL, linkedTo } from './senders.ts';

/** The active members `handles` name on connection `instance`: by the account they linked, or by a registered handle. */
export const membersSql = (
	instance: string,
	kind: HandleKind | null,
	handles: readonly string[],
	canonicals: readonly string[]
): Sql =>
	sql(
		`SELECT l.member AS id, l.handle AS key, true AS linked FROM ${linkedTo('$1', '$2')}${
			kind === null || canonicals.length === 0
				? ''
				: ` UNION ALL SELECT u.id, ${CANONICAL[kind]}, false FROM sys_user u
			WHERE u.active AND ${CANONICAL[kind]} = ANY(ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))`
		}`,
		instance,
		JSON.stringify(handles),
		...(kind === null || canonicals.length === 0 ? [] : [JSON.stringify(canonicals)])
	);

/** The teams each of these members is in at `now`. */
export const teamsSql = (
	workspace: Pick<EngineManifest['workspace'], 'memberships' | 'tz'>,
	ids: readonly string[],
	now: string
): Sql =>
	sql(
		`SELECT u.id, ${memberTeams(workspace, '$2')} AS teams FROM sys_user u
			 WHERE u.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		JSON.stringify(ids),
		...(workspace.memberships === undefined ? [] : [now])
	);
