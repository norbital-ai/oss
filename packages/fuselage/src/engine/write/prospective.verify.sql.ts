// Statement cases of `prospective.sql.ts`: each of a prospective read's statements, described against the reference
// schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { namedReadSql, overlaidSql } from './prospective.sql.ts';

const ORDER = '0192e5b0-0000-7000-8000-000000000001';
const LINE = '0192e5b0-0000-7000-8000-000000000002';
const ORDERS = {
	model: 'orders',
	source: 'prepared_orders',
	rows: [{ id: ORDER, title: 'A' }],
	ids: [ORDER]
};
const LINES = {
	model: 'lines',
	source: 'prepared_lines',
	rows: [{ id: LINE, label: 'A', order: ORDER }],
	ids: [LINE]
};
const READ = {
	text: 'SELECT t.title FROM "prepared_orders" t WHERE t.id = $1::uuid',
	params: [ORDER]
};

export const cases = (m: EngineManifest) => {
	const cat = catalog_of(m);
	return [
		{ name: 'a read over one overlaid model', statement: overlaidSql(cat, READ, [ORDERS]) },
		{
			name: 'a read over two overlaid models',
			statement: overlaidSql(
				cat,
				{
					text: 'SELECT t.title FROM "prepared_orders" t JOIN "prepared_lines" l ON l."order" = t.id WHERE t.id = $1::uuid',
					params: [ORDER]
				},
				[ORDERS, LINES]
			)
		},
		{
			name: 'a shared read over one overlaid model',
			statement: overlaidSql(cat, namedReadSql('page', READ), [ORDERS])
		},
		{
			name: 'a read with its own recursive piece over one overlaid model',
			statement: overlaidSql(
				cat,
				{
					text: 'WITH RECURSIVE own AS (SELECT t.title FROM "prepared_orders" t WHERE t.id = $1::uuid UNION SELECT title FROM own) SELECT title FROM own',
					params: [ORDER]
				},
				[ORDERS]
			)
		},
		{
			name: 'a read over no overlaid model',
			statement: overlaidSql(
				cat,
				{ text: 'SELECT t.title FROM "orders" t WHERE t.id = $1::uuid', params: [ORDER] },
				[]
			)
		},
		{
			name: 'a shared read',
			statement: namedReadSql('page', {
				text: 'SELECT t.title FROM "orders" t WHERE t.id = $1::uuid',
				params: [ORDER]
			})
		}
	];
};
