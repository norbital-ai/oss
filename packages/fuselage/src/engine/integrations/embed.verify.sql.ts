// Statement cases of `embed.sql.ts`: each of the embedder's statements, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import { commitSql } from '../db/captured.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { continueCommit, embeddedSql, filesSql, unembeddedSql } from './embed.sql.ts';

const ID = '0192e5b0-0000-7000-8000-000000000001';

/** The statements over each model with a semantic index, the built-in layer's included. */
const semantic = (m: EngineManifest) =>
	Object.entries(m.models).flatMap(([model, spec]) => {
		const index = spec.search?.semantic;
		if (index === undefined) return [];
		const key = catalog_of(m).models.get(model)?.fields.get('id')?.pg ?? 'text';
		return [
			{
				name: `unembedded ${model}, first page`,
				statement: unembeddedSql(model, spec, index.fields, key, '')
			},
			{
				name: `unembedded ${model}, next page`,
				statement: unembeddedSql(model, spec, index.fields, key, ID)
			},
			{
				name: `embedded ${model}`,
				statement: embeddedSql(model, key, [{ id: ID, revision: 1, e: '[0]' }])
			}
		];
	});

export const cases = (m: EngineManifest) => {
	const { chain, select } = continueCommit('2026-09-25T10:00:00.000Z');
	return [
		{ name: 'files', statement: filesSql([ID]) },
		{ name: 'continue', statement: commitSql(chain, select) },
		...semantic(layered(m))
	];
};
