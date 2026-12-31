// The embedder's statements (`embed.ts`), each built whole from its inputs and described against the schema by
// `embed.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import type { Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueue } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import { COLUMN, EMBED } from './embed.ts';

const PAGE = 100;

/** The stored files of these ids. */
export const filesSql = (ids: readonly string[]): Sql => ({
	text: `SELECT id, name, mime, key, size, sha256 FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
	params: [JSON.stringify(ids)]
});

/** The run that goes on where this one stops. */
export const continueCommit = (at: string): Commit => {
	const c = new Chain();
	enqueue(c, [{ automation: EMBED, input: {}, due_at: at, cause: 'continue', depth: 0 }]);
	return { chain: c, select: '' };
};

/**
 * A page of `model`'s rows with no vector and something in one of the `sources`, after the id `after` ('' for the first).
 * Pages walk the primary key in its own order: an id cast to `key`, the key's type, never the key to text.
 */
export const unembeddedSql = (
	model: string,
	spec: EngineManifest['models'][string],
	sources: readonly string[],
	key: string,
	after: string
): Sql => {
	const fields = sources.filter((field) => spec.fields[field]?.kind !== 'file'),
		fileFields = sources.filter((field) => spec.fields[field]?.kind === 'file');
	const texts = sources.map((field) => `${q(field)}::text`);
	return {
		text: `SELECT id::text AS id, revision, jsonb_build_array(${fields.map((field) => `${q(field)}::text`).join(', ')}) AS texts, jsonb_build_array(${fileFields.map(q).join(', ')}) AS files FROM ${q(model)} WHERE ${q(COLUMN)} IS NULL${after === '' ? '' : ` AND id > $1::${key}`} AND ${texts.map((field) => `coalesce(${field}, '')`).join(' || ') || "''"} <> '' ORDER BY id LIMIT ${PAGE}`,
		params: after === '' ? [] : [after]
	};
};

/** A page's vectors, each stored only while its row is at the revision read and still has none. */
export const embeddedSql = (
	model: string,
	key: string,
	set: readonly { readonly id: string; readonly revision: number; readonly e: string }[]
): Sql => ({
	text: `UPDATE ${q(model)} t SET ${q(COLUMN)} = v.e::vector FROM jsonb_to_recordset($1::jsonb) AS v(id text, revision int, e text) WHERE t.id = v.id::${key} AND t.revision = v.revision AND t.${q(COLUMN)} IS NULL RETURNING t.id`,
	params: [JSON.stringify(set)]
});
