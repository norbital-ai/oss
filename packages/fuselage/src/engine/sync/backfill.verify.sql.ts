// Statement cases of `backfill.sql.ts`: a page of a write sync's initialization, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { pageCommit } from './backfill.sql.ts';
import type { RemoteSync } from './index.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const RECORD = '0192e5b0-0000-7000-8000-000000000001';
const FIRST = {
	instance: '0192e5b0-0000-7000-8000-000000000002',
	generation: 'generation',
	after: null
};
const ERP: RemoteSync = {
	name: 'orders.sync.erp',
	model: 'orders',
	sync: 'erp',
	target: 'orders.erp',
	definition: 'erp',
	read: true,
	write: true,
	partitions: undefined,
	batch: 100,
	entry: { with: 'erp', read: true, write: true }
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'the first page', statement: committed(pageCommit(m, ERP, FIRST, NOW)) },
	{
		name: 'a later page',
		statement: committed(pageCommit(m, ERP, { ...FIRST, after: RECORD }, NOW))
	},
	{
		name: 'the first page of unbound rows alone',
		statement: committed(
			pageCommit(m, { ...ERP, entry: { ...ERP.entry, initialize: 'unbound' } }, FIRST, NOW)
		)
	}
];
