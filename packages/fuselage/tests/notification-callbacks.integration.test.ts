import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { Approvals, Callables, Live, RunHandlers, Reads, Runs } from '../src/engine/services.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { teamGraph, teamPolicies } from '../src/engine/identity/graph.ts';
import {
	Convert,
	Transport,
	type MailMessage,
	type PushMessage,
	type TransportMessage
} from '../src/engine/ports.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { readableFile } from '../src/engine/decision.ts';
import { noticeRows, notice_sends } from '../src/engine/notifications/notify.ts';
import { CapturedResult, nativeCommit } from '../src/engine/db/captured.ts';
import { Chain, noticeInsert } from '../src/engine/write/sql.ts';
import { enqueue } from '../src/engine/runs/queue.ts';
import { EffectInput } from '../src/engine/runs/input.ts';
import type { Authority, MemberActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { FacilityFailure } from '@norbital-ai/host-api';
import { admin, manifest as base } from './write-fixture.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';
import whatsapp from '../src/system/integration/whatsapp/+integration.ts';

const TEAMS = {
	authors: { policies: ['author'] },
	reviewers: { policies: ['reviewer'] },
	restricted: { policies: ['restricted'] }
};

const recipient = '0199a000-0000-7000-8000-000000000001';
const requester = '0199a000-0000-7000-8000-000000000002';
const scoped_writer = '0199a000-0000-7000-8000-000000000003';
if (admin.actor.kind !== 'member') throw new Error('The fixture administrator must be a member');
const administrator = admin.actor.id;
const manifest: EngineManifest = {
	...base,
	workspace: { ...base.workspace, convert: { to: ['pdf'] } },
	exposures: {
		...base.exposures,
		orders: {
			queries: { default: { orders: { fields: 'all' } } },
			create: { columns: { orders: ['title', 'note', 'status'] }, effect: true },
			update: { columns: { orders: ['title', 'note', 'status'] } },
			delete: {}
		}
	},
	automations: {
		ping: {
			description: 'Ping',
			input: { fail: { kind: 'bool' } },
			output: { kind: 'text' },
			policies: ['pinger']
		},
		// a slot no test's clock reaches: only `Runs.fire` runs it
		digest: {
			description: 'Digests orders',
			on: [{ cron: '0 0 1 1 *' }],
			policies: ['pinger'],
			starters: ['restricted']
		}
	},
	policies: {
		pinger: { audience: 'member', description: 'Pings', grants: {} },
		author: {
			audience: 'member',
			description: 'Requests orders',
			grants: {
				orders: {
					queries: { default: {} },
					create: { verdict: true }
				}
			}
		},
		reviewer: {
			audience: 'member',
			description: 'Reviews orders',
			grants: { orders: { queries: { default: {} } } }
		},
		restricted: {
			audience: 'member',
			description: 'Only reads visible orders',
			grants: {
				orders: {
					queries: { default: { scopes: { orders: { title: { eq: 'visible' } } } } },
					create: {}
				}
			}
		}
	}
};
const member = (id: string, team: 'authors' | 'reviewers' | 'restricted'): MemberActor => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [team],
	team_path: [team],
	admin: false,
	party: null
});
const author = Effect.runSync(
	compile_authority(
		manifest,
		{
			actor: member(requester, 'authors'),
			policies: ['author'],
			admin: false
		},
		requester
	)
);
const reviewer = Effect.runSync(
	compile_authority(
		manifest,
		{
			actor: member(recipient, 'reviewers'),
			policies: ['reviewer'],
			admin: false
		},
		recipient
	)
);
const restricted = Effect.runSync(
	compile_authority(
		manifest,
		{
			actor: member(scoped_writer, 'restricted'),
			policies: ['restricted'],
			admin: false
		},
		scoped_writer
	)
);

const setup = (effect: string, convert?: Convert['Service'], transport?: Transport['Service']) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				ports: Layer.merge(
					convert === undefined ? Layer.empty : Layer.succeed(Convert, convert),
					transport === undefined ? Layer.empty : Layer.succeed(Transport, transport)
				),
				now: '2026-10-24T08:00:00.000Z',
				guest: yield* program(`
import { Effect } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { ActRefused } from '@norbital-ai/fuselage/errors';
export default {
 model: { orders: { bodies: { effect: { create: ${effect} } } } },
 policy: { author: { grants: { orders: { create: { verdict: function* (_changes, ctx) {
  return ctx.approve({ steps: [{ name: 'Review', teams: ['reviewers'] }] });
 } } } } } },
 automation: { ping: { body: function* (input, ctx) {
  if (input.fail) return yield* Effect.fail(new ActRefused({ code: 'refused', message: 'Refused' }));
  yield* ctx.notify({ title: 'Ping', to: [{ user: '${recipient}' }], once: 'ping:' + ctx.trigger.id });
  return 'ack';
 } },
 digest: { body: function* (_input, ctx) {
  yield* ctx.notify({ title: 'Digest', to: [{ policy: 'restricted' }] });
 } } }
};`)
			})
		);
		const t = Context.get(context, TestWorkspace),
			writes = Context.get(context, Callables);
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		yield* t.db.write({
			text: `INSERT INTO sys_user(id,name,kind,team,admin) VALUES
		($1,'Reviewer','staff','reviewers',false),($2,'Requester','staff','authors',false),
		($3,'Administrator','staff',null,true),($4,'Restricted writer','staff','restricted',false)`,
			params: [recipient, requester, administrator, scoped_writer]
		});
		const request = (key: string, authority: Authority = admin) => ({
			model: 'orders',
			verb: 'create' as const,
			input: [{ title: key }],
			key,
			issuedAt: t.clock.now(),
			authority,
			bindings: { now: t.clock.now(), today: '2026-10-24', tz: 'UTC' },
			invocationId: key
		});
		const effect_runs = () =>
			t.db.rows(
				Schema.Struct({
					id: Schema.String,
					input: EffectInput,
					state: Schema.String,
					attempts: Schema.Number,
					error: Schema.Json
				}),
				{
					text: "SELECT id,input,state,attempts,error FROM sys_run WHERE automation='orders.effect.create' ORDER BY id",
					params: []
				}
			);
		const notes = () =>
			t.db.rows(Schema.Struct({ title: Schema.String, member: Schema.NullOr(Schema.String) }), {
				text: "SELECT title,member FROM sys_notification WHERE source = 'app' ORDER BY title,member",
				params: []
			});
		return {
			t,
			context,
			writes,
			calls: Context.get(context, Callables),
			request,
			effect_runs,
			notes
		};
	});

describe('notifications from durable model effects', () => {
	it.live(
		'runs after commit with the writer and committed images, using an explicit retry dedupe key',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup(`function* (changes, ctx) {
 if (changes[0].after.number !== 'PO-2026-0001' || ctx.actor.id !== '${administrator}')
  throw Error('Bad committed effect');
 yield* ctx.notify({ title: 'Committed', to: [{ user: '${recipient}' },{ user: '${recipient}' },{ team: 'reviewers' }],
  once: 'committed:' + changes[0].after.id });
 if (ctx.attempt === 1) return yield* Effect.fail(new FacilityFailure({ kind: 'upstream', message: 'Retry this effect' }));
}`);
					const request = f.request('order');
					const saved = yield* f.writes.acts(one_act(request));
					expect(saved.outcome.kind).toBe('committed');
					expect(yield* f.notes()).toEqual([]);
					const [run] = yield* f.effect_runs();
					if (run === undefined) throw new Error('Missing effect');
					expect(run.input.changes).toMatchObject([
						{ before: null, after: { number: 'PO-2026-0001' } }
					]);
					yield* f.t.run_due();
					expect(yield* f.notes()).toEqual([{ title: 'Committed', member: recipient }]);
					f.t.clock.advance('1min');
					yield* f.t.run_due();
					expect(yield* f.effect_runs()).toMatchObject([{ state: 'succeeded', attempts: 2 }]);
					expect(yield* f.notes()).toEqual([{ title: 'Committed', member: recipient }]);
					expect((yield* f.writes.acts(one_act({ ...request, retry: true }))).captured).toEqual([]);
					expect(yield* f.effect_runs()).toHaveLength(1);
				})
			)
	);

	it.live('queries with the original writer scope instead of workspace authority', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setup(`function* (_changes, ctx) {
 if (ctx.actor.id !== '${scoped_writer}') return;
 const orders = yield* ctx.query.orders({ name: 'default', limit: 20 });
 if (orders.rows.length !== 1 || orders.rows[0].title !== 'visible') throw new Error('Writer scope escaped');
 yield* ctx.notify({ title: orders.rows[0].title, to: [{ user: '${recipient}' }], once: 'scoped' });
}`);
				expect((yield* f.writes.acts(one_act(f.request('visible')))).outcome.kind).toBe(
					'committed'
				);
				expect((yield* f.writes.acts(one_act(f.request('hidden', restricted)))).outcome.kind).toBe(
					'committed'
				);
				yield* f.t.run_due();
				expect(yield* f.notes()).toEqual([{ title: 'visible', member: recipient }]);
			})
		)
	);

	it.live(
		'records a malformed notice as a failed effect while the causing write stays committed',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup(
						"function* (_changes, ctx) { yield* ctx.notify({ title:'Invalid', to:[{team:'unknown'}] }); }"
					);
					expect((yield* f.writes.acts(one_act(f.request('kept')))).outcome.kind).toBe('committed');
					expect((yield* Effect.flip(f.t.run_due())).runs).toMatchObject([
						{ automation: 'orders.effect.create' }
					]);
					expect(yield* f.effect_runs()).toMatchObject([
						{ state: 'failed', error: { message: expect.stringContaining('unknown') } }
					]);
					expect(
						yield* f.t.db.value(Schema.Number, {
							text: 'SELECT count(*)::int FROM orders',
							params: []
						})
					).toBe(1);
					expect(yield* f.notes()).toEqual([]);
				})
			)
	);

	it.live(
		'queues job admission first and notifies once across successful, refused and repeated starts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup(
						"function* () { throw Error('An automation with no write must not run a model effect'); }"
					);
					const id = randomUUID(),
						request = {
							automation: 'ping',
							runs: [{ id, input: { fail: false } }],
							authority: admin,
							bindings: { now: f.t.clock.now(), today: '2026-10-24', tz: 'UTC' }
						};
					expect(yield* f.calls.start(request)).toMatchObject({ kind: 'committed' });
					expect(yield* f.notes()).toEqual([]);
					expect(
						yield* f.t.db.value(Schema.String, {
							text: 'SELECT state FROM sys_run WHERE id=$1',
							params: [id]
						})
					).toBe('queued');
					yield* f.calls.start(request);
					yield* f.t.run_due();
					expect(
						yield* f.t.db.rows(Schema.Struct({ state: Schema.String, output: Schema.Json }), {
							text: 'SELECT state,output FROM sys_run WHERE id=$1',
							params: [id]
						})
					).toEqual([{ state: 'succeeded', output: 'ack' }]);
					yield* f.calls.start(request);
					yield* f.t.run_due();
					const refused_id = randomUUID();
					expect(
						yield* f.calls.start({ ...request, runs: [{ id: refused_id, input: { fail: true } }] })
					).toMatchObject({ kind: 'committed' });
					yield* Effect.flip(f.t.run_due());
					expect(
						yield* f.t.db.rows(Schema.Struct({ state: Schema.String, error: Schema.Json }), {
							text: 'SELECT state,error FROM sys_run WHERE id=$1',
							params: [refused_id]
						})
					).toMatchObject([{ state: 'failed', error: { code: 'refused', message: 'Refused' } }]);
					expect(
						yield* f.t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_run WHERE automation='ping'",
							params: []
						})
					).toBe(2);
					expect(yield* f.effect_runs()).toEqual([]);
					expect(yield* f.notes()).toEqual([{ title: 'Ping', member: recipient }]);
				})
			)
	);

	it.live(
		'converts notification attachments at delivery once and authorizes only their inbox recipient',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let conversions = 0;
					const f = yield* setup(
						`function* (changes, ctx) {
 yield* ctx.notify({ title: 'Report', to: [{ user: '${recipient}' }], once: 'report:' + changes[0].after.id,
  attachments: [{ document: { html: '<p>Report</p>' }, to: 'pdf', name: 'Report.pdf' }] });
}`,
						{
							targets: ['pdf'],
							convert: () =>
								Effect.sync(() => {
									conversions++;
									return new TextEncoder().encode('%PDF report');
								})
						}
					);
					yield* f.t.db.write({
						text: "INSERT INTO fus_push_subscriptions(id,\"user\",kind,endpoint,keys) VALUES ($1,$2,'web','https://push.example/device',$3::jsonb)",
						params: [
							randomUUID(),
							recipient,
							JSON.stringify({ p256dh: 'fixture-public-key', auth: 'fixture-auth' })
						]
					});
					yield* f.writes.acts(one_act(f.request('attachment')));
					expect(conversions).toBe(0);
					yield* f.t.run_due();
					expect(conversions).toBe(1);
					const files = yield* f.t.db.rows(
						Schema.Struct({ id: Schema.String, field: Schema.String }),
						{
							text: 'SELECT id,field FROM sys_file',
							params: []
						}
					);
					expect(files).toHaveLength(1);
					const file = files[0];
					if (file === undefined) throw new Error('Missing converted attachment');
					const ids = yield* f.t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_notification',
						params: []
					});
					const handler = yield* Context.get(f.context, RunHandlers).handler('fuselage.push');
					if (Option.isNone(handler)) throw new Error('Missing push delivery handler');
					yield* handler.value(
						{ ids: ids.map((note) => note.id) },
						{ id: randomUUID(), starter: null }
					);
					expect(conversions).toBe(1);
					const viewer = (id: string) =>
						compile_authority(
							manifest,
							{
								actor: member(id, 'reviewers'),
								policies: [],
								admin: false
							},
							id
						);
					const read = Context.get(f.context, Reads).run,
						bindings = f.request('permission').bindings;
					for (const [id, allowed] of [
						[recipient, true],
						[randomUUID(), false]
					] as const)
						expect(
							yield* readableFile(
								{ manifest, db: f.t.db, read, authority: yield* viewer(id), bindings },
								file.id,
								file.field
							)
						).toBe(allowed);
				})
			)
	);

	it.live('a connection delivery that fails for good is told to administrators', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setup(
					`function* (_changes, ctx) {
 yield* ctx.notify({ title: 'Report', to: [{ user: '${recipient}' }],
  attachments: [{ document: { html: '<p>Report</p>' }, to: 'pdf', name: 'Report.pdf' }] });
}`,
					{
						targets: ['pdf'],
						convert: () =>
							Effect.fail(
								new FacilityFailure({ kind: 'invalid', message: 'The document is broken.' })
							)
					}
				);
				yield* f.t.db.write({
					text: `INSERT INTO sys_integration(id,integration,name,owner,active,notifies,status) VALUES ('wa-main','whatsapp','WhatsApp',NULL,true,true,'{"state":"connected"}')`,
					params: []
				});
				yield* f.t.db.write({
					text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'wa-main')`,
					params: [recipient]
				});
				yield* f.writes.acts(one_act(f.request('broken-attachment')));
				expect(yield* Effect.flip(f.t.run_due())).toMatchObject({
					_tag: 'RunsFailed',
					runs: [{ automation: 'notifications.deliver' }]
				});
				expect(
					yield* f.t.db.rows(
						Schema.Struct({ title: Schema.String, body: Schema.NullOr(Schema.String) }),
						{
							text: 'SELECT title,body FROM sys_notification WHERE member = $1',
							params: [administrator]
						}
					)
				).toEqual([
					{
						title: 'Notification not delivered: Connections',
						body: expect.stringContaining('The document is broken.')
					}
				]);
			})
		)
	);

	it.live(
		'retries durable push after full device fanout, retaining each notice id across accepted repeats',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: PushMessage[] = [];
					let recovered = false;
					const transport: Transport['Service'] = {
						send: Effect.fn(function* (message) {
							if (message._tag !== 'Push') throw new Error('Expected inbox push');
							sent.push(message);
							if (message.subscription.endpoint.endsWith('/permanent'))
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'invalid', message: 'Bad subscription', status: 400 })
								);
							if (!recovered && message.subscription.endpoint.endsWith('/transient'))
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'rate_limited', message: 'Try later', status: 429 })
								);
							return { provider_id: 'accepted' };
						})
					};
					const f = yield* setup(
						`function* (_changes, ctx) { yield* ctx.notify({ title:'Report ready', to:[{user:'${recipient}'}] }); }`,
						undefined,
						transport
					);
					for (const endpoint of ['accepted', 'permanent', 'transient'])
						yield* f.t.db.write({
							text: "INSERT INTO fus_push_subscriptions(id,\"user\",kind,endpoint,keys) VALUES ($1,$2,'web',$3,'{}'::jsonb)",
							params: [randomUUID(), recipient, `https://push.example/${endpoint}`]
						});
					yield* f.writes.acts(one_act(f.request('push-report')));
					yield* f.t.run_due();
					expect(sent).toHaveLength(3);
					const runs = () =>
						f.t.db.rows(
							Schema.Struct({
								state: Schema.String,
								attempts: Schema.Number,
								error: Schema.Json,
								output: Schema.Json
							}),
							{
								text: "SELECT state,attempts,error,output FROM sys_run WHERE automation='fuselage.push'",
								params: []
							}
						);
					expect(yield* runs()).toMatchObject([
						{
							state: 'queued',
							attempts: 1,
							error: {
								code: 'rate_limited',
								message: 'Inbox push: 1 accepted, 1 permanent failures, 1 transient failures.'
							}
						}
					]);
					const ids = yield* f.t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_notification',
						params: []
					});
					expect(ids).toHaveLength(1);
					const notice = ids[0];
					if (notice === undefined) throw new Error('Missing notice');
					expect(sent.every((message) => message.id === notice.id)).toBe(true);
					recovered = true;
					f.t.clock.advance('1min');
					yield* f.t.run_due();
					expect(yield* runs()).toMatchObject([
						{ state: 'succeeded', attempts: 2, output: { sent: 2, failed: 1 } }
					]);
					expect(sent).toHaveLength(6);
					expect(sent.every((message) => message.id === notice.id)).toBe(true);
					expect(
						sent.filter((message) => message.subscription.endpoint.endsWith('/accepted'))
					).toHaveLength(2);
				})
			)
	);

	it.live(
		'retains transient status in the handler error and stops after three failed durable attempts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const seen: string[] = [];
					const f = yield* setup(
						`function* (_changes, ctx) { yield* ctx.notify({ title:'Retry', to:[{user:'${recipient}'}] }); }`,
						undefined,
						{
							send: (message) => {
								if (message._tag !== 'Push') throw new Error('Expected push');
								seen.push(message.id);
								return Effect.fail(
									new FacilityFailure({
										kind: 'timeout',
										message: 'Provider timed out',
										status: 408
									})
								);
							}
						}
					);
					yield* f.t.db.write({
						text: "INSERT INTO fus_push_subscriptions(id,\"user\",kind,endpoint,keys) VALUES ($1,$2,'web','https://push.example/timeout','{}'::jsonb)",
						params: [randomUUID(), recipient]
					});
					yield* f.writes.acts(one_act(f.request('push-timeout')));
					yield* f.t.run_due();
					const ids = yield* f.t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_notification',
						params: []
					});
					const handler = yield* Context.get(f.context, RunHandlers).handler('fuselage.push');
					if (Option.isNone(handler)) throw new Error('Missing push handler');
					expect(
						yield* Effect.flip(
							handler.value(
								{ ids: ids.map((notice) => notice.id) },
								{ id: randomUUID(), starter: null }
							)
						)
					).toMatchObject({
						code: 'timeout',
						phase: 'facility',
						cause: {
							sent: 0,
							failed: 1,
							transient: 1,
							failure: { kind: 'timeout', status: 408, message: 'Provider timed out' }
						}
					});
					f.t.clock.advance('1min');
					yield* f.t.run_due();
					f.t.clock.advance('1min');
					yield* Effect.flip(f.t.run_due()); // the third attempt is the last
					expect(
						yield* f.t.db.rows(
							Schema.Struct({ state: Schema.String, attempts: Schema.Number, error: Schema.Json }),
							{
								text: "SELECT state,attempts,error FROM sys_run WHERE automation='fuselage.push'",
								params: []
							}
						)
					).toMatchObject([{ state: 'failed', attempts: 3, error: { code: 'timeout' } }]);
					f.t.clock.advance('1min');
					yield* f.t.run_due();
					expect(seen).toHaveLength(4); // Three durable attempts and one direct error-shape probe.
					expect(new Set(seen).size).toBe(1);
				})
			)
	);

	it.effect('refuses ambiguous recipients, and a channel named by the call', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setup('function* () {}');
				yield* Effect.gen(function* () {
					expect(
						yield* Effect.flip(
							noticeRows([{ title: 'Bad', to: [{ user: recipient, team: 'reviewers' }] }], {
								manifest,
								id: 'event'
							})
						)
					).toMatchObject({ code: 'invalid_input' });
					expect(
						yield* Effect.flip(
							noticeRows([{ title: 'Bad', to: [{ user: recipient }], via: ['inbox'] }], {
								manifest,
								id: 'event'
							})
						)
					).toMatchObject({ code: 'invalid_input' });
				}).pipe(Effect.provideContext(f.context));
			})
		)
	);

	for (const decision of ['approve', 'reject'] as const)
		it.live(
			`${decision} releases or discards the frozen write effect without inventing a second write`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* setup(`function* (changes, ctx) {
 if (ctx.actor.id !== '${requester}') throw new Error('The original writer was lost');
 yield* ctx.notify({ title: 'Approved order', to: [{ user: '${recipient}' }], once: 'approved:' + changes[0].after.id });
}`);
						const saved = (yield* f.writes.acts(one_act(f.request(`held-${decision}`, author))))
							.outcome;
						if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
						expect(
							yield* f.t.db.value(Schema.Number, {
								text: 'SELECT count(*)::int FROM fus_approval_effect WHERE request=$1::uuid',
								params: [saved.request_id]
							})
						).toBe(1);
						yield* f.t.run_due();
						// only the approver's alert of the request, named by its record: the held write's effect waits for the decision
						const alert = { title: `Approval needed · held-${decision}`, member: recipient };
						expect(yield* f.notes()).toEqual([alert]);
						expect(
							yield* Context.get(f.context, Approvals).decide({
								request_id: saved.request_id,
								decision,
								reason: 'Reviewed',
								authority: reviewer,
								now: f.t.clock.now()
							})
						).toMatchObject({ kind: 'decided' });
						yield* f.t.run_due();
						// the effect's own notice, once, beside the requester's decision notice
						expect(yield* f.notes()).toEqual(
							decision === 'approve'
								? [
										alert,
										{ title: 'Approved order', member: recipient },
										{ title: 'Approved · held-approve', member: requester }
									]
								: [alert, { title: 'Rejected · held-reject', member: requester }]
						);
						expect(
							yield* f.t.db.value(Schema.Number, {
								text: 'SELECT count(*)::int FROM fus_approval_effect WHERE request=$1::uuid',
								params: [saved.request_id]
							})
						).toBe(0);
						expect(
							yield* f.t.db.value(Schema.Number, {
								text: 'SELECT count(*)::int FROM orders',
								params: []
							})
						).toBe(decision === 'approve' ? 1 : 0);
					})
				)
		);

	it.live(
		'emails a notice to the members with email switched on and no other, with a direct record link, counts an address mail cannot reach as failed, and retries only the transient mail failures',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: MailMessage[] = [];
					let recovered = false;
					const transport: Transport['Service'] = {
						send: Effect.fn(function* (message) {
							if (message._tag !== 'Mail') throw new Error('Expected inbox mail');
							sent.push(message);
							if (message.to === 'invalid@acme.io')
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'invalid', message: 'Address rejected', status: 400 })
								);
							if (!recovered && message.to === 'transient@acme.io')
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'rate_limited', message: 'Slow down', status: 429 })
								);
							return { provider_id: 'mail-accepted' };
						})
					};
					const placeholder = '0199a000-0000-7000-8000-000000000011';
					const transient = '0199a000-0000-7000-8000-000000000012';
					const invalid = '0199a000-0000-7000-8000-000000000013';
					const quiet = '0199a000-0000-7000-8000-000000000014';
					const f = yield* setup(
						`function* (changes, ctx) {
 const row = changes[0].after;
 yield* ctx.notify({
  title: 'Order ready',
  description: 'Check ' + row.title,
  to: [{ user: '${recipient}' }, { user: '${placeholder}' }, { user: '${transient}' }, { user: '${invalid}' }, { user: '${quiet}' }],
  link: { model: 'orders', id: row.id }
 });
}`,
						undefined,
						transport
					);
					yield* f.t.db.write({
						text: `UPDATE sys_user SET email = 'reviewer@acme.io' WHERE id = $1`,
						params: [recipient]
					});
					yield* f.t.db.write({
						text: `INSERT INTO sys_user(id,name,email,kind,team,admin,preferences) VALUES
				($1,'Placeholder','mock@example.invalid','staff','reviewers',false,'{}'::jsonb),
				($2,'Transient','transient@acme.io','staff','reviewers',false,'{}'::jsonb),
				($3,'Invalid','invalid@acme.io','staff','reviewers',false,'{}'::jsonb),
				($4,'Quiet','quiet@acme.io','staff','reviewers',false,'{}'::jsonb)`,
						params: [placeholder, transient, invalid, quiet]
					});
					// everyone but Quiet has email switched on
					yield* f.t.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) SELECT id, 'email' FROM sys_user WHERE id IN ($1,$2,$3,$4)`,
						params: [recipient, placeholder, transient, invalid]
					});
					const outcome = (yield* f.writes.acts(one_act(f.request('email-order')))).outcome;
					if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
					const orderId = outcome.records.find((r) => r.model === 'orders')?.id;
					if (orderId === undefined) throw new Error('Missing created order id');

					yield* f.t.run_due();
					expect(sent.map((m) => m.to)).toEqual([
						'reviewer@acme.io',
						'transient@acme.io',
						'invalid@acme.io'
					]);
					// Quiet switched nothing on: the notice stays in their inbox
					expect(sent.every((m) => m.subject.includes('Order ready'))).toBe(true);
					const delivered = sent[0];
					expect(delivered).toMatchObject({
						_tag: 'Mail',
						to: 'reviewer@acme.io',
						subject: expect.stringContaining('Order ready'),
						text: expect.stringContaining('Check email-order'),
						html: expect.stringContaining('Open in workspace'),
						link: expect.stringContaining(`/personal/approvals?record=orders/${orderId}`)
					});

					const runs = () =>
						f.t.db.rows(
							Schema.Struct({ state: Schema.String, attempts: Schema.Number, output: Schema.Json }),
							{
								text: "SELECT state,attempts,output FROM sys_run WHERE automation='fuselage.mail'",
								params: []
							}
						);
					expect(yield* runs()).toMatchObject([{ state: 'queued', attempts: 1 }]);
					recovered = true;
					f.t.clock.advance('1min');
					yield* f.t.run_due();
					// the retry mails only the notice whose send failed: the one its provider accepted is never sent twice
					expect(sent.map((m) => m.to)).toEqual([
						'reviewer@acme.io',
						'transient@acme.io',
						'invalid@acme.io',
						'transient@acme.io'
					]);
					expect(yield* runs()).toMatchObject([
						{ state: 'succeeded', attempts: 2, output: { sent: 2, failed: 2 } }
					]);
				})
			)
	);

	it.live('texts only the notices whose send failed when a partly failed SMS run retries', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const sent: string[] = [];
				const texts: string[] = [];
				let recovered = false;
				const transport: Transport['Service'] = {
					send: Effect.fn(function* (message) {
						if (message._tag !== 'Sms') throw new Error('Expected inbox SMS');
						sent.push(message.to);
						texts.push(message.text);
						if (!recovered && message.to === '+6591230002')
							return yield* Effect.fail(
								new FacilityFailure({ kind: 'upstream', message: 'Provider down', status: 503 })
							);
						return { provider_id: `sms-${sent.length}` };
					})
				};
				const second = '0199a000-0000-7000-8000-000000000031';
				const f = yield* setup('function* () {}', undefined, transport);
				yield* f.t.db.write({
					text: `UPDATE sys_user SET phone = '+6591230001' WHERE id = $1`,
					params: [recipient]
				});
				yield* f.t.db.write({
					text: `INSERT INTO sys_user(id,name,phone,kind,team,admin) VALUES ($1,'Second reviewer','+6591230002','staff','reviewers',false)`,
					params: [second]
				});
				const [first, failing] = [randomUUID(), randomUUID()];
				yield* f.t.db.write({
					text: `INSERT INTO sys_notification(id,recipient,title,at,member) VALUES
				($1,'{"sms":true}'::jsonb,'Approval needed · Ann’s order…',$3::timestamptz,$4),($2,'{"sms":true}'::jsonb,'Approval needed',$3::timestamptz,$5)`,
					params: [first, failing, f.t.clock.now(), recipient, second]
				});
				const chain = new Chain();
				enqueue(chain, [
					{
						automation: 'fuselage.sms',
						input: { ids: [first, failing] },
						due_at: f.t.clock.now(),
						cause: 'schedule',
						depth: 0
					}
				]);
				yield* nativeCommit(
					f.t.db.write,
					Context.get(f.context, Live).publish,
					chain,
					CapturedResult
				);
				const runs = () =>
					f.t.db.rows(
						Schema.Struct({
							state: Schema.String,
							attempts: Schema.Number,
							input: Schema.Json,
							output: Schema.Json
						}),
						{
							text: "SELECT state,attempts,input,output FROM sys_run WHERE automation='fuselage.sms'",
							params: []
						}
					);
				yield* f.t.run_due();
				// typographic marks would send the whole text in twice the parts
				expect(texts[0]).toContain("Approval needed - Ann's order...");
				// the second recipient's send fails: the run retries owing only that notice
				expect(sent).toEqual(['+6591230001', '+6591230002']);
				expect(yield* runs()).toMatchObject([
					{ state: 'queued', attempts: 1, input: { ids: [failing] } }
				]);
				recovered = true;
				f.t.clock.advance('1min');
				yield* f.t.run_due();
				expect(sent).toEqual(['+6591230001', '+6591230002', '+6591230002']);
				expect(yield* runs()).toMatchObject([
					{ state: 'succeeded', attempts: 2, output: { sent: 1, failed: 0 } }
				]);
			})
		)
	);

	it.live(
		'embeds resolved notice links inline on chat/WhatsApp channel deliveries without duplicating inline URLs',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const chatManifest: EngineManifest = {
						...manifest,
						integrations: {
							whatsapp: {
								description: 'WhatsApp',
								driver: whatsapp.spec.driver
							}
						}
					};
					const t = yield* Layer.build(
						TestWorkspace.layer({ manifest: chatManifest, now: '2026-10-24T08:00:00.000Z' })
					);
					const ws = Context.get(t, TestWorkspace);
					yield* ws.db.write({ text: teams_sql(TEAMS), params: [] });
					yield* ws.db.write({
						text: `INSERT INTO sys_user(id,name,phone,kind,team,admin) VALUES ($1,'Reviewer','+6591234567','staff','reviewers',false)`,
						params: [recipient]
					});
					yield* ws.db.write({
						text: `INSERT INTO sys_integration(id,integration,name,owner,active,notifies,status) VALUES ('wa-main','whatsapp','WhatsApp',NULL,true,true,'{"state":"connected"}')`,
						params: []
					});
					// the reviewer switched WhatsApp on: their notices go out there, to their mobile number
					yield* ws.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'wa-main')`,
						params: [recipient]
					});
					yield* ws.db.write({
						text: `INSERT INTO sys_notification(id,recipient,member,title,body,link,once,attachments,at) VALUES
				('n-1-path','{"channel":"inbox","recipients":[{"user":"${recipient}"}]}'::jsonb,$1,'Kingdee mismatch','Review invoice 17774','{"path":"/app/kingdee/17774","label":"Review invoice"}'::jsonb,'n-path','[]'::jsonb,'2026-10-24T08:00:00.000Z'),
				('n-2-inline','{"channel":"inbox","recipients":[{"user":"${recipient}"}]}'::jsonb,$1,'Already linked','Open https://acme.norbital.ai/app/kingdee/99 now','{"path":"/app/kingdee/99"}'::jsonb,'n-inline','[]'::jsonb,'2026-10-24T08:00:00.000Z')`,
						params: [recipient]
					});
					const { sends, unreachable } = yield* notice_sends(
						chatManifest,
						ws.db,
						['n-1-path', 'n-2-inline'],
						'https://acme.norbital.ai'
					);
					expect(unreachable).toEqual([]);
					expect(sends).toHaveLength(2);
					expect(sends[0]?.message).toMatchObject({
						to: '6591234567@s.whatsapp.net',
						text: 'Kingdee mismatch\nReview invoice 17774\n\nReview invoice: https://acme.norbital.ai/app/kingdee/17774'
					});
					expect(sends[1]?.message).toMatchObject({
						to: '6591234567@s.whatsapp.net',
						text: 'Already linked\nOpen https://acme.norbital.ai/app/kingdee/99 now'
					});
				})
			)
	);

	it.live(
		'an approval request also reaches each approver on the channels switched on for them, with direct links, and nobody else outside the app',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: TransportMessage[] = [];
					const transport: Transport['Service'] = {
						sms: true,
						send: Effect.fn(function* (message) {
							sent.push(message);
							return { provider_id: `${message._tag}-${sent.length}` };
						})
					};
					const smsReviewer = '0199a000-0000-7000-8000-000000000022';
					const unsubscribedReviewer = '0199a000-0000-7000-8000-000000000023';
					const f = yield* setup('function* () {}', undefined, transport);
					yield* f.t.db.write({
						text: `UPDATE sys_user SET email = 'email-approver@acme.io' WHERE id = $1`,
						params: [recipient]
					});
					yield* f.t.db.write({
						text: `INSERT INTO sys_user(id,name,email,phone,kind,team,admin) VALUES
				($1,'SMS Reviewer','sms-approver@acme.io','+6591234567','staff','reviewers',false),
				($2,'Quiet Reviewer','quiet@acme.io','+6591234568','staff','reviewers',false)`,
						params: [smsReviewer, unsubscribedReviewer]
					});
					yield* f.t.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'email'),($2,'sms')`,
						params: [recipient, smsReviewer]
					});
					const saved = (yield* f.writes.acts(one_act(f.request('approval-alert-order', author))))
						.outcome;
					if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
					yield* f.t.run_due();

					const mails = sent.filter((m) => m._tag === 'Mail');
					const texts = sent.filter((m) => m._tag === 'Sms');
					expect(mails).toHaveLength(1);
					expect(mails[0]).toMatchObject({
						_tag: 'Mail',
						to: 'email-approver@acme.io',
						subject: expect.stringContaining('Approval needed'),
						html: expect.stringContaining('Review approval'),
						link: expect.stringContaining('/personal/approvals?record=orders/')
					});
					expect(texts).toHaveLength(1);
					expect(texts[0]).toMatchObject({
						_tag: 'Sms',
						to: '+6591234567',
						text: expect.stringContaining('/personal/approvals?record=orders/')
					});
					expect(sent.some((m) => 'to' in m && m.to === 'quiet@acme.io')).toBe(false);
				})
			)
	);

	it.live(
		'approvers with no channel switched on hear of the request in their inbox alone',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: TransportMessage[] = [];
					const transport: Transport['Service'] = {
						send: Effect.fn(function* (message) {
							sent.push(message);
							return { provider_id: `${message._tag}-${sent.length}` };
						})
					};
					const quiet = '0199a000-0000-7000-8000-000000000024';
					const f = yield* setup('function* () {}', undefined, transport);
					yield* f.t.db.write({
						text: `UPDATE sys_user SET email = 'default-approver@acme.io' WHERE id = $1`,
						params: [recipient]
					});
					yield* f.t.db.write({
						text: `INSERT INTO sys_user(id,name,email,kind,team,admin) VALUES ($1,'Quiet Reviewer','quiet@acme.io','staff','reviewers',false)`,
						params: [quiet]
					});
					const saved = (yield* f.writes.acts(one_act(f.request('default-alert-order', author))))
						.outcome;
					if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
					yield* f.t.run_due();

					const notes = yield* f.notes();
					expect(notes).toHaveLength(2);
					expect(notes).toEqual(
						expect.arrayContaining([
							{ title: 'Approval needed · default-alert-order', member: recipient },
							{ title: 'Approval needed · default-alert-order', member: quiet }
						])
					);
					// each has an address mail reaches, and neither switched email on
					expect(sent).toEqual([]);
				})
			)
	);

	for (const [decision, told] of [
		['approve', 'Approved'],
		['reject', 'Rejected'],
		['request_changes', 'Changes requested']
	] as const)
		it.live(`tells whoever asked, on the channels switched on for them, when someone else decides their request: ${decision}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: TransportMessage[] = [];
					const transport: Transport['Service'] = {
						send: Effect.fn(function* (message) {
							sent.push(message);
							return { provider_id: `${message._tag}-${sent.length}` };
						})
					};
					const f = yield* setup('function* () {}', undefined, transport);
					yield* f.t.db.write({
						text: `UPDATE sys_user SET email = 'asker@acme.io' WHERE id = $1`,
						params: [requester]
					});
					yield* f.t.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'email')`,
						params: [requester]
					});
					const saved = (yield* f.writes.acts(one_act(f.request(`asked-${decision}`, author))))
						.outcome;
					if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
					yield* f.t.run_due();
					// the approver switched nothing on: nothing is mailed until the decision
					expect(sent).toEqual([]);
					expect(
						yield* Context.get(f.context, Approvals).decide({
							request_id: saved.request_id,
							decision,
							reason: 'Make it 25',
							authority: reviewer,
							now: f.t.clock.now()
						})
					).toMatchObject({ kind: 'decided' });
					yield* f.t.run_due();
					expect(sent).toHaveLength(1);
					expect(sent[0]).toMatchObject({
						_tag: 'Mail',
						to: 'asker@acme.io',
						subject: expect.stringContaining(`${told} · asked-${decision}`)
					});
				})
			)
		);

	it.live('emails an approver who has email switched on', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const sent: TransportMessage[] = [];
				const transport: Transport['Service'] = {
					send: Effect.fn(function* (message) {
						sent.push(message);
						return { provider_id: `${message._tag}-${sent.length}` };
					})
				};
				const f = yield* setup('function* () {}', undefined, transport);
				yield* f.t.db.write({
					text: `UPDATE sys_user SET email = 'saved-approver@acme.io' WHERE id = $1`,
					params: [recipient]
				});
				yield* f.t.db.write({
					text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'email')`,
					params: [recipient]
				});
				const saved = (yield* f.writes.acts(one_act(f.request('saved-alert-order', author))))
					.outcome;
				if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
				yield* f.t.run_due();

				expect(yield* f.notes()).toEqual([
					{ title: 'Approval needed · saved-alert-order', member: recipient }
				]);
				expect(sent).toHaveLength(1);
				expect(sent[0]).toMatchObject({ _tag: 'Mail', to: 'saved-approver@acme.io' });
			})
		)
	);

	it.live(
		'texts an approver who has SMS switched on',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const sent: TransportMessage[] = [];
					const transport: Transport['Service'] = {
						sms: true,
						send: Effect.fn(function* (message) {
							sent.push(message);
							return { provider_id: `${message._tag}-${sent.length}` };
						})
					};
					const f = yield* setup('function* () {}', undefined, transport);
					yield* f.t.db.write({
						text: `UPDATE sys_user SET phone = '+6591234569' WHERE id = $1`,
						params: [recipient]
					});
					yield* f.t.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'sms')`,
						params: [recipient]
					});
					const saved = (yield* f.writes.acts(one_act(f.request('phone-alert-order', author))))
						.outcome;
					if (saved.kind !== 'pending_approval') throw new Error(JSON.stringify(saved));
					yield* f.t.run_due();

					expect(yield* f.notes()).toEqual([
						{ title: 'Approval needed · phone-alert-order', member: recipient }
					]);
					expect(sent).toHaveLength(1);
					expect(sent[0]).toMatchObject({
						_tag: 'Sms',
						to: '+6591234569',
						text: expect.stringContaining('/personal/approvals?record=orders/')
					});
				})
			)
	);
});

describe('a notice leaves out the member who raised it', () => {
	const colleague = '0199a000-0000-7000-8000-000000000026';
	/** The writer and a colleague both hold `restricted`, each with an address mail and texts reach. */
	const holders = Effect.fnUntraced(function* (f: Effect.Success<ReturnType<typeof setup>>) {
		yield* f.t.db.write({
			text: `UPDATE sys_user SET email = 'writer@acme.io', phone = '+6591234570' WHERE id = $1`,
			params: [scoped_writer]
		});
		yield* f.t.db.write({
			text: `INSERT INTO sys_user(id,name,email,phone,kind,team,admin) VALUES ($1,'Colleague','colleague@acme.io','+6591234571','staff','restricted',false)`,
			params: [colleague]
		});
		// both switched email on, so what reaches their inbox is also what is mailed
		yield* f.t.db.write({
			text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'email'),($2,'email')`,
			params: [scoped_writer, colleague]
		});
	});
	const recording = () => {
		const sent: TransportMessage[] = [];
		const transport: Transport['Service'] = {
			sms: true,
			send: Effect.fn(function* (message) {
				sent.push(message);
				return { provider_id: `${message._tag}-${sent.length}` };
			})
		};
		return { sent, transport };
	};
	const mails = (sent: readonly TransportMessage[]) =>
		sent.flatMap((message) =>
			message._tag === 'Mail' ? [{ to: message.to, subject: message.subject }] : []
		);

	it.live(
		"a team or policy notice from a writer's effect skips the writer; naming them as a user still reaches them",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { sent, transport } = recording();
					const f = yield* setup(
						`function* (_changes, ctx) {
 yield* ctx.notify([
  { title: 'Order filed', to: [{ policy: 'restricted' }, { team: 'restricted' }] },
  { title: 'You filed an order', to: [{ user: ctx.actor.id }] }
 ]);
}`,
						undefined,
						transport
					);
					yield* holders(f);
					const saved = (yield* f.writes.acts(one_act(f.request('visible', restricted)))).outcome;
					if (saved.kind !== 'committed') throw new Error(JSON.stringify(saved));
					yield* f.t.run_due();

					expect(yield* f.notes()).toEqual([
						{ title: 'Order filed', member: colleague },
						{ title: 'You filed an order', member: scoped_writer }
					]);
					expect(mails(sent)).toHaveLength(2);
					expect(mails(sent)).toEqual(
						expect.arrayContaining([
							{ to: 'colleague@acme.io', subject: expect.stringContaining('Order filed') },
							{ to: 'writer@acme.io', subject: expect.stringContaining('You filed an order') }
						])
					);
					expect(sent.filter((message) => message._tag !== 'Mail')).toEqual([]);
				})
			)
	);

	it.live('a policy notice a cron raised reaches every holder', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { sent, transport } = recording();
				const f = yield* setup('function* () {}', undefined, transport);
				yield* holders(f);
				// on the workspace's clock, as its host fires a slot
				expect(
					yield* Context.get(f.context, Runs)
						.fire('digest', '2026-10-24T07:00:00.000Z')
						.pipe(Effect.provideContext(f.context))
				).toEqual({ ran: true });
				yield* f.t.run_due();

				expect(yield* f.notes()).toEqual([
					{ title: 'Digest', member: scoped_writer },
					{ title: 'Digest', member: colleague }
				]);
				expect(
					mails(sent)
						.map((mail) => mail.to)
						.toSorted()
				).toEqual(['colleague@acme.io', 'writer@acme.io']);
			})
		)
	);

	it.live(
		"a run a person starts reports to them too: an automation's notice is its result, not their own change",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { sent, transport } = recording();
					const f = yield* setup('function* () {}', undefined, transport);
					yield* holders(f);
					const started = yield* f.calls.start({
						automation: 'digest',
						runs: [{ id: randomUUID(), input: {} }],
						authority: restricted,
						bindings: { now: f.t.clock.now(), today: '2026-10-24', tz: 'UTC' }
					});
					expect(started).toMatchObject({ kind: 'committed' });
					yield* f.t.run_due();

					expect(yield* f.notes()).toEqual([
						{ title: 'Digest', member: scoped_writer },
						{ title: 'Digest', member: colleague }
					]);
					expect(
						mails(sent)
							.map((mail) => mail.to)
							.toSorted()
					).toEqual(['colleague@acme.io', 'writer@acme.io']);
				})
			)
	);

	it.live(
		'a connection delivery sends what each inbox holds: a team notice skips the member who raised it, a user recipient still reaches them',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const chatManifest: EngineManifest = {
						...manifest,
						integrations: { whatsapp: { description: 'WhatsApp', driver: whatsapp.spec.driver } }
					};
					const context = yield* Layer.build(
						TestWorkspace.layer({ manifest: chatManifest, now: '2026-10-24T08:00:00.000Z' })
					);
					const ws = Context.get(context, TestWorkspace);
					yield* ws.db.write({ text: teams_sql(TEAMS), params: [] });
					yield* ws.db.write({
						text: `INSERT INTO sys_user(id,name,phone,kind,team,admin) VALUES
				($1,'Writer','+6591234570','staff','restricted',false),($2,'Colleague','+6591234571','staff','restricted',false)`,
						params: [scoped_writer, colleague]
					});
					yield* ws.db.write({
						text: `INSERT INTO sys_integration(id,integration,name,owner,active,notifies,status) VALUES ('wa-main','whatsapp','WhatsApp',NULL,true,true,'{"state":"connected"}')`,
						params: []
					});
					yield* ws.db.write({
						text: `INSERT INTO fus_notification_preferences(member,channel) VALUES ($1,'wa-main'),($2,'wa-main')`,
						params: [scoped_writer, colleague]
					});
					const rows = yield* noticeRows(
						[
							{ title: 'Order filed', to: [{ team: 'restricted' }] },
							{ title: 'You filed an order', to: [{ user: scoped_writer }] }
						],
						{ manifest: chatManifest, id: 'raised', skip: scoped_writer }
					).pipe(Effect.provideService(TenantDb, ws.db));
					const chain = new Chain();
					chain.cte('idem', 'SELECT 1 AS active');
					noticeInsert(
						chain,
						'n',
						rows,
						ws.clock.now(),
						undefined,
						teamPolicies(yield* teamGraph(ws.db)),
						chatManifest.workspace
					);
					yield* nativeCommit(
						ws.db.write,
						Context.get(context, Live).publish,
						chain,
						CapturedResult
					);
					const inbox = yield* ws.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_notification ORDER BY id',
						params: []
					});
					const { sends } = yield* notice_sends(
						chatManifest,
						ws.db,
						inbox.map((row) => row.id)
					);
					expect(
						sends
							.map((send) => `${String(send.message['to'])} ${String(send.message['text'])}`)
							.toSorted()
					).toEqual([
						'6591234570@s.whatsapp.net You filed an order',
						'6591234571@s.whatsapp.net Order filed'
					]);
				})
			)
	);

	it.live('renders localized notice keys and msg() payloads per recipient locale', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { sent, transport } = recording();
				const localizedManifest: EngineManifest = {
					...manifest,
					workspace: { ...manifest.workspace, languages: ['en', 'zh'] },
					messages: {
						'notice.sync.title': 'Sync delayed',
						'notice.sync.body': 'Ledger {name} failed after {hours}h',
						'notice.sync.open': 'Open ledger'
					},
					locales: {
						zh: {
							'notice.sync.title': '同步延迟',
							'notice.sync.body': '账套 {name} 已失败 {hours} 小时',
							'notice.sync.open': '打开账套'
						}
					},
					integrations: { whatsapp: { description: 'WhatsApp', driver: whatsapp.spec.driver } }
				};
				const context = yield* Layer.build(
					TestWorkspace.layer({
						manifest: localizedManifest,
						ports: Layer.succeed(Transport, transport),
						now: '2026-10-24T08:00:00.000Z'
					})
				);
				const ws = Context.get(context, TestWorkspace);
				yield* ws.db.write({ text: teams_sql(TEAMS), params: [] });
				yield* ws.db.write({
					text: `INSERT INTO sys_user(id,name,email,phone,kind,team,admin,preferences) VALUES
				($1,'English','en@acme.io','+6591234580','staff','restricted',false,'{"locale":"en"}'::jsonb),
				($2,'Chinese','zh@acme.io','+6591234581','staff','restricted',false,'{"locale":"zh"}'::jsonb)`,
					params: [scoped_writer, colleague]
				});
				yield* ws.db.write({
					text: `INSERT INTO sys_integration(id,integration,name,owner,active,notifies,status) VALUES ('wa-main','whatsapp','WhatsApp',NULL,true,true,'{"state":"connected"}')`,
					params: []
				});
				// both switched email and the WhatsApp account on
				yield* ws.db.write({
					text: `INSERT INTO fus_notification_preferences(member,channel) SELECT u.id, c FROM sys_user u, unnest(ARRAY['email','wa-main']) c WHERE u.id IN ($1,$2)`,
					params: [scoped_writer, colleague]
				});
				const rows = yield* noticeRows(
					[
						{
							title: 'notice.sync.title',
							description: { key: 'notice.sync.body', values: { name: 'CN-01', hours: 4 } },
							link: { url: 'https://example.com/ledgers/cn-01', label: 'notice.sync.open' },
							to: [{ user: scoped_writer }, { user: colleague }]
						}
					],
					{ manifest: localizedManifest, id: 'sync-i18n' }
				).pipe(Effect.provideService(TenantDb, ws.db));
				const chain = new Chain();
				chain.cte('idem', 'SELECT 1 AS active');
				noticeInsert(
					chain,
					'n',
					rows,
					ws.clock.now(),
					undefined,
					teamPolicies(yield* teamGraph(ws.db)),
					localizedManifest.workspace
				);
				yield* nativeCommit(ws.db.write, Context.get(context, Live).publish, chain, CapturedResult);
				yield* ws.run_due();
				const mailRows = sent
					.flatMap((m) =>
						m._tag === 'Mail' ? [{ to: m.to, subject: m.subject, text: m.text }] : []
					)
					.toSorted((a, b) => a.to.localeCompare(b.to));
				expect(mailRows).toEqual([
					{
						to: 'en@acme.io',
						subject: '[Norbital] Sync delayed',
						text: expect.stringMatching(
							/Ledger CN-01 failed after 4h[\s\S]*Open ledger: https:\/\/example\.com\/ledgers\/cn-01/
						)
					},
					{
						to: 'zh@acme.io',
						subject: '[Norbital] 同步延迟',
						text: expect.stringMatching(
							/账套 CN-01 已失败 4 小时[\s\S]*打开账套: https:\/\/example\.com\/ledgers\/cn-01/
						)
					}
				]);
				const inbox = yield* ws.db.rows(Schema.Struct({ id: Schema.String }), {
					text: 'SELECT id FROM sys_notification ORDER BY id',
					params: []
				});
				const { sends } = yield* notice_sends(
					localizedManifest,
					ws.db,
					inbox.map((row) => row.id)
				);
				expect(
					sends.map((s) => `${String(s.message['to'])} ${String(s.message['text'])}`).toSorted()
				).toEqual([
					'6591234580@s.whatsapp.net Sync delayed\nLedger CN-01 failed after 4h\n\nOpen ledger: https://example.com/ledgers/cn-01',
					'6591234581@s.whatsapp.net 同步延迟\n账套 CN-01 已失败 4 小时\n\n打开账套: https://example.com/ledgers/cn-01'
				]);
			})
		)
	);
});
