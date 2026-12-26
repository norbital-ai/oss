import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Predicate,
	Schema,
	Scope
} from 'effect';
import { afterAll } from 'vitest';
import { node_guests } from '@norbital-ai/host-api/node';
import { DbError, FacilityFailure, type Lock, type RawDb } from '@norbital-ai/host-api';
import { Instant, type Json } from '../src/decl/values.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import { GuestIsolates } from '../src/engine/ports.ts';
import { id_of } from '../src/decl/id.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { Approvals, Identity, RunHandlers, Runs, Callables } from '../src/engine/services.ts';
import { Syncs, syncTriggers } from '../src/engine/sync/index.ts';
import { remoteVersionNewer } from '../src/engine/sync/version.ts';
import { retryDelay } from '../src/engine/queue.ts';
import { renderNoticeForLocale } from '../src/engine/notifications/i18n.ts';
import { NoticeI18n } from '../src/protocol/schema.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

const manifest: EngineManifest = {
	...base,
	models: {
		contacts: {
			description: 'Contacts',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, note: { kind: 'text', optional: true } }
		}
	},
	relationships: {},
	exposures: {
		contacts: {
			queries: { default: { contacts: { fields: 'all' } } },
			create: { columns: { contacts: ['name', 'note'] } },
			update: { columns: { contacts: ['name', 'note'] } },
			delete: {},
			syncs: { crm: { with: 'crm', policies: ['crm_sync'], read: true, write: true } }
		}
	},
	integrations: {
		crm: {
			description: 'CRM',
			driver: 'http',
			http: { base_url: 'https://crm.example', idempotent_writes: true }
		}
	},

	policies: {
		crm_sync: {
			description: 'Writes synced contacts',
			grants: { contacts: { queries: { default: {} }, create: {}, update: {}, delete: {} } }
		},
		annotator: {
			description: 'Annotates a queried contact',
			grants: { contacts: { queries: { default: {} }, update: {} } }
		}
	},
	automations: {
		annotate: {
			description: 'Writes from a guarded contact read',
			on: [{ cron: '* * * * *' }],
			output: { kind: 'json' },
			policies: ['annotator']
		}
	}
};
const source = `export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* ({cursor}, ctx) { return yield* ctx.request({method:'GET',path:'/contacts',query:{cursor:JSON.stringify(cursor)}}); },
	write: function* (changes, ctx) {
		const acks = [];
		for (const {op,row,$id,$version,changed} of changes) {
			if(op === 'update' && changed.every((field) => field === 'note')) { acks.push(null); continue; }
			const res = yield* ctx.request({method:op === 'create' ? 'POST' : op === 'delete' ? 'DELETE' : 'PATCH',path:$id ? '/contacts/'+$id : '/contacts',headers:$version ? {'If-Match':$version} : {},body:{name:row.name}});
			acks.push(res);
		}
		return acks;
	}
} } } } }, automation: { annotate: { body: function* (_, ctx) {
	const page = yield* ctx.query.contacts({ name: 'default',where:{name:{eq:'Observed contact'}},});
	const row = page.rows[0];
	if (row === undefined || row.$sync?.crm?.status !== 'pending') throw new Error('Missing pending contact');
	yield* ctx.progress({text:'Read contact'});
	const outcome = yield* ctx.update.contacts([{target:row,set:{note:row.name}}]);
	return {kind:outcome.kind,seen:row.$sync.crm.status};
} } } };`;
const Op = Schema.Struct({
	method: Schema.String,
	headers: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
	),
	body: Schema.optionalKey(Schema.Struct({ name: Schema.String }))
});
/** Runs after each write that records a run's progress, while a case sets it: the moment between an automation's read and its write. */
let afterProgress: Effect.Effect<void, never, TenantDb> | undefined;
// One workspace for the file: each case names its own rows and starts with an empty CRM log.
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const setupFor = Effect.fnUntraced(function* (
	fixture: EngineManifest,
	guestSource: string,
	adapt: (db: TenantDbShape) => RawDb = (db) => db,
	ports?: Layer.Layer<GuestIsolates>
) {
	const db = Context.get(yield* Layer.build(TestDb.layer(fixture)), TenantDb);
	const adapter = adapt(db);
	const intercepted = TenantDb.typed({
		...adapter,
		write: (statement, lock) =>
			adapter
				.write(statement, lock)
				.pipe(
					Effect.tap(() =>
						afterProgress !== undefined && statement.text.includes('UPDATE sys_run SET progress')
							? afterProgress.pipe(Effect.provideService(TenantDb, db))
							: Effect.void
					)
				)
	});
	const context = yield* Layer.build(
		TestWorkspace.layer<GuestIsolates>({
			manifest: fixture,
			guest: yield* program(guestSource),
			db: Layer.succeed(TenantDb, intercepted),
			now: '2026-10-24T08:00:00.000Z',
			...(ports === undefined ? {} : { ports }),
			seed: { sys_integration: [{ id: 'crm', integration: 'crm', name: 'CRM', active: true }] }
		})
	);
	const t = Context.get(context, TestWorkspace),
		registry = Context.get(context, RunHandlers),
		writes = Context.get(context, Callables),
		syncs = Context.get(context, Syncs);
	const admin = t.admin;
	if (admin.actor.kind !== 'member') throw new Error('Expected member admin');
	yield* t.db.write({
		text: "INSERT INTO sys_user (id, name, kind, admin) VALUES ($1, 'Admin', 'staff', true) ON CONFLICT DO NOTHING",
		params: [admin.actor.id]
	});
	const authority = yield* Context.get(context, Identity).authority(admin);
	let page: { rows: readonly Json[]; cursor: Json; more: boolean } = {
		rows: [],
		cursor: null,
		more: false
	};
	let mode: 'ok' | 'timeout' | 'refuse' | 'conflict' | 'down' = 'ok';
	const calls: (typeof Op.Type)[] = [],
		accepted = new Map<string, { $id: string; $version: string }>();
	let remoteVersion = 0;
	t.fakes.links.answer = (_instance, input) =>
		Effect.gen(function* () {
			const op = yield* Schema.decodeUnknownEffect(Op)(input).pipe(
				Effect.mapError(() => new FacilityFailure({ kind: 'invalid', message: 'Bad fake request' }))
			);
			if (op.method === 'GET') return { status: 200, body: page };
			calls.push(op);
			if (mode === 'down')
				return yield* Effect.fail(
					new FacilityFailure({ kind: 'timeout', message: 'CRM unavailable' })
				);
			const key = String(op.headers?.['idempotency-key']),
				existing = accepted.get(key);
			if (existing !== undefined) return { status: 200, body: existing };
			if (mode === 'refuse') return { status: 422, body: 'Refused by CRM' };
			if (mode === 'conflict') return { status: 412, body: 'Version conflict' };
			// a remote id per create: the cases share one workspace, and a remote id maps to one row
			const n = ++remoteVersion,
				ack = { $id: `remote-contact-${n}`, $version: String(n) };
			accepted.set(key, ack);
			if (mode === 'timeout') {
				mode = 'ok';
				return yield* Effect.fail(
					new FacilityFailure({ kind: 'timeout', message: 'Acknowledgement lost' })
				);
			}
			return { status: 200, body: ack };
		});
	const handler = (name: string, input: Json = {}, cause?: string) =>
		Effect.gen(function* () {
			const h = yield* registry.handler(name);
			if (Option.isNone(h)) throw new Error(`Missing handler ${name}`);
			return yield* h.value(input, {
				id: randomUUID(),
				starter: null,
				...(cause === undefined ? {} : { cause, attempts: 1 })
			});
		}).pipe(Effect.provide(context));
	const act = (verb: 'create' | 'update' | 'delete', input: Json) => {
		const key = randomUUID(),
			now = t.clock.now();
		return writes.acts(
			one_act({
				model: 'contacts',
				verb,
				input,
				authority,
				key,
				issuedAt: now,
				invocationId: key,
				bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
			})
		);
	};
	const rows = () =>
		t.db.rows(Schema.Struct({ id: Schema.String, name: Schema.String, revision: Schema.Number }), {
			text: 'SELECT id::text, name, revision FROM contacts ORDER BY id',
			params: []
		});
	return {
		/** A case starts with an empty fake CRM log (the workspace's rows stay; each case names its own). */
		fresh: () =>
			Effect.sync(() => {
				calls.length = 0;
				accepted.clear();
				mode = 'ok';
			}),
		t,
		context,
		syncs,
		calls,
		accepted,
		act,
		rows,
		handler,
		page: (value: typeof page) => {
			page = value;
		},
		mode: (value: typeof mode) => {
			mode = value;
		}
	};
});
const replaceWorker = (
	f: Effect.Success<ReturnType<typeof setupFor>>,
	fixture: EngineManifest,
	guest: string,
	run = 'sync.deliver'
) =>
	Effect.scoped(
		Effect.gen(function* () {
			f.t.clock.advance('6min');
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest: fixture,
					guest: yield* program(guest),
					now: f.t.clock.now(),
					db: Layer.succeed(TenantDb, Context.get(f.context, TenantDb))
				})
			);
			Context.get(context, TestWorkspace).fakes.links.answer = f.t.fakes.links.answer;
			const handler = yield* Context.get(context, RunHandlers).handler(run);
			if (Option.isNone(handler)) throw new Error(`Missing handler ${run}`);
			yield* handler.value({}, { id: randomUUID(), starter: null }).pipe(Effect.provide(context));
		})
	);
// A dispatch service that ignores Idempotency-Key. Its paged journal of consignment references
// returns a different shape from a write. Only the connector knows what 'booked' means.
const dispatch = {
	...manifest,
	integrations: {
		crm: {
			description: 'Dispatch journal',
			driver: 'http' as const,
			http: { base_url: 'https://dispatch.example' },
			webhook: { verify: { scheme: 'standard', secret: 'token' } }
		}
	}
};
const dispatchSource = `export default {model:{contacts:{bodies:{syncs:{crm:{
	read:function* ({cursor}, ctx) {
		const page = yield* ctx.request({method:'GET',path:'/movements',query:{from:cursor ?? 'start'}});
		return {cursor:page.resume,more:page.more,rows:page.moves.map(m=>({
			$id:m.waybill,$version:m.stamp,...(m.voided ? {$deleted:true} : {name:m.consignee})
		}))};
	},
	write:function* (changes, ctx) {
		if (!changes[0].reconcile)
			return yield* ctx.request({method:'POST',path:'/loads',
				body:changes.map(({row,$key})=>({consignee:row.name,ticket:$key}))});
		const entries = [];
		let page = 'start';
		while(page) {
			const part = yield* ctx.request({method:'GET',path:'/journal',query:{page}});
			entries.push(...part.events);
			page = part.next;
		}
		return changes.map(({row,$key})=>{
			const entry = entries.find(e=>e.ticket === $key);
			if (!entry || entry.state !== 'booked' || row.name !== entry.consignee) return null;
			return {id:row.id,$id:entry.waybill,$version:entry.stamp,$receipt:entry.ticket};
		});
	}
}}}}}};`;
const dispatchFixture = Effect.fnUntraced(function* (body = dispatchSource) {
	const f = yield* setupFor(dispatch, body);
	const log: string[] = [];
	const loads: {
		consignee: string;
		ticket: string;
		waybill: string;
		state: string;
		stamp: string;
	}[] = [];
	const request = Schema.Struct({
		method: Schema.String,
		path: Schema.String,
		body: Schema.optionalKey(
			Schema.Array(
				Schema.Struct({ consignee: Schema.String, ticket: Schema.optionalKey(Schema.String) })
			)
		),
		query: Schema.optionalKey(Schema.Struct({ page: Schema.String }))
	});
	let status = 200;
	f.t.fakes.links.answer = (_instance, input) =>
		Effect.gen(function* () {
			const op = yield* Schema.decodeUnknownEffect(request)(input).pipe(
				Effect.mapError(
					() => new FacilityFailure({ kind: 'invalid', message: 'Bad dispatch request' })
				)
			);
			log.push(op.method + ' ' + op.path + (op.query ? '/' + op.query.page : ''));
			if (op.method === 'POST' && op.path === '/loads') {
				for (const entry of op.body ?? [])
					loads.push({
						consignee: entry.consignee,
						ticket: entry.ticket ?? '',
						waybill: 'W-' + loads.length,
						state: 'booked',
						stamp: '7'
					});
				return yield* new FacilityFailure({
					kind: 'timeout',
					message: 'Dispatch accepted, connection lost'
				});
			}
			if (op.method !== 'GET' || op.path !== '/journal') return { status: 400 };
			if (status >= 400) return { status, retryAfter: 600 };
			const page = Number(op.query?.page) || 0;
			return {
				status,
				body: {
					events: loads.slice(page, page + 1),
					next: page + 1 < loads.length ? String(page + 1) : null
				}
			};
		});
	yield* f.act('create', [{ name: 'Dover' }, { name: 'York' }]);
	yield* f.handler('sync.deliver');
	expect(log).toEqual(['POST /loads']);
	expect(loads).toHaveLength(2);
	return {
		...f,
		loads,
		log,
		respond: (code: number) => {
			status = code;
		}
	};
});
const setup = setupFor(manifest, source).pipe(
	Scope.provide(fileScope),
	Effect.cached,
	Effect.runSync
);

describe('durable model sync', () => {
	it.live(
		'fans local and imported rows out to every active peer account, without echoing an inbound row',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					yield* f.t.db.write({
						text: `INSERT INTO sys_integration(id,integration,name,active)
				VALUES ('crm_peer','crm','Peer',true),('crm_paused','crm','Paused',false)`,
						params: []
					});
					yield* f.act('create', [{ name: 'Local fanout' }]);
					f.page({
						rows: [{ $id: 'remote-import', $version: '1', name: 'Imported fanout' }],
						cursor: 'fanout-1',
						more: false
					});
					yield* f.t.syncs.read('contacts.sync.crm', { instance: 'crm' });
					expect(
						yield* f.t.db.rows(Schema.Struct({ name: Schema.String, instance: Schema.String }), {
							text: `SELECT c.name,o.instance FROM sys_outbox o JOIN contacts c ON c.id::text=o.record
				WHERE c.name IN ('Local fanout','Imported fanout') ORDER BY c.name,o.instance`,
							params: []
						})
					).toEqual([
						{ name: 'Imported fanout', instance: 'crm_peer' },
						{ name: 'Local fanout', instance: 'crm' },
						{ name: 'Local fanout', instance: 'crm_peer' }
					]);
				})
			)
	);
	it.live(
		"a read's `where` on `$sync` finds the rows whose `$sync` answers it, over every connection",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					yield* f.t.db.write({
						text: "INSERT INTO sys_integration(id,integration,name,active) VALUES ('crm_peer','crm','Peer',true)",
						params: []
					});
					const names = ['Delivered', 'Recovered', 'Refused', 'Unsent', 'Waiting'];
					yield* f.act(
						'create',
						names.map((name) => ({ name }))
					);
					/** Settles a contact's queued deliveries: `crm`'s as `own`, its peer's as `peer`. */
					const settle = (name: string, own: string, peer: string) =>
						f.t.db.write({
							text: `UPDATE sys_outbox o SET status = CASE o.instance WHEN 'crm' THEN $2 ELSE $3 END FROM contacts c
						WHERE c.id::text = o.record AND c.name = $1 AND o.status = 'queued'`,
							params: [name, own, peer]
						});
					yield* settle('Delivered', 'acked', 'acked');
					yield* settle('Refused', 'acked', 'dead');
					yield* settle('Waiting', 'acked', 'sending');
					yield* f.t.db.write({
						text: "DELETE FROM sys_outbox WHERE record IN (SELECT id::text FROM contacts WHERE name = 'Unsent')",
						params: []
					});
					// a connection's later delivery stands for it: a refused one, then the change after it acknowledged
					yield* settle('Recovered', 'dead', 'acked');
					const recovered = (yield* f.rows()).find((row) => row.name === 'Recovered');
					if (recovered === undefined) throw new Error('Missing recovered contact');
					yield* f.act('update', [{ target: recovered.id, set: { note: 'Sent again' } }]);
					yield* settle('Recovered', 'acked', 'acked');
					const Found = Schema.Struct({
						contacts: Schema.Struct({
							rows: Schema.Array(
								Schema.Struct({
									name: Schema.String,
									$sync: Schema.Struct({
										crm: Schema.optionalKey(Schema.Struct({ status: Schema.String }))
									})
								})
							)
						})
					});
					const admin = yield* f.t.as(f.t.admin);
					const found = (where: object) =>
						admin.wire_query({ contacts: { where, fields: ['name'], order_by: 'name' } }).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Found)),
							Effect.map((answer) =>
								answer.contacts.rows.map((row) => [row.name, row.$sync.crm?.status ?? null])
							)
						);
					expect(yield* found({ $sync: { crm: { status: { eq: 'failed' } } } })).toEqual([
						['Refused', 'failed']
					]);
					expect(yield* found({ $sync: { crm: { status: { eq: 'pending' } } } })).toEqual([
						['Waiting', 'pending']
					]);
					expect(yield* found({ $sync: { crm: { status: { eq: 'ok' } } } })).toEqual([
						['Delivered', 'ok'],
						['Recovered', 'ok']
					]);
					expect(
						yield* found({ not: { $sync: { crm: { status: { in: ['ok', 'pending'] } } } } })
					).toEqual([
						['Refused', 'failed'],
						['Unsent', null]
					]);
					// Retire an older failed peer, a sole failed peer and the most recent write on one recovered connection.
					yield* f.t.db.write({
						text: `UPDATE sys_outbox o SET status='skipped', error='{"retired":{"by":"operator"}}'::jsonb
					FROM contacts c WHERE c.id::text=o.record AND
					((c.name='Refused' AND o.instance='crm_peer') OR
					 (c.name='Recovered' AND o.instance='crm' AND o.status='acked') OR c.name='Waiting')`,
						params: []
					});
					expect(yield* found({ $sync: { crm: { status: { eq: 'failed' } } } })).toEqual([
						['Recovered', 'failed']
					]);
					expect(yield* found({ $sync: { crm: { status: { eq: 'ok' } } } })).toEqual([
						['Delivered', 'ok'],
						['Refused', 'ok']
					]);
					expect(yield* found({ $sync: { crm: { status: { is_null: true } } } })).toEqual([
						['Unsent', null],
						['Waiting', null]
					]);
					const refused = yield* Effect.flip(
						admin.wire_query({ contacts: { where: { $sync: { mail: { status: { eq: 'ok' } } } } } })
					);
					expect(refused.message).toContain("no write sync 'mail' (it has crm)");
				})
			)
	);
	it.live(
		'a write reads its row through the model codecs, and changed names only declared fields',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const typed: EngineManifest = {
						...manifest,
						models: {
							contacts: {
								description: 'Contacts',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' },
									note: { kind: 'text', optional: true },
									visits: { kind: 'int' }
								}
							}
						},
						exposures: {
							contacts: {
								queries: { default: { contacts: { fields: 'all' } } },
								create: { columns: { contacts: ['name', 'note', 'visits'] } },
								syncs: { crm: { with: 'crm', policies: ['crm_sync'], read: true, write: true } }
							}
						}
					};
					const f = yield* setupFor(
						typed,
						`export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* () { return { rows: [], cursor: null, more: false }; },
	write: function* (changes, ctx) {
		const acks = [];
		for (const { op, row, changed } of changes) {
			acks.push(yield* ctx.request({ method: 'POST', path: '/contacts',
				body: { name: [op, typeof row.visits, row.visits, 'fus_search' in row, changed.join('+')].join(' ') } }));
		}
		return acks;
	}
} } } } } };`
					);
					yield* f.act('create', [{ name: 'Typed', visits: 0 }]);
					yield* f.handler('sync.deliver');
					expect(f.calls.map((call) => call.body?.name)).toEqual([
						'create number 0 false name+note+visits'
					]);
				})
			)
	);
	it.live('an approved change sends what its request changed, a reference included', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const asked: EngineManifest = {
					...manifest,
					relationships: { 'contacts.owner': { to: 'sys_user', optional: true } },
					exposures: {
						contacts: {
							queries: { default: { contacts: { fields: 'all' } } },
							create: { columns: { contacts: ['name', 'note'] } },
							update: { columns: { contacts: ['name', 'note', 'owner'] } },
							syncs: { crm: { with: 'crm', policies: ['crm_sync'], read: true, write: true } }
						}
					},
					policies: {
						...manifest.policies,
						asker: {
							description: 'Asks for an owner',
							grants: { contacts: { queries: { default: {} }, update: { verdict: true } } }
						}
					}
				};
				const f = yield* setupFor(
					asked,
					`export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* () { return { rows: [], cursor: null, more: false }; },
	write: function* (changes, ctx) {
		const acks = [];
		for (const { op, changed } of changes)
			acks.push(yield* ctx.request({ method: 'POST', path: '/contacts', body: { name: op + ' ' + changed.join('+') } }));
		return acks;
	}
} } } } }, policy: { asker: { grants: { contacts: { update: { verdict: function* (changes, ctx) {
	return ctx.approve({ steps: [{ name: 'Owner', users: changes.map(({ after }) => after.owner) }] });
} } } } } } };`
				);
				const asker = randomUUID(),
					admin = f.t.admin;
				if (admin.actor.kind !== 'member') throw new Error('Expected member admin');
				yield* f.t.db.write({
					text: "INSERT INTO sys_user (id, name, kind) VALUES ($1, 'Asker', 'staff')",
					params: [asker]
				});
				yield* f.act('create', [{ name: 'Asked about', note: 'Kept' }]);
				yield* f.handler('sync.deliver');
				const [row] = yield* f.rows();
				if (row === undefined) throw new Error('Missing contact');
				f.calls.length = 0;
				const key = randomUUID(),
					now = f.t.clock.now();
				const held = (yield* Context.get(f.context, Callables).acts(
					one_act({
						model: 'contacts',
						verb: 'update',
						input: [{ target: row.id, set: { owner: admin.actor.id } }],
						authority: yield* compile_authority(
							asked,
							{
								actor: { ...admin.actor, id: asker, admin: false },
								policies: ['asker'],
								admin: false
							},
							asker
						),
						key,
						issuedAt: now,
						invocationId: key,
						bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
					})
				)).outcome;
				if (held.kind !== 'pending_approval') throw new Error(JSON.stringify(held));
				yield* f.handler('sync.deliver');
				expect(f.calls).toEqual([]);
				yield* Context.get(f.context, Approvals).decide({
					request_id: held.request_id,
					decision: 'approve',
					authority: yield* Context.get(f.context, Identity).authority(admin),
					now
				});
				yield* f.handler('sync.deliver');
				expect(f.calls.map((call) => call.body?.name)).toEqual(['update owner']);
			})
		)
	);
	it.live(
		'inbound remote sync keeps pending approvals in flight, updates unmodified fields directly, and rebases the approval base',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const approver = randomUUID();
					const asked = {
						...manifest,
						policies: {
							...manifest.policies,
							asker: {
								description: 'Asks for edits',
								grants: {
									contacts: {
										queries: { default: {} },
										update: { fields: ['name', 'note'], verdict: true as const }
									},
									sys_user: { queries: { default: {} } }
								}
							}
						}
					};
					const f = yield* setupFor(
						asked,
						`export default {
	policy: { asker: { grants: { contacts: { update: { verdict: function* (changes, ctx) {
		if (changes[0]?.after?.name === 'Resubmitted 2' && changes[0]?.before?.name !== 'SOT 2')
			return ctx.refuse('expected rebased SOT before');
		return ctx.approve({ steps: [{ name: 'Review', users: [${JSON.stringify(approver)}] }] });
	} } } } } },
	model: { contacts: { bodies: { syncs: { crm: {
		read: function* ({ cursor }, ctx) {
			return yield* ctx.request({ method: 'GET', path: '/pages', query: cursor ? { cursor } : {} });
		},
		write: function* (changes, ctx) {
			const c = changes[0];
			yield* ctx.request({ method: 'POST', path: '/contacts', body: { name: c.changed.join(',') + '|' + c.row.name + '|' + (c.row.note ?? '') } });
			return changes.map(({ row }) => ({ id: row.id, $id: 'remote-' + row.id }));
		}
	} } } } }
};`
					);
					const asker = randomUUID(),
						admin = f.t.admin;
					if (admin.actor.kind !== 'member') throw new Error('Expected member admin');
					yield* f.t.db.write({
						text: "INSERT INTO sys_user (id, name, kind) VALUES ($1, 'Asker', 'staff'), ($2, 'Approver', 'staff')",
						params: [asker, approver]
					});
					const askerAuth = yield* compile_authority(
						asked,
						{
							actor: { ...admin.actor, id: asker, admin: false },
							policies: ['asker'],
							admin: false
						},
						asker
					);
					const approverAuth = yield* compile_authority(
						asked,
						{ actor: { ...admin.actor, id: approver, admin: true }, policies: [], admin: true },
						approver
					);
					const adminAuth = yield* Context.get(f.context, Identity).authority(admin);
					const now = f.t.clock.now();
					const bindings = { now, today: now.slice(0, 10), tz: 'UTC' };
					const readContact = (id: string) =>
						f.t.db.rows(
							Schema.Struct({
								id: Schema.String,
								name: Schema.String,
								note: Schema.NullOr(Schema.String)
							}),
							{
								text: 'SELECT id::text AS id, name, note FROM contacts WHERE id = $1::uuid',
								params: [id]
							}
						);

					// Seed 3 synced contacts from remote SOT
					f.page({
						rows: [
							{ $id: 'c-1', $version: '1', name: 'Original 1', note: 'Note 1' },
							{ $id: 'c-2', $version: '1', name: 'Original 2', note: 'Note 2' },
							{ $id: 'c-3', $version: '1', name: 'Original 3', note: 'Note 3' }
						],
						cursor: 'v1',
						more: false
					});
					yield* f.t.syncs.read('contacts.sync.crm');
					const seeded = yield* f.rows();
					const c1 = seeded.find((r) => r.name === 'Original 1');
					const c2 = seeded.find((r) => r.name === 'Original 2');
					const c3 = seeded.find((r) => r.name === 'Original 3');
					if (!c1 || !c2 || !c3) throw new Error('Missing seeded contacts');

					// 1. Open pending approval editing ONLY `name` on c1, c2, and c3
					const propose = (id: string, name: string) =>
						Context.get(f.context, Callables).acts(
							one_act({
								model: 'contacts',
								verb: 'update',
								input: [{ target: id, set: { name } }],
								authority: askerAuth,
								key: randomUUID(),
								issuedAt: now,
								invocationId: randomUUID(),
								bindings
							})
						);
					const h1 = (yield* propose(c1.id, 'Proposed 1')).outcome;
					const h2 = (yield* propose(c2.id, 'Proposed 2')).outcome;
					const h3 = (yield* propose(c3.id, 'Proposed 3')).outcome;
					if (
						h1.kind !== 'pending_approval' ||
						h2.kind !== 'pending_approval' ||
						h3.kind !== 'pending_approval'
					)
						throw new Error('Expected pending approvals');

					// 2. Remote SOT updates:
					//    - c1: moves BOTH `name` (conflicting: Original 1 -> SOT 1) AND `note` (unmodified: Note 1 -> SOT Note 1)
					//    - c2: moves BOTH `name` (conflicting: Original 2 -> SOT 2) AND `note` (unmodified: Note 2 -> SOT Note 2)
					//    - c3: converges `name` to 'Proposed 3' (matching local proposal!)
					f.page({
						rows: [
							{ $id: 'c-1', $version: '2', name: 'SOT 1', note: 'SOT Note 1' },
							{ $id: 'c-2', $version: '2', name: 'SOT 2', note: 'SOT Note 2' },
							{ $id: 'c-3', $version: '2', name: 'Proposed 3' }
						],
						cursor: 'v2',
						more: false
					});
					yield* f.t.syncs.read('contacts.sync.crm');

					// Unmodified `note` landed immediately on live row; locally edited `name` stayed proposed; no outbound leak
					expect(yield* readContact(c1.id)).toEqual([
						{ id: c1.id, name: 'Proposed 1', note: 'SOT Note 1' }
					]);
					expect(yield* readContact(c2.id)).toEqual([
						{ id: c2.id, name: 'Proposed 2', note: 'SOT Note 2' }
					]);
					expect(yield* readContact(c3.id)).toEqual([
						{ id: c3.id, name: 'Proposed 3', note: 'Note 3' }
					]);
					yield* f.handler('sync.deliver');
					expect(f.calls).toEqual([]);

					const readable = (refs: readonly (readonly [string, string])[]) =>
						Effect.succeed(refs.map(() => true));
					// Approval stayed Pending and Change card shows the raised SOT base (`SOT 1 -> Proposed 1`), never `note`
					const view1 = yield* Context.get(f.context, Approvals).view(
						h1.request_id,
						adminAuth,
						readable
					);
					expect(view1._tag).toBe('Some');
					if (view1._tag === 'Some') {
						expect(view1.value.status).toBe('Pending');
						expect(view1.value.records[0]?.changes).toEqual([
							{ field: 'name', before: 'SOT 1', after: 'Proposed 1' }
						]);
					}
					// Convergent c3 now has zero diff in the Change card because SOT caught up to the proposal
					const view3 = yield* Context.get(f.context, Approvals).view(
						h3.request_id,
						adminAuth,
						readable
					);
					expect(view3._tag).toBe('Some');
					if (view3._tag === 'Some') {
						expect(view3.value.status).toBe('Pending');
						expect(view3.value.records[0]?.changes).toEqual([]);
					}

					// 3. Rejecting h1 restores SOT's new base (`SOT 1`, `SOT Note 1`), NOT stale `Original 1`
					const rejected1 = yield* Context.get(f.context, Approvals).decide({
						request_id: h1.request_id,
						decision: 'reject',
						reason: 'Keep SOT',
						authority: approverAuth,
						now
					});
					expect(rejected1).toMatchObject({ kind: 'decided', status: 'Rejected' });
					expect(yield* readContact(c1.id)).toEqual([
						{ id: c1.id, name: 'SOT 1', note: 'SOT Note 1' }
					]);

					// 4. Rejecting convergent h3 preserves SOT's `Proposed 3` instead of reverting to `Original 3`
					const rejected3 = yield* Context.get(f.context, Approvals).decide({
						request_id: h3.request_id,
						decision: 'reject',
						reason: 'Already synced',
						authority: approverAuth,
						now
					});
					expect(rejected3).toMatchObject({ kind: 'decided', status: 'Rejected' });
					expect(yield* readContact(c3.id)).toEqual([
						{ id: c3.id, name: 'Proposed 3', note: 'Note 3' }
					]);

					// 5. Requesting changes and resubmitting h2 passes the rebased SOT (`SOT 2`) as `before` to the verdict,
					//    and approving commits `Resubmitted 2` + `SOT Note 2` with outbound sync reporting ONLY `changed: ['name']`
					const reqChanges2 = yield* Context.get(f.context, Approvals).decide({
						request_id: h2.request_id,
						decision: 'request_changes',
						reason: 'Adjust name',
						authority: approverAuth,
						now
					});
					expect(reqChanges2).toMatchObject({ kind: 'decided', status: 'ChangesRequested' });
					const resub2 = (yield* propose(c2.id, 'Resubmitted 2')).outcome;
					expect(resub2).toMatchObject({ kind: 'pending_approval', request_id: h2.request_id });
					const approved2 = yield* Context.get(f.context, Approvals).decide({
						request_id: h2.request_id,
						decision: 'approve',
						authority: approverAuth,
						now
					});
					expect(approved2).toMatchObject({ kind: 'decided', status: 'Approved' });
					expect(yield* readContact(c2.id)).toEqual([
						{ id: c2.id, name: 'Resubmitted 2', note: 'SOT Note 2' }
					]);
					yield* f.handler('sync.deliver');
					expect(f.calls.map((call) => call.body?.name)).toEqual(['name|Resubmitted 2|SOT Note 2']);

					// 6. Remote SOT delete removes a held record immediately, and rejecting never resurrects it
					const h4 = (yield* propose(c1.id, 'Proposed Again')).outcome;
					if (h4.kind !== 'pending_approval')
						throw new Error('Expected pending approval for delete test');
					f.page({
						rows: [{ $id: 'c-1', $version: '3', $deleted: true }],
						cursor: 'v3',
						more: false
					});
					yield* f.t.syncs.read('contacts.sync.crm');
					expect(yield* readContact(c1.id)).toEqual([]);
					const rejected4 = yield* Context.get(f.context, Approvals).decide({
						request_id: h4.request_id,
						decision: 'reject',
						reason: 'Deleted in SOT',
						authority: approverAuth,
						now
					});
					expect(rejected4).toMatchObject({ kind: 'decided', status: 'Rejected' });
					expect(yield* readContact(c1.id)).toEqual([]);
				})
			)
	);
	it.live(
		'a delete a database refuses brings its row back; an edit it refuses stays for a person',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(
						{ ...manifest, integrations: { crm: { description: 'CRM', driver: 'sqlserver' } } },
						`export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* () { return { rows: [], cursor: null, more: false }; },
	write: function* (changes) {
		return changes.map(({ op, row }) => op === 'create' ? { id: row.id, $id: 'remote-' + row.id }
			: { id: row.id, failed: { kind: 'invalid', message: 'Not allowed' } });
	}
} } } } } };`
					);
					yield* f.act('create', [{ name: 'Deleted' }, { name: 'Edited' }]);
					yield* f.handler('sync.deliver');
					const named = new Map((yield* f.rows()).map((row) => [row.name, row.id]));
					yield* f.act('delete', [{ target: named.get('Deleted') ?? null }]);
					yield* f.act('update', [
						{ target: named.get('Edited') ?? null, set: { name: 'Edited here' } }
					]);
					expect((yield* f.rows()).map((row) => row.name)).toEqual(['Edited here']);
					yield* f.handler('sync.deliver');
					expect(new Map((yield* f.rows()).map((row) => [row.name, row.id]))).toEqual(
						new Map([
							['Deleted', named.get('Deleted')],
							['Edited here', named.get('Edited')]
						])
					);
				})
			)
	);
	it.live('refuses inbound updates and deletes of a locked row atomically with the sync page', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const contacts = manifest.models.contacts;
				if (contacts === undefined) throw new Error('Missing contact fixture');
				const f = yield* setupFor(
					{
						...manifest,
						models: {
							contacts: {
								...contacts,
								locks: { frozen: { where: { name: { eq: 'Locked contact' } }, except: ['note'] } }
							}
						}
					},
					source
				);
				f.page({
					rows: [{ $id: 'locked', $version: '1', name: 'Locked contact' }],
					cursor: 'locked-1',
					more: false
				});
				yield* f.t.syncs.read('contacts.sync.crm');
				const [contact] = yield* f.rows();
				if (contact === undefined) throw new Error('Missing imported locked contact');
				expect(
					(yield* f.act('update', [
						{ target: contact.id, set: { note: 'Local note awaiting delivery' } }
					])).outcome
				).toMatchObject({ kind: 'committed' });
				const checkpoint = f.t.db.value(
					Schema.Struct({
						contacts: Schema.Array(Schema.Json),
						state: Schema.Json,
						replicas: Schema.Array(Schema.Json),
						history: Schema.Array(Schema.Json),
						outbox: Schema.Array(Schema.Json)
					}),
					{
						text: `SELECT jsonb_build_object(
					'contacts', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.id), '[]'::jsonb) FROM contacts c),
					'state', (SELECT to_jsonb(s) - 'health' FROM sys_sync s WHERE s.instance='crm' AND s.sync='contacts.sync.crm'),
					'replicas', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]'::jsonb) FROM sys_sync_row r WHERE r.instance='crm' AND r.sync='contacts.sync.crm'),
					'history', (SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY h.revision), '[]'::jsonb) FROM fus_history h WHERE h.collection='contacts' AND h.record=$1::uuid),
					'outbox', (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.seq), '[]'::jsonb) FROM sys_outbox o WHERE o.model='contacts')
				)`,
						params: [contact.id]
					}
				);
				const before = yield* checkpoint;
				expect(before.state).toMatchObject({ cursor: 'locked-1', version: 1 });
				expect(before.replicas).toMatchObject([
					{ record: contact.id, remote_id: 'locked', remote_version: '1' }
				]);
				expect(before.history).toMatchObject([{ op: 'create' }, { op: 'update' }]);
				expect(before.outbox).toMatchObject([
					{ status: 'queued', image: { note: 'Local note awaiting delivery' } }
				]);
				const attempts: readonly { row: Json; cursor: string }[] = [
					{ row: { $id: 'locked', $version: '2', name: 'Overwritten' }, cursor: 'blocked-update' },
					{ row: { $id: 'locked', $version: '3', $deleted: true }, cursor: 'blocked-delete' }
				];
				for (const attempt of attempts) {
					f.page({
						rows: [
							{ $id: `sibling-${attempt.cursor}`, $version: '1', name: 'Must not be imported' },
							attempt.row
						],
						cursor: attempt.cursor,
						more: false
					});
					expect(yield* f.t.syncs.read('contacts.sync.crm').pipe(Effect.flip)).toMatchObject({
						code: 'locked'
					});
					expect(yield* checkpoint).toEqual(before);
					expect(
						yield* f.t.db.value(Schema.Json, {
							text: "SELECT health FROM sys_sync WHERE instance='crm' AND sync='contacts.sync.crm'",
							params: []
						})
					).toMatchObject({ state: 'attention', code: 'locked' });
				}
				expect(f.calls).toEqual([]);
				expect(f.accepted.size).toBe(0);
			})
		)
	);
	it.live(
		"a sync page is admitted, planned and its effects queued as one holder: the system identity holding the sync's policies",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const contacts = manifest.exposures.contacts;
					if (contacts === undefined) throw new Error('Missing contact exposure');
					const f = yield* setupFor(
						{
							...manifest,
							exposures: {
								contacts: {
									...contacts,
									create: { columns: { contacts: ['name', 'note'] }, effect: true }
								}
							}
						},
						source
					);
					f.page({
						rows: [{ $id: 'effected', $version: '1', name: 'Effected contact' }],
						cursor: 'effected-1',
						more: false
					});
					yield* f.t.syncs.read('contacts.sync.crm', { instance: 'crm' });
					const runs = yield* f.t.db.rows(
						Schema.Struct({ actor: Schema.String, depth: Schema.Number, starter: Schema.Json }),
						{
							text: "SELECT actor, depth, starter FROM sys_run WHERE automation = 'contacts.effect.create'",
							params: []
						}
					);
					expect(runs).toMatchObject([
						{
							depth: 0,
							starter: {
								admin: false,
								policies: ['crm_sync'],
								actor: { kind: 'system', by: { sync: 'contacts.sync.crm', instance: 'crm' } }
							}
						}
					]);
				})
			)
	);
	it.live(
		'a large page commits as bounded statements of one transaction, its cursor and id map in the last',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const gates: number[] = [];
					let stale = false;
					const f = yield* setupFor(manifest, source, (db) => ({
						...db,
						transaction: (batch) =>
							Effect.gen(function* () {
								// every statement of a split act opens or follows its gate; one statement names none
								gates.push(
									batch.statements.filter((statement) => statement.text.includes("'fuselage.gate'"))
										.length
								);
								if (stale)
									yield* db.write({
										text: 'UPDATE sys_sync SET version = version + 1',
										params: []
									});
								return yield* db.transaction(batch);
							})
					}));
					// within a read's row cap, past a statement's bytes (1 MiB): 600 rows of 2 KiB
					const page = (prefix: string) =>
						f.page({
							rows: Array.from({ length: 600 }, (_, i) => ({
								$id: `${prefix}-${i}`,
								$version: '1',
								name: `${prefix} ${i}`,
								note: 'x'.repeat(2_000)
							})),
							cursor: `${prefix}-cursor`,
							more: false
						});
					const state = (prefix: string) =>
						f.t.db.value(
							Schema.Struct({
								rows: Schema.Number,
								acked: Schema.Number,
								transactions: Schema.Number,
								cursor: Schema.Json
							}),
							{
								text: `SELECT jsonb_build_object('rows', (SELECT count(*)::int FROM contacts WHERE name LIKE $1::text || ' %'),
					'acked', (SELECT count(*)::int FROM contacts c JOIN sys_sync_row r ON r.record = c.id::text
						WHERE c.name LIKE $1::text || ' %' AND r.remote_id = $1::text || '-' || substr(c.name, length($1::text) + 2) AND r.acked_revision = c.revision),
					'transactions', (SELECT count(DISTINCT x)::int FROM (SELECT xmin::text AS x FROM contacts WHERE name LIKE $1::text || ' %'
						UNION SELECT xmin::text FROM sys_sync_row WHERE remote_id LIKE $1::text || '-%') t),
					'cursor', (SELECT cursor FROM sys_sync WHERE sync = 'contacts.sync.crm' AND instance = 'crm'))`,
								params: [prefix]
							}
						);
					page('bulk');
					yield* f.t.syncs.read('contacts.sync.crm', { instance: 'crm' });
					expect(gates).toContain(2);
					// the last statement's id map acknowledges the first statement's rows at the revision they hold
					expect(yield* state('bulk')).toEqual({
						rows: 600,
						acked: 600,
						transactions: 1,
						cursor: 'bulk-cursor'
					});

					// the cursor compare-and-set fails in the last statement: the earlier statement's rows go with it
					stale = true;
					page('late');
					yield* f.t.syncs.read('contacts.sync.crm', { instance: 'crm' }).pipe(Effect.exit);
					stale = false;
					expect(yield* state('late')).toEqual({
						rows: 0,
						acked: 0,
						transactions: 0,
						cursor: 'bulk-cursor'
					});
				})
			)
	);
	it('compares versions exactly and caps retry delays', () => {
		expect(remoteVersionNewer('9007199254740993', '9007199254740992')).toBe(true);
		expect(remoteVersionNewer('9007199254740992', '9007199254740993')).toBe(false);
		expect(remoteVersionNewer('2026-10-24T08:01:00Z', '2026-10-24T08:02:00Z')).toBe(false);
		expect(retryDelay(8, [60_000, 300_000, 900_000, 1_800_000, 3_600_000], 3_600_000)).toBe(
			3_600_000
		);
	});
	it.live(
		'retries a timed-out create with the same key, acknowledges once, and rolls back refused updates and conflicts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup;
					yield* f.fresh();
					f.mode('timeout');
					yield* f.act('create', [{ name: 'Accepted' }]);
					yield* f.handler('sync.deliver');
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					expect(f.accepted.size).toBe(1);
					expect(f.calls).toHaveLength(2);
					expect(f.calls[0]?.headers?.['idempotency-key']).toBe(
						f.calls[1]?.headers?.['idempotency-key']
					);
					const named = (name: string) =>
						f.rows().pipe(Effect.map((rows) => rows.filter((r) => r.name === name)));
					const [row] = yield* named('Accepted');
					if (row === undefined) throw new Error('Missing contact');
					f.mode('refuse');
					yield* f.act('update', [{ target: row.id, set: { name: 'Refused' } }]);
					yield* f.handler('sync.deliver');
					expect((yield* named('Accepted'))[0]?.name).toBe('Accepted');
					expect(f.calls.at(-1)?.headers?.['If-Match']).toBe('1');
					f.mode('conflict');
					yield* f.act('update', [{ target: row.id, set: { name: 'Conflicting' } }]);
					yield* f.handler('sync.deliver');
					expect((yield* named('Accepted'))[0]?.name).toBe('Accepted');
					expect(yield* f.syncs.health('crm')).toMatchObject({ failed: 2 });
				})
			)
	);
	for (const count of [1, 2, 3]) {
		it.live(
			`reconciles ${count} writes after losing each acknowledgement and replacing the worker`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const f = yield* setupFor(manifest, source);
						const input = Array.from({ length: count }, (_, i) => ({ name: `record-${i}` }));
						yield* f.act('create', input);
						for (let i = 1; i <= count; i++) {
							f.mode('timeout');
							yield* f.handler('sync.deliver');
							expect(f.accepted.size).toBe(i);
							f.t.clock.advance('1h');
						}
						yield* replaceWorker(f, manifest, source);
						yield* f.handler('sync.deliver');
						const keys = f.calls.map((op) => op.headers?.['idempotency-key']);
						const final = keys.slice(-count);
						expect(new Set(final).size).toBe(count);
						for (const key of final) expect(key).toEqual(expect.any(String));
						expect(keys).toEqual([...input.flatMap((_, i) => final.slice(0, i + 1)), ...final]);
						expect(f.accepted.size).toBe(count);
						const acks = yield* f.t.db.rows(
							Schema.Struct({ name: Schema.String, remote_id: Schema.String }),
							{
								text: `SELECT c.name,r.remote_id FROM contacts c JOIN sys_sync_row r ON r.record=c.id::text
						WHERE r.acked_revision=c.revision ORDER BY c.name`,
								params: []
							}
						);
						expect(acks.map((a) => a.name)).toEqual(input.map((a) => a.name));
						for (const ack of acks) {
							const first = f.calls.find((op) => op.body?.name === ack.name);
							expect(ack.remote_id).toBe(
								f.accepted.get(String(first?.headers?.['idempotency-key']))?.$id
							);
						}
					})
				)
		);
	}
	it.live(
		'reassembles a split retry without adding unrelated writes or duplicating a remote record',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					yield* f.act('create', [{ name: 'A' }, { name: 'B' }]);
					for (const wait of ['2min', '6min']) {
						f.mode('timeout');
						yield* f.handler('sync.deliver');
						f.t.clock.advance(wait);
					}
					const original = f.calls.slice(1);
					expect(original).toHaveLength(2);
					// Only the second write is due when another record joins the queue.
					yield* f.t.db.write({
						text: `UPDATE sys_outbox SET next_attempt_at=$1::timestamptz + interval '1 minute'
					WHERE seq=(SELECT min(seq) FROM sys_outbox)`,
						params: [f.t.clock.now()]
					});
					yield* f.act('create', [{ name: 'C' }]);
					yield* f.handler('sync.deliver');
					expect(f.calls.slice(3).map((r) => r.body?.name)).toEqual(['C']);
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					yield* f.handler('sync.deliver');
					expect(f.calls.slice(4)).toEqual(original);
					expect(f.accepted.size).toBe(3);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					expect(
						yield* f.t.db.value(Schema.Int, {
							text: 'SELECT count(DISTINCT remote_id)::int FROM sys_sync_row WHERE acked_revision IS NOT NULL',
							params: []
						})
					).toBe(3);
				})
			)
	);
	it.live(
		'holds a changed replay for reconciliation before reusing a key or reporting success',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					yield* f.act('create', [{ name: 'Original' }]);
					f.mode('timeout');
					yield* f.handler('sync.deliver');
					expect(f.accepted.size).toBe(1);
					yield* f.t.db.write({
						text: `UPDATE sys_outbox SET image=image || '{"name":"Different"}'::jsonb`,
						params: []
					});
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					expect(f.calls).toHaveLength(1);
					expect(yield* f.syncs.dead_letters('crm')).toMatchObject([
						{ message: expect.stringMatching(/reconcile/i) }
					]);
					expect(yield* f.rows()).toMatchObject([{ name: 'Original' }]);
					expect(
						yield* f.t.db.value(Schema.Int, {
							text: 'SELECT count(*)::int FROM sys_sync_row',
							params: []
						})
					).toBe(0);
					yield* f.t.db.write({
						text: `UPDATE sys_outbox SET image=image || '{"name":"Original"}'::jsonb`,
						params: []
					});
					yield* f.syncs.replay('crm').pipe(Effect.provide(f.context));
					yield* f.handler('sync.deliver');
					expect(f.calls).toHaveLength(2);
					expect(f.calls[1]).toEqual(f.calls[0]);
					expect(f.accepted.size).toBe(1);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
				})
			)
	);
	it.live(
		'two replacement workers recover a batch accepted before a local crash, even after a batch size change',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let interruptions = 0,
						fingerprints = 0;
					const f = yield* setupFor(manifest, source, (db) => ({
						...db,
						write: (statement, lock) => {
							if (statement.text.includes('UPDATE sys_outbox o SET result'))
								fingerprints +=
									JSON.stringify(statement.params).match(/[0-9a-f]{64}/g)?.length ?? 0;
							if (statement.text.includes('CASE WHEN s.identity_conflict') && interruptions < 2) {
								interruptions++;
								return Effect.interrupt;
							}
							return db.write(statement, lock);
						}
					}));
					const contacts = manifest.exposures.contacts,
						crm = contacts?.syncs?.crm;
					if (!contacts || !crm) throw new Error('Missing contact sync');
					const reduced = {
						...manifest,
						exposures: {
							contacts: {
								...contacts,
								syncs: { crm: { ...crm, batch: 1 } }
							}
						}
					};
					const boot = () => replaceWorker(f, reduced, source);
					// Even the old 32-row claim floor would split this replay after reducing the declared batch size.
					const input = Array.from({ length: 33 }, (_, index) => ({ name: 'Contact-' + index }));
					yield* f.act('create', input);
					expect(Exit.isFailure(yield* Effect.exit(f.handler('sync.deliver')))).toBe(true);
					expect(interruptions).toBe(1);
					expect(f.accepted.size).toBe(input.length);
					const attempts = f.calls.slice();
					const pending = () =>
						f.t.db.rows(Schema.Struct({ status: Schema.String, result: Schema.Json }), {
							text: 'SELECT status,result FROM sys_outbox ORDER BY seq',
							params: []
						});
					const held = yield* pending();
					expect(held.map((row) => row.status)).toEqual(input.map(() => 'sending'));
					expect(JSON.stringify(held)).not.toMatch(/Contact-/);
					expect(Exit.isFailure(yield* Effect.exit(boot()))).toBe(true);
					expect(interruptions).toBe(2);
					expect(yield* pending()).toEqual(held);
					yield* boot();
					expect(f.calls).toEqual([...attempts, ...attempts, ...attempts]);
					expect(f.accepted.size).toBe(input.length);
					expect(yield* pending()).toEqual(
						[...f.accepted.values()].map((result) => ({ status: 'acked', result }))
					);
					// One batch identifier and one new digest per mutation, including across both restarts.
					expect(fingerprints).toBe(2 * input.length);
				})
			)
	);
	it.live(
		'retries only the explicitly refused item from a bulk HTTP answer under a fresh key',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(
						manifest,
						`export default {model:{contacts:{bodies:{syncs:{crm:{
				write:function* (changes, ctx) {
					return yield* ctx.request({method:'POST',path:'/bulk',body:changes.map(({row})=>row.name)});
				}
			}}}}}};`
					);
					const ledger = new Map<string, Json>();
					const requests: (readonly string[])[] = [];
					const bulk = Schema.Struct({
						headers: Schema.Struct({ 'idempotency-key': Schema.String }),
						body: Schema.Array(Schema.String)
					});
					f.t.fakes.links.answer = (_instance, input) =>
						Effect.gen(function* () {
							const { headers, body } = yield* Schema.decodeUnknownEffect(bulk)(input).pipe(
								Effect.mapError(
									() => new FacilityFailure({ kind: 'invalid', message: 'Invalid request' })
								)
							);
							requests.push(body);
							const key = headers['idempotency-key'];
							const result =
								ledger.get(key) ??
								body.map((name) =>
									name === 'Later' && requests.length === 1
										? { failed: { kind: 'upstream', message: 'Try later' } }
										: { $id: name }
								);
							ledger.set(key, result);
							return { status: 200, body: result };
						});
					yield* f.act('create', [{ name: 'Now' }, { name: 'Later' }]);
					yield* f.handler('sync.deliver');
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 1, dead: 0 });
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					expect(requests[1]).toEqual(['Later']);
					expect(ledger.size).toBe(2);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					expect(
						yield* f.t.db.rows(Schema.Struct({ remote_id: Schema.String }), {
							text: 'SELECT remote_id FROM sys_sync_row ORDER BY remote_id',
							params: []
						})
					).toEqual([{ remote_id: 'Later' }, { remote_id: 'Now' }]);
				})
			)
	);
	it.live('keeps both local records when only the second provider call is refused', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(manifest, source);
				yield* f.act('create', [{ name: 'First' }, { name: 'Second' }]);
				f.mode('timeout');
				yield* f.handler('sync.deliver');
				f.mode('refuse');
				f.t.clock.advance('2min');
				yield* f.handler('sync.deliver');
				expect(f.accepted.size).toBe(1);
				expect(yield* f.rows()).toHaveLength(2);
				expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 2 });
			})
		)
	);
	it.live(
		'recovers dispatch receipts using paged GETs after a timeout, throttling and two replacements',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* dispatchFixture();
					f.respond(429);
					yield* replaceWorker(f, dispatch, dispatchSource);
					expect(f.log).toEqual(['POST /loads', 'GET /journal/start']);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 2, dead: 0 });
					f.respond(200);
					f.t.clock.advance('7min');
					yield* f.handler('sync.deliver');
					expect(f.log).toHaveLength(2);
					yield* replaceWorker(f, dispatch, dispatchSource);
					yield* f.handler('sync.deliver');
					expect(f.log).toEqual([
						'POST /loads',
						'GET /journal/start',
						'GET /journal/start',
						'GET /journal/1'
					]);
					expect(new Set(f.loads.map((item) => item.ticket)).size).toBe(2);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					const actual = yield* f.t.db.rows(
						Schema.Struct({
							name: Schema.String,
							remote_id: Schema.String,
							version: Schema.String
						}),
						{
							text: 'SELECT name, remote_id, remote_version AS version FROM contacts c JOIN sys_sync_row s ON c.id::text = s.record WHERE s.acked_revision = c.revision ORDER BY name',
							params: []
						}
					);
					expect(actual).toEqual(
						f.loads
							.map((row) => ({ name: row.consignee, remote_id: row.waybill, version: row.stamp }))
							.sort((a, b) => a.name.localeCompare(b.name))
					);
				})
			)
	);
	it.live(
		'counts echoed references once per provider record even when journal pages arrive in reverse order',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* dispatchFixture();
					for (const row of f.loads.reverse()) Object.assign(row, { clientReference: row.ticket });
					yield* replaceWorker(f, dispatch, dispatchSource);
					yield* f.handler('sync.deliver');
					expect(f.log).toEqual(['POST /loads', 'GET /journal/start', 'GET /journal/1']);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					const linked = yield* f.t.db.rows(
						Schema.Struct({ name: Schema.String, waybill: Schema.String }),
						{
							text: 'SELECT name, remote_id AS waybill FROM contacts c JOIN sys_sync_row s ON c.id::text = s.record WHERE s.acked_revision = c.revision ORDER BY name',
							params: []
						}
					);
					expect(linked).toEqual(
						f.loads
							.map(({ consignee: name, waybill }) => ({ name, waybill }))
							.sort((a, b) => a.name.localeCompare(b.name))
					);
				})
			)
	);
	for (const fault of [
		'missing',
		'ambiguous',
		'pending',
		'wrong identity',
		'revoked',
		'no read',
		'changed payload',
		'wrong version',
		'shared identity',
		'changed consignee',
		'uncorroborated reference',
		'accepted only'
	] as const)
		it.live(`holds uncertain dispatch receipts on ${fault} without reissuing the mutation`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					let body = dispatchSource;
					if (fault === 'wrong identity')
						body = body.replace('$id:entry.waybill', '$id:"invented"');
					if (fault === 'wrong version')
						body = body.replace('$version:entry.stamp', '$version:"invented"');
					if (fault === 'uncorroborated reference')
						body = body.replace('$receipt:entry.ticket', '$receipt:"invented"');
					if (fault === 'no read')
						body = body.replace(
							'const entries = [];',
							'return changes.map(({row,$key})=>({id:row.id,$id:"invented",$receipt:$key}));'
						);
					const f = yield* dispatchFixture(body);
					const first = f.loads[0];
					if (!first) throw new Error('Missing load');
					if (fault === 'missing') f.loads.pop();
					if (fault === 'ambiguous') f.loads.push({ ...first, waybill: 'W-copy' });
					if (fault === 'pending') first.state = 'pending';
					if (fault === 'revoked') f.respond(403);
					if (fault === 'accepted only') f.respond(202);
					if (fault === 'changed consignee') first.consignee = 'Changed';
					if (fault === 'shared identity') for (const row of f.loads) row.waybill = first.waybill;
					if (fault === 'changed payload')
						yield* f.t.db.write({
							text: `UPDATE sys_outbox SET image=image || '{"name":"Changed"}'::jsonb`,
							params: []
						});
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					expect(f.log.filter((op) => op.startsWith('POST'))).toHaveLength(1);
					if (fault !== 'changed payload' && fault !== 'no read')
						expect(f.log[1]).toEqual('GET /journal/start');
					else expect(f.log).toHaveLength(1);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 2 });
					expect(yield* f.rows()).toHaveLength(2);
					expect(
						yield* f.t.db.value(Schema.Int, {
							text: 'SELECT count(*)::int FROM sys_sync_row',
							params: []
						})
					).toBe(0);
				})
			)
		);
	it.live(
		'resumes the dispatch cursor after revocation, duplicate hints, a deletion and late data',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* dispatchFixture();
					f.t.clock.advance('2min');
					yield* f.handler('sync.deliver');
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					const hint = {
						kind: 'webhook' as const,
						id: 'dispatch-move',
						at: Instant.unsafe(f.t.clock.now()),
						headers: {},
						body: {}
					};
					const hints = () =>
						f.t.db.rows(Schema.Struct({ consumed: Schema.Boolean }), {
							text: 'SELECT consumed_at IS NOT NULL AS consumed FROM sys_inbox',
							params: []
						});
					yield* f.syncs.hint('crm', hint);
					yield* f.syncs.hint('crm', hint);
					expect(yield* hints()).toEqual([{ consumed: false }]);
					const reads: string[] = [];
					const movement = Schema.Struct({
						method: Schema.Literal('GET'),
						path: Schema.Literal('/movements'),
						query: Schema.Struct({ from: Schema.String })
					});
					let paused = true;
					f.t.fakes.links.answer = (_instance, input) =>
						Effect.gen(function* () {
							const {
								query: { from }
							} = yield* Schema.decodeUnknownEffect(movement)(input).pipe(
								Effect.mapError(
									() => new FacilityFailure({ kind: 'invalid', message: 'Unexpected operation' })
								)
							);
							reads.push(from);
							if (from === 'start')
								return {
									status: 200,
									body: {
										moves: [{ waybill: 'W-0', stamp: '8', consignee: 'Exeter' }],
										resume: 'next',
										more: true
									}
								};
							if (paused) return { status: 403 };
							if (from === 'next')
								return {
									status: 200,
									body: {
										moves: [{ waybill: 'W-1', stamp: '9', voided: true }],
										resume: 'late',
										more: true
									}
								};
							return {
								status: 200,
								body: {
									moves: [
										{ waybill: 'W-1', stamp: '8', consignee: 'Stale' },
										{ waybill: 'W-0', stamp: '7', voided: true }
									],
									resume: 'done',
									more: false
								}
							};
						});
					const cursor = () =>
						f.t.db.value(Schema.String, {
							text: "SELECT cursor FROM sys_sync WHERE instance='crm'",
							params: []
						});
					yield* f.t.syncs.read('contacts.sync.crm').pipe(Effect.flip);
					expect(yield* cursor()).toBe('next');
					expect((yield* f.rows()).map((r) => r.name).sort()).toEqual(
						['Exeter', f.loads[1]?.consignee].sort()
					);
					yield* f.syncs.hint('crm', hint);
					expect(yield* hints()).toEqual([{ consumed: true }]);
					paused = false;
					yield* replaceWorker(f, dispatch, dispatchSource, 'contacts.sync.crm');
					expect(reads).toEqual(['start', 'next', 'next', 'late']);
					expect(yield* cursor()).toBe('done');
					expect(yield* f.rows()).toMatchObject([{ name: 'Exeter' }]);
					expect(
						yield* f.t.db.rows(
							Schema.Struct({ remote_id: Schema.String, remote_version: Schema.String }),
							{
								text: 'SELECT remote_id,remote_version FROM sys_sync_row ORDER BY remote_id',
								params: []
							}
						)
					).toEqual([
						{ remote_id: 'W-0', remote_version: '8' },
						{ remote_id: 'W-1', remote_version: '9' }
					]);
					expect(
						yield* f.t.db.value(Schema.Int, {
							text: 'SELECT count(*)::int FROM sys_outbox',
							params: []
						})
					).toBe(2);
				})
			)
	);
	it.live(
		'preserves a prior remote identity on dispatch recovery and replay without a second POST',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* dispatchFixture();
					const earlier = randomUUID();
					yield* f.t.db.write({
						text: `INSERT INTO sys_sync_row (id,sync,instance,partition,record,remote_id,cycle)
					VALUES (gen_random_uuid(),'contacts.sync.crm','crm','',$1,'W-0',1)`,
						params: [earlier]
					});
					for (const replay of [false, true]) {
						if (replay) yield* f.syncs.replay('crm').pipe(Effect.provide(f.context));
						f.t.clock.advance('2min');
						yield* f.handler('sync.deliver');
						expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 1 });
						expect(
							yield* f.t.db.value(Schema.String, {
								text: "SELECT record FROM sys_sync_row WHERE remote_id = 'W-0'",
								params: []
							})
						).toBe(earlier);
						expect(
							yield* f.t.db.value(Schema.Int, {
								text: "SELECT count(*)::int FROM sys_outbox WHERE status='acked' AND result->>'$id'='W-1'",
								params: []
							})
						).toBe(1);
						expect(f.log.filter((op) => op.startsWith('POST'))).toHaveLength(1);
					}
				})
			)
	);
	it.live('reconciles a late dispatch receipt on manual replay by reading the ledger again', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* dispatchFixture();
				const late = f.loads.pop();
				if (!late) throw new Error('Missing late receipt');
				f.t.clock.advance('2min');
				yield* f.handler('sync.deliver');
				expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 2 });
				f.loads.push(late);
				yield* f.syncs.replay('crm').pipe(Effect.provide(f.context));
				yield* f.handler('sync.deliver');
				expect(f.log).toEqual([
					'POST /loads',
					'GET /journal/start',
					'GET /journal/start',
					'GET /journal/1'
				]);
				expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
				expect(
					yield* f.t.db.value(Schema.Int, {
						text: 'SELECT count(DISTINCT remote_id)::int FROM sys_sync_row WHERE acked_revision IS NOT NULL',
						params: []
					})
				).toBe(2);
			})
		)
	);
	it.live(
		'requires reconciliation after a lost HTTP receipt when the provider ignores retry keys',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const noDedup = {
						...manifest,
						integrations: {
							crm: {
								description: 'Single delivery',
								driver: 'http' as const,
								http: { base_url: 'https://single.example' }
							}
						}
					};
					const f = yield* setupFor(noDedup, source);
					let accepted = 0;
					f.t.fakes.links.answer = () =>
						Effect.suspend(() => {
							accepted++;
							return Effect.fail(
								new FacilityFailure({ kind: 'timeout', message: 'Response lost after acceptance' })
							);
						});
					yield* f.act('create', [{ name: 'Only once' }]);
					yield* f.handler('sync.deliver');
					f.t.clock.advance('1h');
					yield* f.handler('sync.deliver');
					expect(accepted).toBe(1);
					const [letter] = yield* f.syncs.dead_letters('crm');
					if (letter === undefined) throw new Error('Missing reconciliation item');
					expect(letter.message).toMatch(/reconcile/i);
					yield* f.syncs.replay('crm').pipe(Effect.provide(f.context));
					yield* f.handler('sync.deliver');
					expect(accepted).toBe(1);
					expect(yield* f.rows()).toMatchObject([{ name: 'Only once' }]);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 1 });
					const actor = f.t.admin.actor;
					if (actor.kind !== 'member') throw new Error('Missing operator');
					expect(
						yield* f.syncs.retire('crm', letter.id, actor.id).pipe(Effect.provide(f.context))
					).toEqual({ retired: 1 });
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 0 });
					expect(accepted).toBe(1);
				})
			)
	);
	for (const driver of ['http', 'calendar'] as const)
		it.live(
			`quarantines a pre-upgrade HTTP handoff with no fingerprint while sending fresh work via ${driver}`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const fixture =
							driver === 'http'
								? manifest
								: {
										...manifest,
										integrations: { crm: { description: 'Personal calendar', driver } }
									};
						const f = yield* setupFor(fixture, source);
						yield* f.act('create', [{ name: 'Legacy' }]);
						yield* f.t.db.write({
							text: `UPDATE sys_outbox SET status='sending', attempts=1, claimed_at=$1::timestamptz,
						delivery_op='create', result=NULL`,
							params: [f.t.clock.now()]
						});
						f.t.clock.advance('6min');
						yield* f.act('create', [{ name: 'New' }]);
						yield* f.handler('sync.deliver');
						expect(f.calls.map((op) => op.body?.name)).toEqual(['New']);
						expect(yield* f.syncs.dead_letters('crm')).toMatchObject([
							{ message: expect.stringMatching(/reconcile/i) }
						]);
						yield* f.syncs.replay('crm').pipe(Effect.provide(f.context));
						yield* f.handler('sync.deliver');
						expect(f.calls).toHaveLength(1);
						expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 1 });
					})
				)
		);
	it.live(
		'advances an opted-in observation after a successful quiet read, independently of row changes',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const contacts = manifest.exposures.contacts;
					const crm = contacts?.syncs?.crm;
					if (!contacts || !crm) throw new Error('Missing contact sync');
					const f = yield* setupFor(
						{
							...manifest,
							exposures: {
								contacts: {
									...contacts,
									syncs: { crm: { ...crm, report_observation: true } }
								}
							}
						},
						source
					);
					const observed = () =>
						f.t.db.value(Schema.NullOr(Schema.String), {
							text: "SELECT status -> 'observed' ->> 'contacts.sync.crm' FROM sys_integration WHERE id = 'crm'",
							params: []
						});
					expect(yield* observed()).toBeNull();
					f.page({ rows: [], cursor: 'one', more: false });
					yield* f.t.syncs.read('contacts.sync.crm');
					const first = f.t.clock.now();
					expect(yield* observed()).toBe(first);
					f.t.clock.advance('1h');
					expect(yield* observed()).toBe(first);
					f.t.count.reset();
					yield* f.t.syncs.read('contacts.sync.crm');
					expect(f.t.count.writes).toBe(1);
					expect(yield* observed()).toBe(f.t.clock.now());
				})
			)
	);
	it.live(
		'a page with no rows and an unchanged cursor commits nothing, and health still shows the read',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup,
						t = f.t;
					yield* f.fresh();
					const state = () =>
						t.db.rows(
							Schema.Struct({ version: Schema.Number, read: Schema.NullOr(Schema.String) }),
							{
								text: `SELECT version, last_read_at::text AS read FROM sys_sync WHERE sync = 'contacts.sync.crm'`,
								params: []
							}
						);
					f.page({ rows: [], cursor: 'quiet-1', more: false });
					yield* t.syncs.read('contacts.sync.crm');
					const before = yield* state();
					t.clock.advance('1h');
					t.count.reset();
					yield* t.syncs.read('contacts.sync.crm');
					expect(t.count.writes).toBe(0);
					expect(yield* state()).toEqual(before);
					expect(yield* f.syncs.health('crm').pipe(Effect.provide(f.context))).toMatchObject({
						last_read_at: t.clock.now(),
						lag_seconds: 0
					});
					f.page({ rows: [], cursor: 'quiet-2', more: false });
					yield* t.syncs.read('contacts.sync.crm');
					expect((yield* state())[0]?.version).toBe((before[0]?.version ?? 0) + 1);
				})
			)
	);
	it.live(
		'coalesces unattempted edits, bounds retries in dead letter, and replays the frozen write',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setup;
					yield* f.fresh();
					yield* f.act('create', [{ name: 'First' }]);
					const [row] = (yield* f.rows()).filter((r) => r.name === 'First');
					if (row === undefined) throw new Error('Missing contact');
					yield* f.act('update', [{ target: row.id, set: { name: 'Latest' } }]);
					expect(
						yield* f.t.db.value(Schema.Number, {
							text: 'SELECT count(*)::int FROM sys_outbox WHERE record::text = $1',
							params: [row.id]
						})
					).toBe(1);
					f.mode('down');
					for (let attempt = 0; attempt < 8; attempt++) {
						yield* f.handler('sync.deliver');
						f.t.clock.advance('2h');
					}
					expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 1, pending: 0 });
					expect(f.calls).toHaveLength(8);
					expect(f.calls[0]?.body?.name).toBe('Latest');
					const key = f.calls[0]?.headers?.['idempotency-key'];
					f.mode('ok');
					expect(yield* f.syncs.replay('crm').pipe(Effect.provide(f.context))).toEqual({
						replayed: 1
					});
					yield* f.handler('sync.deliver');
					expect(f.calls.at(-1)?.headers?.['idempotency-key']).toBe(key);
					expect(f.accepted.size).toBe(1);
					expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 0, pending: 0 });
				})
			)
	);
	it.live(
		'a change after one that never landed carries its fields too, so neither is called sent without them',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					yield* f.act('create', [{ name: 'Original' }]);
					yield* f.handler('sync.deliver');
					const row = (yield* f.rows())[0];
					if (row === undefined) throw new Error('Missing contact');
					yield* f.act('update', [{ target: row.id, set: { name: 'Undeliverable' } }]);
					f.mode('down');
					for (let attempt = 0; attempt < 8; attempt++) {
						yield* f.handler('sync.deliver');
						f.t.clock.advance('2h');
					}
					expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 1 });
					f.mode('ok');
					f.calls.length = 0;
					// the CRM keeps no note: alone, this change has nothing to send
					yield* f.act('update', [{ target: row.id, set: { note: 'Kept here' } }]);
					yield* f.handler('sync.deliver');
					expect(f.calls).toMatchObject([{ method: 'PATCH', body: { name: 'Undeliverable' } }]);
					expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 0, pending: 0 });
					yield* f.act('update', [{ target: row.id, set: { note: 'Later' } }]);
					yield* f.handler('sync.deliver');
					expect(f.calls).toHaveLength(1);
				})
			)
	);
	it.live('delivers a newer change past a dead row and retires stale replays', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(manifest, source);
				yield* f.act('create', [{ name: 'Original' }]);
				yield* f.handler('sync.deliver');
				const row = (yield* f.rows())[0];
				if (row === undefined) throw new Error('Missing contact');
				yield* f.act('update', [{ target: row.id, set: { name: 'Undeliverable' } }]);
				f.mode('down');
				for (let attempt = 0; attempt < 8; attempt++) {
					yield* f.handler('sync.deliver');
					f.t.clock.advance('2h');
				}
				expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 1 });
				f.mode('ok');
				yield* f.act('update', [{ target: row.id, set: { name: 'Current' } }]);
				yield* f.handler('sync.deliver');
				expect(f.calls.at(-1)?.body?.name).toBe('Current');
				expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 0, pending: 0 });
				expect(yield* f.syncs.replay('crm').pipe(Effect.provide(f.context))).toEqual({
					replayed: 0
				});
				const delivered = f.calls.length;
				// A database created before the cut may still carry an older dead row after a newer acknowledgement.
				yield* f.t.db.write({
					text: "UPDATE sys_outbox SET status = 'dead' WHERE record = $1 AND image ->> 'name' = 'Undeliverable'",
					params: [row.id]
				});
				expect(yield* f.syncs.replay('crm').pipe(Effect.provide(f.context))).toEqual({
					replayed: 1
				});
				yield* f.handler('sync.deliver');
				expect(f.calls).toHaveLength(delivered);
				expect(yield* f.syncs.health('crm')).toMatchObject({ dead: 0, pending: 0 });
			})
		)
	);
	const duringDelivery = Effect.fnUntraced(function* (fixture: EngineManifest, body: string) {
		const blocked = yield* Deferred.make<void>(),
			resume = yield* Deferred.make<void>();
		let armed = false,
			delayed = false;
		const f = yield* setupFor(fixture, body, (db) => ({
			...db,
			read: (statements) =>
				Effect.gen(function* () {
					const result = yield* db.read(statements);
					if (
						armed &&
						!delayed &&
						statements.some((statement) =>
							statement.text.includes('FROM sys_integration WHERE id IN')
						)
					) {
						delayed = true;
						yield* Deferred.succeed(blocked, undefined);
						yield* Deferred.await(resume);
					}
					return result;
				})
		}));
		yield* f.act('create', [{ name: 'Once' }]);
		armed = true;
		const first = yield* f.handler('sync.deliver').pipe(Effect.forkChild);
		const release = Deferred.succeed(resume, undefined);
		yield* Deferred.await(blocked);
		return { ...f, release, finish: Effect.andThen(release, Fiber.join(first)) };
	});

	it.live('a stale delivery claim makes no external request after a replacement acknowledges', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* duringDelivery(manifest, source);
				yield* Effect.gen(function* () {
					// a live claimer heartbeats its lease as the clock moves; a stuck one's lease lapses unrenewed
					yield* f.t.db.write({
						text: "UPDATE sys_outbox SET claimed_at = claimed_at - interval '6 minutes' WHERE status = 'sending'",
						params: []
					});
					yield* f.handler('sync.deliver');
					yield* f.finish;
					expect(f.calls).toHaveLength(1);
					expect(
						yield* f.t.db.rows(Schema.Struct({ status: Schema.String, attempts: Schema.Number }), {
							text: 'SELECT status, attempts FROM sys_outbox',
							params: []
						})
					).toEqual([{ status: 'acked', attempts: 2 }]);
				}).pipe(Effect.ensuring(f.release));
			})
		)
	);

	for (const change of ['rename', 'pause', 'reroute'] as const) {
		it.live(`checks the connection after preparing a write during a ${change}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture: EngineManifest = {
						...manifest,
						integrations: {
							crm: {
								description: 'CRM',
								driver: 'http',
								http: { base_url: 'https://crm.example' },
								configuration: { route: { kind: 'text', optional: true } }
							}
						}
					};
					const body = source.replace(
						'name:row.name',
						'name:row.name+"@"+(ctx.configuration.route??"initial")'
					);
					const f = yield* duringDelivery(fixture, body);
					yield* Effect.gen(function* () {
						const admin = yield* f.t.as(f.t.admin);
						const id = Schema.decodeUnknownSync(id_of('sys_integration'))('crm');
						const set =
							change === 'pause'
								? { active: false }
								: change === 'rename'
									? { name: 'Other label' }
									: { configuration: { route: 'other' } };
						expect(
							(yield* admin.wire_act({ 'sys_integration.update': [{ target: { id }, set }] })).kind
						).toBe('committed');
						yield* f.finish;
						yield* replaceWorker(f, fixture, body);
						expect(f.calls.map((call) => call.body?.name)).toEqual(
							change === 'rename' ? ['Once@initial'] : []
						);
						expect(yield* f.syncs.health('crm')).toMatchObject({
							pending: change === 'pause' ? 1 : 0,
							dead: change === 'reroute' ? 1 : 0
						});
					}).pipe(Effect.ensuring(f.release));
				})
			)
		);
	}
	it.live('a replay waits for a later live claim on the same record', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(manifest, source);
				yield* f.act('create', [{ name: 'Before' }]);
				yield* f.t.db.write({ text: "UPDATE sys_outbox SET status = 'dead'", params: [] });
				const row = (yield* f.rows())[0];
				if (row === undefined) throw new Error('Missing contact');
				yield* f.act('update', [{ target: row.id, set: { name: 'After' } }]);
				yield* f.t.db.write({
					text: "UPDATE sys_outbox SET status = 'sending', attempts = 1, claimed_at = $1::timestamptz WHERE status = 'queued'",
					params: [f.t.clock.now()]
				});
				expect(yield* f.syncs.replay('crm').pipe(Effect.provide(f.context))).toEqual({
					replayed: 1
				});
				expect(yield* f.handler('sync.deliver')).toEqual({ delivered: 0 });
				expect(f.calls).toEqual([]);
			})
		)
	);
	it.live(
		'a connection logs what it read, wrote and failed at, under its own name, and nothing for a quiet read',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					const said = () =>
						f.t.fakes.logs
							.splice(0)
							.flatMap(({ event, severity, attributes }) =>
								event.startsWith('connection.')
									? [{ event, severity, ...(Predicate.isObject(attributes) ? attributes : {}) }]
									: []
							);
					said();
					const crm = {
						by: 'connection',
						connection: 'crm',
						connection_name: 'CRM',
						integration: 'crm'
					};
					f.page({ rows: [{ $id: 'r1', $version: '1', name: 'Ada' }], cursor: 'one', more: false });
					yield* f.t.syncs.read('contacts.sync.crm');
					expect(said()).toMatchObject([
						{
							...crm,
							event: 'connection.read',
							model: 'contacts',
							changed: 1,
							removed: 0,
							automation: 'contacts.sync.crm'
						}
					]);
					f.page({ rows: [], cursor: 'one', more: false });
					yield* f.t.syncs.read('contacts.sync.crm');
					expect(said()).toEqual([]);

					const answer = f.t.fakes.links.answer;
					f.t.fakes.links.answer = () =>
						Effect.fail(new FacilityFailure({ kind: 'upstream', message: 'CRM is down' }));
					yield* Effect.exit(f.handler('contacts.sync.crm'));
					expect(said()).toMatchObject([
						{
							...crm,
							event: 'connection.read_failed',
							severity: 'error',
							model: 'contacts',
							message: expect.stringContaining('CRM is down')
						}
					]);
					f.t.fakes.links.answer = answer;
					yield* f.t.syncs.read('contacts.sync.crm');
					expect(said()).toMatchObject([
						{ ...crm, event: 'connection.read', changed: 0, recovered: true }
					]);

					yield* f.act('create', [{ name: 'Bo' }, { name: 'Cy' }]);
					yield* f.handler('sync.deliver');
					expect(said()).toMatchObject([
						{ ...crm, event: 'connection.written', model: 'contacts', op: 'create', count: 2 }
					]);
					// the body leaves a note unsent: settled, and no line claims it went out
					const [bo] = yield* f.rows();
					yield* f.act('update', [{ target: bo?.id ?? null, set: { note: 'kept here' } }]);
					yield* f.handler('sync.deliver');
					expect(said()).toEqual([]);
					f.mode('refuse');
					yield* f.act('create', [{ name: 'Di' }]);
					yield* f.handler('sync.deliver');
					expect(said()).toMatchObject([
						{
							...crm,
							event: 'connection.write_failed',
							severity: 'error',
							message: expect.stringContaining('Refused by CRM'),
							next: 'undone'
						}
					]);
				})
			)
	);
	it.live('a sync the source no longer declares does not hold its connection unhealthy', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(manifest, source);
				const status = () =>
					Effect.map(
						f.t.db.rows(Schema.Struct({ status: Schema.Unknown }), {
							text: `SELECT status FROM sys_integration WHERE id = 'crm'`,
							params: []
						}),
						([row]) => row?.status
					);
				f.page({ rows: [], cursor: 'one', more: false });
				const answer = f.t.fakes.links.answer;
				f.t.fakes.links.answer = () =>
					Effect.fail(new FacilityFailure({ kind: 'upstream', message: 'CRM is down' }));
				yield* Effect.exit(f.handler('contacts.sync.crm'));
				expect(yield* status()).toMatchObject({ health: { state: 'attention' } });
				// another failed with it, and then the source dropped that one
				yield* f.t.db.write({
					text: `INSERT INTO sys_sync (id, sync, instance, partition, cursor, cycle, phase, health, digest, version, last_read_at, last_change_at)
					SELECT gen_random_uuid(), 'contacts.sync.gone', instance, partition, cursor, cycle, phase, $1::jsonb, digest, version, last_read_at, last_change_at
					FROM sys_sync WHERE sync = 'contacts.sync.crm'`,
					params: [
						JSON.stringify({
							state: 'attention',
							message: 'Down',
							since: '2026-12-01T00:00:00.000Z'
						})
					]
				});
				f.t.fakes.links.answer = answer;
				yield* f.t.syncs.read('contacts.sync.crm');
				expect(yield* status()).toMatchObject({ health: { state: 'ready' }, failing: {} });
			})
		)
	);
	it.live('a failure before choosing a partition is recorded on connection health', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture: EngineManifest = {
					...manifest,
					exposures: {
						contacts: {
							...manifest.exposures.contacts,
							queries: { default: { contacts: { fields: 'all' } } },
							syncs: {
								crm: { with: 'crm', policies: ['crm_sync'], partitions: 'areas', read: true }
							}
						}
					},
					integrations: {
						crm: {
							description: 'CRM',
							driver: 'http',
							http: { base_url: 'https://crm.example' },
							configuration: { areas: { kind: 'text', many: true, default: [] } }
						}
					}
				};
				const f = yield* setupFor(fixture, source, (db) => ({
					...db,
					write: (statement, lock) =>
						statement.text.includes('WITH released AS')
							? Effect.fail(DbError.make('XX000', 'Partition cleanup unavailable'))
							: db.write(statement, lock)
				}));
				yield* f.t.db.write({
					text: `INSERT INTO sys_sync (id,sync,instance,partition,health,digest,cycle,version)
				VALUES (gen_random_uuid(),'contacts.sync.crm','crm','retired','{"state":"ready"}'::jsonb,'previous',0,1)`,
					params: []
				});
				expect(Exit.isFailure(yield* Effect.exit(f.handler('contacts.sync.crm')))).toBe(true);
				expect(
					yield* f.t.db.value(Schema.Json, {
						text: "SELECT status -> 'health' FROM sys_integration WHERE id = 'crm'",
						params: []
					})
				).toMatchObject({ state: 'attention', message: 'Partition cleanup unavailable' });
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM sys_sync WHERE partition IS NULL',
						params: []
					})
				).toBe(0);
			})
		)
	);

	it.live(
		'resumes SQL writes and reads after ten missed slots, keeps the write key, and holds a permanent SQL rejection',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(
						{
							...manifest,
							integrations: { crm: { description: 'CRM', driver: 'sqlserver' } }
						},
						`export default { model: { contacts: { bodies: { syncs: { crm: {
				read: function* ({cursor}, ctx) {
					const result = yield* ctx.request({op:'values',values:{cursor}});
					return {rows:result.rows,cursor:'last-good'};
				},
				write: function* (changes, ctx) {
					const acks = [];
					for (const {row} of changes) {
						const result = yield* ctx.request({op:'values',values:{name:row.name}});
						acks.push({$id:result.rows[0].id});
					}
					return acks;
				}
			} } } } } };`
					);
					let problem: 'timeout' | 'invalid' | undefined;
					const reads: Json[] = [];
					f.t.fakes.links.answer = (_instance, input) =>
						Effect.gen(function* () {
							const { values } = yield* Schema.decodeUnknownEffect(
								Schema.Struct({
									values: Schema.Record(Schema.String, Schema.Json)
								})
							)(input).pipe(
								Effect.mapError(
									() => new FacilityFailure({ kind: 'invalid', message: 'Bad test request' })
								)
							);
							if ('cursor' in values) reads.push(values['cursor'] ?? null);
							if (problem)
								return yield* new FacilityFailure({
									kind: problem,
									message: 'SQL unavailable or refused'
								});
							return { rows: 'cursor' in values ? [] : [{ id: 'source-contact' }] };
						});
					const read = () => f.handler('contacts.sync.crm', {}, 'cron');
					yield* read();
					yield* f.act('create', [{ name: 'Local commitment' }]);
					const outbox = () =>
						f.t.db.rows(
							Schema.Struct({ key: Schema.String, status: Schema.String, attempts: Schema.Number }),
							{
								text: 'SELECT key, status, attempts FROM sys_outbox ORDER BY seq',
								params: []
							}
						);
					const key = (yield* outbox())[0]?.key;
					problem = 'timeout';
					for (let slot = 0; slot < 10; slot++) {
						yield* f.handler('sync.deliver');
						expect(Exit.isFailure(yield* Effect.exit(read()))).toBe(true);
						f.t.clock.advance('2min');
					}
					expect(yield* outbox()).toEqual([{ key, status: 'queued', attempts: 10 }]);
					expect(reads).toEqual([null, ...Array(10).fill('last-good')]);
					problem = undefined;
					yield* read();
					yield* f.handler('sync.deliver');
					expect(reads.at(-1)).toBe('last-good');
					expect(yield* outbox()).toEqual([{ key, status: 'acked', attempts: 11 }]);

					problem = 'invalid';
					yield* f.act('create', [{ name: 'Needs review' }]);
					yield* f.handler('sync.deliver');
					expect((yield* outbox())[1]).toMatchObject({ status: 'dead', attempts: 1 });
					expect((yield* f.rows()).map((row) => row.name)).toContain('Needs review');
				})
			)
	);
	it.live(
		'commits a guarded automation when only advisory sync delivery metadata changes; its scheduled read dedupes hints and catches a lost one',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let advanced = 0;
					const deliveryError = { message: 'CRM delivery failed after the contact read' };
					afterProgress = Effect.gen(function* () {
						const result = yield* (yield* TenantDb).write({
							text: "UPDATE sys_outbox SET status = 'dead', error = $1::jsonb WHERE model = 'contacts' AND op = 'create' AND status = 'queued'",
							params: [deliveryError]
						});
						advanced += result.affected;
					}).pipe(Effect.orDie);
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => {
							afterProgress = undefined;
						})
					);
					const f = yield* setup;
					yield* f.fresh();
					yield* f.act('create', [{ name: 'Observed contact' }]);
					expect(yield* Context.get(f.context, Runs).fire('annotate', f.t.clock.now())).toEqual({
						ran: true
					});
					expect(advanced).toBe(1);
					expect(
						yield* f.t.db.rows(
							Schema.Struct({
								state: Schema.String,
								output: Schema.Json,
								error: Schema.Json
							}),
							{
								text: "SELECT state, output, error FROM sys_run WHERE automation = 'annotate'",
								params: []
							}
						)
					).toEqual([
						{ state: 'succeeded', output: { kind: 'committed', seen: 'pending' }, error: null }
					]);
					expect(
						yield* f.t.db.rows(
							Schema.Struct({
								name: Schema.String,
								note: Schema.String,
								revision: Schema.Number
							}),
							{
								text: "SELECT name, note, revision FROM contacts WHERE name = 'Observed contact'",
								params: []
							}
						)
					).toEqual([{ name: 'Observed contact', note: 'Observed contact', revision: 2 }]);
					expect(
						yield* f.t.db.rows(
							Schema.Struct({
								status: Schema.String,
								error: Schema.Json
							}),
							{
								text: "SELECT o.status, o.error FROM sys_outbox o JOIN contacts c ON c.id::text = o.record::text WHERE o.op = 'create' AND c.name = 'Observed contact'",
								params: []
							}
						)
					).toEqual([{ status: 'dead', error: deliveryError }]);
					// the scheduled read: hints dedupe, older rows and deletes lose, a lost hint is caught up
					const count = (table: string) =>
						f.t.db.value(Schema.Number, { text: `SELECT count(*)::int FROM ${table}`, params: [] });
					const synced = () =>
						f
							.rows()
							.pipe(
								Effect.map((rows) =>
									rows
										.map((row) => row.name)
										.filter((name) => ['Current', 'Old', 'Caught up'].includes(name))
								)
							);
					const inbox = yield* count('sys_inbox'),
						outbox = yield* count('sys_outbox');
					f.page({
						rows: [
							{ $id: 'one', $version: '2', name: 'Current' },
							{ $id: 'one', $version: '1', name: 'Old' }
						],
						cursor: '2',
						more: false
					});
					const delivery = {
						kind: 'webhook' as const,
						id: 'delivery',
						at: Instant.unsafe(f.t.clock.now()),
						headers: {},
						body: {}
					};
					yield* f.syncs.hint('crm', delivery);
					yield* f.syncs.hint('crm', delivery);
					expect(yield* count('sys_inbox')).toBe(inbox + 1);
					yield* f.handler('contacts.sync.crm');
					expect(yield* synced()).toEqual(['Current']);
					f.page({
						rows: [{ $id: 'one', $version: '1', $deleted: true }],
						cursor: '3',
						more: false
					});
					yield* f.handler('contacts.sync.crm');
					expect(yield* synced()).toEqual(['Current']);
					f.page({
						rows: [{ $id: 'one', $version: '3', name: 'Caught up' }],
						cursor: '4',
						more: false
					});
					expect(syncTriggers(manifest).map((cron) => cron.id)).toContain('sync.read.crm');
					yield* Context.get(f.context, Runs).fire('sync.read.crm', f.t.clock.now());
					expect(yield* synced()).toEqual(['Caught up']);
					// a read-in row queues no delivery
					expect(yield* count('sys_outbox')).toBe(outbox);
				})
			)
	);

	it.live(
		'applies chunked snapshot begin/end pages, deletes absent rows in reconcile phase, and recovers on reconnection resync',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					type SyncPage = {
						readonly rows: readonly Json[];
						readonly cursor: Json;
						readonly more: boolean;
						readonly snapshot?: 'begin' | 'end';
						readonly retained?: boolean;
					};
					const seenCursors: Json[] = [];
					const queue: SyncPage[] = [];
					const ReadRequest = Schema.Struct({
						method: Schema.Literal('GET'),
						query: Schema.optionalKey(Schema.Struct({ cursor: Schema.optionalKey(Schema.String) }))
					});
					f.t.fakes.links.answer = (_instance, input) =>
						Effect.gen(function* () {
							const req = yield* Schema.decodeUnknownEffect(ReadRequest)(input).pipe(
								Effect.mapError(
									() => new FacilityFailure({ kind: 'invalid', message: 'Bad read request' })
								)
							);
							const rawCursor = req.query?.cursor;
							seenCursors.push(rawCursor === undefined ? null : JSON.parse(rawCursor));
							const next = queue.shift();
							if (next === undefined)
								return yield* Effect.fail(
									new FacilityFailure({ kind: 'invalid', message: 'Unexpected sync read call' })
								);
							return { status: 200, body: next };
						});
					const syncState = () =>
						f.t.db.rows(
							Schema.Struct({
								cursor: Schema.Json,
								cycle: Schema.Number,
								phase: Schema.String
							}),
							{
								text: "SELECT cursor, cycle, phase FROM sys_sync WHERE sync = 'contacts.sync.crm' AND instance = 'crm'",
								params: []
							}
						);
					const names = () =>
						f.rows().pipe(Effect.map((list) => list.map((row) => row.name).sort()));

					// 1. Chunked initial snapshot (begin -> end) populates cycle 1
					queue.push(
						{
							rows: [
								{ $id: 'remote-a', $version: '1', name: 'Alpha' },
								{ $id: 'remote-b', $version: '1', name: 'Beta' }
							],
							cursor: 'snap-1-p1',
							more: true,
							snapshot: 'begin'
						},
						{
							rows: [{ $id: 'remote-c', $version: '1', name: 'Gamma' }],
							cursor: 'snap-1-p2',
							more: false,
							snapshot: 'end'
						}
					);
					yield* f.handler('contacts.sync.crm');
					expect(yield* names()).toEqual(['Alpha', 'Beta', 'Gamma']);
					expect(yield* syncState()).toEqual([{ cursor: 'snap-1-p2', cycle: 1, phase: 'read' }]);

					// 2. Multi-chunk full snapshot (begin -> middle -> end) reconciles & deletes omitted remote-b
					queue.push(
						{
							rows: [{ $id: 'remote-a', $version: '2', name: 'Alpha v2' }],
							cursor: 'snap-2-p1',
							more: true,
							snapshot: 'begin'
						},
						{
							rows: [{ $id: 'remote-d', $version: '1', name: 'Delta' }],
							cursor: 'snap-2-p2',
							more: true
						},
						{
							rows: [{ $id: 'remote-c', $version: '2', name: 'Gamma v2' }],
							cursor: 'snap-2-p3',
							more: false,
							snapshot: 'end'
						}
					);
					yield* f.handler('contacts.sync.crm');
					expect(yield* names()).toEqual(['Alpha v2', 'Delta', 'Gamma v2']);
					expect(yield* syncState()).toEqual([{ cursor: 'snap-2-p3', cycle: 2, phase: 'read' }]);

					// 3. Reconnection resync: expired cursor (`retained: false`) resets cursor and replays chunked snapshot + reconcile
					seenCursors.length = 0;
					queue.push(
						{
							rows: [],
							cursor: 'snap-2-p3',
							more: false,
							retained: false
						},
						{
							rows: [{ $id: 'remote-a', $version: '3', name: 'Alpha v3' }],
							cursor: 'snap-3-p1',
							more: true,
							snapshot: 'begin'
						},
						{
							rows: [{ $id: 'remote-d', $version: '2', name: 'Delta v2' }],
							cursor: 'snap-3-p2',
							more: false,
							snapshot: 'end'
						}
					);
					yield* f.handler('contacts.sync.crm');
					expect(seenCursors).toEqual(['snap-2-p3', null, 'snap-3-p1']);
					expect(yield* names()).toEqual(['Alpha v3', 'Delta v2']);
					expect(yield* syncState()).toEqual([{ cursor: 'snap-3-p2', cycle: 3, phase: 'read' }]);

					// 4. Resuming directly from a persisted `phase = 'reconcile'` runs cleanup before polling the next read
					seenCursors.length = 0;
					const staleId = randomUUID();
					yield* f.t.db.write({
						text: "INSERT INTO contacts (id, name) VALUES ($1, 'Orphaned')",
						params: [staleId]
					});
					yield* f.t.db.write({
						text: `INSERT INTO sys_sync_row (id, sync, instance, partition, record, remote_id, cycle)
						VALUES (gen_random_uuid(), 'contacts.sync.crm', 'crm', '', $1, 'remote-orphan', 1)`,
						params: [staleId]
					});
					yield* f.t.db.write({
						text: "UPDATE sys_sync SET phase = 'reconcile' WHERE sync = 'contacts.sync.crm' AND instance = 'crm'",
						params: []
					});
					queue.push({ rows: [], cursor: 'snap-3-p2', more: false });
					yield* f.handler('contacts.sync.crm');
					expect(seenCursors).toEqual(['snap-3-p2']);
					expect(yield* names()).toEqual(['Alpha v3', 'Delta v2']);
					expect(yield* syncState()).toEqual([{ cursor: 'snap-3-p2', cycle: 3, phase: 'read' }]);
				})
			)
	);

	it.live(
		'settles sync deliveries and refusal rollbacks with advisory locks and no SHARE ROW EXCLUSIVE table locks',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const locks: Lock[] = [];
					const record = (lock: Lock | undefined) => {
						if (lock !== undefined) locks.push(lock);
					};
					const f = yield* setupFor(manifest, source, (db) => ({
						...db,
						write: (statement, lock) => {
							record(lock);
							return db.write(statement, lock);
						},
						transaction: (batch) => {
							record(batch.lock);
							return db.transaction(batch);
						}
					}));
					yield* f.act('create', [{ name: 'Advisory Ok' }]);
					locks.length = 0;
					f.mode('ok');
					yield* f.handler('sync.deliver');
					yield* f.act('create', [{ name: 'Advisory Refused' }]);
					f.mode('refuse');
					yield* f.handler('sync.deliver');
					expect(locks.some((lock) => lock.mode === 'SHARE ROW EXCLUSIVE')).toBe(false);
					expect(locks.some((lock) => (lock.tables?.length ?? 0) > 0)).toBe(false);
					expect(
						locks.some((lock) =>
							lock.advisory?.some((key) => key.startsWith('fus_sync_outbox:contacts.sync.crm:'))
						)
					).toBe(true);
					expect(
						locks.some((lock) =>
							lock.advisory?.some((key) => key.startsWith('fus_sync_record:contacts:'))
						)
					).toBe(true);
				})
			)
	);

	/** A workspace whose rollback commits (the statements that settle `sync_failed`) are counted. */
	const counting = Effect.gen(function* () {
		const rollbacks = { n: 0 };
		const count = (texts: readonly string[]) => {
			if (texts.some((text) => text.includes('sync_failed'))) rollbacks.n++;
		};
		const f = yield* setupFor(manifest, source, (db) => ({
			...db,
			write: (statement, lock) => {
				count([statement.text]);
				return db.write(statement, lock);
			},
			transaction: (batch) => {
				count(batch.statements.map((statement) => statement.text));
				return db.transaction(batch);
			}
		}));
		const updates = () =>
			f.t.db.rows(Schema.Struct({ status: Schema.String, message: Schema.NullOr(Schema.String) }), {
				text: "SELECT status, error ->> 'message' AS message FROM sys_outbox WHERE op = 'update' ORDER BY seq",
				params: []
			});
		const notices = (title: string) =>
			f.t.db.value(Schema.Number, {
				text: 'SELECT count(*)::int FROM sys_notification WHERE title = $1',
				params: [title]
			});
		const names = () => f.rows().pipe(Effect.map((rows) => rows.map((row) => row.name).sort()));
		/** Three contacts the remote acknowledged, then one act renaming them all, which it refuses as a whole. */
		const refusedBatch = Effect.gen(function* () {
			yield* f.act(
				'create',
				['Batch A', 'Batch B', 'Batch C'].map((name) => ({ name }))
			);
			yield* f.handler('sync.deliver');
			const created = yield* f.rows();
			f.mode('refuse');
			yield* f.act(
				'update',
				created.map((row) => ({ target: row.id, set: { name: `${row.name} renamed` } }))
			);
			return created;
		});
		return { f, rollbacks, updates, notices, names, refusedBatch };
	});

	it.live('a batch the remote refuses as a whole rolls back as a whole, in one commit', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { f, rollbacks, updates, notices, names, refusedBatch } = yield* counting;
				yield* refusedBatch;
				yield* f.handler('sync.deliver');
				expect(rollbacks.n).toBe(1);
				expect(yield* names()).toEqual(['Batch A', 'Batch B', 'Batch C']);
				expect((yield* updates()).map((row) => row.status)).toEqual(['failed', 'failed', 'failed']);
				// one notice to the writer per refused row
				expect(yield* notices('Your change was refused')).toBe(3);
			})
		)
	);

	it.live('a write answering for each change refuses or retries one, and the others stand', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(
					manifest,
					`export default { model: { contacts: { bodies: { syncs: { crm: {
						read: function* () { return { rows: [], cursor: null, more: false }; },
						write: function* (changes) {
							return changes.map(({ row }) =>
								row.name === 'Refused' ? { id: row.id, failed: { kind: 'invalid', message: 'Not this one', i18n: { key: 'sync.denied', values: { ref: 'R1' } } } }
								: row.name === 'Waits' ? { id: row.id, failed: { kind: 'upstream', message: 'Not yet' } }
								: { id: row.id, $id: 'remote-' + row.name });
						}
					} } } } } };`
				);
				yield* f.act('create', [{ name: 'Refused' }, { name: 'Waits' }, { name: 'Stands' }]);
				yield* f.handler('sync.deliver');
				const [receipt] = yield* f.t.db.rows(Schema.Struct({ i18n: NoticeI18n }), {
					text: "SELECT recipient->'i18n' AS i18n FROM sys_notification WHERE body = 'Not this one'",
					params: []
				});
				expect(receipt?.i18n.body).toEqual({ key: 'sync.denied', values: { ref: 'R1' } });
				// a refused create leaves, as one sent alone does
				expect((yield* f.rows()).map((row) => row.name).sort()).toEqual(['Stands', 'Waits']);
				expect(
					yield* f.t.db.rows(
						Schema.Struct({
							name: Schema.String,
							status: Schema.String,
							message: Schema.NullOr(Schema.String)
						}),
						{
							text: "SELECT image ->> 'name' AS name, status, error ->> 'message' AS message FROM sys_outbox ORDER BY 1",
							params: []
						}
					)
				).toEqual([
					{ name: 'Refused', status: 'failed', message: 'Not this one' },
					{ name: 'Stands', status: 'acked', message: null },
					{ name: 'Waits', status: 'queued', message: 'Not yet' }
				]);
			})
		)
	);

	it.live(
		'settles a batch of any size in one statement of the same size, telling only the writers of a clash',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const clash = 'The remote identity changed while this delivery was in flight.';
					const settlements: { readonly length: number; readonly params: number }[] = [];
					const f = yield* setupFor(
						manifest,
						`export default { model: { contacts: { bodies: { syncs: { crm: {
						read: function* () { return { rows: [], cursor: null, more: false }; },
						write: function* (changes) {
							return changes.map(({ row }) => ({ id: row.id, $id: row.name.startsWith('Twin') ? 'remote-twin' : 'remote-' + row.name, $version: '1' }));
						}
					} } } } } };`,
						(db) => ({
							...db,
							write: (statement, lock) => {
								if (statement.text.includes('CASE WHEN s.identity_conflict'))
									settlements.push({
										length: statement.text.length,
										params: statement.params.length
									});
								return db.write(statement, lock);
							}
						})
					);
					yield* f.act('create', [{ name: 'Alone' }]);
					yield* f.handler('sync.deliver');
					yield* f.act('create', [
						...Array.from({ length: 200 }, (_, index) => ({ name: `Many ${index}` })),
						{ name: 'Twin A' },
						{ name: 'Twin B' }
					]);
					yield* f.handler('sync.deliver');
					const [one, many, ...rest] = settlements;
					if (one === undefined || many === undefined) throw new Error('Missing settlement');
					expect(rest).toEqual([]);
					// the rows travel as data: the statement itself does not grow with them
					expect(many).toEqual(one);
					expect(yield* f.syncs.health('crm')).toMatchObject({ pending: 0, dead: 2 });
					// two records that claim one remote id: the writer is told of each, once, and of no other
					expect(
						yield* f.t.db.rows(
							Schema.Struct({
								record: Schema.String,
								member: Schema.String,
								source: Schema.String,
								title: Schema.String,
								body: Schema.String,
								i18n: NoticeI18n
							}),
							{
								text: `SELECT c.name AS record, n.member, n.source, n.title, n.body, n.recipient -> 'i18n' AS i18n
								FROM sys_notification n JOIN contacts c ON c.id::text = n.link ->> 'id' ORDER BY c.name`,
								params: []
							}
						)
					).toEqual(
						['Twin A', 'Twin B'].map((record) => ({
							record,
							member: f.t.admin.actor.kind === 'member' ? f.t.admin.actor.id : '',
							source: 'workspace',
							title: 'Your change could not be sent',
							body: clash,
							i18n: { title: { key: 'Your change could not be sent' }, body: { key: clash } }
						}))
					);
				})
			)
	);

	it.live(
		'a refused batch with a row edited locally since rolls back none of it and dead-letters every row',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { f, rollbacks, updates, notices, names, refusedBatch } = yield* counting;
					const created = yield* refusedBatch;
					const edited = created.find((row) => row.name === 'Batch B');
					if (edited === undefined) throw new Error('Missing contact');
					// one contact changes here while its write is in flight
					let edit: Effect.Effect<void> | undefined = f.t.db
						.write({
							text: "UPDATE contacts SET name = 'Edited locally', revision = revision + 1 WHERE id = $1",
							params: [edited.id]
						})
						.pipe(Effect.orDie, Effect.asVoid);
					const answer = f.t.fakes.links.answer;
					f.t.fakes.links.answer = (instance, input) =>
						Effect.gen(function* () {
							const now = edit;
							edit = undefined;
							if (now !== undefined) yield* now;
							return yield* answer(instance, input);
						});
					yield* f.handler('sync.deliver');
					expect(rollbacks.n).toBe(0);
					expect(yield* names()).toEqual(['Batch A renamed', 'Batch C renamed', 'Edited locally']);
					const settled = yield* updates();
					expect(settled.map((row) => row.status)).toEqual(['dead', 'dead', 'dead']);
					expect(new Set(settled.map((row) => row.message)).size).toBe(1);
					expect(settled[0]?.message).toEqual(expect.any(String));
					expect(yield* notices('Your change was refused')).toBe(3);
					// the connection works: no administrator is told that it failed
					expect(
						yield* f.t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_notification WHERE source = 'workspace'",
							params: []
						})
					).toBe(0);
				})
			)
	);

	it.live('a refused one-row batch rolls back its record alone, as before', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { f, rollbacks, updates, notices, names } = yield* counting;
				yield* f.act('create', [{ name: 'Single' }]);
				yield* f.handler('sync.deliver');
				const [row] = yield* f.rows();
				if (row === undefined) throw new Error('Missing contact');
				f.mode('refuse');
				yield* f.act('update', [{ target: row.id, set: { name: 'Single renamed' } }]);
				yield* f.handler('sync.deliver');
				expect(rollbacks.n).toBe(1);
				expect(yield* names()).toEqual(['Single']);
				expect((yield* updates()).map((update) => update.status)).toEqual(['failed']);
				expect(yield* notices('Your change was refused')).toBe(1);
				const refusedRows = yield* f.t.db.rows(
					Schema.Struct({
						title: Schema.String,
						body: Schema.NullOr(Schema.String),
						i18n: Schema.NullOr(NoticeI18n)
					}),
					{
						text: "SELECT title, body, recipient->'i18n' AS i18n FROM sys_notification WHERE title = 'Your change was refused'",
						params: []
					}
				);
				expect(refusedRows).toHaveLength(1);
				const refusedRow = refusedRows[0];
				if (refusedRow === undefined) throw new Error('expected refused notice');
				expect(
					renderNoticeForLocale(
						manifest,
						'zh',
						{ title: refusedRow.title, body: refusedRow.body },
						refusedRow.i18n
					).title
				).toBe('您的修改被拒绝');
			})
		)
	);

	it.live(
		'enqueues an immediate readback run when a bidirectional write acknowledges $id without $version',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(manifest, source);
					const queuedReads = () =>
						f.t.db.rows(Schema.Struct({ automation: Schema.String, cause: Schema.String }), {
							text: "SELECT automation, cause FROM sys_run WHERE automation = 'contacts.sync.crm' AND state = 'queued'",
							params: []
						});
					// With $version: no automatic readback is queued.
					yield* f.act('create', [{ name: 'Versioned Write' }]);
					f.mode('ok');
					yield* f.handler('sync.deliver');
					expect(yield* queuedReads()).toEqual([]);

					// Without $version (remote owns state to read back): enqueues one immediate readback run.
					f.t.fakes.links.answer = (_instance, _input) =>
						Effect.succeed({ status: 200, body: { $id: 'remote-no-version' } });
					yield* f.act('create', [{ name: 'Unversioned Write' }]);
					yield* f.handler('sync.deliver');
					expect(yield* queuedReads()).toEqual([
						{ automation: 'contacts.sync.crm', cause: 'provider' }
					]);
				})
			)
	);
});

/**
 * A host whose guest calls each have a CPU budget of their own. A write costs each of its changes `cost`, and
 * `answered` for every ctx answer it takes in.
 */
const metered = (budget: number, cost: (name: string) => number, answered = 0) => {
	const used = new Map<string, number>();
	const port = node_guests();
	const spend = (id: string, amount: number) => {
		const total = (used.get(id) ?? 0) + amount;
		used.set(id, total);
		if (total <= budget) return;
		throw {
			_tag: 'HostFailure',
			code: 'cpu_budget',
			message: 'the invocation used its 3000 ms of guest CPU'
		};
	};
	const Changes = Schema.fromJsonString(
		Schema.Array(Schema.Struct({ row: Schema.Struct({ name: Schema.String }) }))
	);
	return GuestIsolates.fromAbi({
		...port,
		start: async (id, start, signal) => {
			if (start.kind === 'syncWrite')
				spend(
					id,
					Schema.decodeUnknownSync(Changes)(start.input).reduce(
						(sum, { row }) => sum + cost(row.name),
						0
					)
				);
			return port.start(id, start, signal);
		},
		give: async (id, answers, signal) => {
			spend(id, answers.ids.length * answered);
			return port.give(id, answers, signal);
		}
	});
};
describe('a delivery past its CPU budget', () => {
	const contacts = manifest.exposures['contacts'];
	const crm = contacts?.syncs?.['crm'];
	if (contacts === undefined || crm === undefined) throw new Error('Missing sync fixture');
	const database = (batch: number): EngineManifest => ({
		...manifest,
		exposures: { contacts: { ...contacts, syncs: { crm: { ...crm, batch } } } },
		integrations: { crm: { description: 'CRM', driver: 'sqlserver' } }
	});
	const acks = `export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* () { return { rows: [], cursor: null, more: false }; },
	write: function* (changes) { return changes.map(({ row }) => ({ id: row.id, $id: 'remote-' + row.id })); }
} } } } } };`;
	const names = (count: number) =>
		Array.from({ length: count }, (_, i) => ({ name: `Contact ${i}` }));
	const statuses = (f: Effect.Success<ReturnType<typeof setupFor>>) =>
		f.t.db.rows(
			Schema.Struct({ status: Schema.String, attempts: Schema.Number, count: Schema.Number }),
			{
				text: 'SELECT status, attempts, count(*)::int AS count FROM sys_outbox GROUP BY 1, 2 ORDER BY 1, 2',
				params: []
			}
		);

	it.live('never fails a send for what the sends before it in the run had used', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const f = yield* setupFor(
					database(3),
					acks,
					undefined,
					metered(10, () => 1)
				);
				yield* f.act('create', names(60));
				yield* f.handler('sync.deliver');
				expect(yield* statuses(f)).toEqual([{ status: 'acked', attempts: 1, count: 60 }]);
			})
		)
	);
	it.live(
		'splits a send too large for a whole budget, down to the one change that cannot be sent',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const f = yield* setupFor(
						database(100),
						acks,
						undefined,
						metered(10, (name) => (name === 'Contact 17' ? 11 : 1))
					);
					yield* f.act('create', names(60));
					yield* f.handler('sync.deliver');
					expect(yield* statuses(f)).toEqual([
						{ status: 'acked', attempts: 1, count: 59 },
						{ status: 'dead', attempts: 1, count: 1 }
					]);
					expect(yield* f.syncs.dead_letters('crm')).toMatchObject([
						{ message: 'the invocation used its 3000 ms of guest CPU' }
					]);
					// it stays for a person, as any change a database did not take
					expect(yield* f.rows()).toHaveLength(60);
				})
			)
	);
	it.live('holds a send that had called out before it overran, and never sends it twice', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const one = `export default { model: { contacts: { bodies: { syncs: { crm: {
	read: function* () { return { rows: [], cursor: null, more: false }; },
	write: function* (changes, ctx) {
		yield* ctx.request(changes[0].row.name.startsWith('Sql') ? { op: 'values', values: {} }
			: { method: 'POST', path: '/contacts', body: { name: String(changes.length) } });
		return changes.map(({ row }) => ({ id: row.id, $id: 'remote-' + row.id }));
	}
} } } } } };`;
				const sql = yield* setupFor(
					database(100),
					one,
					undefined,
					metered(10, () => 1, 10)
				);
				let calls = 0;
				sql.t.fakes.links.answer = () =>
					Effect.sync(() => {
						calls++;
						return { rows: [] };
					});
				yield* sql.act('create', [{ name: 'Sql A' }, { name: 'Sql B' }]);
				yield* sql.handler('sync.deliver');
				expect(calls).toBe(1);
				expect(yield* statuses(sql)).toEqual([{ status: 'dead', attempts: 1, count: 2 }]);

				const http = yield* setupFor(
					manifest,
					one,
					undefined,
					metered(10, () => 1, 10)
				);
				yield* http.act('create', [{ name: 'Http A' }, { name: 'Http B' }]);
				yield* http.handler('sync.deliver');
				expect(http.calls.map((call) => call.body?.name)).toEqual(['2']);
				expect(yield* http.syncs.dead_letters('crm')).toMatchObject([
					{ message: expect.stringMatching(/reconcile/i) },
					{ message: expect.stringMatching(/reconcile/i) }
				]);
				// the provider may have taken them: neither is rolled back here
				expect((yield* http.rows()).map((row) => row.name).sort()).toEqual(['Http A', 'Http B']);
			})
		)
	);
});
