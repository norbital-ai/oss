// An import's own statement (`import.ts`), built whole from its inputs and described against the schema by
// `import.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { database_value, null_row_sql, q, type Catalog } from '@norbital-ai/store';
import type { RowData } from '../contracts.ts';

/** The rows of `target` that the `key` values of `values` name; every column is text. */
export const keyedSql = (
	cat: Catalog,
	target: string,
	key: readonly string[],
	values: readonly RowData[]
): Sql => ({
	// each named key looked up (`OFFSET 0` keeps it a lookup): a join may hash the whole table
	text: `SELECT DISTINCT x.* FROM jsonb_populate_recordset(${null_row_sql(target, cat.models.get(target)?.fields.keys() ?? [])}, $1::jsonb) r
			CROSS JOIN LATERAL (SELECT t.id::text AS id, ${key.map((f) => `t.${q(f)}::text AS ${q(f)}`).join(', ')} FROM ${q(target)} t
			WHERE ${key.map((f) => `t.${q(f)} = r.${q(f)}`).join(' AND ')} OFFSET 0) x`,
	params: [
		JSON.stringify(
			values.map((v) => Object.fromEntries(key.map((f) => [f, database_value(v[f] ?? null)])))
		)
	]
});
