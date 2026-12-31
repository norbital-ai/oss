// Statement cases of `actor.sql.ts`: each of actor resolution's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { bindCommit, channelSql, heldSql, keySql, memberSql } from './actor.sql.ts';

const NOW = new Date('2026-09-25T10:00:00.000Z');
const USER = '0192e5b0-0000-7000-8000-000000000001';
const ID = '0192e5b0-0000-7000-8000-000000000002';
const PARTY = { model: 'orders', id: ID, matched: true };
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'a record bound', statement: committed(bindCommit(USER, PARTY, null, NOW, [])) },
	{ name: 'a record unbound', statement: committed(bindCommit(USER, null, PARTY, NOW, [])) },
	{
		name: 'a record bound, with a listener',
		statement: committed(
			bindCommit(USER, PARTY, null, NOW, [
				{ automation: 'welcome', model: 'sys_user', verbs: ['update'], refs: [] }
			])
		)
	},
	{ name: 'a member', statement: memberSql(m.workspace, USER, NOW.getTime()) },
	{ name: 'the records a member may decide', statement: heldSql(USER, [ID]) },
	{ name: 'an API key', statement: keySql(ID) },
	{ name: 'an envoy’s channel', statement: channelSql(ID, ID) }
];
