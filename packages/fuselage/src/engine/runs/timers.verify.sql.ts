// Statement cases of `timers.sql.ts`: each of the timers' statements, described against the reference schema for a
// manifest whose automations declare time triggers and a dynamic-zone cron.
import { Effect } from 'effect';
import type { Trigger } from '../../decl/runtime/automation.ts';
import type { Period } from '../../decl/values.ts';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { Chain } from '../write/sql.ts';
import {
	armTurnedOn,
	branchNextDueSql,
	cronZonesSql,
	dispatchCommit,
	dueGroupsSql,
	liveTimerRecordsSql,
	reconcileSql
} from './timers.sql.ts';
import { boot_timers, type CompiledTimers, type DueGroup } from './timers.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const RUN = '0192e5b0-0000-7000-8000-000000000001';
const NONE: CompiledTimers = { time: [], dynamicCrons: [], digest: '' };
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

const job = (trigger: Trigger): EngineManifest['automations'][string] => ({
	description: 'A timed job',
	policies: ['p'],
	on: [trigger]
});
const every = (period: Period) => job({ model: 'orders', at: 'created_at', every: period });
/** `m` with one automation per shape of trigger its models can hold. */
export const timed = (m: EngineManifest): EngineManifest => ({
	...m,
	automations: {
		once: job({ model: 'orders', at: 'created_at' }),
		narrowed: job({
			model: 'orders',
			at: 'created_at',
			offset: ['1h', '2h'],
			grain: '1h',
			where: { status: { eq: 'submitted' } }
		}),
		daily: every('1d'),
		weekly: every('1w'),
		monthly: every('1mo'),
		yearly: every('1y'),
		zoned: job({ cron: '0 9 * * *', zone: { model: 'orders', field: 'note' } })
	}
});

export const cases = (reference: EngineManifest) => {
	const m = timed(reference);
	const compiled = Effect.runSync(boot_timers(m));
	const groups: readonly DueGroup[] = [
		...compiled.time.map(({ automation, hash }) => ({
			kind: 'time' as const,
			automation,
			trigger: hash,
			zone: null
		})),
		...compiled.dynamicCrons.map(({ automation, hash }) => ({
			kind: 'cron' as const,
			automation,
			trigger: hash,
			zone: 'Asia/Singapore'
		}))
	];
	const dispatch = (candidates: readonly DueGroup[]) =>
		committed(dispatchCommit(m, compiled, candidates, Date.parse(NOW)));
	const turnedOn = (zones: readonly { readonly zone: string }[]) => {
		const c = new Chain();
		const armed = armTurnedOn(c, m, compiled, [zones], NOW);
		return c.sql(armed.map((name) => `(SELECT min(due_at) FROM ${name})`).join(', '));
	};
	const { drop, arms } = reconcileSql(m, compiled, [[{ zone: 'Asia/Singapore' }]], NOW);
	return [
		{ name: "a timed run's live records", statement: liveTimerRecordsSql(RUN, 1) },
		{ name: 'the groups due', statement: dueGroupsSql(NOW) },
		...groups.map((group) => ({
			name: `dispatch of '${group.automation}'`,
			statement: dispatch([group])
		})),
		{ name: 'dispatch of every group at once', statement: dispatch(groups) },
		{
			name: 'dispatch of a group no longer declared',
			statement: dispatch([{ kind: 'time', automation: 'gone', trigger: 'gone', zone: null }])
		},
		...compiled.dynamicCrons.map((cron) => ({
			name: `the zones of '${cron.automation}'`,
			statement: cronZonesSql(cron)
		})),
		{ name: 'reconcile retires', statement: drop },
		{ name: 'reconcile retires all', statement: reconcileSql(m, NONE, [], NOW).drop },
		...arms.map((statement, index) => ({
			name: `reconcile arms, statement ${index + 1}`,
			statement
		})),
		{
			name: 'every trigger armed as it is turned on',
			statement: turnedOn([{ zone: 'Asia/Singapore' }])
		},
		{ name: 'armed as it is turned on, no record naming a zone', statement: turnedOn([]) },
		{ name: "the branch's next deadline", statement: branchNextDueSql() }
	];
};
