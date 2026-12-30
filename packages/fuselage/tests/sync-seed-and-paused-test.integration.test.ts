import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { RunHandlers, Runs } from '../src/engine/services.ts';
import { Syncs } from '../src/engine/sync/index.ts';
import { load_pack, memory_source } from '../src/engine/write/pack.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { new_id } from '../src/decl/id.ts';
import type { Json } from '../src/decl/values.ts';
import { manifest as base } from './write-fixture.ts';
import { team_rows } from './support/teams.ts';

const TEAMS = {
	ops: { policies: ['erp_sync'] }
};

const manifest: EngineManifest = {
	...base,
	models: {
		orders: {
			description: 'Orders',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				total: { kind: 'sum', of: 'lines.amount' },
				line_count: { kind: 'count', of: 'lines' }
			}
		},
		order_lines: {
			description: 'Order lines',
			record_label: 'record.order',
			fields: {
				order: { kind: 'ref', to: 'orders', inverse: 'lines', owned: true },
				amount: { kind: 'decimal', scale: 2 }
			}
		}
	},
	relationships: {
		'order_lines.order': {
			to: 'orders',
			inverse: 'lines',
			owned: true
		}
	},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: 'all' } } },
			create: { columns: { orders: ['code'] } },
			update: { columns: { orders: ['code'] } },
			delete: {},
			syncs: { erp: { with: 'erp', policies: ['erp_sync'], read: true, write: true } }
		},
		order_lines: {
			queries: { default: { order_lines: { fields: 'all' } } },
			create: { columns: { order_lines: ['order', 'amount'] } },
			update: { columns: { order_lines: ['amount'] } },
			delete: {}
		}
	},
	integrations: {
		erp: {
			description: 'ERP',
			driver: 'http',
			http: { base_url: 'https://erp.example' },
			test: true
		}
	},
	policies: {
		erp_sync: {
			audience: 'member',
			description: 'ERP sync',
			grants: {
				orders: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				order_lines: { queries: { default: {} }, create: {}, update: {}, delete: {} }
			}
		}
	}
};

const untyped = (acts: { readonly [callable: string]: Json }) => acts;

const guestSource = `export default {
	integration_definition: {
		erp: {
			bodies: {
				test: function* (ctx) {
					return yield* ctx.request({ method: 'GET', path: '/ping' });
				}
			}
		}
	}
};`;

const orderId = '0195b000-0000-7000-8000-000000000001';
const lineId = '0195b000-0000-7000-8000-000000000002';
const syncId = '0195b000-0000-7000-8000-000000000003';
const syncRowId = '0195b000-0000-7000-8000-000000000004';
const userId = '0195b000-0000-7000-8000-000000000005';

describe('cutover SYNC_SEED and paused Syncs.test', () => {
	it.live(
		'loads sys_sync and sys_sync_row via load_pack, aligns acked_revision after rollups, and allows Syncs.test while paused',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const db = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
					const source = memory_source(
						'cutover',
						{
							sys_team: team_rows(TEAMS),
							sys_user: [
								{
									id: userId,
									name: 'Ops',
									email: 'ops@example.invalid',
									kind: 'staff',
									active: true,
									admin: true,
									team: 'ops'
								}
							],
							sys_integration: [
								{
									id: 'erp',
									integration: 'erp',
									name: 'ERP',
									owner: null,
									active: false,
									configuration: {}
								}
							],
							orders: [{ id: orderId, code: 'SO-1', total: '125.50', line_count: 1 }],
							order_lines: [{ id: lineId, order: orderId, amount: '125.50' }],
							sys_sync: [
								{
									id: syncId,
									sync: 'orders.sync.erp',
									instance: 'erp',
									partition: '',
									cursor: { page: 1 },
									cycle: 1,
									phase: 'read',
									health: { state: 'ready' },
									digest: 'abc',
									version: 1,
									started_at: '2026-11-22T00:00:00Z'
								}
							],
							sys_sync_row: [
								{
									id: syncRowId,
									sync: 'orders.sync.erp',
									instance: 'erp',
									partition: '',
									remote_id: 'R-1',
									record: orderId,
									remote_version: 'v1',
									cycle: 1,
									acked_revision: 1
								}
							]
						},
						[],
						[],
						() => Effect.succeed(new Uint8Array())
					);

					const loaded = yield* load_pack(db, manifest, source, '2026-11-23T00:00:00Z');
					expect(loaded).toBe(true);

					const [ord] = yield* db.read([
						{
							text: 'SELECT revision, total, line_count FROM orders WHERE id = $1',
							params: [orderId]
						}
					]);
					const [sr] = yield* db.read([
						{ text: 'SELECT acked_revision FROM sys_sync_row WHERE id = $1', params: [syncRowId] }
					]);
					const rev = Number(ord?.rows[0]?.['revision']);
					const acked = Number(sr?.rows[0]?.['acked_revision']);
					expect(ord?.rows[0]?.['total']).toBe('125.50');
					expect(Number(ord?.rows[0]?.['line_count'])).toBe(1);
					expect(rev).toBeGreaterThanOrEqual(2);
					expect(acked).toBe(rev);

					// Syncs.test must succeed even though sys_integration.active is false (paused)
					let pinged = 0;
					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* program(guestSource),
							db: Layer.succeed(TenantDb, db),
							now: '2026-11-23T00:00:00.000Z'
						})
					);
					const t = Context.get(context, TestWorkspace);
					t.fakes.links.answer = () => {
						pinged++;
						return Effect.succeed({ status: 200, body: { ok: true } });
					};
					const syncs = Context.get(context, Syncs);
					yield* syncs.test('erp');
					expect(pinged).toBe(1);
				})
			)
	);
	it.live(
		'unbound initialization skips mapped snapshots, seeds missing rows and still delivers later edits',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const orders = manifest.exposures['orders'];
					if (!orders) throw new Error('Missing orders');
					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest: {
								...manifest,
								exposures: {
									...manifest.exposures,
									orders: {
										...orders,
										syncs: {
											erp: {
												with: 'erp',
												policies: ['erp_sync'],
												read: true,
												write: true,
												initialize: 'unbound'
											}
										}
									}
								}
							},
							guest: yield* program(guestSource),
							seed: {
								sys_integration: [{ id: 'erp', integration: 'erp', name: 'ERP', active: true }]
							}
						})
					);
					const t = Context.get(context, TestWorkspace);
					const admin = yield* t.as(t.admin);
					const mapped = new_id('orders'),
						missing = new_id('orders');
					yield* admin.wire_act(
						untyped({
							'orders.create': [
								{ id: mapped, code: 'SO-1' },
								{ id: missing, code: 'SO-2' }
							]
						})
					);
					yield* t.db.write({ text: 'DELETE FROM sys_outbox', params: [] });
					yield* t.db.write({
						text: `INSERT INTO sys_sync_row (id, sync, instance, partition, remote_id, record, cycle, acked_revision)
						SELECT uuidv7(), 'orders.sync.erp', 'erp', '', code, id::text, 1, revision FROM orders WHERE code='SO-1'`,
						params: []
					});
					yield* t.db.write({
						text: "UPDATE orders SET code='UPGRADED' WHERE code='SO-1'",
						params: []
					});
					yield* Context.get(context, Runs).boot();
					const [run] = yield* t.db.rows(Schema.Struct({ id: Schema.String, input: Schema.Json }), {
						text: "SELECT id, input FROM sys_run WHERE automation = 'sync.backfill'",
						params: []
					});
					const handler = yield* Context.get(context, RunHandlers).handler('sync.backfill');
					if (Option.isNone(handler) || !run) throw new Error('No backfill to run');
					yield* handler.value(run.input, { id: run.id, starter: null });
					const queued = () =>
						t.db.rows(Schema.Struct({ record: Schema.String }), {
							text: 'SELECT record FROM sys_outbox ORDER BY seq',
							params: []
						});
					expect(yield* queued()).toEqual([{ record: missing }]);
					yield* admin.wire_act(
						untyped({
							'orders.update': [{ target: { id: mapped, revision: 2 }, set: { code: 'EDITED' } }]
						})
					);
					expect(yield* queued()).toEqual([{ record: missing }, { record: mapped }]);
				})
			)
	);
	it.live('a connection initializing sends an edit it never sent, and no rollup', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						guest: yield* program(guestSource),
						seed: {
							sys_integration: [{ id: 'erp', integration: 'erp', name: 'ERP', active: true }]
						}
					})
				);
				const t = Context.get(context, TestWorkspace);
				const admin = yield* t.as(t.admin);
				const [summed, edited] = [new_id('orders'), new_id('orders')];
				yield* admin.wire_act(
					untyped({
						'orders.create': [
							{ id: summed, code: 'SO-1' },
							{ id: edited, code: 'SO-2' }
						]
					})
				);
				// both sent as created; a line then moves one's total and someone renames the other, neither sent
				yield* t.db.write({
					text: `INSERT INTO sys_sync_row (id, sync, instance, partition, remote_id, record, cycle, acked_revision)
						SELECT uuidv7(), 'orders.sync.erp', 'erp', '', code, id::text, 1, revision FROM orders`,
					params: []
				});
				yield* admin.wire_act(
					untyped({ 'order_lines.create': [{ order: summed, amount: '5.00' }] })
				);
				yield* admin.wire_act(
					untyped({
						'orders.update': [{ target: { id: edited, revision: 1 }, set: { code: 'SO-3' } }]
					})
				);
				yield* t.db.write({ text: 'DELETE FROM sys_outbox', params: [] });
				yield* Context.get(context, Runs).boot();
				const [run] = yield* t.db.rows(Schema.Struct({ id: Schema.String, input: Schema.Json }), {
					text: "SELECT id, input FROM sys_run WHERE automation = 'sync.backfill'",
					params: []
				});
				const handler = yield* Context.get(context, RunHandlers).handler('sync.backfill');
				if (Option.isNone(handler) || run === undefined) throw new Error('No backfill to run');
				yield* handler.value(run.input, { id: run.id, starter: null });
				expect(
					yield* t.db.rows(Schema.Struct({ record: Schema.String }), {
						text: 'SELECT record FROM sys_outbox',
						params: []
					})
				).toEqual([{ record: edited }]);
			})
		)
	);
	it.live('a read that writes rows is followed at once by the sync of what they own', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(
					TestWorkspace.layer({
						manifest: {
							...manifest,
							exposures: {
								...manifest.exposures,
								order_lines: {
									...manifest.exposures['order_lines'],
									queries: { default: { order_lines: { fields: 'all' } } },
									syncs: { erp: { with: 'erp', policies: ['erp_sync'], read: true } }
								}
							}
						},
						guest: yield* program(`export default { model: { orders: { bodies: { syncs: { erp: {
							read: function* ({ cursor }) {
								return { rows: cursor === null ? [{ $id: 'R-1', $version: '1', code: 'SO-1' }] : [], cursor: 1, more: false };
							},
							write: function* () { return []; }
						} } } }, order_lines: { bodies: { syncs: { erp: {
							read: function* () { return { rows: [], cursor: 1, more: false }; }
						} } } } } };`),
						seed: {
							sys_integration: [{ id: 'erp', integration: 'erp', name: 'ERP', active: true }]
						}
					})
				);
				const t = Context.get(context, TestWorkspace);
				const read = yield* Context.get(context, RunHandlers).handler('orders.sync.erp');
				if (Option.isNone(read)) throw new Error('No orders read');
				const lines = () =>
					t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM sys_run WHERE automation = 'order_lines.sync.erp'",
						params: []
					});
				const input = { instance: 'erp', partition: '' };
				yield* read.value(input, { id: 'first', starter: null });
				expect(yield* lines()).toBe(1);
				// a page that brings nothing is followed by nothing
				yield* read.value(input, { id: 'second', starter: null });
				expect(yield* lines()).toBe(1);
			})
		)
	);
	it.live.each([
		{ spent: 'reading a page', spins: 'read' },
		{ spent: 'saving a page', spins: 'create' }
	])('a run out of CPU $spent goes on from the page before in a run of its own', ({ spins }) =>
		Effect.scoped(
			Effect.gen(function* () {
				const saved = manifest.exposures['orders'];
				if (saved === undefined) throw new Error('No orders exposure');
				const context = yield* Layer.build(
					TestWorkspace.layer({
						manifest: {
							...manifest,
							exposures: {
								...manifest.exposures,
								orders: { ...saved, create: { columns: { orders: ['code'] }, transform: true } }
							}
						},
						guest:
							yield* program(`export default { model: { orders: { bodies: { create: function* (rows) {
							while (rows.some(({ set }) => set.code === 'create'));
							return rows.map(({ set }) => set);
						}, syncs: { erp: {
							read: function* ({ cursor }, ctx) {
								const page = cursor ?? 0;
								const { spin } = yield* ctx.request({ method: 'GET', path: '/pages', output: { kind: 'json' } });
								while (spin === 'read');
								return { rows: [{ $id: 'R-' + page, $version: '1', code: spin ?? 'SO-' + page }], cursor: page + 1, more: page < 2 };
							},
							write: function* () { return []; }
						} } } } } };`),
						guest_cpu_ms: 300,
						seed: {
							sys_integration: [{ id: 'erp', integration: 'erp', name: 'ERP', active: true }]
						}
					})
				);
				const t = Context.get(context, TestWorkspace);
				// the second page of the first run spends what CPU the run has left
				let asked = 0;
				t.fakes.links.answer = () =>
					Effect.sync(() => ({ status: 200, body: { spin: ++asked === 2 ? spins : null } }));
				const read = yield* Context.get(context, RunHandlers).handler('orders.sync.erp');
				if (Option.isNone(read)) throw new Error('No orders read');
				const input = { instance: 'erp', partition: '' };
				yield* read.value(input, { id: 'first', starter: null });
				const orders = () =>
					t.db.value(Schema.Number, { text: 'SELECT count(*)::int FROM orders', params: [] });
				expect(yield* orders()).toBe(1);
				expect(
					yield* t.db.rows(Schema.Struct({ state: Schema.String, cause: Schema.String }), {
						text: "SELECT state, cause FROM sys_run WHERE automation = 'orders.sync.erp'",
						params: []
					})
				).toEqual([{ state: 'queued', cause: 'continue' }]);
				yield* read.value(input, { id: 'second', starter: null });
				expect(yield* orders()).toBe(3);
			})
		)
	);
});
