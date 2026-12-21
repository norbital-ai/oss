import { randomUUID } from 'node:crypto';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result, Schema } from 'effect';
import { Audit, audit_from_abi } from '../src/engine/audit.ts';
import { recoverAudit } from '../src/engine/audit-operation.ts';
import { prune_history, read_histories } from '../src/engine/query/history.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { Automations, Callables } from '../src/engine/services.ts';
import { TestWorkspace, memory_audit } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import type { AuditPort } from '@norbital-ai/host-api';
import type { Authority } from '../src/engine/contracts.ts';
import { decode_projected_manifest, layered, type EngineManifest } from '../src/engine/manifest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

const manifest: EngineManifest = {
	...base,
	models: {
		items: {
			description: 'Item',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		items: {
			outputs: { default: { items: { fields: 'all' } } },
			create: { columns: { items: ['title'] } },
			update: { columns: { items: ['title'] } },
			// an item's title may name a person: the model opts into erasure
			erase: { fields: ['title'] }
		}
	}
};
const fixture = (port: AuditPort, workspace: EngineManifest = manifest) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest: workspace,
				ports: audit_from_abi(port).pipe(Layer.provide(NodeCrypto.layer))
			})
		);
		const t = Context.get(context, TestWorkspace),
			writes = Context.get(context, Callables);
		const admin = (yield* t.as(t.admin)).authority;
		const act = (
			verb: 'create' | 'update' | 'erase',
			input: import('../src/decl/values.ts').Json,
			authority: Authority = admin
		) => {
			const now = t.clock.now(),
				key = randomUUID();
			return writes.acts(
				one_act({
					model: 'items',
					verb,
					input,
					key,
					issuedAt: now,
					invocationId: key,
					authority,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			);
		};
		return { t, context, act, admin };
	});

it.live(
	'an impersonated write keeps the original admin, effective identity and complete payload',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = memory_audit();
				const f = yield* fixture(store.port);
				const authority = {
					...f.admin,
					preview: { by: 'original-admin', team: null, impersonate: true as const }
				};
				expect(yield* f.act('create', [{ title: 'Attributed write' }], authority)).toMatchObject({
					outcome: { kind: 'committed' }
				});
				const prepared = [...store.records.values()].find((record) => record.status === 'prepared');
				expect(prepared).toMatchObject({
					actor: { id: 'original-admin' },
					payload: {
						request: [{ model: 'items', verb: 'create', input: [{ title: 'Attributed write' }] }],
						acting_as: {
							kind: 'member',
							id: f.admin.actor.kind === 'member' ? f.admin.actor.id : ''
						},
						preview: { by: 'original-admin', impersonate: true }
					}
				});
			})
		)
);

it.live(
	"a call's writes are audited as whoever called it, each of them, beside the run that wrote",
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = memory_audit();
				const guest = yield* program(`export default {
	automation: { file: { body: function* (input, ctx) {
		yield* ctx.act({ 'items.create': [{ title: input.title }] });
		yield* ctx.act({ 'items.create': [{ title: input.title + ' again' }] });
		return 'filed';
	} } }
};`);
				const called = Result.getOrThrow(
					decode_projected_manifest({
						workspace: { tz: 'UTC', locale: 'en' },
						models: {
							items: {
								description: 'Item',
								record_label: 'record.title',
								fields: { title: { kind: 'text' } }
							}
						},
						relationships: {},
						exposures: {
							items: {
								outputs: { default: { items: { fields: 'all' } } },
								create: { columns: { items: ['title'] } }
							}
						},
						integrations: {},
						policies: {
							filer: {
								description: 'Files items',
								grants: { items: { create: { columns: { items: ['title'] } } } }
							}
						},
						automations: {
							file: {
								mode: 'call',
								description: 'File an item',
								input: { title: { kind: 'text' } },
								output: { kind: 'text' },
								policies: ['filer']
							}
						},
						mcp: {},
						custom_fields: {},
						agent: { skills: {} },
						apps: {}
					})
				);
				const context = yield* Layer.build(
					TestWorkspace.layer({
						manifest: called,
						guest,
						ports: audit_from_abi(store.port).pipe(Layer.provide(NodeCrypto.layer))
					})
				);
				const t = Context.get(context, TestWorkspace);
				const { authority } = yield* t.as(t.admin);
				const now = t.clock.now();
				expect(
					yield* Context.get(context, Automations).call({
						automation: 'file',
						input: { title: 'Lock' },
						authority,
						bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
					})
				).toMatchObject({ kind: 'committed', output: 'filed' });
				const prepared = [...store.records.values()].filter(
					(record) => record.status === 'prepared'
				);
				const admin = {
					kind: 'member',
					id: authority.actor.kind === 'member' ? authority.actor.id : ''
				};
				expect(prepared).toMatchObject(
					['Lock', 'Lock again'].map((title) => ({
						action: 'items.create',
						actor: admin,
						payload: {
							request: [{ model: 'items', verb: 'create', input: [{ title }] }],
							acting_as: { kind: 'system' },
							automation: 'file'
						}
					}))
				);
			})
		)
);

it.live('audited writes can create and update a model named receipt', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const f = yield* fixture(memory_audit().port, {
				...manifest,
				models: {
					receipt: {
						description: 'Proof',
						record_label: 'record.title',
						fields: { title: { kind: 'text' } }
					}
				},
				relationships: {
					'receipt.supports': {
						to: 'receipt',
						inverse: 'proofs',
						optional: true,
						on_delete: 'set_null'
					}
				},
				exposures: {
					receipt: {
						outputs: { default: { receipt: { fields: 'all' } } },
						create: { columns: { receipt: ['title', 'supports'] } },
						update: { columns: { receipt: ['title'] } }
					}
				}
			});
			const member = yield* f.t.as(f.t.admin);
			const acts = (value: Record<string, import('../src/decl/values.ts').Json>) => value;
			const created = yield* member.act(acts({ 'receipt.create': [{ title: 'Proof' }] }));
			const [row] = created.records;
			if (row === undefined) throw new Error('Expected a committed receipt');
			expect(
				(yield* member.act(
					acts({
						'receipt.update': [
							{
								target: { id: row.id, revision: row.revision },
								set: { title: 'Verified proof' }
							}
						]
					})
				)).kind
			).toBe('committed');
		})
	)
);

it.live('durable preparation fails before a governed mutation can write', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			const f = yield* fixture({
				...store.port,
				append: async () => {
					throw new Error('audit offline');
				}
			});
			expect(yield* Effect.flip(f.act('create', [{ title: 'Must not exist' }]))).toMatchObject({
				code: 'unavailable'
			});
			expect(
				yield* f.t.db.value(Schema.Number, { text: 'SELECT count(*)::int FROM items', params: [] })
			).toBe(0);
			expect(store.records.size).toBe(0);
		})
	)
);

it.live('governed writes accept an explicitly buffered host audit facility', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			const f = yield* fixture({ ...store.port, mode: 'buffered' });
			expect(yield* f.act('create', [{ title: 'Buffered receipt' }])).toMatchObject({
				outcome: { kind: 'committed' }
			});
			expect([...store.records.values()].some((record) => record.status === 'committed')).toBe(
				true
			);
		})
	)
);

it.live(
	'history erasure waits for complete external audit and recovers an append-before-ack crash window',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = memory_audit();
				let blocked = true;
				let lookupOffline = false;
				let recorded_at: string | undefined;
				const f = yield* fixture({
					...store.port,
					detail: async (id, signal) => {
						if (lookupOffline) throw new Error('audit lookup offline');
						const event = await store.port.detail(id, signal);
						return event !== null && event.status === 'prepared' && recorded_at !== undefined
							? { ...event, recorded_at }
							: event;
					},
					append: async (events, signal) => {
						if (blocked && events.some((event) => event.status !== 'prepared'))
							throw new Error('terminal append offline');
						await store.port.append(events, signal);
					}
				});
				const created = yield* f.act('create', [{ title: 'Synthetic private title' }]);
				if (created.outcome.kind !== 'committed') throw new Error('Expected committed fixture');
				const row = created.outcome.records.find((record) => record.model === 'items');
				if (row === undefined) throw new Error('Missing committed item');
				expect(
					yield* f.act('erase', { target: row.id, set: { title: 'Sanitised' } })
				).toMatchObject({
					outcome: { kind: 'committed' }
				});
				expect(
					yield* f.t.db.value(Schema.String, {
						text: 'SELECT title FROM items WHERE id=$1',
						params: [row.id]
					})
				).toBe('Sanitised');
				const now = f.t.clock.now(),
					bindings = { now, today: now.slice(0, 10), tz: 'UTC' };
				const prior = (yield* read_histories(
					f.t.db,
					manifest,
					{
						model: 'items',
						full: true,
						records: [{ id: row.id, at: { _tag: 'Revision', revision: 1 } }]
					},
					{ as: 'workspace' },
					bindings
				))[0];
				expect(JSON.stringify(prior)).not.toContain('Synthetic private title');
				expect(
					(yield* read_histories(
						f.t.db,
						manifest,
						{ model: 'items', full: true, records: [{ id: row.id }] },
						{ as: 'workspace' },
						bindings
					))[0]
				).toMatchObject({ id: row.id, revision: 2, title: 'Sanitised' });
				yield* prune_history(f.t.db, 1);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_history WHERE collection=$1 AND record=$2::uuid',
						params: ['items', row.id]
					})
				).toBe(2);
				const recover = recoverAudit(f.t.db).pipe(
					Effect.provideService(Audit, Context.get(f.context, Audit))
				);
				blocked = false;
				yield* recover;
				const Change = Schema.Struct({
					change: Schema.Struct({
						old: Schema.NullOr(Schema.Struct({ title: Schema.String })),
						new: Schema.NullOr(Schema.Struct({ title: Schema.String }))
					})
				});
				const change = (revision: number) => {
					const event = [...store.records.values()].find(
						(event) => event.subject?.id === row.id && event.subject.revision === revision
					);
					if (event === undefined) throw new Error('Missing complete external row event');
					return Schema.decodeUnknownSync(Change)(event.payload).change;
				};
				expect(change(2)).toEqual({
					old: { title: 'Synthetic private title' },
					new: { title: 'Sanitised' }
				});
				expect(
					yield* f.t.db.value(Schema.Boolean, {
						text: "SELECT EXISTS (SELECT 1 FROM fus_history WHERE changes->>'title'=$1)",
						params: ['Synthetic private title']
					})
				).toBe(false);
				expect(
					yield* f.act('update', [{ target: row.id, set: { title: 'Later title' } }])
				).toMatchObject({ outcome: { kind: 'committed' } });
				expect(change(3)).toEqual({ old: { title: 'Sanitised' }, new: { title: 'Later title' } });
				// The append is durable, but the process loses its local acknowledgement before physical purge.
				yield* f.t.db.transaction({
					statements: [
						{
							text: "CREATE FUNCTION audit_ack_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ack offline'; END; $$",
							params: []
						},
						{
							text: 'CREATE TRIGGER audit_ack_outage BEFORE UPDATE ON fus_audit_receipt FOR EACH ROW EXECUTE FUNCTION audit_ack_outage()',
							params: []
						}
					]
				});
				expect(yield* f.act('erase', { target: row.id })).toMatchObject({
					outcome: { kind: 'committed' }
				});
				expect(change(4)).toEqual({ old: { title: 'Later title' }, new: null });
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_erase',
						params: []
					})
				).toBe(1);
				expect(
					(yield* read_histories(
						f.t.db,
						manifest,
						{ model: 'items', full: true, records: [{ id: row.id }] },
						{ as: 'workspace' },
						bindings
					))[0]
				).toBeNull();
				yield* f.t.db.transaction({
					statements: [
						{ text: 'DROP TRIGGER audit_ack_outage ON fus_audit_receipt', params: [] },
						{ text: 'DROP FUNCTION audit_ack_outage()', params: [] }
					]
				});
				const before = [...store.records.values()];
				yield* recover;
				expect([...store.records.values()]).toEqual(before);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_erase',
						params: []
					})
				).toBe(0);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM fus_history WHERE collection=$1 AND record=$2::uuid AND cause='erased'",
						params: ['items', row.id]
					})
				).toBe(1);
				// Expiry is separate from acknowledgement and requires a healthy host, even after the native deadline.
				blocked = true;
				recorded_at = '2000-01-01T00:00:00.123456Z';
				const expiring = yield* f.act('create', [{ title: 'Private expiry fixture' }]);
				if (expiring.outcome.kind !== 'committed')
					throw new Error('Expected expiring fixture commit');
				const expiringRow = expiring.outcome.records.find((entry) => entry.model === 'items');
				if (expiringRow === undefined) throw new Error('Missing expiring fixture');
				yield* f.act('erase', { target: expiringRow.id });
				const operations = yield* f.t.db.rows(Schema.Struct({ operation: Schema.String }), {
					text: 'SELECT operation FROM fus_history WHERE collection=$1 AND record=$2::uuid ORDER BY revision',
					params: ['items', expiringRow.id]
				});
				expect(operations).toHaveLength(2);
				const retained = operations[0];
				if (retained === undefined) throw new Error('Missing retained receipt fixture');
				const ids = operations.map((entry) => entry.operation);
				expect(
					yield* f.t.db.rows(Schema.Struct({ expires: Schema.String }), {
						text: `SELECT to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires FROM fus_audit_receipt WHERE operation IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY operation`,
						params: [JSON.stringify(ids)]
					})
				).toEqual([
					{ expires: '2000-01-31T00:00:00.123456Z' },
					{ expires: '2000-01-31T00:00:00.123456Z' }
				]);
				expect(
					yield* Effect.flip(
						f.t.db.write({
							text: 'UPDATE fus_audit_receipt SET expires_at=NULL WHERE operation=$1',
							params: [retained.operation]
						})
					)
				).toMatchObject({ sqlstate: '23502' });
				expect(
					yield* Effect.flip(
						f.t.db.write({
							text: "UPDATE fus_audit_receipt SET expires_at='infinity'::timestamptz WHERE operation=$1",
							params: [retained.operation]
						})
					)
				).toMatchObject({ sqlstate: '23514' });
				expect(
					yield* Effect.flip(
						f.t.db.write({
							text: "UPDATE fus_audit_receipt SET expired_at='infinity'::timestamptz WHERE operation=$1",
							params: [retained.operation]
						})
					)
				).toMatchObject({ sqlstate: '23514' });
				yield* f.t.db.write({
					text: "UPDATE fus_audit_receipt SET expires_at=clock_timestamp()+interval '1 day' WHERE operation=$1",
					params: [retained.operation]
				});
				const deadline = () =>
					f.t.db.value(Schema.String, {
						text: 'SELECT expires_at::text FROM fus_audit_receipt WHERE operation=$1',
						params: [retained.operation]
					});
				const expires = yield* deadline();
				yield* TestDb.migrate(f.t.db, layered(manifest));
				expect(yield* deadline()).toBe(expires);
				lookupOffline = true;
				for (const operation of ids) store.records.delete(`${operation}:prepared`);
				const expiredEvents = [...store.records.values()];
				expect(yield* Effect.flip(recover)).toMatchObject({ code: 'unavailable' });
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_receipt WHERE operation IN (SELECT jsonb_array_elements_text($1::jsonb)) AND expired_at IS NOT NULL',
						params: [JSON.stringify(ids)]
					})
				).toBe(0);
				lookupOffline = false;
				expect(yield* recover).toBe(true);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_receipt WHERE operation IN (SELECT jsonb_array_elements_text($1::jsonb)) AND expired_at IS NOT NULL',
						params: [JSON.stringify(ids)]
					})
				).toBe(1);
				expect(
					yield* f.t.db.value(Schema.Boolean, {
						text: 'SELECT expired_at IS NULL FROM fus_audit_receipt WHERE operation=$1',
						params: [retained.operation]
					})
				).toBe(true);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_erase',
						params: []
					})
				).toBe(1);
				yield* f.t.db.write({
					text: "UPDATE fus_audit_receipt SET expires_at=clock_timestamp()-interval '1 second' WHERE operation=$1",
					params: [retained.operation]
				});
				expect(yield* recover).toBe(false);
				expect([...store.records.values()]).toEqual(expiredEvents);
				expect(
					yield* f.t.db.rows(
						Schema.Struct({ acknowledged: Schema.Boolean, expired: Schema.Boolean }),
						{
							text: 'SELECT acknowledged_at IS NOT NULL AS acknowledged,expired_at IS NOT NULL AS expired FROM fus_audit_receipt WHERE operation IN (SELECT jsonb_array_elements_text($1::jsonb))',
							params: [JSON.stringify(ids)]
						}
					)
				).toEqual([
					{ acknowledged: false, expired: true },
					{ acknowledged: false, expired: true }
				]);
				expect(
					yield* f.t.db.value(Schema.Number, {
						text: 'SELECT count(*)::int FROM fus_audit_erase',
						params: []
					})
				).toBe(0);
				expect(
					yield* f.t.db.value(Schema.Boolean, {
						text: "SELECT EXISTS (SELECT 1 FROM fus_history WHERE changes->>'title'='Private expiry fixture')",
						params: []
					})
				).toBe(false);
			})
		)
);

it.live('committed writes recover complete external payloads after terminal append failure', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			let blocked = true;
			const f = yield* fixture({
				...store.port,
				append: async (events, signal) => {
					if (blocked && events.some((event) => event.status !== 'prepared'))
						throw new Error('terminal append offline');
					await store.port.append(events, signal);
				}
			});
			const original = 'full payload '.repeat(2000);
			const created = yield* f.act('create', [{ title: original }]);
			if (created.outcome.kind !== 'committed') throw new Error('Expected committed fixture');
			const row = created.outcome.records.find((record) => record.model === 'items');
			if (row === undefined) throw new Error('Missing committed item');
			expect([...store.records.values()].every((event) => event.status === 'prepared')).toBe(true);
			expect(
				yield* f.t.db.value(Schema.String, {
					text: 'SELECT title FROM items WHERE id=$1',
					params: [row.id]
				})
			).toBe(original);
			blocked = false;
			const recover = recoverAudit(f.t.db).pipe(
				Effect.provideService(Audit, Context.get(f.context, Audit))
			);
			yield* recover;
			const before = [...store.records.values()];
			expect(
				before.some((event) => event.id.endsWith(':terminal') && event.status === 'committed')
			).toBe(true);
			const full = before.find((event) => event.subject?.id === row.id);
			if (full === undefined) throw new Error('Missing recovered row event');
			if (f.t.admin.actor.kind !== 'member') throw new Error('Expected member actor');
			expect(full.actor.id).toBe(f.t.admin.actor.id);
			expect(full.payload_bytes).toBeGreaterThan(16 * 1024);
			expect(JSON.stringify(full.payload)).toContain(original);
			yield* recover;
			expect([...store.records.values()]).toEqual(before);
			expect(yield* f.act('update', [{ target: row.id, set: { title: 'Updated' } }])).toMatchObject(
				{
					outcome: { kind: 'committed' }
				}
			);
			const updated = [...store.records.values()].find(
				(event) => event.subject?.id === row.id && event.subject.revision === 2
			);
			if (updated === undefined) throw new Error('Missing update event');
			const image = Schema.decodeUnknownSync(
				Schema.Struct({
					change: Schema.Struct({
						old: Schema.Struct({ title: Schema.String, revision: Schema.Number }),
						new: Schema.Struct({ title: Schema.String, revision: Schema.Number })
					})
				})
			)(updated.payload);
			expect(image.change.old).toEqual({ title: original, revision: 1 });
			expect(image.change.new).toEqual({ title: 'Updated', revision: 2 });
		})
	)
);

it.live('a bulk write sends every row and its complete request in one audit append', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			const appends: number[] = [];
			const f = yield* fixture({
				...store.port,
				append: async (events, signal) => {
					appends.push(events.length);
					await store.port.append(events, signal);
				}
			});
			const has = (payload: unknown) =>
				typeof payload === 'object' && payload !== null && 'request' in payload;
			const rowEvents = () =>
				[...store.records.values()].filter((event) => event.id.includes(':row:'));
			expect(yield* f.act('create', [{ title: 'One' }])).toMatchObject({
				outcome: { kind: 'committed' }
			});
			expect(rowEvents().map((event) => has(event.payload))).toEqual([true]);
			store.records.clear();
			appends.length = 0;
			const rows = Array.from({ length: 513 }, (_, i) => ({ title: `Bulk ${i}` }));
			expect(yield* f.act('create', rows)).toMatchObject({ outcome: { kind: 'committed' } });
			expect(appends).toEqual([1, rows.length + 1]);
			expect(rowEvents()).toHaveLength(rows.length);
			expect(rowEvents().every((event) => !has(event.payload))).toBe(true);
			const terminal = [...store.records.values()].find((event) => event.id.endsWith(':terminal'));
			const payload = Schema.decodeUnknownSync(
				Schema.Struct({
					request: Schema.Json,
					records: Schema.Array(Schema.Struct({ new: Schema.Struct({ title: Schema.String }) }))
				})
			)(terminal?.payload);
			expect(payload.records.map((row) => row.new.title).sort()).toEqual(
				rows.map((row) => row.title).sort()
			);
			expect(JSON.stringify(payload.request)).toContain('Bulk 512');
		})
	)
);

it.live('a committed append cut off midway recovers under the same ids with the same content', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const store = memory_audit();
			let cut = false;
			const f = yield* fixture({
				...store.port,
				// a host deadline that lands mid-append: the first half is stored, the call fails
				append: async (events, signal) => {
					if (cut && events.some((event) => event.status !== 'prepared')) {
						cut = false;
						await store.port.append(events.slice(0, Math.ceil(events.length / 2)), signal);
						throw new Error('observability writer deadline expired');
					}
					await store.port.append(events, signal);
				}
			});
			const created = yield* f.act('create', [{ title: 'A' }, { title: 'B' }, { title: 'C' }]);
			if (created.outcome.kind !== 'committed') throw new Error('Expected committed fixture');
			const ids = created.outcome.records.map((record) => record.id);
			cut = true;
			expect(
				yield* f.act(
					'update',
					ids.map((target) => ({ target, set: { title: `${target} updated` } }))
				)
			).toMatchObject({ outcome: { kind: 'committed' } });
			const recover = recoverAudit(f.t.db).pipe(
				Effect.provideService(Audit, Context.get(f.context, Audit))
			);
			expect(yield* recover).toBe(false);
			const updates = [...store.records.values()].filter(
				(event) => event.id.includes(':row:') && event.subject?.revision === 2
			);
			expect(updates).toHaveLength(3);
			expect(
				[...store.records.values()]
					.filter((event) => event.id.endsWith(':terminal'))
					.map((event) => event.status)
			).toEqual(['committed', 'committed']);
			const before = [...store.records.values()];
			expect(yield* recover).toBe(false);
			expect([...store.records.values()]).toEqual(before);
		})
	)
);

it.live(
	'recovery settles once when an earlier append left different row content under its ids',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = memory_audit();
				let cut = false,
					appends = 0;
				const f = yield* fixture({
					...store.port,
					// the cut-off attempt stored row events the history does not rebuild byte for byte
					append: async (events, signal) => {
						appends++;
						if (cut && events.some((event) => event.status !== 'prepared')) {
							cut = false;
							await store.port.append(
								events
									.filter((event) => event.id.includes(':row:'))
									.map((event) => ({
										...event,
										payload: { change: 'as an older schema wrote it' }
									})),
								signal
							);
							throw new Error('observability writer deadline expired');
						}
						await store.port.append(events, signal);
					}
				});
				cut = true;
				expect(yield* f.act('create', [{ title: 'A' }, { title: 'B' }])).toMatchObject({
					outcome: { kind: 'committed' }
				});
				const recover = recoverAudit(f.t.db).pipe(
					Effect.provideService(Audit, Context.get(f.context, Audit))
				);
				expect(yield* recover).toBe(false);
				const ids = [...store.records.keys()];
				expect(ids.filter((id) => id.includes(':recovered:'))).toHaveLength(2);
				expect(ids.filter((id) => id.endsWith(':terminal'))).toHaveLength(1);
				// settled: a later scan appends nothing
				const settled = appends;
				expect(yield* recover).toBe(false);
				expect(appends).toBe(settled);
			})
		)
);

it.live(
	'recovery checks bounded pages and leaves mismatched and unconfirmed receipts pending',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = memory_audit();
				const f = yield* fixture(store.port);
				yield* f.act('create', [{ title: 'control' }]);
				const audit = Context.get(f.context, Audit);
				const terminal = [...store.records.values()].find((row) => row.id.endsWith(':terminal'));
				if (!terminal) throw new Error('Missing terminal event');
				const detail = yield* audit.detail(terminal.id);
				if (!detail) throw new Error('Missing confirmed payload');
				yield* f.t.db.write({
					text: `INSERT INTO fus_audit_receipt(operation,at,expires_at)
				SELECT 'test-'||n,at,clock_timestamp()+interval '1 day'
				FROM fus_audit_receipt CROSS JOIN generate_series(1,203) n WHERE operation=$1`,
					params: [terminal.operation_id]
				});
				let active = 0,
					lookups = 0,
					peak = 0,
					repaired = false;
				const recover = recoverAudit(f.t.db).pipe(
					Effect.provideService(Audit, {
						...audit,
						detail: (id) =>
							Effect.gen(function* () {
								const operation_id = id.split(':')[0];
								if (!operation_id?.startsWith('test-')) return yield* audit.detail(id);
								lookups++;
								peak = Math.max(peak, ++active);
								yield* Effect.yieldNow;
								active--;
								const record = { ...detail, id, operation_id };
								if (!repaired) {
									if (operation_id === 'test-1') return detail;
									if (operation_id === 'test-2') return { ...record, status: 'unknown' as const };
									if (operation_id === 'test-3')
										return { ...record, payload: { committedAt: 'wrong', records: [] } };
									if (operation_id === 'test-4') return null;
								}
								return record;
							})
					})
				);
				const pending = f.t.db.rows(Schema.Struct({ operation: Schema.String }), {
					text: 'SELECT operation FROM fus_audit_receipt WHERE acknowledged_at IS NULL ORDER BY operation',
					params: []
				});
				expect(yield* recover).toBe(true);
				expect((yield* pending).map((row) => row.operation)).toEqual([
					'test-1',
					'test-2',
					'test-3',
					'test-4'
				]);
				expect(peak).toBeGreaterThan(1);
				expect(peak).toBeLessThanOrEqual(8);
				repaired = true;
				expect(yield* recover).toBe(false);
				expect(yield* pending).toEqual([]);
				for (const size of [1, 50, 999, 1_000, 1_001, 10_000]) {
					yield* f.t.db.write({
						text: `INSERT INTO fus_audit_receipt(operation,at,expires_at)
							SELECT 'test-batch-'||$2::text||'-'||n,at,clock_timestamp()+interval '1 day'
							FROM fus_audit_receipt CROSS JOIN generate_series(1,$2::int) n WHERE operation=$1`,
						params: [terminal.operation_id, size]
					});
					lookups = 0;
					expect(yield* recover).toBe(false);
					expect(yield* pending).toEqual([]);
					expect(lookups).toBe(size);
					expect(peak).toBeLessThanOrEqual(8);
				}
				const before = [...store.records.keys()];
				expect(yield* recover).toBe(false);
				expect([...store.records.keys()]).toEqual(before);
			})
		)
);
