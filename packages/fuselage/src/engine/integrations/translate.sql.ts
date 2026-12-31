// The translator's statements (`translate.ts`), each built whole from its inputs and described against the schema by
// `translate.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { I18N_COLUMN, literal, q, untranslated } from '@norbital-ai/store';
import { catalog_of } from '../access/pred.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { storedRowSql } from '../db/stored.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueueDrain } from '../runs/queue.ts';
import { MARKS_KEY, TRANSLATE } from '../runs/translation.ts';
import { Chain } from '../write/sql.ts';

/** Rows one statement empties when a model's marks or the languages changed. */
const CLEAR_ROWS = 500;

/** Writes `set` into the kept translations of the rows `rest` names; answers how many rows. */
const keptCommit = (
	m: EngineManifest,
	c: Chain,
	model: string,
	set: string,
	rest: string
): Commit => {
	c.cte(
		'context',
		`SELECT set_config('store.write', '{"mode":"maintain"}', true), set_config('fuselage.write', statement_timestamp()::text, true)`
	);
	capturePiece(
		c,
		'kept',
		model,
		`UPDATE ${q(model)} t SET ${q(I18N_COLUMN)} = ${set} ${rest} AND EXISTS (SELECT 1 FROM context)`,
		{ image: (row) => storedRowSql(catalog_of(m), model, row) }
	);
	return { chain: c, select: '(SELECT count(*)::int FROM kept) AS rows' };
};

/** The marks and languages the kept translations were made for. */
export const marksSql = (): Sql => sql(`SELECT value FROM sys_config WHERE key = $1`, MARKS_KEY);

/** The marks and languages the kept translations are made for from now on. */
export const saveMarksSql = (marks: Readonly<Record<string, string>>): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		MARKS_KEY,
		JSON.stringify(marks)
	);

/** Some of `model`'s kept translations gone. */
export const clearCommit = (m: EngineManifest, model: string): Commit =>
	keptCommit(
		m,
		new Chain(),
		model,
		'NULL',
		`WHERE t.id IN (SELECT id FROM ${q(model)} WHERE ${q(I18N_COLUMN)} IS NOT NULL LIMIT ${CLEAR_ROWS})`
	);

/** The next `limit` rows with a text that waits, after `after` in key order: found by the partial index `untranslated` names. */
export const waitingSql = (
	m: EngineManifest,
	model: string,
	fields: readonly string[],
	after: string,
	limit: number
): Sql => {
	const key = catalog_of(m).models.get(model)?.fields.get('id')?.pg ?? 'text';
	const texts = fields.map((f) => `${literal(f)}, CASE WHEN ${untranslated([f])} THEN ${q(f)} END`);
	return {
		text: `SELECT id::text AS id, jsonb_strip_nulls(jsonb_build_object(${texts.join(', ')})) AS texts FROM ${q(model)}
				WHERE ${untranslated(fields)}${after === '' ? '' : ` AND id > $1::${key}`} ORDER BY id LIMIT ${limit}`,
		params: after === '' ? [] : [after]
	};
};

/** A call's translations, each kept beside the text it was made from, or not at all. */
export const storeCommit = (
	m: EngineManifest,
	model: string,
	fields: readonly string[],
	rows: readonly {
		readonly id: string;
		readonly texts: Readonly<Record<string, string>>;
		readonly entries: Readonly<Record<string, Readonly<Record<string, string>>>>;
	}[]
): Commit => {
	const c = new Chain();
	const values = c.p(rows);
	const same = (f: string) => `v.entries ? ${literal(f)} AND t.${q(f)} = v.texts ->> ${literal(f)}`;
	return keptCommit(
		m,
		c,
		model,
		[
			`coalesce(t.${q(I18N_COLUMN)}, '{}'::jsonb)`,
			...fields.map(
				(f) =>
					`CASE WHEN ${same(f)} THEN jsonb_build_object(${literal(f)}, v.entries -> ${literal(f)}) ELSE '{}'::jsonb END`
			)
		].join(' || '),
		`FROM jsonb_to_recordset(${values}::jsonb) AS v(id text, texts jsonb, entries jsonb)
			WHERE t.id = v.id::${catalog_of(m).models.get(model)?.fields.get('id')?.pg ?? 'text'} AND (${fields.map((f) => `(${same(f)})`).join(' OR ')})`
	);
};

/** The run that goes on where this one stops. */
export const continueCommit = (at: string): Commit => {
	const c = new Chain();
	enqueueDrain(c, TRANSLATE, c.p(at));
	return { chain: c, select: '' };
};
