// What the platform running a workspace tells its people: who hears a note and how often, how an alert reaches each of
// them, the failures a host and the administrators hear of, the AI budget, and the settings that choose among them.
import { randomUUID } from 'node:crypto';
import { expect, it, layer } from '@effect/vitest';
import { Context, Effect, FiberSet, Layer, Result, Schema } from 'effect';
import {
	type NoteLink,
	Port,
	type PortFailure,
	type WorkspaceFault,
	type WorkspaceNote
} from '@norbital-ai/host-api';
import { recordSpend, saveAgentSettings, SYSTEM_AGENTS } from '../src/engine/agent/settings.ts';
import { founder_bootstrap } from '../src/engine/identity/session.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { hears, WorkspaceNotices } from '../src/engine/notifications/workspace.ts';
import { Transport, WebRead, type TransportMessage } from '../src/engine/ports.ts';
import { Callables, HostIdentity, Runs } from '../src/engine/services.ts';
import { NoticeLink } from '../src/protocol/schema.ts';
import { bulletin_api } from '../src/shell/bulletin/api.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		// 23:00 in Singapore as the tests start: an hour on is its next day
		workspace: { tz: 'Asia/Singapore', locale: 'en', apps: ['ops'] },
		models: {
			contacts: {
				description: 'Contacts',
				record_label: 'record.name',
				fields: { name: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			contacts: {
				queries: { default: { contacts: { fields: 'all' } } },
				create: { columns: { contacts: ['name'] } },
				syncs: {
					crm: { with: 'crm', policies: ['staff'], read: true },
					leads: { with: 'crm', policies: ['staff'], read: true }
				}
			}
		},
		integrations: {
			crm: {
				description: 'CRM',
				driver: 'http',
				every: '1d',
				http: { base_url: 'https://crm.example' }
			}
		},
		policies: {
			staff: {
				audience: 'member',
				description: 'Staff',
				grants: { contacts: { queries: { default: {} }, create: {} } }
			}
		},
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
			nightly: { description: 'Nightly job', on: [{ cron: '0 3 1 1 *' }], policies: ['staff'] },
			pay: {
				description: 'Pays the month',
				input: { then: { kind: 'text', optional: true } },
				on: [{ cron: '0 4 1 1 *' }],
				policies: ['staff']
			}
		},
		messages: { 'errors.nothing_to_pay': 'Nothing to pay this month' },
		custom_fields: {},
		agent: { skills: {} }
	})
);
const guest = program(`export default {
	model: { contacts: { bodies: { syncs: {
		crm: { read: function* () { throw new Error('CRM refused the key'); } },
		leads: { read: function* () { throw new Error('CRM refused the key'); } }
	} } } },
	automation: {
		nightly: { body: function* () { throw new Error('Upstream 500'); } },
		pay: { body: function* (input, ctx) {
			if (input.then === 'break') throw new Error('No such account');
			if (input.then === 'write') yield* ctx.create.contacts([{}]);
			if (input.then === 'wait') yield* ctx.web.read('https://bank.example');
			return yield* ctx.refuse('errors.nothing_to_pay');
		} }
	}
};`);

const ORIGIN = 'https://acme.example';
const NIGHT = '2026-11-28T15:00:00.000Z';
const faults: WorkspaceFault[] = [];
let follow: () => Promise<NoteLink | null> = async () => null;
const sent: TransportMessage[] = [];
/** What happens as a run reads the web. */
let onRead: Effect.Effect<unknown, PortFailure> = Effect.void;
const addressees = () => sent.flatMap((m) => ('to' in m ? [`${m._tag}:${m.to}`] : [])).sort();

const workspace = Layer.effectContext(
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				guest: yield* guest,
				now: NIGHT,
				seed: { sys_integration: [{ id: 'crm', integration: 'crm', name: 'CRM', active: true }] },
				ports: Layer.merge(
					Layer.succeed(Transport, {
						sms: true,
						send: (message) =>
							Effect.sync(() => {
								sent.push(message);
								return { provider_id: `sent-${sent.length}` };
							})
					}),
					Layer.succeed(WebRead, {
						read: (url) =>
							Effect.suspend(() => onRead).pipe(Effect.as({ url, title: null, text: '' }))
					})
				),
				host: {
					public_url: ORIGIN,
					workspace: () => ({ name: 'Acme Workspace', handle: 'acme' }),
					agent: {
						fault: (fault) => {
							faults.push(fault);
							return follow();
						}
					}
				}
			})
		);
		const t = Context.get(context, TestWorkspace);
		yield* founder_bootstrap(Context.get(context, HostIdentity), 'boss@acme.com');
		yield* t.db.write({
			text: `INSERT INTO sys_user (id, email, phone, name, kind, active, admin) VALUES
				('quiet', 'quiet@acme.com', NULL, 'Quiet', 'staff', true, true),
				('texter', 'texter@acme.com', '+6591234567', 'Texter', 'staff', true, true),
				('rep', 'rep@acme.com', NULL, 'Rep', 'staff', true, false),
				('gone', 'gone@acme.com', NULL, 'Gone', 'staff', false, true),
				('client', 'client@other.com', NULL, 'Client', 'external', true, false)`,
			params: []
		});
		yield* t.db.write({
			text: `INSERT INTO fus_notification_preferences (member, channel)
				SELECT id, 'email' FROM sys_user WHERE email = 'boss@acme.com' UNION ALL SELECT 'texter', 'sms'`,
			params: []
		});
		return context;
	})
);

type Jar = Map<string, string>;
const cookieOf = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
const handled = (j: Jar, request: Request) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		request.headers.set('cookie', cookieOf(j));
		const res = yield* t.handle(request, { address: '203.0.113.10' });
		for (const c of res.headers.getSetCookie()) {
			const [pair = ''] = c.split(';');
			const eq = pair.indexOf('=');
			if (/Max-Age=0/.test(c)) j.delete(pair.slice(0, eq));
			else j.set(pair.slice(0, eq), pair.slice(eq + 1));
		}
		return res;
	});
const post = (j: Jar, path: string, body: unknown) =>
	handled(
		j,
		new Request(`${ORIGIN}${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	);
/** The shell's client as a member signed in by a code. */
const clients = (email: string) =>
	Effect.gen(function* () {
		const j: Jar = new Map();
		yield* post(j, '/__fuselage/session/code', { address: email });
		const verified = yield* post(j, '/__fuselage/session/verify', {
			address: email,
			code: '123456'
		});
		expect(verified.status).toBe(200);
		const services = yield* Effect.context<TestWorkspace>(),
			run = yield* FiberSet.makeRuntimePromise<never>();
		const fetch: typeof globalThis.fetch = (input, init) =>
			run(
				handled(
					j,
					new Request(input instanceof Request ? input : new URL(String(input), ORIGIN), init)
				).pipe(Effect.provideContext(services))
			);
		return {
			shell: shell_api(fetch, { base: ORIGIN }),
			bulletin: bulletin_api(ORIGIN, false, fetch)
		};
	});

const signedIn = (email: string) => clients(email).pipe(Effect.map((c) => c.shell));

const Told = Schema.Struct({
	email: Schema.String,
	source: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink)
});
const told = (title: string) =>
	Effect.flatMap(TestWorkspace, (t) =>
		t.db.rows(Told, {
			text: `SELECT u.email, n.source, n.body, n.link FROM sys_notification n JOIN sys_user u ON u.id = n.member
				WHERE n.title = $1 ORDER BY u.email`,
			params: [title]
		})
	);
const hearers = (title: string) => Effect.map(told(title), (rows) => rows.map((row) => row.email));
const ADMINS = ['boss@acme.com', 'quiet@acme.com', 'texter@acme.com'];
const note = (
	id: string,
	title: string,
	rest: Pick<WorkspaceNote, 'to' | 'category' | 'link'>
): WorkspaceNote => ({
	id,
	at: NIGHT,
	title,
	...rest
});

layer(workspace, { excludeTestServices: true })('a workspace’s notices', (it) => {
	it.effect('each note reaches the staff it names, once, spoken by the workspace', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				notices = yield* WorkspaceNotices;
			const link = { path: '/improvements/1', label: 'Review' };
			const notes = [
				note('down', 'Maintenance tonight', { to: 'everyone' }),
				note('fix', 'A fix is ready', { to: 'admins', link }),
				note('yours', 'Your change merged', { to: { member: 'rep' } })
			];
			yield* notices.tell(notes);
			yield* notices.tell(notes);
			expect(yield* hearers('Maintenance tonight')).toEqual([...ADMINS, 'rep@acme.com'].sort());
			expect(yield* hearers('A fix is ready')).toEqual(ADMINS);
			expect(yield* told('Your change merged')).toEqual([
				{ email: 'rep@acme.com', source: 'workspace', body: null, link: null }
			]);
			expect((yield* told('A fix is ready')).every((row) => row.source === 'workspace')).toBe(true);
			expect((yield* told('A fix is ready'))[0]?.link).toEqual(link);
			yield* t.run_due();
			// outside the app only where a hearer switched a channel on: the two notes each of them heard
			expect(addressees()).toEqual([
				'Mail:boss@acme.com',
				'Mail:boss@acme.com',
				'Sms:+6591234567',
				'Sms:+6591234567'
			]);
		})
	);

	it('an agent hears what the staff member it works for would, and nothing for anyone else', () => {
		const member = (admin: boolean, external = false) => ({
			admin,
			actor: {
				kind: 'member' as const,
				id: 'ann',
				email: null,
				phone: null,
				external,
				teams: [],
				team_path: [],
				admin,
				party: null
			}
		});
		const heard = (who: Parameters<typeof hears>[1]) =>
			(['everyone', 'admins', { member: 'ann' }, { member: 'ben' }] as const).map((to) =>
				hears({ to }, who)
			);
		expect(heard(member(true))).toEqual([true, true, true, false]);
		expect(heard(member(false))).toEqual([true, false, true, false]);
		const none = [false, false, false, false];
		expect(heard(member(false, true))).toEqual(none);
		expect(
			heard({ admin: false, actor: { kind: 'system', run: 'r', by: { platform: 'agent' } } })
		).toEqual(none);
		expect(
			heard({ admin: false, actor: { kind: 'visitor', app: 'careers', visitor: 'v' } })
		).toEqual(none);
	});

	it.effect(
		'a note also reaches each hearer on the channels switched on for them, and nobody else outside the app',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					notices = yield* WorkspaceNotices;
				sent.length = 0;
				yield* notices.tell([note('merge', 'A fix waits on you', { to: 'admins' })]);
				yield* t.run_due();
				expect(yield* hearers('A fix waits on you')).toEqual(ADMINS);
				expect(addressees()).toEqual(['Mail:boss@acme.com', 'Sms:+6591234567']);
			})
	);

	it.effect(
		'a failed automation is told to the host each time, and to administrators once in the workspace’s day',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					runs = yield* Runs;
				const title = 'Automation failed: nightly',
					link = { path: '/workspace/bulletin/7', label: 'See the fix' };
				faults.length = 0;
				follow = async () => link;
				yield* runs.fire('nightly', '2026-11-28T15:00:00.000Z');
				expect(faults).toEqual([
					{ kind: 'automation', name: 'nightly', run: expect.any(String), error: 'Upstream 500' }
				]);
				expect(yield* told(title)).toEqual(
					ADMINS.map((email) => ({ email, source: 'workspace', body: 'Upstream 500', link }))
				);
				t.clock.advance('30min');
				yield* runs.fire('nightly', '2026-11-28T15:30:00.000Z');
				expect(faults).toHaveLength(2);
				expect(yield* hearers(title)).toEqual(ADMINS);
				// midnight in Singapore: another day, and a host that cannot be told leaves the engine's own link
				follow = () => Promise.reject(new Error('the board is down'));
				t.clock.advance('30min');
				yield* runs.fire('nightly', '2026-11-28T16:00:00.000Z');
				expect(faults).toHaveLength(3);
				const links = (yield* told(title)).map((row) => row.link);
				expect(links).toHaveLength(6);
				expect(links).toContainEqual({
					path: `/workspace/command-center/queue/runs/${faults[2]?.run}`,
					label: 'Open the run'
				});
			})
	);

	it.effect('every sync of an integration that fails is one failed integration', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				runs = yield* Runs;
			faults.length = 0;
			follow = async () => null;
			yield* runs.fire('sync.read.crm', '2026-11-28T16:00:00.000Z');
			// their retries: a run fails once they are spent
			for (let n = 0; n < 3; n++) {
				t.clock.advance('1min');
				yield* t.run_due();
			}
			expect(faults).toEqual([
				{ kind: 'integration', name: 'crm', run: expect.any(String), error: 'CRM refused the key' }
			]);
			expect((yield* told('Integration failed: crm')).map((row) => row.link)).toEqual(
				ADMINS.map(() => ({
					path: '/workspace/connection/integrations',
					label: 'Open integrations'
				}))
			);
		})
	);

	it.effect(
		'a refusal whoever started the run reads is its answer; one nobody read, or any other end, is a failure',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					runs = yield* Runs,
					calls = yield* Callables;
				const authority = yield* t.sign_in('quiet@acme.com');
				const title = 'Automation failed: pay';
				const started = Effect.fnUntraced(function* (
					then: string,
					agent?: { conversation: string }
				) {
					const id = randomUUID(),
						now = t.clock.now();
					yield* calls.start({
						automation: 'pay',
						runs: [{ id, input: { then } }],
						authority,
						...(agent === undefined ? {} : { agent }),
						bindings: { now, today: now.slice(0, 10), tz: 'Asia/Singapore' }
					});
					return id;
				});
				const ended = (id: string) =>
					t.db.rows(
						Schema.Struct({ state: Schema.String, message: Schema.NullOr(Schema.String) }),
						{
							text: `SELECT state, error->>'message' AS message FROM sys_run WHERE id = $1`,
							params: [id]
						}
					);
				const told_of = () =>
					faults.filter((fault) => fault.name === 'pay').map((fault) => fault.error);
				const refused = [{ state: 'failed', message: 'Nothing to pay this month' }];
				faults.length = 0;

				// a person, and the agent of one
				const own = yield* started('refuse'),
					agents = yield* started('refuse', { conversation: 'c1' });
				yield* Effect.flip(t.run_due());
				expect(yield* ended(own)).toEqual(refused);
				expect(yield* ended(agents)).toEqual(refused);
				// a run a person stopped ended as they chose
				const stopped = yield* started('wait');
				onRead = runs.stop(authority, stopped).pipe(Effect.mapError(Port.failure('web')));
				yield* t.run_due();
				expect(yield* ended(stopped)).toEqual([
					{ state: 'stopped', message: 'The run was stopped.' }
				]);
				expect(told_of()).toEqual([]);
				expect(yield* hearers(title)).toEqual([]);

				yield* runs.fire('pay', t.clock.now());
				expect(told_of()).toEqual(['Nothing to pay this month']);
				expect(yield* hearers(title)).toEqual(ADMINS);

				t.clock.advance('1d');
				yield* started('break');
				yield* Effect.flip(t.run_due());
				expect(told_of()).toEqual(['Nothing to pay this month', 'No such account']);
				expect(yield* told(title)).toHaveLength(6);
				// a write the platform refused is the automation's own mistake
				const wrote = yield* started('write');
				yield* Effect.flip(t.run_due());
				const [refusal] = yield* ended(wrote);
				expect(told_of()).toEqual([
					'Nothing to pay this month',
					'No such account',
					refusal?.message
				]);
			})
	);

	it.effect('administrators alone choose what they hear; a stored older setting still reads', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				notices = yield* WorkspaceNotices,
				admin = yield* signedIn('boss@acme.com'),
				staff = yield* signedIn('rep@acme.com');
			const settings = {
				automation_failed: true,
				integration_failed: true,
				ai_spend_threshold_pct: 80,
				storage_nearly_full: true,
				maintenance: true,
				deployments: true,
				bulletin_admin: true
			};
			expect((yield* admin.alerts()).settings).toEqual(settings);
			expect((yield* Effect.flip(staff.alerts())).status).toBe(403);
			expect((yield* Effect.flip(staff.save_alerts(settings))).status).toBe(403);
			yield* t.db.write({
				text: `INSERT INTO sys_config (key, value) VALUES ('alerts', $1)`,
				params: [
					JSON.stringify({
						enabled: false,
						emails: ['ops@acme.com'],
						notify_admins: true,
						cooldown_minutes: 60,
						automation_failed: true,
						integration_failed: false,
						ai_spend_threshold_pct: null
					})
				]
			});
			expect((yield* admin.alerts()).settings).toEqual({
				automation_failed: true,
				integration_failed: false,
				ai_spend_threshold_pct: null,
				storage_nearly_full: true,
				maintenance: true,
				deployments: true,
				bulletin_admin: true
			});
			// the host hears of it all the same
			faults.length = 0;
			yield* notices.failed({
				kind: 'integration',
				name: 'WhatsApp',
				run: null,
				error: 'Logged out'
			});
			expect(faults).toHaveLength(1);
			expect(yield* hearers('Integration failed: WhatsApp')).toEqual([]);
			expect(yield* admin.save_alerts(settings)).toEqual(settings);
			yield* notices.failed({
				kind: 'integration',
				name: 'WhatsApp',
				run: null,
				error: 'Logged out'
			});
			expect(yield* hearers('Integration failed: WhatsApp')).toEqual(ADMINS);
		})
	);

	it.effect('AI spend past the threshold, then at the limit, is told once each', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				notices = yield* WorkspaceNotices;
			yield* saveAgentSettings(t.db, {
				monthly: 10,
				translation: null,
				member: null,
				policies: {},
				models: [],
				system1: null,
				system2: null,
				system: SYSTEM_AGENTS
			});
			const passed = 'AI spend passed 80% of the monthly limit',
				reached = 'The monthly AI limit is reached';
			yield* recordSpend(t.db, 5);
			yield* notices.spending;
			expect(yield* hearers(passed)).toEqual([]);
			yield* recordSpend(t.db, 3.5);
			yield* notices.spending;
			yield* notices.spending;
			expect(yield* hearers(passed)).toEqual(ADMINS);
			expect(yield* hearers(reached)).toEqual([]);
			yield* recordSpend(t.db, 2);
			yield* notices.spending;
			yield* notices.spending;
			expect(yield* hearers(reached)).toEqual(ADMINS);
			expect(yield* hearers(passed)).toEqual(ADMINS);
		})
	);

	it.effect(
		'a member switches their own channels, an administrator anyone’s, and nothing leaves the app until one is on',
		() =>
			Effect.gen(function* () {
				const admin = yield* signedIn('boss@acme.com'),
					staff = yield* signedIn('rep@acme.com');
				const channels = (email: boolean) => ({
					channels: [
						{
							channel: 'email',
							kind: 'email',
							on: email,
							address: 'rep@acme.com',
							linkable: false,
							offered: true
						},
						{
							channel: 'sms',
							kind: 'sms',
							on: false,
							address: null,
							linkable: false,
							offered: true
						}
					]
				});
				expect((yield* staff.boot()).notifications).toEqual(channels(false));
				const t = yield* TestWorkspace,
					notices = yield* WorkspaceNotices;
				yield* t.run_due();
				// in the app only: the bell has it, nothing is sent
				sent.length = 0;
				yield* notices.tell([note('bul-1', 'Boss commented on #1', { to: { member: 'rep' } })]);
				yield* t.run_due();
				expect(yield* hearers('Boss commented on #1')).toEqual(['rep@acme.com']);
				expect(addressees()).toEqual([]);

				// they switch email on: every notice to them goes there too
				expect(
					yield* staff.workspace_settings.notifications({ channel: 'email', on: true })
				).toEqual(channels(true));
				expect((yield* staff.boot()).notifications).toEqual(channels(true));
				yield* notices.tell([note('bul-2', 'Boss mentioned you on #1', { to: { member: 'rep' } })]);
				yield* t.run_due();
				expect(addressees()).toEqual(['Mail:rep@acme.com']);
				// a channel they have no address on cannot be switched on
				expect(
					yield* Effect.flip(staff.workspace_settings.notifications({ channel: 'sms', on: true }))
				).toMatchObject({
					message: 'Add a mobile number to the account before using SMS notifications.'
				});

				// an administrator reads and switches any member's channels; a member only their own
				expect(yield* admin.notification_channels('rep')).toEqual(channels(true));
				expect(
					yield* admin.workspace_settings.notifications({ member: 'rep', channel: 'email', on: false })
				).toEqual(channels(false));
				expect(yield* Effect.flip(staff.notification_channels('quiet'))).toMatchObject({
					message: "Only an administrator changes another member's notification channels."
				});
				expect(
					yield* Effect.flip(
						staff.workspace_settings.notifications({ member: 'quiet', channel: 'email', on: false })
					)
				).toMatchObject({
					message: "Only an administrator changes another member's notification channels."
				});
				sent.length = 0;
				yield* notices.tell([note('bul-3', 'Boss updated #1', { to: { member: 'rep' } })]);
				yield* t.run_due();
				expect(yield* hearers('Boss updated #1')).toEqual(['rep@acme.com']);
				expect(addressees()).toEqual([]);

				// Configurable system notification categories in Settings
				yield* admin.save_alerts({
					automation_failed: true,
					integration_failed: true,
					ai_spend_threshold_pct: 80,
					storage_nearly_full: true,
					maintenance: false,
					deployments: false,
					bulletin_admin: true
				});
				yield* notices.tell([
					note('dep-off', 'Merged change', { to: 'admins', category: 'deployments' }),
					note('maint-off', 'Scheduled downtime', { to: 'everyone', category: 'maintenance' }),
					note('store-on', 'Storage warning', { to: 'admins', category: 'storage' })
				]);
				expect(yield* hearers('Merged change')).toEqual([]);
				expect(yield* hearers('Scheduled downtime')).toEqual([]);
				expect(yield* hearers('Storage warning')).toEqual(ADMINS);
			})
	);
	it.effect(
		'a host without Studio supports private tickets, unified comments with @mentions/links, subscriptions and manual resolution',
		() =>
			Effect.gen(function* () {
				const rep = yield* clients('rep@acme.com');
				const boss = yield* clients('boss@acme.com');
				yield* rep.shell.feedback('Check totals', [], '/app/ops/home');
				const [ticket] = (yield* rep.bulletin.tickets()).tickets;
				if (!ticket) throw new Error('Missing feedback');
				expect(ticket.text).toBe('Check totals');
				expect((yield* boss.bulletin.tickets()).tickets).toEqual([]);
				expect(yield* Effect.isFailure(boss.bulletin.ticket(ticket.id))).toBe(true);
				expect(yield* Effect.isFailure(rep.bulletin.improvements())).toBe(true);
				expect(yield* Effect.isFailure(rep.bulletin.assignImprovement(ticket.id))).toBe(true);
				yield* boss.bulletin.commentImprovement(ticket.id, 'Which report?');
				const detail = yield* rep.bulletin.ticket(ticket.id);
				expect(detail.messages.map((msg) => msg.text)).toEqual(['Which report?']);
				expect(detail.ticket.status).toBe('answered');
				expect(detail.subscribed).toBe(true);
				const muted = yield* rep.bulletin.subscribeTicket(ticket.id, false);
				expect(muted.subscribed).toBe(false);
				yield* rep.bulletin.commentTicket(ticket.id, 'Monthly report');
				const done = yield* boss.bulletin.doneImprovement(ticket.id);
				expect(done?.thread).toMatchObject({ status: 'done', conversation: null });
				expect((yield* rep.shell.feedback_sent())[0]?.status).toBe('done');
				expect(yield* Effect.isFailure(rep.bulletin.commentTicket(ticket.id, 'Too late'))).toBe(
					true
				);
				const request = yield* rep.bulletin.createTicket({ text: 'New request' });
				expect((yield* boss.bulletin.improvement(request.id)).thread.status).toBe('open');
				const t = yield* TestWorkspace;
				yield* saveAgentSettings(t.db, {
					monthly: null,
					member: null,
					translation: null,
					policies: {},
					models: [],
					system1: null,
					system2: null,
					system: { ...SYSTEM_AGENTS, monthly: 0 }
				});
				expect(yield* Effect.isFailure(boss.bulletin.assignImprovement(request.id))).toBe(true);
				const refused = yield* boss.bulletin.improvement(request.id);
				expect(refused.thread).toMatchObject({ status: 'open', conversation: null });
				expect(refused.timeline).toEqual([]);
			})
	);
});

it.live('a preview tells nobody: neither the host nor the administrators copied into it', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const heard: WorkspaceFault[] = [];
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					guest: yield* guest,
					now: NIGHT,
					host: {
						live: ORIGIN,
						agent: {
							fault: async (fault) => {
								heard.push(fault);
								return null;
							}
						}
					}
				})
			);
			const t = Context.get(context, TestWorkspace);
			yield* t.db.write({
				text: `INSERT INTO sys_user (id, email, name, kind, active, admin) VALUES ('boss', 'boss@acme.com', 'Boss', 'staff', true, true)`,
				params: []
			});
			yield* Context.get(context, Runs).fire('nightly', NIGHT);
			yield* Context.get(context, WorkspaceNotices).tell([
				note('down', 'Maintenance', { to: 'everyone' })
			]);
			expect(
				yield* t.db.rows(Schema.Struct({ state: Schema.String }), {
					text: `SELECT state FROM sys_run WHERE automation = 'nightly'`,
					params: []
				})
			).toEqual([{ state: 'failed' }]);
			expect(heard).toEqual([]);
			expect(
				yield* t.db.value(Schema.Number, {
					text: 'SELECT count(*)::int FROM sys_notification',
					params: []
				})
			).toBe(0);
		})
	)
);
