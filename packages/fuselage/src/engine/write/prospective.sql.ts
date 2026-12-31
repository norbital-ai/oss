// A prospective read's statements (`prospective.ts`), each built whole from its inputs and described against the schema
// by `prospective.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { null_row_sql, q, type Catalog } from '@norbital-ai/store';
import type { RowData } from '../contracts.ts';

/** A model's stored rows as `source`: those of `ids`, which the act writes, give way to `rows`. */
export type Overlay = {
	readonly model: string;
	readonly source: string;
	readonly rows: readonly RowData[];
	readonly ids: readonly string[];
};
/** The compiled read `statement` with each overlay's source in scope. */
export const overlaidSql = (cat: Catalog, statement: Sql, overlays: readonly Overlay[]): Sql => {
	const params = [...statement.params];
	const ctes = overlays.map(({ model, source, rows, ids }) => {
		params.push(JSON.stringify(rows));
		const argument = `$${params.length}::jsonb`;
		params.push(JSON.stringify(ids));
		const identities = `$${params.length}::jsonb`;
		// inlined where the read names it, so its filters reach the stored table: materialized, it copies the table
		return `${q(source)} AS NOT MATERIALIZED (SELECT original.* FROM ${q(model)} original WHERE NOT (original.id::text IN (SELECT jsonb_array_elements_text(${identities}))) UNION ALL SELECT * FROM jsonb_populate_recordset(${null_row_sql(model, cat.models.get(model)?.fields.keys() ?? [])},${argument}))`;
	});
	const body = statement.text.startsWith('WITH ') ? statement.text.slice(5) : statement.text;
	const text = ctes.length
		? `WITH ${ctes.join(', ')}${statement.text.startsWith('WITH ') ? ', ' : ' '}${body}`
		: statement.text;
	return { text, params };
};

/** The compiled read `compiled` as the shared `cte`, its rows as one JSON array. */
export const namedReadSql = (cte: string, compiled: Sql): Sql => ({
	text: `WITH ${q(cte)} AS (${compiled.text}) SELECT 0 AS m, (SELECT coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb) FROM ${q(cte)} s) AS j`,
	params: compiled.params
});
