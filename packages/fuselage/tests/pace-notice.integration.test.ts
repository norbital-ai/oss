// What administrators hear of a job the pace guard holds back: a notice of its own, not a failure's.
import { expect, layer } from '@effect/vitest';
import { Context, Effect, Layer, Result, Schema } from 'effect';
import type { WorkspaceFault } from '@norbital-ai/host-api';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { renderNoticeForLocale } from '../src/engine/notifications/i18n.ts';
import { saveAlertSettings, WorkspaceNotices } from '../src/engine/notifications/workspace.ts';
import { NoticeI18n, NoticeLink } from '../src/protocol/schema.ts';
import { DEFAULT_WORKSPACE_ALERTS } from '../src/protocol/shell-schemas.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		// 23:00 in Singapore as the tests start: an hour on is its next day
		workspace: { tz: 'Asia/Singapore', locale: 'en', apps: ['ops'] },
		models: {},
		relationships: {},
		exposures: {},
		integrations: {},
		policies: { staff: { audience: 'member', description: 'Staff', grants: {} } },
		apps: {
			ops: {
				title: 'Ops',
				description: 'Ops',
				icon: 'i',
				policies: ['staff'],
				pages: { home: { title: 'Home' } }
			}
		},
		automations: {
			classify: {
				description: 'Classifies the backlog',
				on: [{ cron: '0 3 1 1 *' }],
				policies: ['staff']
			}
		},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const faults: WorkspaceFault[] = [];

const workspace = Layer.effectContext(
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				guest: yield* program(
					`export default { automation: { classify: { body: function* () {} } } };`
				),
				now: '2026-11-28T15:00:00.000Z',
				host: {
					agent: {
						fault: async (fault) => {
							faults.push(fault);
							return null;
						}
					}
				}
			})
		);
		yield* Context.get(context, TestWorkspace).db.write({
			text: `INSERT INTO sys_user (id, email, name, kind, active, admin) VALUES
				('boss', 'boss@acme.com', 'Boss', 'staff', true, true), ('rep', 'rep@acme.com', 'Rep', 'staff', true, false)`,
			params: []
		});
		return context;
	})
);

const Told = Schema.Struct({
	member: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.NullOr(NoticeI18n)
});
const told = Effect.flatMap(TestWorkspace, (t) =>
	t.db.rows(Told, {
		text: `SELECT member, title, body, link, recipient->'i18n' AS i18n FROM sys_notification ORDER BY at`,
		params: []
	})
);

layer(workspace, { excludeTestServices: true })('the notice of a job held back', (it) => {
	it.effect(
		'administrators hear it under its own title, once in the workspace’s day, and the host hears of no failure',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					notices = yield* WorkspaceNotices;
				yield* notices.paced('classify', 'run-1');
				yield* notices.paced('classify', 'run-2');
				const [first, ...rest] = yield* told;
				expect(rest).toEqual([]);
				expect(first).toMatchObject({
					member: 'boss',
					title: 'Automation slowed: classify',
					body: 'Keeps starting itself; slowed to once every 60 s',
					link: { path: '/workspace/command-center/queue/runs/run-1', label: 'Open the run' }
				});
				expect(
					renderNoticeForLocale(
						manifest,
						'zh',
						{ title: first?.title ?? '', body: first?.body ?? null, label: first?.link?.label },
						first?.i18n
					)
				).toEqual({
					title: '自动化运行已放缓：classify',
					body: '不断自行启动，已限制为每 60 秒一次',
					label: '查看运行记录'
				});
				// midnight in Singapore: another day
				t.clock.advance('1h');
				yield* notices.paced('classify', 'run-3');
				expect((yield* told).map((row) => row.link)).toEqual([
					{ path: '/workspace/command-center/queue/runs/run-1', label: 'Open the run' },
					{ path: '/workspace/command-center/queue/runs/run-3', label: 'Open the run' }
				]);
				expect(faults).toEqual([]);
			})
	);

	it.effect('a workspace that turned its automation alerts off tells nobody', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				notices = yield* WorkspaceNotices;
			yield* saveAlertSettings(t.db, { ...DEFAULT_WORKSPACE_ALERTS, automation_failed: false });
			yield* notices.paced('sweep', 'run-4');
			expect((yield* told).filter((row) => row.title.endsWith('sweep'))).toEqual([]);
		})
	);
});
