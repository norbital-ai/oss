// The memory upkeep pass's statements (`memory-upkeep.ts`), each built whole from its inputs and described against the
// schema by `memory-upkeep.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';

const { notes: PASS, related: RELATED } = LIMITS.memory.upkeep;

/** A note at the revision the pass read. */
type At = { readonly id: string; readonly revision: number };

/** Retires a note that is no longer relevant, at the revision read. */
export const obsoleteSql = (note: At): Sql =>
	sql(
		`UPDATE sys_memory SET status = 'obsolete', revision = revision + 1, reviewed = revision + 1
				WHERE id::text = $1 AND revision = $2 AND status = 'current' RETURNING id`,
		note.id,
		note.revision
	);

/** Retires a note `by` replaces, at the revision read; `merged` is the text `by` takes (null: it keeps its own). */
export const supersedeSql = (
	note: At & { readonly owner: string | null },
	by: At,
	merged: string | null
): Sql =>
	sql(
		// the replacement first: still current, of the same owner and, to take merged text, as it was read
		`WITH replacement AS (${
			merged === null
				? `SELECT id FROM sys_memory WHERE id::text = $3 AND status = 'current' AND owner IS NOT DISTINCT FROM $4`
				: `UPDATE sys_memory SET text = $6, revision = revision + 1, reviewed = revision + 1, updated_at = now(),
							saved_by = NULL, fus_embedding = NULL
							WHERE id::text = $3 AND revision = $5 AND status = 'current' AND owner IS NOT DISTINCT FROM $4 RETURNING id`
		})
				UPDATE sys_memory SET status = 'superseded', superseded_by = (SELECT id::text FROM replacement),
					revision = revision + 1, reviewed = revision + 1
				WHERE id::text = $1 AND revision = $2 AND status = 'current' AND owner IS NOT DISTINCT FROM $4
				AND EXISTS (SELECT 1 FROM replacement) RETURNING id`,
		note.id,
		note.revision,
		by.id,
		note.owner,
		...(merged === null ? [] : [by.revision, merged])
	);

/** The current notes changed since the pass last read them, oldest first: one more than a pass reviews. */
export const unreadSql = (): Sql =>
	sql(`SELECT m.id::text AS id, m.owner, m.title, m.text, m.revision, to_json(m.updated_at)#>>'{}' AS at
			FROM sys_memory m WHERE m.status = 'current' AND m.reviewed IS DISTINCT FROM m.revision
			ORDER BY m.updated_at, m.id LIMIT ${PASS + 1}`);

/** Each note's nearest current notes of its own owner: by meaning where both are embedded, else by its title's words. */
export const relatedSql = (ids: readonly string[]): Sql =>
	sql(
		`SELECT f.id::text AS near, n.id::text AS id, n.owner, n.title, n.text, n.revision, to_json(n.updated_at)#>>'{}' AS at
			FROM sys_memory f CROSS JOIN LATERAL (
				SELECT n.* FROM sys_memory n
				WHERE n.status = 'current' AND n.id <> f.id AND n.owner IS NOT DISTINCT FROM f.owner
				AND ((f.fus_embedding IS NOT NULL AND n.fus_embedding IS NOT NULL AND (n.fus_embedding <=> f.fus_embedding) < ${LIMITS.memory.near})
					OR n.fus_search @@ fus_search_query(f.title, false))
				ORDER BY CASE WHEN f.fus_embedding IS NOT NULL AND n.fus_embedding IS NOT NULL THEN n.fus_embedding <=> f.fus_embedding ELSE 1 END,
					ts_rank(n.fus_search, fus_search_query(f.title, false)) DESC, n.updated_at DESC, n.id
				LIMIT ${RELATED}) n
			WHERE f.id::text IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		JSON.stringify(ids)
	);

/** Every note read: its concepts, at the revision it was read. */
export const recordConceptsSql = (
	read: readonly (At & { readonly concepts: readonly string[] })[]
): Sql =>
	sql(
		`UPDATE sys_memory m SET concepts = CASE WHEN cardinality(r.concepts) > 0 THEN r.concepts ELSE m.concepts END,
							reviewed = m.revision
							FROM jsonb_to_recordset($1::jsonb) AS r(id text, revision int, concepts text[])
							WHERE m.id::text = r.id AND m.revision = r.revision RETURNING m.id`,
		JSON.stringify(read)
	);
