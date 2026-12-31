// The write side's row reads (`rows.ts`), each built whole from its inputs and described against the schema by
// `rows.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { database_value, literal, null_row_sql, q, type Catalog } from '@norbital-ai/store';
import { open_sql } from '../approvals/sql.ts';
import type { RowData } from '../contracts.ts';
import { storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import { with_ctes } from '../query/approved.ts';

/** The stored rows of `t` that `ids` name. */
export const storedSql = (cat: Catalog, t: string, ids: readonly string[]): Sql => ({
	// by its key, whatever the table holds: a join may hash the whole table
	text: `SELECT ${storedRowSql(cat, t, 't')} AS j FROM ${q(t)} t WHERE t.id = ANY(ARRAY(SELECT r.id FROM jsonb_populate_recordset(${null_row_sql(t, cat.models.get(t)?.fields.keys() ?? [])}, $1::jsonb) r))`,
	params: [JSON.stringify([...new Set(ids)].map((id) => ({ id })))]
});

const syncBaseCte = (cat: Catalog, model: string, source: string): string => {
	const held = `fus_approvals a CROSS JOIN LATERAL jsonb_array_elements(a.records) r
		WHERE ${open_sql('a.state')} AND r ->> 'collection' = ${literal(model)} AND jsonb_typeof(r -> 'o') = 'object'`;
	return `${q(source)} AS NOT MATERIALIZED (SELECT original.* FROM ${q(model)} original
		WHERE original.id::text NOT IN (SELECT r ->> 'id' FROM ${held})
		UNION ALL SELECT before.* FROM (SELECT r -> 'o' AS o FROM ${held}) image CROSS JOIN LATERAL jsonb_populate_record(
			${null_row_sql(model, cat.models.get(model)?.fields.keys() ?? [])}, image.o) before)`;
};
/** The compiled read `statement` with `source` in scope: `model`'s rows, those an open approval holds at their checkpoint. */
export const overHeldBasesSql = (
	cat: Catalog,
	statement: Sql,
	model: string,
	source: string
): Sql => with_ctes(statement, [syncBaseCte(cat, model, source)]);

/** The checkpoint images open approvals hold of the rows `ids` of `model`, stored in `table`. */
export const heldBasesSql = (
	cat: Catalog,
	model: string,
	table: string,
	ids: readonly string[]
): Sql => ({
	text: `SELECT ${storedRowSql(cat, model, 'bo')} AS j
		FROM fus_approvals a
		CROSS JOIN LATERAL jsonb_array_elements(a.records) r
		CROSS JOIN LATERAL jsonb_populate_record(${null_row_sql(table, cat.models.get(model)?.fields.keys() ?? [])}, r -> 'o') bo
		WHERE ${open_sql('a.state')}
			AND r ->> 'collection' = $1
			AND r ->> 'id' = ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb)))
			AND jsonb_typeof(r -> 'o') = 'object'`,
	params: [model, JSON.stringify([...new Set(ids)])]
});

const required = (m: EngineManifest, model: string, field: string): boolean => {
	const kind = m.models[model]?.fields[field],
		rel = m.relationships[`${model}.${field}`];
	return kind !== undefined ? kind.optional !== true : rel !== undefined && rel.optional !== true;
};
/** The stored rows of `t` that the upserts `values` name by their `on` fields. */
export const upsertedSql = (
	m: EngineManifest,
	cat: Catalog,
	t: string,
	on: readonly string[],
	values: readonly RowData[]
): Sql => ({
	// each input row looks its key up (`OFFSET 0` keeps it a lookup): a join may hash the whole table
	text: `SELECT DISTINCT x.j FROM jsonb_populate_recordset(${null_row_sql(t, cat.models.get(t)?.fields.keys() ?? [])}, $1::jsonb) r
			CROSS JOIN LATERAL (SELECT ${storedRowSql(cat, t, 't')} AS j FROM ${q(t)} t
			WHERE ${on.map((f) => `t.${q(f)} ${required(m, t, f) ? '=' : 'IS NOT DISTINCT FROM'} r.${q(f)}`).join(' AND ')} OFFSET 0) x`,
	params: [
		JSON.stringify(
			values.map((row) =>
				Object.fromEntries(
					on.map((field) => [
						field,
						database_value(row[field] ?? null, cat.models.get(t)?.fields.get(field))
					])
				)
			)
		)
	]
});
