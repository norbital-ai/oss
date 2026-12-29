// Who an envoy sender is: the active member whose registered handle is the sender's, by the handle the
// definition's conversation carries — `sys_user.email` for `email`, `sys_user.phone` for `phone` (WhatsApp, a custom chat
// that names phones), `sys_user.telegram`, `.slack` and `.discord` for theirs. An administrator sets them (the command center's
// People). A conversation with no handle (WeChat, a custom chat) names no member: every sender is unknown.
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
/**
 * The active member each of `handles` names, keyed by the handle as given; one unknown, ambiguous or unidentifiable names
 * none. One statement for them all.
 */
export const membersByHandle = Effect.fn('Agents.membersByHandle')(function* (
	db: TenantDb,
	kind: HandleKind | null,
	handles: readonly string[]
) {
	const named = new Map<string, string>();
	if (kind === null) return named;
	const keys = new Map(handles.map((handle) => [handle, canonicalHandle(kind, handle)]));
	const canonicals = [...new Set([...keys.values()].filter((key) => key !== ''))];
	if (canonicals.length === 0) return named;
	const rows = yield* db.rows(
		Schema.Struct({ id: Schema.String, key: Schema.String }),
		sql(
			`SELECT u.id, ${CANONICAL[kind]} AS key FROM sys_user u
			WHERE u.active AND ${CANONICAL[kind]} = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`,
			JSON.stringify(canonicals)
		)
	);
	const members = Map.groupBy(rows, (row) => row.key);
	for (const [handle, key] of keys) {
		const [only, ...others] = members.get(key) ?? [];
		if (only !== undefined && others.length === 0) named.set(handle, only.id);
	}
	return named;
});

/** SQL: no active member has any of these handles, so what they sent is from people not signed in here. */
export const unknownSenders = (
	c: Chain,
	kind: HandleKind | null,
	handles: readonly string[]
): string =>
	kind === null
		? 'true'
		: `NOT EXISTS (SELECT 1 FROM sys_user u WHERE u.active
			AND ${CANONICAL[kind]} = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p(handles.map((handle) => canonicalHandle(kind, handle)))}::jsonb))))`;

export type DirectoryMatches = {
	readonly members: readonly string[];
	readonly teams: readonly string[];
};
const EMPTY_DIRECTORY_MATCHES: DirectoryMatches = { members: [], teams: [] };

/** Resolves all matched active members and their ancestor team ids for one or more peer handles (for listening-scope matching). */
export const directoryMatchesForHandles = Effect.fn('Agents.directoryMatchesForHandles')(function* (
	db: TenantDb,
	workspace: Pick<EngineManifest['workspace'], 'memberships' | 'tz'>,
	kind: HandleKind | null,
	handles: readonly string[],
	now: string
) {
	if (kind === null || handles.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const canonicals = [
		...new Set(handles.map((h) => canonicalHandle(kind, h)).filter((h) => h !== ''))
	];
	if (canonicals.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const rows = yield* db.rows(
		Schema.Struct({
			id: Schema.String,
			key: Schema.String,
			teams: Schema.Array(Schema.String)
		}),
		sql(
			`SELECT u.id, ${CANONICAL[kind]} AS key, ${memberTeams(workspace, '$2')} AS teams
			 FROM sys_user u
			 WHERE u.active AND ${CANONICAL[kind]} IN (SELECT jsonb_array_elements_text($1::jsonb))`,
			JSON.stringify(canonicals),
			...(workspace.memberships === undefined ? [] : [now])
		)
	);
	// Ambiguous handles (2+ active members sharing one handle) match nobody, matching `membersByHandle`.
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
	const matched = rows.filter((row) => counts.get(row.key) === 1);
	if (matched.length === 0) return EMPTY_DIRECTORY_MATCHES;
	const graph = yield* teamGraph(db);
	const members = [...new Set(matched.map((row) => row.id))];
	const teams = [
		...new Set(matched.flatMap((row) => row.teams.flatMap((team) => ancestors(graph, team))))
	];
	return { members, teams };
});
