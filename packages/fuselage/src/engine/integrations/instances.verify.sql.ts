// Statement cases of `instances.sql.ts`: each of the integration instances' statements, described against the reference
// schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { WriteTrigger } from '../runs/queue.ts';
import {
	adminSql,
	configureCommit,
	instancesSql,
	pauseCommit,
	restoredCommit,
	revisionSql,
	sendCommit,
	statusCommit
} from './instances.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = {
	id: '0192e5b0-0000-7000-8000-000000000002',
	instance: INSTANCE,
	thread: 't1',
	message: { to: 't1', text: 'Hello' }
};
const LISTENER: WriteTrigger = {
	automation: 'watch',
	model: 'sys_integration',
	verbs: ['update'],
	refs: ['owner']
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = () => [
	{ name: 'instances by id', statement: instancesSql({ ids: [INSTANCE] }) },
	{ name: 'instances of a definition', statement: instancesSql({ integration: 'mail' }) },
	{ name: 'admin', statement: adminSql(INSTANCE) },
	{
		name: 'configure',
		statement: committed(configureCommit(INSTANCE, { active: true, revision: 1 }))
	},
	{ name: 'revision', statement: revisionSql(INSTANCE) },
	{ name: 'pause', statement: committed(pauseCommit(INSTANCE)) },
	{ name: 'restored', statement: committed(restoredCommit(INSTANCE, true)) },
	{
		name: 'status',
		statement: committed(statusCommit(INSTANCE, { state: 'error', error: 'down' }, NOW, []))
	},
	{
		name: 'status, connected',
		statement: committed(statusCommit(INSTANCE, { state: 'connected' }, NOW, []))
	},
	{
		name: 'status, observed',
		statement: committed(
			statusCommit(INSTANCE, { observed: { 'orders.sync.mirror': NOW } }, NOW, [])
		)
	},
	{
		name: 'status, listened to',
		statement: committed(statusCommit(INSTANCE, { state: 'connected' }, NOW, [LISTENER]))
	},
	{
		name: 'status, listened to in batches',
		statement: committed(
			statusCommit(INSTANCE, { state: 'connected' }, NOW, [{ ...LISTENER, batch: 60_000 }])
		)
	},
	{ name: 'send', statement: committed(sendCommit(MESSAGE, NOW)) },
	{
		name: 'send, held for its sync write',
		statement: committed(sendCommit({ ...MESSAGE, syncWrite: 'k1' }, NOW))
	}
];
