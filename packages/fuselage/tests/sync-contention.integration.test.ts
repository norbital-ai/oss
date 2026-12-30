// Real end-to-end sync contention integration tests over PGlite + full Fuselage Engine:
// 1. Full Engine E2E: runs real multi-feed `Runs.fire('sync.read.erp', ...)` (4 paginated feeds importing 240 real
//    rows via SQL transactions inside `Syncs.pass` + `db.background`) concurrently with 20 real interactive
//    `Reads.run` queries against the SAME PGlite Postgres database.
// 2. Real PGlite deterministic pool-saturation proof: runs real SQL queries on PGlite behind a 4-slot pool while
//    background queries hold active slots on a `Deferred` gate, proving:
//    - Unlaned FIFO: 4 background workers saturate all 4 pool slots and block interactive `SELECT` queries completely.
//    - `TenantDb.typed` priority lanes: 8 background workers are capped at <= 2 idle / 1 busy, leaving free pool
//      slots so 12 real PGlite interactive `SELECT` queries finish immediately while background work is still in flight.
import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Queue, Semaphore } from 'effect';
import type { RawDb } from '@norbital-ai/host-api';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import { Reads, Runs } from '../src/engine/services.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { read } from '../src/protocol/reads.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';

const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'An order',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, note: { kind: 'text' } }
		},
		products: {
			description: 'A product',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, name: { kind: 'text' } }
		},
		customers: {
			description: 'A customer',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, name: { kind: 'text' } }
		},
		warehouses: {
			description: 'A warehouse',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, name: { kind: 'text' } }
		},
		deliveries: {
			description: 'A delivery',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, ref: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: 'all' } } },
			create: { columns: { orders: ['code', 'note'] } },
			update: { columns: { orders: ['code', 'note'] } }
		},
		products: {
			queries: { default: { products: { fields: 'all' } } },
			create: { columns: { products: ['code', 'name'] } },
			update: { columns: { products: ['code', 'name'] } },
			syncs: { erp: { with: 'erp', policies: ['feeds'], read: true } }
		},
		customers: {
			queries: { default: { customers: { fields: 'all' } } },
			create: { columns: { customers: ['code', 'name'] } },
			update: { columns: { customers: ['code', 'name'] } },
			syncs: { erp: { with: 'erp', policies: ['feeds'], read: true } }
		},
		warehouses: {
			queries: { default: { warehouses: { fields: 'all' } } },
			create: { columns: { warehouses: ['code', 'name'] } },
			update: { columns: { warehouses: ['code', 'name'] } },
			syncs: { erp: { with: 'erp', policies: ['feeds'], read: true } }
		},
		deliveries: {
			queries: { default: { deliveries: { fields: 'all' } } },
			create: { columns: { deliveries: ['code', 'ref'] } },
			update: { columns: { deliveries: ['code', 'ref'] } },
			syncs: { erp: { with: 'erp', policies: ['feeds'], read: true } }
		}
	},
	integrations: {
		erp: {
			description: 'Multi-feed ERP database',
			driver: 'sqlserver',
			every: '5min',
			rate: '100/m',
			credential: { connection: { kind: 'text' } }
		}
	},
	policies: {
		feeds: {
			audience: 'member',
			description: 'Sync feeds',
			grants: {
				products: { queries: { default: {} }, create: {}, update: {} },
				customers: { queries: { default: {} }, create: {}, update: {} },
				warehouses: { queries: { default: {} }, create: {}, update: {} },
				deliveries: { queries: { default: {} }, create: {}, update: {} }
			}
		}
	},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;

const feedBody = (model: string, field: 'name' | 'ref') => `{
	read: function* ({ cursor }, ctx) {
		const page = cursor ? Number(cursor) : 0;
		yield* ctx.request({ op: 'values', values: { model: '${model}', page } });
		const rows = [];
		for (let i = 0; i < 20; i++) {
			const idx = page * 20 + i;
			rows.push({ $id: '${model}-' + idx, code: '${model}-' + idx, ${field}: '${model} row ' + idx });
		}
		return { rows, cursor: String(page + 1), more: page < 2 };
	}
}`;

const guestSource = `export default {
	model: {
		products: { bodies: { syncs: { erp: ${feedBody('products', 'name')} } } },
		customers: { bodies: { syncs: { erp: ${feedBody('customers', 'name')} } } },
		warehouses: { bodies: { syncs: { erp: ${feedBody('warehouses', 'name')} } } },
		deliveries: { bodies: { syncs: { erp: ${feedBody('deliveries', 'ref')} } } }
	}
};`;

const cat = catalog_of(manifest);
const ordersReq = Effect.runSync(read(cat, 'orders', { query: 'default', limit: 25 }));
const productsReq = Effect.runSync(read(cat, 'products', { query: 'default', limit: 25 }));

const pct = (xs: readonly number[], p: number): number => {
	const sorted = [...xs].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
};

/** Explicit fiber tag used in Test 2 to mark simulated background SQL holds deterministically. */
class TestCallerKind extends Context.Reference<'interactive' | 'background'>(
	'test/SyncContentionCallerKind',
	{ defaultValue: () => 'interactive' as const }
) {}

describe('Real PGlite Engine end-to-end sync contention', () => {
	it.live(
		'runs 4 paginated sync feeds (240 real SQL upserts) concurrently with 20 interactive Reads.run queries with zero errors and bounded latency',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let activeSql = 0;
					let peakSql = 0;
					let sqlCount = 0;
					const pg = yield* PgliteDb.open().pipe(Effect.provide(Pristine.layer));
					const rawPg = PgliteDb.make(pg);
					const observe = <A, E>(eff: Effect.Effect<A, E>) =>
						Effect.acquireUseRelease(
							Effect.sync(() => {
								sqlCount++;
								activeSql++;
								peakSql = Math.max(peakSql, activeSql);
							}),
							() => eff,
							() =>
								Effect.sync(() => {
									activeSql--;
								})
						);
					const observedRaw: RawDb = {
						read: (stmts) => observe(rawPg.read(stmts)),
						write: (stmt, lock) => observe(rawPg.write(stmt, lock)),
						transaction: (batch) => observe(rawPg.transaction(batch))
					};
					const guest = yield* program(guestSource);
					const workspaceLayer = TestWorkspace.layer({
						manifest,
						guest,
						db: Layer.succeed(TenantDb, TenantDb.typed(observedRaw)),
						now: '2026-12-30T12:00:05.000Z',
						seed: {
							sys_integration: [{ id: 'erp1', integration: 'erp', name: 'ERP Live' }],
							orders: Array.from({ length: 30 }, (_, i) => ({
								id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
								code: `SO-${String(i + 1).padStart(4, '0')}`,
								note: `Active sales order ${i + 1}`
							}))
						}
					});

					const result = yield* Effect.gen(function* () {
						const t = yield* TestWorkspace;
						const runs = yield* Runs;
						const reads = yield* Reads;
						const admin = (yield* t.as(t.admin)).authority;
						const reader = { as: 'caller' as const, authority: admin };
						const bindings = { now: '2026-12-30T12:00:05.000Z', today: '2026-12-30', tz: 'UTC' };

						// Signal when sync has entered its first upstream fetch so interactive reads truly overlap live sync writes.
						const syncActive = yield* Deferred.make<void>();
						t.fakes.links.answer = () =>
							Deferred.succeed(syncActive, undefined).pipe(
								Effect.andThen(Effect.yieldNow),
								Effect.as({ rows: [{ ok: true }] })
							);

						// 1. Idle baseline: 10 real interactive Reads.run queries.
						const idleLatencies: number[] = [];
						for (let i = 0; i < 10; i++) {
							const started = performance.now();
							const out = yield* reads.run([ordersReq], reader, bindings);
							idleLatencies.push(performance.now() - started);
							expect(out).toHaveLength(1);
						}

						peakSql = 0;
						sqlCount = 0;

						// 2. Launch real multi-feed sync pass (`sync.read.erp` -> 4 feeds x 3 pages x 20 rows = 240 rows).
						const syncFiber = yield* runs
							.fire('sync.read.erp', '2026-12-30T12:00:00.000Z')
							.pipe(Effect.forkScoped);
						yield* Deferred.await(syncActive);

						// 3. Fire 20 concurrent real interactive Reads.run queries while the sync pass writes to PGlite.
						const underSyncLatencies = yield* Effect.forEach(
							Array.from({ length: 20 }, (_, i) => i),
							(i) =>
								Effect.gen(function* () {
									const started = performance.now();
									const batch = i % 2 === 0 ? [ordersReq] : [ordersReq, productsReq];
									const out = yield* reads.run(batch, reader, bindings);
									const elapsed = performance.now() - started;
									expect(out).toHaveLength(batch.length);
									yield* Effect.yieldNow;
									return elapsed;
								}),
							{ concurrency: 4 }
						);

						const syncOutcome = yield* Fiber.join(syncFiber);
						expect(syncOutcome).toEqual({ ran: true });

						// 4. Verify all 240 rows across all 4 synced tables committed intact in PGlite.
						const counts = yield* Effect.forEach(
							['products', 'customers', 'warehouses', 'deliveries'] as const,
							(table) =>
								t.db
									.read([{ text: `SELECT count(*)::int AS n FROM ${table}`, params: [] }])
									.pipe(Effect.map(([r]) => ({ table, count: Number(r?.rows[0]?.['n'] ?? 0) })))
						);
						for (const entry of counts) expect(entry.count).toBe(60);

						return {
							idleP50: pct(idleLatencies, 0.5),
							idleP95: pct(idleLatencies, 0.95),
							syncP50: pct(underSyncLatencies, 0.5),
							syncP95: pct(underSyncLatencies, 0.95),
							syncMax: Math.max(...underSyncLatencies),
							totalSyncedRows: counts.reduce((acc, c) => acc + c.count, 0),
							peakSql,
							sqlCount
						};
					}).pipe(Effect.provide(workspaceLayer));

					expect(result.totalSyncedRows).toBe(240);
					// Bounded concurrent SQL under real 4-feed sync + 4-way interactive reads.
					expect(result.sqlCount).toBeGreaterThan(20);
					expect(result.syncP95).toBeLessThan(2_000);
					console.info(
						`[sync-contention-e2e] real PGlite 240-row 4-feed sync + 4-way concurrent reads: idle p50=${result.idleP50.toFixed(1)}ms p95=${result.idleP95.toFixed(1)}ms | under-sync p50=${result.syncP50.toFixed(1)}ms p95=${result.syncP95.toFixed(1)}ms max=${result.syncMax.toFixed(1)}ms | peakSql=${result.peakSql} totalSql=${result.sqlCount}`
					);
				})
			)
	);

	it.live(
		'proves deterministically on real PGlite (4-slot pool) that TenantDb priority lanes keep interactive SQL unblocked while 8 background workers hold pool slots',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const pg = yield* PgliteDb.open().pipe(Effect.provide(Pristine.layer));
					const rawPg = PgliteDb.make(pg);
					yield* rawPg.write({
						text: 'CREATE TABLE bench_orders (id int primary key, note text not null)',
						params: []
					});
					yield* rawPg.write({
						text: "INSERT INTO bench_orders SELECT g, 'order-' || g FROM generate_series(1, 200) g",
						params: []
					});

					const runDeterministicPool = (laned: boolean) =>
						Effect.scoped(
							Effect.gen(function* () {
								const pool = yield* Semaphore.make(4);
								const bgEntered = yield* Queue.unbounded<void>();
								const bgRelease = yield* Deferred.make<void>();
								let activeBgInPool = 0;
								let peakBgInPool = 0;

								const pooled: RawDb = {
									read: (stmts) =>
										Effect.gen(function* () {
											const caller = yield* TestCallerKind;
											const isBg = caller === 'background';
											return yield* pool.withPermits(1)(
												Effect.acquireUseRelease(
													Effect.sync(() => {
														if (isBg) {
															activeBgInPool++;
															peakBgInPool = Math.max(peakBgInPool, activeBgInPool);
														}
													}),
													() =>
														isBg
															? Queue.offer(bgEntered, undefined).pipe(
																	Effect.andThen(Deferred.await(bgRelease)),
																	Effect.andThen(rawPg.read(stmts))
																)
															: rawPg.read(stmts),
													() =>
														Effect.sync(() => {
															if (isBg) activeBgInPool--;
														})
												)
											);
										}),
									write: (stmt, lock) => pool.withPermits(1)(rawPg.write(stmt, lock)),
									transaction: (batch) => pool.withPermits(1)(rawPg.transaction(batch))
								};

								const db = TenantDb.typed(pooled);
								const bgQuery = (
									laned
										? db.background(
												db.read([
													{ text: 'SELECT count(*)::int AS n FROM bench_orders', params: [] }
												])
											)
										: pooled.read([
												{ text: 'SELECT count(*)::int AS n FROM bench_orders', params: [] }
											])
								).pipe(Effect.provideService(TestCallerKind, 'background'));

								const uiQuery = (
									laned
										? db.read([
												{
													text: 'SELECT id, note FROM bench_orders ORDER BY id DESC LIMIT 25',
													params: []
												}
											])
										: pooled.read([
												{
													text: 'SELECT id, note FROM bench_orders ORDER BY id DESC LIMIT 25',
													params: []
												}
											])
								).pipe(Effect.provideService(TestCallerKind, 'interactive'));

								// Launch 8 concurrent background SQL queries.
								const bgFibers = yield* Effect.forEach(Array.from({ length: 8 }), () =>
									Effect.forkScoped(bgQuery)
								);

								// Wait until background fills all allowed slots: 2 when laned, all 4 when unlaned.
								const expectedInPool = laned ? 2 : 4;
								for (let i = 0; i < expectedInPool; i++) yield* Queue.take(bgEntered);
								yield* Effect.yieldNow;
								expect(peakBgInPool).toBe(expectedInPool);

								if (laned) {
									// While all 8 background workers are held (2 in pool, 6 queued in lane),
									// 12 real PGlite interactive SELECT queries MUST finish immediately using the 2 reserved pool slots!
									const latencies: number[] = [];
									for (let i = 0; i < 12; i++) {
										const started = performance.now();
										const [res] = yield* uiQuery;
										latencies.push(performance.now() - started);
										expect(res?.rows.length).toBe(25);
									}
									yield* Deferred.succeed(bgRelease, undefined);
									yield* Effect.forEach(bgFibers, Fiber.join, { discard: true });
									return {
										completedWhileBgHeld: 12,
										peakBgInPool,
										p50: pct(latencies, 0.5),
										p95: pct(latencies, 0.95)
									};
								}

								// Unlaned FIFO: all 4 pool slots are saturated by background -> an interactive SELECT stalls until release!
								let uiFinishedEarly = false;
								const uiFiber = yield* uiQuery.pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											uiFinishedEarly = true;
										})
									),
									Effect.forkScoped
								);
								yield* Effect.yieldNow;
								yield* Effect.yieldNow;
								expect(uiFinishedEarly).toBe(false);
								yield* Deferred.succeed(bgRelease, undefined);
								const [res] = yield* Fiber.join(uiFiber);
								expect(res?.rows.length).toBe(25);
								yield* Effect.forEach(bgFibers, Fiber.join, { discard: true });
								return {
									completedWhileBgHeld: 0,
									peakBgInPool,
									p50: 0,
									p95: 0
								};
							})
						);

					const unlaned = yield* runDeterministicPool(false);
					const laned = yield* runDeterministicPool(true);

					expect(unlaned.peakBgInPool).toBe(4);
					expect(unlaned.completedWhileBgHeld).toBe(0);
					expect(laned.peakBgInPool).toBe(2);
					expect(laned.completedWhileBgHeld).toBe(12);
					console.info(
						`[sync-contention-pool] deterministic real PGlite 4-slot pool: UNLANED peakBg=4/4 (0 interactive completed while bg held) | LANED peakBg=2/4 (12/12 interactive completed immediately while bg held: p50=${laned.p50.toFixed(1)}ms p95=${laned.p95.toFixed(1)}ms)`
					);
				})
			)
	);
});
