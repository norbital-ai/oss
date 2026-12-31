// Statement cases of `history.sql.ts`: each of committed history's statements, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { historySql, liveSql, pruneSql, versionsSql } from './history.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const ORDER = '0192e5b0-0000-7000-8000-000000000001';
const REQUEST = '0192e5b0-0000-7000-8000-000000000002';

export const cases = (_m: EngineManifest) => [
	{
		name: 'history, whole and at each kind of cut',
		statement: historySql('orders', [
			{ n: 0, id: ORDER },
			{ n: 1, id: ORDER, instant: NOW },
			{ n: 2, id: ORDER, revision: 3 },
			{ n: 3, id: ORDER, request: REQUEST }
		])
	},
	{ name: 'schema versions', statement: versionsSql('orders') },
	{ name: 'live rows', statement: liveSql('orders', [ORDER]) },
	{ name: 'a retention pass', statement: pruneSql(256, ['operation']) }
];
