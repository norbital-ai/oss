// Statement cases of `restore.sql.ts`: each of a per-record restore's statements, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { overPastSql, probeSql } from './restore.sql.ts';

const ORDER = '0192e5b0-0000-7000-8000-000000000001';
const PAST = { title: 'A', status: 'draft' };

export const cases = (_m: EngineManifest) => [
	{ name: 'what still casts and differs', statement: probeSql('orders', 'uuid', PAST, ORDER) },
	{
		name: 'a read over the past row',
		statement: overPastSql(
			{ text: 'SELECT t.title FROM "past" t WHERE t.id = $1::uuid', params: [ORDER] },
			'past',
			'orders',
			'uuid',
			PAST,
			ORDER
		)
	},
	{
		name: 'a read with its own pieces over the past row',
		statement: overPastSql(
			{
				text: 'WITH own AS (SELECT t.title FROM "past" t WHERE t.id = $1::uuid) SELECT title FROM own',
				params: [ORDER]
			},
			'past',
			'orders',
			'uuid',
			PAST,
			ORDER
		)
	},
	{
		name: 'a read with its own recursive piece over the past row',
		statement: overPastSql(
			{
				text: 'WITH RECURSIVE own AS (SELECT t.title FROM "past" t WHERE t.id = $1::uuid UNION SELECT title FROM own) SELECT title FROM own',
				params: [ORDER]
			},
			'past',
			'orders',
			'uuid',
			PAST,
			ORDER
		)
	}
];
