// Statement cases of `read.sql.ts`: each of the remote read's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Effects, State } from './read.ts';
import {
	adoptedSql,
	advanceCommit,
	deliveriesSql,
	droppedCommit,
	failedCommit,
	mappedSql,
	messagesSql,
	readRunCommit,
	stateSql,
	statesSql,
	sweepSql
} from './read.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const INSTANCE = '0192e5b0-0000-7000-8000-000000000001';
const RECORD = '0192e5b0-0000-7000-8000-000000000002';
const DELIVERY = '0192e5b0-0000-7000-8000-000000000003';
const SYNC = 'orders.sync.erp';
const READING = { s: { name: SYNC }, inst: { id: INSTANCE } };
const INPUT = { instance: INSTANCE, partition: '' };
const STATE: State = {
	cursor: null,
	cycle: 0,
	phase: 'read',
	version: 0,
	health: null,
	digest: 'digest'
};
const NEXT: State = { ...STATE, cursor: { page: 2 }, version: 1, health: { state: 'ready' } };
const UNMOVED: Effects = { marks: [], gone: [], retag: [], consumed: [], changed: false };
const MOVED: Effects = {
	marks: [{ rid: 'r1', record: RECORD, version: '1' }],
	gone: ['r2'],
	retag: ['r3'],
	consumed: [DELIVERY],
	changed: true
};
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => {
	const mapped = mappedSql(m, 'orders', SYNC, INSTANCE, ['r1']);
	return [
		{
			name: 'a read that goes on in a run of its own',
			statement: committed(readRunCommit(SYNC, INPUT, { cause: 'continue', key: 'next' }, NOW))
		},
		{
			name: 'a read a provider asked for',
			statement: committed(readRunCommit(SYNC, INPUT, { cause: 'provider' }, NOW))
		},
		{
			name: 'a page that moved nothing',
			statement: committed(advanceCommit(READING, '', STATE, NEXT, NOW, UNMOVED, []))
		},
		{
			name: 'a page that moved the id map and consumed deliveries',
			statement: committed(advanceCommit(READING, '', STATE, NEXT, NOW, MOVED, []))
		},
		{
			name: 'a page planned on reads',
			statement: committed(
				advanceCommit(READING, '', STATE, NEXT, NOW, MOVED, [
					{ sql: mapped, digest: 'digest' },
					{ sql: mapped, digest: 'digest', snapshot: '1:1:' }
				])
			)
		},
		{ name: 'mapped remote ids', statement: mapped },
		{
			name: 'rows adopted by a key of one field',
			statement: adoptedSql('orders', ['title'], SYNC, INSTANCE, [{ rid: 'r1', v: ['A'] }])
		},
		{
			name: 'rows adopted by a key of two fields',
			statement: adoptedSql('orders', ['title', 'note'], SYNC, INSTANCE, [
				{ rid: 'r1', v: ['A', 'B'] }
			])
		},
		{
			name: 'what a closed snapshot no longer holds',
			statement: sweepSql(m, 'orders', SYNC, INSTANCE, '', 1)
		},
		{ name: 'deliveries', statement: deliveriesSql(SYNC, INSTANCE) },
		{ name: 'messages', statement: messagesSql(INSTANCE, ['m1']) },
		{ name: 'the states of some instances', statement: statesSql([INSTANCE]) },
		{ name: 'the state of one partition', statement: stateSql(SYNC, INSTANCE, '') },
		{
			name: 'dropped partitions',
			statement: committed(droppedCommit(SYNC, INSTANCE, ['old']))
		},
		{
			name: 'a failed read',
			statement: committed(
				failedCommit(SYNC, INSTANCE, '', { state: 'attention', message: 'No answer' }, 'digest', 0)
			)
		}
	];
};
