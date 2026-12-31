// Statement cases of `pack.sql.ts`: each statement of loading and capturing a seed pack, described against the reference
// schema.
import { catalog_of } from '../access/pred.ts';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	capturedCountsSql,
	capturedFilesSql,
	capturePageSql,
	configSql,
	identitySql,
	occupiedSql,
	queuedCommit,
	refuseOccupiedSql
} from './pack.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const ROW = '0192e5b0-0000-7000-8000-000000000001';
const TABLES = ['sys_team', 'sys_user', 'sys_integration', 'sys_sync', 'sys_sync_row', 'orders'];
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => {
	const cat = catalog_of(m);
	return [
		{ name: 'whether a table holds a row', statement: occupiedSql(TABLES) },
		{ name: 'refuse a database with rows', statement: refuseOccupiedSql(TABLES) },
		{
			name: 'teams',
			statement: identitySql(
				cat,
				'sys_team',
				['id', 'name', 'parent', 'policies'],
				[{ id: ROW, name: 'Sales', parent: null, policies: [] }]
			)
		},
		{
			name: 'members',
			statement: identitySql(
				cat,
				'sys_user',
				[
					'id',
					'name',
					'email',
					'kind',
					'active',
					'admin',
					'team',
					'phone',
					'telegram',
					'slack',
					'discord',
					'time_zone'
				],
				[{ id: ROW, name: 'A' }]
			)
		},
		{
			name: 'integration instances',
			statement: identitySql(
				cat,
				'sys_integration',
				['id', 'integration', 'name', 'owner', 'active', 'configuration', 'notifies'],
				[{ id: ROW, integration: 'email', name: 'Mail' }]
			)
		},
		{ name: 'a setting', statement: configSql('theme', '{}') },
		{
			name: 'the runs a pack starts',
			statement: committed(
				queuedCommit(
					m,
					[{ automation: 'nightly', input: {}, due_at: NOW, cause: 'start', depth: 0 }],
					NOW
				)
			)
		},
		{ name: 'a page of a model', statement: capturePageSql(cat, 'orders', null, 500) },
		{ name: 'a page of members', statement: capturePageSql(cat, 'sys_user', ROW, 500) },
		{ name: 'the files a page names', statement: capturedFilesSql([ROW]) },
		{ name: 'row counts', statement: capturedCountsSql(['sys_team', 'sys_user', 'orders']) }
	];
};
