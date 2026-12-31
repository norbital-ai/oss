// Statement cases of `write.sql.ts`: each of the write sync's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Outbox } from './write.ts';
import {
	admissionSql,
	claimCommit,
	drainCommit,
	nextSql,
	otherEpochCommit,
	renewSql,
	restSql,
	settleCommit,
	statesSql,
	unchangedSql
} from './write.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const RECORD = '0192e5b0-0000-7000-8000-000000000002';
const DATABASES = JSON.stringify(['erp']);
const ROW: Outbox = {
	id: '0192e5b0-0000-7000-8000-000000000003',
	sync: 'orders.sync.erp',
	instance: INSTANCE,
	model: 'orders',
	record: RECORD,
	op: 'update',
	delivery_op: 'update',
	record_revision: 2,
	preserve_local: false,
	changed: ['title'],
	image: { title: 'A' },
	writer: null,
	key: 'orders.sync.erp:1',
	retry: null,
	batch: null,
	requests: null,
	attempts: 1,
	claimed_at: NOW,
	replica_id: '0192e5b0-0000-7000-8000-000000000004',
	remote_id: 'r1',
	remote_version: '1',
	acked_revision: 1
};
const WRITTEN: Outbox = { ...ROW, writer: '0192e5b0-0000-7000-8000-000000000005' };
const CONNECTION = { id: INSTANCE, integration: 'erp', owner: null, configuration: {} };
const LEADER = { id: ROW.id, size: 1 };
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => [
	{ name: 'the delivery run', statement: committed(drainCommit(NOW)) },
	{
		name: 'settle a batch nobody is told about',
		statement: committed(
			settleCommit(m, [{ row: ROW, status: 'acked', result: { $id: 'r1', $version: '2' } }], NOW)
		)
	},
	{
		name: 'settle a batch whose rows are read back',
		statement: committed(
			settleCommit(m, [{ row: ROW, status: 'acked', result: { $id: 'r1' } }], NOW)
		)
	},
	{
		name: 'settle a batch whose writers are told',
		statement: committed(
			settleCommit(
				m,
				[
					{ row: WRITTEN, status: 'acked', result: null },
					{ row: WRITTEN, status: 'queued', at: NOW, message: 'No answer' },
					{ row: WRITTEN, status: 'dead', message: 'Not allowed', refused: true }
				],
				NOW
			)
		)
	},
	{ name: 'a mapped record as its write left it', statement: unchangedSql([ROW]) },
	{
		name: 'an unmapped and a deleted record as their writes left them',
		statement: unchangedSql([
			{ ...ROW, replica_id: null },
			{ ...ROW, op: 'delete' }
		])
	},
	{ name: 'renew', statement: renewSql([ROW], NOW) },
	{ name: 'admit claims', statement: admissionSql([ROW], LEADER, NOW) },
	{
		name: 'admit claims on their connection',
		statement: admissionSql([ROW], LEADER, NOW, CONNECTION)
	},
	{
		name: 'admit claims and record what is sent',
		statement: admissionSql([ROW], LEADER, NOW, CONNECTION, { batch: 'batch', digest: 'digest' })
	},
	{
		name: 'the rest of a batch',
		statement: restSql(INSTANCE, ROW.sync, 'batch', [ROW.id])
	},
	{ name: "another epoch's changes", statement: committed(otherEpochCommit('epoch')) },
	{ name: 'claim', statement: committed(claimCommit(DATABASES, 1000, NOW)) },
	{ name: 'next', statement: nextSql(DATABASES) },
	{ name: 'the states of some records', statement: statesSql([ROW.sync], [RECORD]) }
];
