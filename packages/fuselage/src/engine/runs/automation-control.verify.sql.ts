// Statement cases of `automation-control.sql.ts`, described against the reference schema for a manifest whose automations
// declare each shape of time trigger.
import { Effect } from 'effect';
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import { disableCommit, enableCommit } from './automation-control.sql.ts';
import { boot_timers } from './timers.ts';
import { timed } from './timers.verify.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (reference: EngineManifest) => {
	const m = timed(reference),
		every = Effect.runSync(boot_timers(m)),
		none = { time: [], dynamicCrons: [] };
	return [
		{ name: 'an automation turned off', statement: committed(disableCommit('nightly', NOW)) },
		{
			name: 'an automation without timers turned on',
			statement: committed(enableCommit(m, 'nightly', none, [], NOW))
		},
		{
			name: 'an automation of every trigger turned on',
			statement: committed(enableCommit(m, 'nightly', every, [[{ zone: 'Asia/Singapore' }]], NOW))
		}
	];
};
