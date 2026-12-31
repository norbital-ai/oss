// Statement cases of `seed.sql.ts`: each of a seed restore's statements, described against the reference schema.
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import { rollups } from './commit.ts';
import {
	ackedSql,
	countersSql,
	derivePageSql,
	driftSql,
	insertSql,
	synchronousSql
} from './seed.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const ORDER = '0192e5b0-0000-7000-8000-000000000001';
const OTHER = '0192e5b0-0000-7000-8000-000000000002';

export const cases = (m: EngineManifest) => {
	const cat = catalog_of(m);
	const derived = rollups(m, cat, 'orders').map((rollup) => ({
		rollup,
		where: rollup.where === undefined ? undefined : { sql: '((c)."amount" >= $1)', values: [100] }
	}));
	return [
		{
			name: 'rows of one key shape',
			statement: insertSql(cat, 'orders', [{ id: ORDER, title: 'A', status: 'draft' }], NOW)
		},
		{
			name: 'rows of two key shapes',
			statement: insertSql(
				cat,
				'orders',
				[
					{ id: ORDER, title: 'A', status: 'draft' },
					{ id: OTHER, title: 'B' }
				],
				NOW
			)
		},
		{
			name: 'rows of a model without revisions',
			statement: insertSql(
				cat,
				'sys_sync_row',
				[{ id: ORDER, sync: 'orders.sync.erp', instance: OTHER, record: ORDER, cycle: 0 }],
				NOW
			)
		},
		{
			name: 'a page of roll-ups, one with a where',
			statement: derivePageSql(cat, 'orders', derived, null, 2000, NOW)
		},
		{
			name: 'a page of roll-ups without a where',
			statement: derivePageSql(
				cat,
				'orders',
				derived.filter(({ where }) => where === undefined),
				ORDER,
				2000,
				NOW
			)
		},
		{
			name: 'given roll-ups against the derived',
			statement: driftSql(cat, 'orders', 'total', [{ id: ORDER, value: '12.50' }])
		},
		{ name: 'acknowledged revisions', statement: ackedSql('orders', ['orders.sync.erp']) },
		{
			name: 'counters',
			statement: countersSql([{ model: 'orders', field: 'number', scope: 'PO-2026-', value: 42 }])
		},
		{ name: 'synchronous commit', statement: synchronousSql() }
	];
};
