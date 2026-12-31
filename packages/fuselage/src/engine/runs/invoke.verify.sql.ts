// Statement cases of `invoke.sql.ts`: each statement an automation's body sends, described against the reference schema.
import { commitSql, type Commit } from '../db/captured.ts';
import type { EngineManifest } from '../manifest.ts';
import {
	checkpointCommit,
	fileFieldsSql,
	inferenceSql,
	inferredSql,
	noticesCommit,
	progressCommit,
	scheduledCommit,
	scheduleVersionSql,
	sendCommit,
	taskFilesSql,
	transcriptSql,
	zonedInstantSql
} from './invoke.sql.ts';
import type { TimerGuard } from './timers.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const RUN = '0192e5b0-0000-7000-8000-000000000001';
const TIMER: TimerGuard = { id: RUN, attempt: 1, records: [RUN] };
const MESSAGE = { id: 'm1', instance: 'i1', thread: 't1', message: { to: 't1', text: 'Hello' } };

const committed = ({ chain, select }: Commit) => commitSql(chain, select);

export const cases = (m: EngineManifest) => {
	const notices = (timer?: TimerGuard) => {
		const { chains, select } = noticesCommit(
			[
				[
					{
						id: 'n1',
						to: [{ policy: 'p' }],
						title: 'Late',
						body: null,
						link: null,
						once: 'n1',
						attachments: []
					}
				]
			],
			NOW,
			{ t1: ['p'] },
			m.workspace,
			timer
		);
		return chains.map((chain) => commitSql(chain, select(chain)));
	};
	return [
		{ name: 'the fields files are stored for', statement: fileFieldsSql([RUN]) },
		{ name: "a task's files", statement: taskFilesSql([RUN]) },
		{ name: 'an inference started', statement: inferenceSql('s1', 'nightly', RUN, 'default') },
		{
			name: "a message of an inference's transcript",
			statement: transcriptSql({
				id: 'm1',
				session: 's1',
				role: 'user',
				content: '"Hello"',
				text: 'Hello',
				preview: 'Hello',
				author: 'nightly'
			})
		},
		{ name: 'an inference ended', statement: inferredSql('s1') },
		{ name: 'progress', statement: committed(progressCommit([RUN], { ratio: 0.5, text: null })) },
		{ name: 'a scan checkpoint', statement: committed(checkpointCommit([RUN], { after: RUN })) },
		{ name: 'a zoned instant', statement: zonedInstantSql('2026-09-25', '09:00', 'UTC') },
		{ name: "a schedule's version", statement: scheduleVersionSql('k') },
		...notices().map((statement) => ({ name: 'notices', statement })),
		...notices(TIMER).map((statement) => ({ name: "a timed run's notices", statement })),
		{ name: 'a message sent', statement: committed(sendCommit(MESSAGE, NOW, undefined)) },
		{ name: "a timed run's message", statement: committed(sendCommit(MESSAGE, NOW, TIMER)) },
		{
			name: "a call's schedules",
			statement: committed(
				scheduledCommit(
					[
						{ kind: 'cancel', automation: 'nightly', key: 'old', version: '1:1' },
						{
							kind: 'schedule',
							automation: 'nightly',
							input: {},
							at: Date.parse(NOW),
							key: 'k',
							conflict: 'replace',
							grainSeconds: 0,
							depth: 1,
							actor: 'system:run',
							starter: null,
							trigger: { kind: 'system', cause: 'schedule', key: 'k', at: NOW },
							self: false
						}
					],
					Date.parse(NOW)
				)
			)
		}
	];
};
