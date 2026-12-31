// Statement cases of `store.sql.ts`: each of the run store's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	bootCheckSql,
	bootCommit,
	claimCommit,
	inheritedCommit,
	nextSql,
	scopeSql,
	stopCommit,
	viewSql
} from './store.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const RUN = '0192e5b0-0000-7000-8000-000000000001';
const CAPACITIES = { nightly: 2 };
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'boot check', statement: bootCheckSql(m, NOW) },
	{
		name: 'a copied environment stops what it inherited',
		statement: committed(inheritedCommit(NOW))
	},
	{ name: 'the environment served', statement: scopeSql('tenant/live') },
	{ name: 'boot', statement: committed(bootCommit(m, NOW)) },
	{ name: 'claim', statement: committed(claimCommit(m, CAPACITIES, Date.parse(NOW), false)) },
	{ name: 'next', statement: nextSql(CAPACITIES) },
	{ name: 'view', statement: viewSql(RUN) },
	{ name: 'stop', statement: committed(stopCommit(RUN, NOW)) }
];
