// The statements of loading and capturing a seed pack (`pack.ts`), each built whole from its inputs and described against
// the schema by `pack.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { literal, null_row_sql, q, type Catalog } from '@norbital-ai/store';
import type { QueuedRun, RowData } from '../contracts.ts';
import type { Commit } from '../db/captured.ts';
import { storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueue } from '../runs/queue.ts';
import { queueTranslations } from '../runs/translation.ts';
import { Chain } from './sql.ts';

/** A row where any of `tables` holds one. */
export const occupiedSql = (tables: readonly string[]): Sql => ({
	text: tables.map((t) => `SELECT 1 FROM "${t}"`).join(' UNION ALL ') + ' LIMIT 1',
	params: []
});

/** Refuses the load (`BP001`) where any of `tables` holds a row. */
export const refuseOccupiedSql = (tables: readonly string[]): Sql => {
	const probeSql = tables.map((table) => `select 1 from ${q(table)}`).join(' union all ');
	const body = `begin if exists (${probeSql}) then raise exception using errcode = 'BP001', message = 'the seed database is no longer empty'; end if; end`;
	return { text: `do ${literal(body)}`, params: [] };
};

/** Identity rows of `table` that all carry `columns`. */
export const identitySql = (
	cat: Catalog,
	table: string,
	columns: readonly string[],
	rows: readonly RowData[]
): Sql => ({
	text: `insert into ${q(table)} (${columns.map(q).join(', ')}) select ${columns.map((column) => `r.${q(column)}`).join(', ')}
					from jsonb_populate_recordset(${null_row_sql(table, cat.models.get(table)?.fields.keys() ?? [])}, $1::jsonb) r on conflict (id) do nothing`,
	params: [JSON.stringify(rows)]
});

/** One seeded `sys_config` row. */
export const configSql = (key: string, value: string): Sql => ({
	text: 'insert into "sys_config" ("key", "value") values ($1, $2) on conflict ("key") do nothing',
	params: [key, value]
});

/** The runs a loaded pack queues: `runs`, and the translation of its marked texts. */
export const queuedCommit = (
	m: EngineManifest,
	runs: readonly QueuedRun[],
	now: string
): Commit => {
	const chain = new Chain();
	if (runs.length > 0) enqueue(chain, runs);
	queueTranslations(m, chain, now);
	return { chain, select: '' };
};

/** One page of `model`'s stored rows after `after`. */
export const capturePageSql = (
	cat: Catalog,
	model: string,
	after: string | null,
	limit: number
): Sql => ({
	text: `SELECT COALESCE(jsonb_agg(r.j ORDER BY r.k), '[]'::jsonb)::text FROM (
			SELECT ${storedRowSql(cat, model, 't')} AS j, t.id::text COLLATE "C" AS k FROM ${q(model)} t
			WHERE ($1::text IS NULL OR t.id::text COLLATE "C" > $1)${model === 'sys_user' ? ` AND t.kind <> 'anonymous'` : ''}
			ORDER BY k LIMIT ${limit}) r`,
	params: [after]
});

/** The stored files `ids` name. */
export const capturedFilesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'mime', f.mime, 'size', f.size, 'sha256', f.sha256)), '[]'::jsonb)::text
						FROM sys_file f WHERE f.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});

/** How many rows each of `models` holds. */
export const capturedCountsSql = (models: readonly string[]): Sql => ({
	text: `SELECT jsonb_object_agg(c, n)::text FROM (${models
		.map(
			(c) =>
				`SELECT ${literal(c)}::text AS c, count(*)::int AS n FROM ${q(c)}${c === 'sys_user' ? ` WHERE kind <> 'anonymous'` : ''}`
		)
		.join(' UNION ALL ')}) t`,
	params: []
});
