// A per-record restore's statements (`restore.ts`), each built whole from its inputs and described against the schema by
// `restore.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import type { RowData } from '../contracts.ts';

/**
 * The stored values of `past` that still cast to their column (a jsonb column takes any value), and those that differ
 * from the live row `id` of `table`; `key` is the primary key's type.
 */
export const probeSql = (table: string, key: string, past: RowData, id: string): Sql => ({
	text: `WITH e AS (SELECT e.k, e.v FROM jsonb_each($1::jsonb) e(k, v)
	JOIN pg_attribute a ON a.attrelid = $2::regclass AND a.attname = e.k AND a.attnum > 0 AND NOT a.attisdropped
	WHERE a.atttypid = 'jsonb'::regtype OR jsonb_typeof(e.v) NOT IN ('string', 'number', 'boolean')
		OR pg_input_is_valid(e.v #>> '{}', format_type(a.atttypid, a.atttypmod))),
kept AS (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) AS j FROM e)
SELECT kept.j AS kept, (SELECT coalesce(jsonb_agg(d.key), '[]'::jsonb) FROM jsonb_each(to_jsonb(jsonb_populate_record(t, kept.j))) d
	WHERE to_jsonb(t) -> d.key IS DISTINCT FROM d.value) AS differs
FROM kept, ${q(table)} t WHERE t.id = $3::${key}`,
	params: [JSON.stringify(past), q(table), id]
});

/** The compiled read `s` with `source` in scope: the live row `id` of `table`, the past values `kept` laid on it. */
export const overPastSql = (
	s: Sql,
	source: string,
	table: string,
	key: string,
	kept: RowData,
	id: string
): Sql => {
	const params = [...s.params, JSON.stringify(kept), id];
	const cte = `${q(source)} AS (SELECT (jsonb_populate_record(t, $${params.length - 1}::jsonb)).* FROM ${q(table)} t WHERE t.id = $${params.length}::${key})`;
	const text = s.text.trimStart();
	return {
		text: `WITH ${cte}${text.startsWith('WITH ') ? `, ${text.slice(5)}` : ` ${text}`}`,
		params
	};
};
