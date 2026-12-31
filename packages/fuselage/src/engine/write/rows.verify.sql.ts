// Statement cases of `rows.sql.ts`: each of the write side's row reads, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { heldBasesSql, overHeldBasesSql, storedSql, upsertedSql } from './rows.sql.ts';

const ORDER = '0192e5b0-0000-7000-8000-000000000001';

export const cases = (m: EngineManifest) => {
	const cat = catalog_of(m);
	return [
		{ name: 'stored rows', statement: storedSql(cat, 'orders', [ORDER]) },
		{ name: 'held checkpoint images', statement: heldBasesSql(cat, 'orders', 'orders', [ORDER]) },
		{
			name: 'a read over the held checkpoints',
			statement: overHeldBasesSql(
				cat,
				{ text: 'SELECT t.title FROM "base" t WHERE t.id = $1::uuid', params: [ORDER] },
				'orders',
				'base'
			)
		},
		{
			name: 'a read with its own pieces over the held checkpoints',
			statement: overHeldBasesSql(
				cat,
				{
					text: 'WITH own AS (SELECT t.title FROM "base" t WHERE t.id = $1::uuid) SELECT title FROM own',
					params: [ORDER]
				},
				'orders',
				'base'
			)
		},
		{
			name: 'upserted rows by a required field',
			statement: upsertedSql(m, cat, 'orders', ['title'], [{ title: 'A' }])
		},
		{
			name: 'upserted rows by a required and an optional field',
			statement: upsertedSql(
				m,
				cat,
				'tags',
				['name', 'order'],
				[
					{ name: 'A', order: ORDER },
					{ name: 'B', order: null }
				]
			)
		}
	];
};
