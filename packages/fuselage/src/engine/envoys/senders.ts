// Who an envoy sender is: the active member who linked that account on the connection themself, by sending it their
// code (`fus_channel_link`), else the one whose registered handle is the sender's, by the handle the definition's
// conversation carries — `sys_user.email` for `email`, `sys_user.phone` for `phone` (WhatsApp, a custom chat that names
// phones), `sys_user.telegram`, `.slack` and `.discord` for theirs. An administrator sets those (the command center's
// People). On a conversation with no handle (WeChat, a custom chat) only a linked account names a member.
import { Effect, Schema } from 'effect';
import { sql } from '../db/sql.ts';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { ancestors, teamGraph } from '../identity/graph.ts';
import { memberTeams } from '../identity/teams.ts';
import { canonicalHandle } from '../integrations/scope.ts';
import type { Chain } from '../write/sql.ts';
/**
 * A handle kind's member column in SQL, in its canonical form (the same rule as `canonicalHandle`): an email by its
 * `lower(email)` index (a stored address holds no whitespace), a phone by its `phone_key` index (the number's digits), as
 * sign-in finds them.
 */
const CANONICAL: {
	readonly [K in HandleKind]: string;
} = {
	email: `lower(u.email)`,
	phone: `u.phone_key`,
	telegram: `lower(trim(split_part(ltrim(u.telegram, '@'), '@', 1)))`,
	slack: `lower(trim(split_part(ltrim(u.slack, '@'), '@', 1)))`,
	discord: `lower(trim(split_part(ltrim(u.discord, '@'), '@', 1)))`
};
/** SQL: the active members who linked one of the accounts `handles` (a JSON array parameter) on connection `instance`. */
const linkedTo = (instance: string, handles: string): string =>
	`fus_channel_link l JOIN sys_user u ON u.id = l.member AND u.active
	WHERE l.integration = ${instance} AND l.handle = ANY(ARRAY(SELECT jsonb_array_elements_text(${handles}::jsonb)))`;
/** The canonical forms of `handles` a member column is compared with; none for a conversation that carries no handle. */
const canonicalsOf = (kind: HandleKind | null, handles: readonly string[]): readonly string[] =>
	kind === null
		? []
		: [...new Set(handles.map((handle) => canonicalHandle(kind, handle)).filter((key) => key !== ''))];

/**
 * The active member each of `handles` names on connection `instance`, keyed by the handle as given: the one who linked
 * that account there, else the one whose registered handle it is; one unknown, ambiguous or unidentifiable names none.
 * One statement for them all.
 */
export const membersByHandle = Effect.fn('Agents.membersByHandle')(function* (
	db: TenantDb,
	instance: string,
	kind: HandleKind | null,
	handles: readonly string[]
) {
	const named = new Map<string, string>();
	if (handles.length === 0) return named;
	const canonicals = canonicalsOf(kind, handles);
	const rows = yield* db.rows(
		Schema.Struct({ id: Schema.String, key: Schema.String, linked: Schema.Boolean }),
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
		)
	);
	const links = new Map(rows.filter((row) => row.linked).map((row) => [row.key, row.id]));
	const members = Map.groupBy(
		rows.filter((row) => !row.linked),
		(row) => row.key
	);
	for (const handle of handles) {
		const [only, ...others] =
			kind === null ? [] : (members.get(canonicalHandle(kind, handle)) ?? []);
		const member = links.get(handle) ?? (others.length === 0 ? only?.id : undefined);
		if (member !== undefined) named.set(handle, member);
	}
	return named;
});

/**
 * SQL: no active member linked any of these accounts on connection `instance` or has any of them as a handle, so what
 * they sent is from people not signed in here.
 */
export const unknownSenders = (
	c: Chain,
	instance: string,
	kind: HandleKind | null,
	handles: readonly string[]
): string =>
	`NOT EXISTS (SELECT 1 FROM ${linkedTo(c.p(instance), c.p([...handles]))})${
		kind === null
			? ''
			: ` AND NOT EXISTS (SELECT 1 FROM sys_user u WHERE u.active
			AND ${CANONICAL[kind]} = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p([...canonicalsOf(kind, handles)])}::jsonb))))`
	}`;

export type DirectoryMatches = {
	readonly members: readonly string[];
	readonly teams: readonly string[];
};
const EMPTY_DIRECTORY_MATCHES: DirectoryMatches = { members: [], teams: [] };

/** Resolves all matched active members and their ancestor team ids for one or more peer handles (for listening-scope matching). */
export const directoryMatchesForHandles = Effect.fn('Agents.directoryMatchesForHandles')(function* (
	db: TenantDb,
	workspace: Pick<EngineManifest['workspace'], 'memberships' | 'tz'>,
	instance: string,
	kind: HandleKind | null,
	handles: readonly string[],
	now: string
) {
	if (handles.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const named = yield* membersByHandle(db, instance, kind, handles);
	const ids = [...new Set(named.values())];
	if (ids.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const matched = yield* db.rows(
		Schema.Struct({ id: Schema.String, teams: Schema.Array(Schema.String) }),
		sql(
			`SELECT u.id, ${memberTeams(workspace, '$2')} AS teams FROM sys_user u
			 WHERE u.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
			JSON.stringify(ids),
			...(workspace.memberships === undefined ? [] : [now])
		)
	);
	if (matched.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const graph = yield* teamGraph(db);
	const members = [...new Set(matched.map((row) => row.id))];
	const teams = [
		...new Set(matched.flatMap((row) => row.teams.flatMap((team) => ancestors(graph, team))))
	];
	return { members, teams };
});
