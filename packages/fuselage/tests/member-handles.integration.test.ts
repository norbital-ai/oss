// A member's notices go out on the connections switched on for them, and on no other: to their Slack and Discord ids
// (`sys_user.slack`, `.discord`) by direct message (`@<id>`, which the driver opens), or to the account they linked
// there themself by sending its code. A switched-on connection that cannot reach them is said, never replaced. An
// envoy knows each of them as a sender.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Conversations, Outbound, Runs } from '../src/engine/services.ts';
import { membersByHandle } from '../src/engine/envoys/senders.ts';
import { issueLinkCode } from '../src/engine/notifications/preferences.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { with_accounts } from './support/accounts.ts';
import { manifest as base } from './write-fixture.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { desk: { policies: ['reporter'] } };

const manifest: EngineManifest = {
	...base,
	policies: { reporter: { audience: 'member', description: 'Gets the daily report', grants: {} } },
	automations: {
		announce: {
			description: 'Announces the daily report',
			policies: ['reporter'],
			on: [{ cron: '0 8 * * *' }],
			output: { kind: 'json' }
		}
	}
};
const guest = program(`export default { automation: { announce: { body: function* (_input, ctx) {
	return yield* ctx.notify({ title: 'Daily report', description: 'It is ready.', to: [{ team: 'desk' }] });
} } } };`);

it.live(
	'a notice goes out on the connections switched on for each member, to their id or linked account there',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(
					with_accounts(
						TestWorkspace.layer({ manifest, guest: yield* guest, now: '2026-11-13T08:00:00.000Z' }),
						[
							{ id: 'team_slack', integration: 'slack', status: { state: 'connected' }, notifies: true },
							{
								id: 'team_discord',
								integration: 'discord',
								status: { state: 'connected' },
								notifies: true
							}
						]
					)
				);
				const t = Context.get(context, TestWorkspace),
					runs = Context.get(context, Runs),
					outbound = Context.get(context, Outbound),
					conversations = Context.get(context, Conversations);
				yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
				const ann = t.member(['reporter'], { teams: ['desk'] }),
					bob = t.member(['reporter'], { teams: ['desk'] }),
					cat = t.member(['reporter'], { teams: ['desk'] });
				yield* t.as(ann);
				yield* t.as(bob);
				yield* t.as(cat);
				yield* t.db.write({
					text: `UPDATE sys_user SET slack = 'U07ABC123', discord = '123456789012345678', admin = true WHERE id = $1`,
					params: [ann.id]
				});
				// Ann on both; Bob on Slack, where he has no id yet; Cat switched nothing on
				yield* t.db.write({
					text: `INSERT INTO fus_notification_preferences (member, channel) VALUES ($1, 'team_slack'), ($1, 'team_discord'), ($2, 'team_slack')`,
					params: [ann.id, bob.id]
				});
				const announce = (at: string) =>
					Effect.gen(function* () {
						yield* runs.fire('announce', at).pipe(Effect.provide(context));
						yield* t.run_due();
						yield* outbound.deliver;
						return t.fakes.links.sent
							.splice(0)
							.map((sent) => [sent.instance, sent.message])
							.sort(([a], [b]) => String(a).localeCompare(String(b)));
					});
				// Bob's Slack cannot carry it: nothing goes to him elsewhere, and Ann, the administrator, is told, on her channels too
				const undelivered = expect.stringContaining('Notification not delivered: team_slack');
				expect(yield* announce('2026-11-13T08:00:00.000Z')).toEqual([
					[
						'team_discord',
						expect.objectContaining({
							to: '@123456789012345678',
							text: 'Daily report\nIt is ready.'
						})
					],
					['team_discord', expect.objectContaining({ to: '@123456789012345678', text: undelivered })],
					[
						'team_slack',
						expect.objectContaining({ to: '@U07ABC123', text: 'Daily report\nIt is ready.' })
					],
					['team_slack', expect.objectContaining({ to: '@U07ABC123', text: undelivered })]
				]);
				// everyone has the report in their inbox, whatever is switched on
				const inbox = t.db.rows(Schema.Struct({ member: Schema.String, title: Schema.String }), {
					text: 'SELECT member, title FROM sys_notification ORDER BY title, member',
					params: []
				});
				expect(yield* inbox).toEqual(
					[
						...[ann.id, bob.id, cat.id]
							.sort()
							.map((member) => ({ member, title: 'Daily report' })),
						{ member: ann.id, title: 'Notification not delivered: team_slack' }
					].sort((a, b) => a.title.localeCompare(b.title) || a.member.localeCompare(b.member))
				);
				// inbound: the platform's own sender id names the member
				expect(
					yield* membersByHandle(t.db, 'team_slack', 'slack', ['U07ABC123', 'U0NOBODY'])
				).toEqual(new Map([['U07ABC123', ann.id]]));
				expect(
					yield* membersByHandle(t.db, 'team_discord', 'discord', ['123456789012345678'])
				).toEqual(new Map([['123456789012345678', ann.id]]));

				// Bob links his own Slack account: the code he was shown, sent from it, and never a message of the thread
				const { code } = yield* issueLinkCode(manifest, t.db, true, bob.id, 'team_slack').pipe(
					Effect.provide(context)
				);
				const says = (id: string, text: string) =>
					conversations
						.receive('team_slack', {
							kind: 'messages',
							messages: [
								{
									id,
									thread: 'D0BOB',
									sent_at: t.clock.now(),
									from: { handle: 'U0BOB', name: 'Bob' },
									reply_to: null,
									text,
									attachments: []
								}
							]
						})
						.pipe(Effect.provide(context));
				// a stranger's guess links nobody and is a message like any other
				yield* says('m0', 'ABCDEFGHJKLM');
				yield* says('m1', code);
				yield* outbound.deliver;
				expect(t.fakes.links.sent.splice(0).map((sent) => sent.message)).toEqual([
					expect.objectContaining({
						to: '@U0BOB',
						text: 'Linked. Notifications switched on for this account now arrive here.'
					})
				]);
				expect(
					yield* t.db.rows(Schema.Struct({ text: Schema.String }), {
						text: "SELECT text FROM sys_message WHERE direction = 'inbound' ORDER BY seq",
						params: []
					})
				).toEqual([{ text: 'ABCDEFGHJKLM' }]);
				expect(yield* membersByHandle(t.db, 'team_slack', 'slack', ['U0BOB'])).toEqual(
					new Map([['U0BOB', bob.id]])
				);
				// a code works once
				yield* says('m2', code);
				expect(
					yield* t.db.rows(Schema.Struct({ text: Schema.String }), {
						text: "SELECT text FROM sys_message WHERE direction = 'inbound' ORDER BY seq",
						params: []
					})
				).toEqual([{ text: 'ABCDEFGHJKLM' }, { text: code }]);
				// the next notice reaches Bob where he linked
				expect(
					(yield* announce('2026-11-14T08:00:00.000Z')).filter(([instance]) => instance === 'team_slack')
				).toEqual(
					expect.arrayContaining([
						['team_slack', expect.objectContaining({ to: '@U07ABC123' })],
						['team_slack', expect.objectContaining({ to: '@U0BOB' })]
					])
				);
			})
		)
);

it.live(
	'a paused or unpaired connection queues nothing and is said, administrators told once a day; one in error keeps the notice',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(
					with_accounts(
						TestWorkspace.layer({ manifest, guest: yield* guest, now: '2026-11-13T08:00:00.000Z' }),
						[
							{
								id: 'team_slack',
								integration: 'slack',
								active: false,
								status: { state: 'connected' },
								notifies: true
							},
							{ id: 'team_discord', integration: 'discord', notifies: true },
							{
								id: 'team_telegram',
								integration: 'telegram',
								status: { state: 'error' },
								notifies: true
							}
						]
					)
				);
				const t = Context.get(context, TestWorkspace),
					runs = Context.get(context, Runs),
					outbound = Context.get(context, Outbound);
				yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
				const ann = t.member(['reporter'], { teams: ['desk'] }),
					dee = t.member(['reporter']);
				yield* t.as(ann);
				yield* t.as(dee);
				yield* t.db.write({
					text: `UPDATE sys_user SET name = 'Ann', slack = 'U07ABC123', discord = '123456789012345678', telegram = '5550001' WHERE id = $1`,
					params: [ann.id]
				});
				yield* t.db.write({
					text: 'UPDATE sys_user SET admin = true WHERE id = $1',
					params: [dee.id]
				});
				yield* t.db.write({
					text: `INSERT INTO fus_notification_preferences (member, channel) VALUES ($1, 'team_slack'), ($1, 'team_discord'), ($1, 'team_telegram')`,
					params: [ann.id]
				});
				const announce = Effect.gen(function* () {
					yield* runs.fire('announce', t.clock.now()).pipe(Effect.provide(context));
					yield* t.run_due();
				});
				yield* announce;
				t.clock.advance('1h');
				yield* announce;

				// only the connection in error holds the two notices
				expect(
					yield* t.db.rows(Schema.Struct({ integration: Schema.String, status: Schema.String }), {
						text: "SELECT integration, status FROM sys_message WHERE direction = 'outbound'",
						params: []
					})
				).toEqual([
					{ integration: 'team_telegram', status: 'queued' },
					{ integration: 'team_telegram', status: 'queued' }
				]);
				expect(t.fakes.links.sent).toEqual([]);
				const unpaired = "'Daily report' was not sent to Ann: this connection is not paired.",
					paused = "'Daily report' was not sent to Ann: this connection is paused.";
				// each notice is a line of each connection's own log
				const lines = [
					{ severity: 'error', attributes: { connection: 'team_discord', error: unpaired } },
					{ severity: 'error', attributes: { connection: 'team_slack', error: paused } }
				];
				expect(
					t.fakes.logs.filter(({ event }) => event === 'connection.notice_undelivered')
				).toMatchObject([...lines, ...lines]);
				// Dee, the administrator, hears of each connection once for the day
				expect(
					yield* t.db.rows(
						Schema.Struct({ title: Schema.String, body: Schema.NullOr(Schema.String) }),
						{
							text: 'SELECT title, body FROM sys_notification WHERE member = $1 ORDER BY title',
							params: [dee.id]
						}
					)
				).toEqual([
					{ title: 'Notification not delivered: team_discord', body: unpaired },
					{ title: 'Notification not delivered: team_slack', body: paused }
				]);

				// back from its error, the connection sends what it kept
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = 'team_telegram'`,
					params: []
				});
				yield* outbound.deliver;
				const kept = [
					'team_telegram',
					expect.objectContaining({ to: '5550001', text: 'Daily report\nIt is ready.' })
				];
				expect(t.fakes.links.sent.map((sent) => [sent.instance, sent.message])).toEqual([kept, kept]);
			})
		)
);
