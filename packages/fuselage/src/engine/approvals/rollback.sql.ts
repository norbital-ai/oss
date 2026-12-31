// A rollback's own reads (`rollback.ts`), each built whole from its inputs and described against the schema by
// `rollback.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import type { RowData } from '../contracts.ts';
import { sql } from '../db/sql.ts';

/**
 * Each past row's values that still cast to their column (a jsonb column takes any value), and the columns where it
 * differs from the live row: one statement over every record of `table`, joined on its key of type `key`.
 */
export const probeSql = (
	table: string,
	key: string,
	pasts: readonly { readonly id: string; readonly past: RowData }[]
): Sql =>
	sql(
		`WITH p AS MATERIALIZED (SELECT p.id, p.past FROM jsonb_to_recordset($1::jsonb) AS p(id text, past jsonb)),
e AS (SELECT p.id, e.k, e.v FROM p CROSS JOIN LATERAL jsonb_each(p.past) e(k, v)
	JOIN pg_attribute a ON a.attrelid = $2::regclass AND a.attname = e.k AND a.attnum > 0 AND NOT a.attisdropped
	WHERE a.atttypid = 'jsonb'::regtype OR jsonb_typeof(e.v) NOT IN ('string', 'number', 'boolean')
		OR pg_input_is_valid(e.v #>> '{}', format_type(a.atttypid, a.atttypmod))),
kept AS (SELECT p.id, coalesce(jsonb_object_agg(e.k, e.v) FILTER (WHERE e.k IS NOT NULL), '{}'::jsonb) AS j FROM p LEFT JOIN e ON e.id = p.id GROUP BY p.id)
SELECT kept.id, kept.j AS kept, (SELECT coalesce(jsonb_agg(d.key), '[]'::jsonb) FROM jsonb_each(to_jsonb(jsonb_populate_record(t, kept.j))) d
	WHERE to_jsonb(t) -> d.key IS DISTINCT FROM d.value) AS differs
FROM kept JOIN ${q(table)} t ON t.id = kept.id::${key}`,
		JSON.stringify(pasts),
		q(table)
	);

/** The newest revision history keeps of each record, 0 for one it keeps none of. */
export const lastRevisionsSql = (
	records: readonly { readonly c: string; readonly id: string }[]
): Sql =>
	sql(
		`SELECT x.c, x.id, coalesce((SELECT max(h.revision) FROM fus_history h WHERE h.collection = x.c AND h.record = x.id::uuid), 0)::int AS n
		FROM jsonb_to_recordset($1::jsonb) AS x(c text, id text)`,
		JSON.stringify(records)
	);
