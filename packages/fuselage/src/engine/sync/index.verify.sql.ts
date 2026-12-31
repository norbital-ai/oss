// Statement cases of `index.sql.ts`: the connection operator's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { deadLettersSql, healthSql, replayCommit, retireCommit } from './index.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const WRITE = '0192e5b0-0000-7000-8000-000000000002';
const MEMBER = '0192e5b0-0000-7000-8000-000000000003';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'health', statement: healthSql(m, INSTANCE, NOW) },
	{ name: 'dead letters', statement: deadLettersSql(INSTANCE) },
	{ name: 'retire', statement: committed(retireCommit(INSTANCE, WRITE, MEMBER, NOW)) },
	{
		name: 'replay everything stopped',
		statement: committed(replayCommit(m, INSTANCE, undefined, NOW))
	},
	{ name: 'replay the writes named', statement: committed(replayCommit(m, INSTANCE, [WRITE], NOW)) }
];
