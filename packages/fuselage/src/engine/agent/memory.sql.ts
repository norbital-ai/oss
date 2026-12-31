// The memory's statements (`memory.ts`), each built whole from its inputs and described against the schema by
// `memory.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import {
	MEMORY_UPKEEP,
	type MemoryScope,
	type MemoryUpkeep
} from '../../protocol/shell-schemas.ts';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { MEMORY_UPKEEP_RUN, type MemoryLookup } from './memory.ts';

/** Where the upkeep pass's switch and last pass are kept. */
const UPKEEP_KEY = 'memory.upkeep';

const NOTE = `m.id::text AS id, CASE WHEN m.owner IS NULL THEN 'workspace' ELSE 'personal' END AS scope, m.title, m.text,
	coalesce(nullif(u.name, ''), u.email) AS saved_by, to_json(m.updated_at)#>>'{}' AS at,
	to_json(m.created_at)#>>'{}' AS created, m.revision, to_json(m.concepts) AS concepts, m.status,
	CASE WHEN m.superseded_by IS NOT NULL THEN (SELECT json_build_object('id', s.id::text, 'title', s.title)
		FROM sys_memory s WHERE s.id = m.superseded_by::uuid) END AS superseded_by
	FROM sys_memory m LEFT JOIN sys_user u ON u.id = m.saved_by`;
/** Current notes first, then the newest. */
const NEWEST = `m.status = 'current' DESC, m.updated_at DESC, m.id DESC`;

/** A member's own notes and the workspace's. */
export const knownNotesSql = (owner: string): Sql =>
	sql(`SELECT ${NOTE} WHERE (m.owner = $1 OR m.owner IS NULL) ORDER BY ${NEWEST}`, owner);

/** Each owner of notes, how many they have and how many are current: the workspace first. */
export const ownersSql = (): Sql =>
	sql(`SELECT m.owner AS id, coalesce(nullif(u.name, ''), u.email) AS name, count(*)::int AS notes,
			(count(*) FILTER (WHERE m.status = 'current'))::int AS current
			FROM sys_memory m LEFT JOIN sys_user u ON u.id = m.owner
			GROUP BY m.owner, u.name, u.email ORDER BY m.owner IS NOT NULL, 2, 1`);

/** Every note of one owner (none: the workspace's). */
export const ownerNotesSql = (owner: string | null): Sql =>
	owner === null
		? sql(`SELECT ${NOTE} WHERE m.owner IS NULL ORDER BY ${NEWEST}`)
		: sql(`SELECT ${NOTE} WHERE m.owner = $1 ORDER BY ${NEWEST}`, owner);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The notes a lookup by `owner` (`$1`) ranges over: theirs and the workspace's, within its dates. */
const scopeOf = (
	p: (value: Json) => string,
	lookup: Pick<MemoryLookup, 'created' | 'updated'>,
	tz: string
): string => {
	const at = (value: string, end: boolean) =>
		DAY.test(value)
			? `((${p(value)}::date${end ? ' + 1' : ''})::timestamp AT TIME ZONE ${p(tz)}::text)`
			: `${p(value)}::timestamptz`;
	const where = ['(m.owner = $1 OR m.owner IS NULL)'];
	for (const [column, range] of [
		['created_at', lookup.created],
		['updated_at', lookup.updated]
	] as const) {
		if (range?.from !== undefined) where.push(`m.${column} >= ${at(range.from, false)}`);
		if (range?.to !== undefined)
			where.push(`m.${column} ${DAY.test(range.to) ? '<' : '<='} ${at(range.to, true)}`);
	}
	return where.join(' AND ');
};

/** The notes of a lookup's dates, without a question. */
export const datedNotesSql = (
	owner: string,
	lookup: Pick<MemoryLookup, 'created' | 'updated'>,
	tz: string
): Sql => {
	const params: Json[] = [owner];
	const p = (value: Json) => `$${params.push(value)}`;
	const scoped = scopeOf(p, lookup, tz);
	return {
		text: `SELECT ${NOTE} WHERE ${scoped} ORDER BY ${NEWEST} LIMIT ${LIMITS.memory.hits}`,
		params
	};
};

/** The notes of a lookup's dates that answer `search`, by its words and by `vector`, its meaning (null: by words alone). */
export const foundNotesSql = (
	owner: string,
	lookup: Pick<MemoryLookup, 'created' | 'updated'>,
	tz: string,
	search: string,
	vector: readonly number[] | null
): Sql => {
	const params: Json[] = [owner];
	const p = (value: Json) => `$${params.push(value)}`;
	const scoped = scopeOf(p, lookup, tz);
	const words = p(search),
		any = `fus_search_query(${words}, false)`,
		every = `coalesce(m.fus_search @@ fus_search_query(${words}, true), false)`;
	const { candidates, near, hits } = LIMITS.memory;
	// every note in scope is measured: a filtered nearest-neighbour index walk could miss the scope's own notes
	return {
		text: `WITH by_words AS (SELECT m.id, rank() OVER (ORDER BY ${every} DESC, ts_rank(m.fus_search, ${any}) DESC, m.updated_at DESC, m.id DESC) AS r
				FROM sys_memory m WHERE ${scoped} AND m.fus_search @@ ${any} ORDER BY r LIMIT ${candidates}),
			measured AS MATERIALIZED (SELECT m.id, m.updated_at, m.fus_embedding <=> ${p(vector === null ? null : `[${vector.join(',')}]`)}::vector AS d
				FROM sys_memory m WHERE ${scoped} AND m.fus_embedding IS NOT NULL),
			by_meaning AS (SELECT id, rank() OVER (ORDER BY d, updated_at DESC, id DESC) AS r FROM measured
				WHERE d < ${near} ORDER BY r LIMIT ${candidates}),
			fused AS (SELECT coalesce(w.id, n.id) AS id, coalesce(1.0 / (60 + w.r), 0) + coalesce(1.0 / (60 + n.r), 0) AS score
				FROM by_words w FULL JOIN by_meaning n ON n.id = w.id),
			found AS (SELECT row_number() OVER (ORDER BY m.status = 'current' DESC, f.score DESC, m.updated_at DESC, m.id DESC) AS n, ${NOTE}
				JOIN fused f ON f.id = m.id ORDER BY n LIMIT ${hits})
			SELECT json_build_object(
				'notes', coalesce((SELECT json_agg(to_jsonb(found) - 'n' ORDER BY found.n) FROM found), '[]'::json),
				'titles', CASE WHEN EXISTS (SELECT 1 FROM found) THEN NULL ELSE coalesce((SELECT json_agg(m.title ORDER BY m.updated_at DESC, m.id DESC)
					FROM sys_memory m WHERE (m.owner = $1 OR m.owner IS NULL) AND m.status = 'current'), '[]'::json) END)`,
		params
	};
};

/** One note's owner and title. */
export const heldSql = (id: string): Sql =>
	sql(`SELECT owner, title FROM sys_memory WHERE id::text = $1`, id);

/** The current notes of `owner`'s kind (null: the workspace's) stay within their limit. */
export const withinLimitSql = (owner: string | null): Sql =>
	sql(
		`SELECT fus_assert(NOT EXISTS (SELECT 1 FROM sys_memory WHERE status = 'current' AND (owner = $1 OR owner IS NULL)
			GROUP BY owner HAVING count(*) > ${LIMITS.memory.notes}), 'memory_full', NULL)`,
		owner
	);

/**
 * Queues each platform run named, due when it names, where none of its own is queued yet; the upkeep pass only while it is
 * on. It answers when each it queued is due.
 */
export const queueRunsSql = (
	runs: readonly { readonly automation: string; readonly due_at: string }[]
): Sql =>
	sql(
		`INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
		SELECT uuidv7()::text, q.automation, '{}'::jsonb, q.due_at::timestamptz, 'schedule', 0
		FROM jsonb_to_recordset($1::jsonb) AS q(automation text, due_at text)
		WHERE NOT EXISTS (SELECT 1 FROM sys_run r WHERE r.automation = q.automation AND r.state = 'queued')
		AND (q.automation <> '${MEMORY_UPKEEP_RUN}' OR coalesce((SELECT (value::jsonb->>'on')::boolean FROM sys_config
			WHERE key = '${UPKEEP_KEY}'), ${MEMORY_UPKEEP.on}))
		RETURNING to_json(due_at)#>>'{}' AS due_at`,
		JSON.stringify(runs)
	);

/** Saves notes; with `replace`, one under an existing title replaces it. */
export const insertNotesSql = (
	owner: string,
	notes: readonly { readonly scope: MemoryScope; readonly title: string; readonly text: string }[],
	replace: boolean
): Sql =>
	sql(
		`INSERT INTO sys_memory (id, owner, title, text, saved_by)
		SELECT uuidv7(), CASE WHEN n.scope = 'personal' THEN $1 END, n.title, n.text, $1
		FROM jsonb_to_recordset($2::jsonb) AS n(scope text, title text, text text)
		${
			replace
				? `ON CONFLICT (owner, title) DO UPDATE SET text = excluded.text, saved_by = excluded.saved_by, updated_at = now(),
			revision = sys_memory.revision + 1, status = 'current', superseded_by = NULL, fus_embedding = NULL`
				: ''
		}
		RETURNING id`,
		owner,
		JSON.stringify(notes.map(({ scope, title, text }) => ({ scope, title, text })))
	);

/** Edits a note at the revision its page showed. */
export const editNoteSql = (
	id: string,
	revision: number,
	title: string,
	text: string,
	savedBy: string
): Sql =>
	sql(
		`UPDATE sys_memory SET title = $3, text = $4, saved_by = $5, updated_at = now(), revision = revision + 1,
			fus_embedding = CASE WHEN title = $3 AND text = $4 THEN fus_embedding END
			WHERE id::text = $1 AND revision = $2 RETURNING id`,
		id,
		revision,
		title,
		text,
		savedBy
	);

/** Brings a retired note back into use at the revision its page showed. */
export const restoreNoteSql = (id: string, revision: number): Sql =>
	sql(
		`UPDATE sys_memory SET status = 'current', superseded_by = NULL, revision = revision + 1, reviewed = revision + 1
			WHERE id::text = $1 AND revision = $2 AND status <> 'current' RETURNING id`,
		id,
		revision
	);

/** Removes notes, and the pointer of each note one of them replaced: that note stays retired, its replacement gone. */
export const removeNotesSql = (ids: readonly string[]): Sql =>
	sql(
		`WITH gone AS (DELETE FROM sys_memory WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING id),
		cleared AS (UPDATE sys_memory SET superseded_by = NULL
			WHERE superseded_by IN (SELECT id::text FROM gone) AND id NOT IN (SELECT id FROM gone))
		SELECT id FROM gone`,
		JSON.stringify(ids)
	);

/** The upkeep pass's switch and last pass. */
export const upkeepSql = (): Sql => sql(`SELECT value FROM sys_config WHERE key = '${UPKEEP_KEY}'`);

/** Turns the upkeep pass on or off. */
export const switchUpkeepSql = (on: boolean): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${UPKEEP_KEY}', $1)
					ON CONFLICT (key) DO UPDATE SET value = jsonb_set(sys_config.value::jsonb, '{on}', to_jsonb($2::boolean))::text`,
		JSON.stringify({ ...MEMORY_UPKEEP, on }),
		on
	);

/** The upkeep pass records what it did, beside the switch it leaves as it is. */
export const recordPassSql = (last: NonNullable<MemoryUpkeep['last']>): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${UPKEEP_KEY}', $1)
		ON CONFLICT (key) DO UPDATE SET value = jsonb_set(sys_config.value::jsonb, '{last}', $2::jsonb)::text`,
		JSON.stringify({ ...MEMORY_UPKEEP, last }),
		JSON.stringify(last)
	);
