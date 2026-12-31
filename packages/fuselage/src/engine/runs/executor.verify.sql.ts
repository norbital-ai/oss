// Statement cases of `executor.sql.ts`: each of the run executor's statements, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { ScheduleIntent } from '../services.ts';
import {
	continuedCommit,
	interruptedCommit,
	leaseSql,
	settleCommit,
	skippedCommit
} from './executor.sql.ts';
import type { Row } from './rows.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const AT = Date.parse(NOW);
const ADMITTED = 'EXISTS (SELECT 1 FROM done)';
const HEAD: Row = {
	id: '0192e5b0-0000-7000-8000-000000000001',
	automation: 'nightly',
	input: {},
	due_at: NOW,
	run_key: null,
	cause: 'schedule',
	depth: 0,
	attempts: 1,
	leases: 0,
	actor: null,
	starter: null,
	trigger: null
};
const TIMED: Row = {
	...HEAD,
	cause: 'time',
	trigger: {
		kind: 'system',
		cause: 'time',
		model: 'orders',
		field: 'created_at',
		records: ['0192e5b0-0000-7000-8000-000000000002'],
		offset: '0',
		at: NOW
	}
};
const cancelled = (version: string | null): ScheduleIntent => ({
	kind: 'cancel',
	automation: 'nightly',
	key: 'k',
	version
});
const scheduled = (
	key: string | undefined,
	conflict: 'replace' | 'earliest' | 'keep' = 'replace'
): ScheduleIntent => ({
	kind: 'schedule',
	automation: 'nightly',
	input: {},
	at: AT,
	key,
	conflict,
	grainSeconds: 0,
	depth: 1,
	actor: 'system:run',
	starter: null,
	trigger: { kind: 'system', cause: 'schedule', key: key ?? null, at: NOW },
	self: true
});

const committed = ({ chain, select }: Commit) => commitSql(chain, select);
const settled = (head: Row, schedules?: readonly ScheduleIntent[]) =>
	committed(
		settleCommit(
			[head],
			head,
			{ kind: 'ok', output: {} },
			{
				end: 'ok',
				attempts: 1,
				at: AT,
				due: null,
				error: null,
				result: { attempt: 1, at: NOW, state: 'succeeded', output: {} },
				schedules,
				dues: new Map()
			},
			ADMITTED
		)
	);
const failed = (end: 'transient' | 'failed') => {
	const error = { code: 'upstream', message: 'The service did not answer.' };
	return committed(
		settleCommit(
			[HEAD],
			HEAD,
			{ kind: 'refused', ...error },
			{
				end,
				attempts: 3,
				at: AT,
				due: end === 'transient' ? AT : null,
				error,
				result: {
					attempt: 1,
					at: NOW,
					state: end === 'transient' ? 'queued' : 'failed',
					error
				},
				schedules: undefined,
				dues: new Map()
			},
			ADMITTED
		)
	);
};

export const cases = () => [
	{
		name: 'runs a close cut',
		statement: committed(interruptedCommit([HEAD], 'The generation closed.', NOW))
	},
	{ name: 'a lease renewed', statement: leaseSql([HEAD], NOW) },
	{ name: 'a run that succeeded', statement: settled(HEAD) },
	{ name: 'a run tried again', statement: failed('transient') },
	{ name: 'a run that failed', statement: failed('failed') },
	{ name: 'a run that scheduled', statement: settled(HEAD, [scheduled(undefined)]) },
	{ name: 'a run that replaced a schedule', statement: settled(HEAD, [scheduled('k')]) },
	{ name: 'a run that kept a schedule', statement: settled(HEAD, [scheduled('k', 'keep')]) },
	{
		name: 'a run that brought a schedule forward',
		statement: settled(HEAD, [scheduled('k', 'earliest')])
	},
	{
		name: 'a run that kept, then brought a schedule forward',
		statement: settled(HEAD, [scheduled('k', 'keep'), scheduled('k', 'earliest')])
	},
	{ name: 'a run that cancelled a schedule', statement: settled(HEAD, [cancelled('1:1')]) },
	{ name: 'a run that cancelled nothing', statement: settled(HEAD, [cancelled(null)]) },
	{
		name: 'a run that cancelled and scheduled again',
		statement: settled(HEAD, [cancelled('1:1'), scheduled('k', 'earliest'), scheduled(undefined)])
	},
	{ name: 'a timed run that scheduled', statement: settled(TIMED, [scheduled('k')]) },
	{ name: 'a scan that goes on', statement: committed(continuedCommit([HEAD], NOW)) },
	{ name: 'a timed run with nothing due', statement: committed(skippedCommit([TIMED], NOW)) }
];
