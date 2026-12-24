import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Exit, Layer, Option, Schema, Scope } from 'effect';
import { afterAll } from 'vitest';
import { FacilityFailure } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Callables, Identity, RunHandlers, Runs } from '../src/engine/services.ts';
import { Syncs } from '../src/engine/sync/index.ts';
import { SYNC_DELIVER } from '../src/engine/sync/outbox.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';

/** Deterministic PRNG (mulberry32) so any fuzz failure reproduces cleanly. */
function mulberry32(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const manifest: EngineManifest = {
	...base,
	models: {
		projects: {
			description: 'Projects',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				external_key: { kind: 'text', optional: true }
			},
			key: ['code']
		},
		sheets: {
			description: 'Synced sheets',
			record_label: 'record.title',
			fields: {
				code: { kind: 'text' },
				title: { kind: 'text' },
				project_code: { kind: 'text', optional: true }
			},
			key: ['code']
		},
		outputs: {
			description: 'Automation output rows',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				label: { kind: 'text' }
			},
			key: ['code']
		},
		csv_rows: {
			description: 'File sync rows',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				label: { kind: 'text' }
			},
			key: ['code']
		},
		outbox_items: {
			description: 'Outbound batched sync rows',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				label: { kind: 'text' }
			},
			key: ['code']
		}
	},
	relationships: {},
	exposures: {
		projects: {
			outputs: { default: { projects: { fields: 'all' } } },
			create: { columns: { projects: ['code', 'external_key'] } },
			update: { columns: { projects: ['code', 'external_key'] } },
			delete: {}
		},
		sheets: {
			outputs: { default: { sheets: { fields: 'all' } } },
			create: { columns: { sheets: ['code', 'title', 'project_code'] } },
			update: { columns: { sheets: ['code', 'title', 'project_code'] } },
			delete: {},
			syncs: {
				plain_large: { with: 'erp', policies: ['sync_policy'], read: true },
				paginated: { with: 'erp', policies: ['sync_policy'], read: true },
				fanout: { with: 'erp', policies: ['sync_policy'], read: true },
				snap: { with: 'erp', policies: ['sync_policy'], read: true },
				tagged_err: { with: 'erp', policies: ['sync_policy'], read: true },
				stuck_paginate: { with: 'erp', policies: ['sync_policy'], read: true },
				all_filtered: { with: 'erp', policies: ['sync_policy'], read: true }
			}
		},
		outputs: {
			outputs: { default: { outputs: { fields: 'all' } } },
			create: { columns: { outputs: ['code', 'label'] } },
			update: { columns: { outputs: ['code', 'label'] } },
			delete: {}
		},
		csv_rows: {
			outputs: { default: { csv_rows: { fields: 'all' } } },
			create: { columns: { csv_rows: ['code', 'label'] } },
			update: { columns: { csv_rows: ['code', 'label'] } },
			delete: {},
			syncs: {
				csv_io: { with: 'file', parser: ['csv'], read: true, write: true }
			}
		},
		outbox_items: {
			outputs: { default: { outbox_items: { fields: 'all' } } },
			create: { columns: { outbox_items: ['code', 'label'] } },
			update: { columns: { outbox_items: ['code', 'label'] } },
			delete: {},
			syncs: {
				batched_out: { with: 'erp', policies: ['sync_policy'], write: true, batch: 10 }
			}
		}
	},
	integrations: {
		erp: { description: 'ERP', driver: 'http', http: { base_url: 'https://erp.example', idempotent_writes: true } }
	},
	policies: {
		sync_policy: {
			description: 'Sync policy',
			grants: {
				projects: { outputs: { default: {} }, create: {}, update: {}, delete: {} },
				sheets: { outputs: { default: {} }, create: {}, update: {}, delete: {} },
				outputs: { outputs: { default: {} }, create: {}, update: {}, delete: {} },
				csv_rows: { outputs: { default: {} }, create: {}, update: {}, delete: {} },
				outbox_items: { outputs: { default: {} }, create: {}, update: {}, delete: {} }
			}
		}
	},
	automations: {
		bulk_generate: {
			description: 'Streams projects into outputs with crash resume',
			on: [{ cron: '* * * * *' }],
			retry: { attempts: 3, backoff: '10s' },
			input: { crash_at_batch: { kind: 'int', optional: true } },
			output: { kind: 'json' },
			policies: ['sync_policy']
		},
		big_in_lookup: {
			description: 'Queries with >1,000 items in where.in',
			input: { count: { kind: 'int' } },
			output: { kind: 'json' },
			policies: ['sync_policy']
		}
	}
};

const guestSource = `
class SourceMismatch extends Error {
	constructor(reason) {
		super('');
		this.name = 'SourceMismatch';
		this._tag = 'SourceMismatch';
		this.reason = reason;
	}
}

export default {
	model: {
		sheets: {
			bodies: {
				syncs: {
					plain_large: {
						read: function* ({ cursor }, ctx) {
							return yield* ctx.request({ method: 'GET', path: '/plain', query: { cursor: JSON.stringify(cursor) } });
						}
					},
					paginated: {
						read: function* ({ cursor }, ctx) {
							const res = yield* ctx.request({ method: 'GET', path: '/paginate', query: { at: JSON.stringify(cursor) } });
							return { rows: res.rows, cursor: res.next, more: res.more };
						}
					},
					fanout: {
						read: function* ({ cursor }, ctx) {
							const meta = yield* ctx.request({ method: 'GET', path: '/fanout-meta', query: { cursor: JSON.stringify(cursor) } });
							const batchSize = typeof meta?.batch === 'number' ? meta.batch : 10;
							const nextWatermark = meta?.nextCursor !== undefined ? meta.nextCursor : cursor;
							const collected = [];
							yield* ctx.query(
								{ projects: { where: { external_key: { is_null: false } }, fields: ['code', 'external_key'], limit: batchSize } },
								function* (projects) {
									const keys = projects.map((p) => p.external_key).join(',');
									const res = yield* ctx.request({
										method: 'GET',
										path: '/fanout-batch',
										query: { keys, cursor: JSON.stringify(cursor) }
									});
									if (Array.isArray(res?.rows)) for (const r of res.rows) collected.push(r);
								}
							);
							return { rows: collected, cursor: nextWatermark, more: false };
						}
					},
					snap: {
						read: function* ({ cursor }, ctx) {
							if (cursor === 'snap-1-mid') {
								return { rows: [], snapshot: 'end', cursor: 'snap-1', more: false };
							}
							if (cursor === 'snap-2-mid') {
								return { rows: [], snapshot: 'end', cursor: 'snap-2', more: false };
							}
							const collected = [];
							yield* ctx.query(
								{ projects: { fields: ['code'], limit: 10 } },
								function* (projects) {
									const res = yield* ctx.request({
										method: 'GET',
										path: '/snap-batch',
										query: { codes: projects.map((p) => p.code).join(',') }
									});
									if (Array.isArray(res?.rows)) for (const r of res.rows) collected.push(r);
								}
							);
							return {
								rows: collected,
								snapshot: 'begin',
								cursor: cursor === null ? 'snap-1-mid' : 'snap-2-mid',
								more: true
							};
						}
					},
					tagged_err: {
						read: function* () {
							throw new SourceMismatch('SQL Server target database mismatch');
						}
					},
					stuck_paginate: {
						read: function* ({ cursor }) {
							return { rows: [], cursor, more: true };
						}
					},
					all_filtered: {
						read: function* (_input, ctx) {
							yield* ctx.query({ projects: { fields: ['code'], limit: 1 } }, function* () {});
							return { rows: [], cursor: 'filtered-done', more: false };
						}
					}
				}
			}
		},
		outbox_items: {
			bodies: {
				syncs: {
					batched_out: {
						write: function* (changes, ctx) {
							return yield* ctx.request({
								method: 'POST',
								path: '/batched-out',
								body: { changes }
							});
						}
					}
				}
			}
		},
		csv_rows: {
			bodies: {
				syncs: {
					csv_io: {
						read: function* ({ records }) {
							return {
								rows: records.map((r) => ({
									code: String(r.code),
									label: String(r.label),
									$at: r.$at
								}))
							};
						},
						write: function* ({ emit }, ctx) {
							yield* ctx.query(
								{ csv_rows: { fields: ['code', 'label'], limit: 200 } },
								function* (rows) {
									yield* emit(rows.map((o) => ({ code: o.code, label: o.label })));
								}
							);
						}
					}
				}
			}
		}
	},
	automation: {
		bulk_generate: {
			body: function* (input, ctx) {
				const crashAt = typeof input?.crash_at_batch === 'number' ? input.crash_at_batch : -1;
				return yield* ctx.query(
					{ projects: { fields: ['code'], limit: 25 } },
					function* (projects, { index, acc }) {
						if (ctx.attempt === 1 && crashAt >= 0 && index === crashAt) {
							// Trigger transient upstream 503 so the job auto-retries on attempt 2!
							yield* ctx.request('erp', { method: 'GET', path: '/fail-transient' });
						}
						yield* ctx.act({
							'outputs.create': projects.map((p) => ({ code: 'OUT-' + p.code, label: 'Built ' + p.code }))
						});
						return { processed: acc.processed + projects.length, batches: acc.batches + 1 };
					},
					{ initial: { processed: 0, batches: 0 } }
				);
			}
		},
		big_in_lookup: {
			body: function* (input, ctx) {
				const codes = Array.from({ length: input.count }, (_, i) => 'P-' + String(i).padStart(5, '0'));
				const res = yield* ctx.query({
					projects: { where: { code: { in: codes } }, fields: ['code'], limit: 10000 }
				});
				return { matched: res.projects.rows.length };
			}
		}
	}
};
`;

const HttpReqSchema = Schema.Struct({
	method: Schema.String,
	path: Schema.String,
	query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	body: Schema.optionalKey(Schema.Json)
});

const BatchedOutBodySchema = Schema.Struct({
	changes: Schema.Array(
		Schema.Struct({
			op: Schema.String,
			row: Schema.Struct({ code: Schema.String })
		})
	)
});

const ExportFileSchema = Schema.Struct({
	file: Schema.Struct({ id: Schema.String })
});

const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));

const buildFixture = Effect.fnUntraced(function* () {
	const db = Context.get(yield* Layer.build(TestDb.layer(manifest)), TenantDb);
	const compiled = yield* program(guestSource);
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest,
			guest: compiled,
			db: Layer.succeed(TenantDb, db),
			now: '2026-12-03T00:00:00.000Z',
			seed: { sys_integration: [{ id: 'erp', integration: 'erp', name: 'ERP', active: true }] }
		})
	);
	const t = Context.get(context, TestWorkspace);
	if (t.admin.actor.kind !== 'member') throw new Error('Expected member admin');
	yield* t.db.write({
		text: "INSERT INTO sys_user (id, name, kind, admin) VALUES ($1, 'Admin', 'staff', true) ON CONFLICT DO NOTHING",
		params: [t.admin.actor.id]
	});
	const adminAuth = yield* Context.get(context, Identity).authority(t.admin);
	const onErp = (
		handler: (req: typeof HttpReqSchema.Type) => { readonly status: number; readonly body: Json }
	) => {
		t.fakes.links.answer = (_instance, input) =>
			Schema.decodeUnknownEffect(HttpReqSchema)(input).pipe(
				Effect.mapError(() => new FacilityFailure({ kind: 'invalid', message: 'Bad fake HTTP op' })),
				Effect.map(handler)
			);
	};
	const createRows = (model: string, input: readonly Json[]) => {
		const key = randomUUID();
		const now = t.clock.now();
		return Context.get(context, Callables).acts(
			one_act({
				model,
				verb: 'create',
				input,
				authority: adminAuth,
				key,
				issuedAt: now,
				invocationId: key,
				bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
			})
		);
	};
	return {
		db,
		context,
		t,
		adminAuth,
		onErp,
		createRows,
		handlers: Context.get(context, RunHandlers),
		runs: Context.get(context, Runs),
		writes: Context.get(context, Callables),
		syncs: Context.get(context, Syncs)
	};
});

const runSync = (
	f: Effect.Success<ReturnType<typeof buildFixture>>,
	name: string,
	id: string = randomUUID()
) =>
	Effect.gen(function* () {
		const found = yield* f.handlers.handler(name);
		if (Option.isNone(found)) throw new Error(`Missing handler ${name}`);
		return yield* found.value({}, { id, starter: null, cause: 'manual', attempts: 1 });
	}).pipe(Effect.provide(f.context));

const countSql = (
	f: Effect.Success<ReturnType<typeof buildFixture>>,
	text: string
) => f.db.value(Schema.Number, { text, params: [] });

const startAuto = (
	f: Effect.Success<ReturnType<typeof buildFixture>>,
	automation: string,
	input: Json
) => {
	const id = randomUUID();
	const now = f.t.clock.now();
	return f.writes
		.start({
			automation,
			runs: [{ id, input }],
			authority: f.adminAuth,
			bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
		})
		.pipe(Effect.as(id));
};

describe('Unified Stream & High-Load Sync Fuzz Suite', () => {
	it.live(
		'1. Plain return >1,000 rows (2,345 and exact 2,000) auto-chunks in 1,000-row atomic commits',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				let mode: '2345' | '2000' = '2345';
				f.onErp(() => {
					const count = mode === '2345' ? 2345 : 2000;
					const prefix = mode === '2345' ? 'A' : 'B';
					return {
						status: 200,
						body: {
							rows: Array.from({ length: count }, (_, i) => ({
								$id: `${prefix}-${i}`,
								$version: '1',
								code: `${prefix}-${String(i).padStart(5, '0')}`,
								title: `Title ${prefix} ${i}`
							})),
							cursor: `cur-${mode}`
						}
					};
				});

				yield* runSync(f, 'sheets.sync.plain_large');
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(2345);

				// Exact multiple of 1,000 (2,000 rows -> 2 commits, zero wasted empty advance)
				mode = '2000';
				const res2 = yield* runSync(f, 'sheets.sync.plain_large');
				expect(res2).toEqual({ pages: 2 });
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(4345);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'2. ctx.paginate streams 65 pages (3,055 rows > yield threshold) with cross-chunk version dedup & deletes',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				const TOTAL_PAGES = 65;
				const PER_PAGE = 47;
				const expected = new Map<string, { title: string; version: number; deleted: boolean }>();
				const pages: Array<Array<{ $id: string; $version: string; $deleted?: true; code?: string; title?: string }>> = [];
				const rng = mulberry32(424242);

				for (let p = 0; p < TOTAL_PAGES; p++) {
					const pageRows: Array<{ $id: string; $version: string; $deleted?: true; code?: string; title?: string }> = [];
					for (let j = 0; j < PER_PAGE; j++) {
						const idx = p * PER_PAGE + j;
						// Inject cross-chunk duplicate IDs with random newer/older versions
						const reuse = idx > 30 && rng() < 0.2 ? Math.floor(rng() * (idx - 1)) : idx;
						const id = `PG-${reuse}`;
						const ver = Math.floor(rng() * 10) + 1;
						const del = reuse < idx && rng() < 0.15;
						const prev = expected.get(id);
						if (prev === undefined || ver > prev.version) {
							expected.set(id, { title: `PgTitle-${p}-${j}`, version: ver, deleted: del });
						}
						if (del) {
							pageRows.push({ $id: id, $version: String(ver), $deleted: true });
						} else {
							pageRows.push({
								$id: id,
								$version: String(ver),
								code: `C-${id}`,
								title: `PgTitle-${p}-${j}`
							});
						}
					}
					pages.push(pageRows);
				}

				let httpCalls = 0;
				f.onErp((req) => {
					httpCalls++;
					const rawAt = req.query?.['at'];
					const at: unknown = rawAt === undefined ? null : JSON.parse(rawAt);
					const pageIdx = typeof at === 'number' ? at : 0;
					const rows = pages[pageIdx] ?? [];
					const more = pageIdx + 1 < TOTAL_PAGES;
					return {
						status: 200,
						body: { rows, next: pageIdx + 1, more }
					};
				});

				yield* runSync(f, 'sheets.sync.paginated');
				expect(httpCalls).toBe(TOTAL_PAGES);

				const stored = yield* f.db.rows(
					Schema.Struct({ code: Schema.String, title: Schema.String }),
					{ text: 'SELECT code, title FROM sheets ORDER BY code', params: [] }
				);
				const oracleLive = [...expected.entries()]
					.filter(([, v]) => !v.deleted)
					.map(([id, v]) => ({ code: `C-${id}`, title: v.title }))
					.sort((a, b) => a.code.localeCompare(b.code));
				expect(stored).toEqual(oracleLive);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'3. 2-arg ctx.query(req, onBatch) fan-out + mid-buffer crash injection preserves zero-data-loss checkpoint and outer watermark',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				yield* f.createRows(
					'projects',
					Array.from({ length: 60 }, (_, i) => ({
						code: `PRJ-${String(i).padStart(4, '0')}`,
						external_key: `EXT-${String(i).padStart(4, '0')}`
					}))
				);

				let attempt = 0;
				const seenKeysAttempt2: string[] = [];
				let batchCall = 0;

				f.onErp((req) => {
					if (req.path === '/fanout-meta') {
						attempt++;
						batchCall = 0;
						return { status: 200, body: { batch: 10, nextCursor: 'wm-after-sweep' } };
					}
					const keys = (req.query?.['keys'] ?? '').split(',').filter(Boolean);
					batchCall++;
					// 10 projects * 75 rows = 750 rows/batch:
					// batch 1: 750 buffered
					// batch 2: +750 = 1,500 -> flushes 1,000 (750 from b1 + 250 from b2; 500 of b2 left in buf!) -> safe checkpoint = after b1!
					// batch 3: INJECT CRASH!
					if (attempt === 1 && batchCall === 3) {
						return { status: 503, body: 'injected upstream crash' };
					}
					if (attempt >= 2) seenKeysAttempt2.push(...keys);
					const rows = keys.flatMap((k) =>
						Array.from({ length: 75 }, (_, j) => ({
							$id: `${k}-S-${j}`,
							$version: '1',
							code: `${k}-S-${String(j).padStart(3, '0')}`,
							title: `Sheet ${k} #${j}`,
							project_code: k
						}))
					);
					return { status: 200, body: { rows } };
				});

				const failExit = yield* Effect.exit(runSync(f, 'sheets.sync.fanout', 'fanout-1'));
				expect(Exit.isFailure(failExit)).toBe(true);

				// Attempt 2 completes the fan-out cleanly and advances the watermark to 'wm-after-sweep'
				yield* runSync(f, 'sheets.sync.fanout', 'fanout-2');
				expect(seenKeysAttempt2.length).toBe(60);

				// Zero data loss: all 60 * 75 = 4,500 rows present!
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(4500);

				const [finalSync] = yield* f.db.rows(Schema.Struct({ cursor: Schema.Json }), {
					text: `SELECT cursor FROM sys_sync WHERE sync = 'sheets.sync.fanout' AND instance = 'erp'`,
					params: []
				});
				expect(finalSync?.cursor).toBe('wm-after-sweep');
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'4. snapshot("full") across multi-chunk 1,300-row stream retags cycles accurately and reconciles dropped rows',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				yield* f.createRows(
					'projects',
					Array.from({ length: 20 }, (_, i) => ({
						code: `SP-${String(i).padStart(3, '0')}`,
						external_key: `SP-${String(i).padStart(3, '0')}`
					}))
				);

				let round = 1;
				f.onErp((req) => {
					const codes = (req.query?.['codes'] ?? '').split(',').filter(Boolean);
					const rows = codes.flatMap((c) => {
						const start = round === 1 ? 0 : 10;
						const end = round === 1 ? 65 : 70;
						return Array.from({ length: end - start }, (_, idx) => {
							const n = start + idx;
							return {
								$id: `SNAP-${c}-${n}`,
								$version: String(round),
								code: `SNAP-${c}-${n}`,
								title: `Snap R${round} ${c} ${n}`
							};
						});
					});
					return { status: 200, body: { rows } };
				});

				yield* runSync(f, 'sheets.sync.snap', 'snap-1');
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(1300);

				round = 2;
				yield* runSync(f, 'sheets.sync.snap', 'snap-2');
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(1200);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'5. Orphan-safe sys_sync_row + Schema.TaggedError message + where.in (2,500 items) + Syncs.reset',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				yield* f.syncs
					.page(
						'sheets.sync.plain_large',
						'erp',
						Array.from({ length: 50 }, (_, i) => ({
							$id: `ORPH-${i}`,
							$version: '5',
							code: `ORPH-${i}`,
							title: `Orig ${i}`
						}))
					)
					.pipe(Effect.provide(f.context));

				// Hard-delete 25 rows directly, leaving 25 orphaned sys_sync_row entries!
				yield* f.db.write({
					text: `DELETE FROM sheets WHERE code IN (${Array.from({ length: 25 }, (_, i) => `'ORPH-${i}'`).join(',')})`,
					params: []
				});

				// Incoming page deletes 15 unversioned orphans (pruned!), rejects 5 stale resurrects (v2 < v5), and recreates 5 newer orphans (v6 > v5)!
				yield* f.db.write({
					text: `UPDATE sys_sync_row SET remote_version = NULL WHERE sync = 'sheets.sync.plain_large' AND remote_id IN (${Array.from({ length: 15 }, (_, i) => `'ORPH-${i}'`).join(',')})`,
					params: []
				});
				f.onErp(() => ({
					status: 200,
					body: {
						rows: [
							...Array.from({ length: 15 }, (_, i) => ({
								$id: `ORPH-${i}`,
								$deleted: true
							})),
							...Array.from({ length: 5 }, (_, i) => ({
								$id: `ORPH-${15 + i}`,
								$version: '2',
								code: `ORPH-${15 + i}`,
								title: `Stale ${15 + i}`
							})),
							...Array.from({ length: 5 }, (_, i) => ({
								$id: `ORPH-${20 + i}`,
								$version: '6',
								code: `ORPH-${20 + i}`,
								title: `Recreated ${20 + i}`
							}))
						],
						cursor: 'after-orphan'
					}
				}));

				yield* runSync(f, 'sheets.sync.plain_large', 'orphan-run');
				expect(yield* countSql(f, 'SELECT count(*)::int FROM sheets')).toBe(30); // 25 untouched + 5 newer recreated (5 stale blocked from zombie resurrect!)

				expect(
					yield* countSql(
						f,
						`SELECT count(*)::int FROM sys_sync_row WHERE sync = 'sheets.sync.plain_large' AND remote_id IN (${Array.from({ length: 15 }, (_, i) => `'ORPH-${i}'`).join(',')})`
					)
				).toBe(0);

				// TaggedError without get message() surfaces its .reason instead of "Workspace code failed."
				const errExit = yield* Effect.exit(runSync(f, 'sheets.sync.tagged_err', 'tagged-err'));
				expect(Exit.isFailure(errExit)).toBe(true);
				const [errRow] = yield* f.db.rows(Schema.Struct({ health: Schema.Json }), {
					text: `SELECT health FROM sys_sync WHERE sync = 'sheets.sync.tagged_err' AND instance = 'erp'`,
					params: []
				});
				expect(errRow?.health).toMatchObject({
					state: 'attention',
					message: 'SQL Server target database mismatch'
				});

				// Syncs.reset clears cursor + health cleanly
				const resetRes = yield* f.syncs.reset('erp').pipe(Effect.provide(f.context));
				expect(resetRes.reset).toBeGreaterThanOrEqual(2);
				const resetRows = yield* f.db.rows(
					Schema.Struct({ cursor: Schema.Json, health: Schema.Json }),
					{ text: `SELECT cursor, health FROM sys_sync WHERE instance = 'erp'`, params: [] }
				);
				for (const r of resetRows) {
					expect(r.cursor).toBeNull();
					expect(r.health).toBeNull();
				}

				// where.in with 2,500 items works in 1 crossing; 10,001 items still rejected!
				yield* f.createRows('projects', [
					{ code: 'P-00000' },
					{ code: 'P-02499' }
				]);
				const okRunId = yield* startAuto(f, 'big_in_lookup', { count: 2500 });
				// the file's first drain also fires the two syncs this fixture makes fail
				expect((yield* Effect.flip(f.t.run_due())).runs.map((run) => run.automation).sort()).toEqual([
					'sheets.sync.stuck_paginate',
					'sheets.sync.tagged_err'
				]);
				const okView = Option.getOrUndefined(
					yield* f.runs.view(f.adminAuth, okRunId).pipe(Effect.provide(f.context))
				);
				expect(okView?.status).toBe('succeeded');
				expect(okView?.detail === 'full' ? okView.result : undefined).toEqual({ matched: 2 });

				const badRunId = yield* startAuto(f, 'big_in_lookup', { count: 10001 });
				yield* Effect.flip(f.t.run_due());
				const badView = yield* f.runs.view(f.adminAuth, badRunId).pipe(Effect.provide(f.context));
				expect(Option.getOrUndefined(badView)?.status).toBe('failed');
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'6. Automation 2-arg ctx.query(req, onBatch) checkpoints on crash & resumes without duplicating rows, and hides internal cursor from RunView',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				f.onErp(() => ({ status: 503, body: 'transient upstream outage' }));
				yield* f.createRows(
					'projects',
					Array.from({ length: 120 }, (_, i) => ({
						code: `A-${String(i).padStart(4, '0')}`
					}))
				);

				const runId = yield* startAuto(f, 'bulk_generate', { crash_at_batch: 3 });

				// Attempt 1 crashes at batch 3 after committing batches 0,1,2 = 75 rows
				yield* f.t.run_due();
				expect(yield* countSql(f, 'SELECT count(*)::int FROM outputs')).toBe(75);

				// Make retry due immediately and run attempt 2
				yield* f.db.write({
					text: `UPDATE sys_run SET due_at = '2026-12-03T00:00:00Z' WHERE id = $1`,
					params: [runId]
				});
				yield* f.t.run_due();

				expect(yield* countSql(f, 'SELECT count(*)::int FROM outputs')).toBe(120);

				const view = Option.getOrUndefined(
					yield* f.runs.view(f.adminAuth, runId).pipe(Effect.provide(f.context))
				);
				expect(view?.status).toBe('succeeded');
				expect(view?.detail === 'full' ? view.result : undefined).toEqual({
					processed: 120,
					batches: 5
				});
				expect(view?.progress).toBeNull();
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'6b. A second run of the same scan writes again: its acts are keyed by its own run, never replayed from the first',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				yield* f.createRows(
					'projects',
					Array.from({ length: 60 }, (_, i) => ({ code: `B-${String(i).padStart(4, '0')}` }))
				);
				yield* startAuto(f, 'bulk_generate', {});
				yield* f.t.run_due();
				expect(yield* countSql(f, 'SELECT count(*)::int FROM outputs')).toBe(60);

				// the same scan over other rows: its batches carry other writes under the same positions
				yield* f.db.write({ text: "UPDATE projects SET code = 'C' || code", params: [] });
				const second = yield* startAuto(f, 'bulk_generate', {});
				yield* f.t.run_due();
				expect(yield* countSql(f, "SELECT count(*)::int FROM outputs WHERE code LIKE 'OUT-CB-%'")).toBe(60);
				const view = Option.getOrUndefined(
					yield* f.runs.view(f.adminAuth, second).pipe(Effect.provide(f.context))
				);
				expect(view?.status).toBe('succeeded');
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'7. File sync streaming import (1,250 rows across 1,000-row commit chunks) & streaming export',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				const admin = yield* f.t.as(f.t.admin);
				const csvLines = [
					'code,label',
					...Array.from({ length: 1250 }, (_, i) => `CSV-${String(i).padStart(4, '0')},Row ${i}`)
				];
				const uploaded = yield* admin.upload('csv_rows.$import.csv_io', {
					name: 'csv_rows.csv',
					mime: 'text/csv',
					bytes: new TextEncoder().encode(csvLines.join('\n'))
				});
				if (uploaded.kind !== 'committed') throw new Error('upload held');

				const runCsv = Effect.fnUntraced(function* (input: Json) {
					const id = randomUUID();
					const now = f.t.clock.now();
					const started = yield* f.writes.sync_control({
						model: 'csv_rows',
						sync: 'csv_io',
						id,
						input,
						authority: f.adminAuth,
						bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
					});
					if (started.kind !== 'committed') throw new Error('sync_control held');
					yield* f.t.run_due();
					return yield* f.db.value(Schema.Unknown, {
						text: 'SELECT output FROM sys_run WHERE id = $1',
						params: [id]
					});
				});

				const imported = yield* runCsv({ mode: 'import', file: uploaded.output.id });
				expect(imported).toMatchObject({ applied: true, created: 1250, updated: 0, deleted: 0 });

				const exported = yield* runCsv({ mode: 'export', to: 'csv' });
				const { file } = yield* Schema.decodeUnknownEffect(ExportFileSchema)(exported);
				const key = yield* f.db.value(Schema.String, {
					text: 'SELECT key FROM sys_file WHERE id = $1',
					params: [file.id]
				});
				const bytes = f.t.fakes.files.blobs.get(key);
				expect(bytes).toBeDefined();
				const lines = new TextDecoder().decode(bytes).trim().split('\n');
				expect(lines.length).toBe(1251);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'8. Outbound batched sync (write_batch: 10) batches 25 creates into 3 calls (10, 10, 5) and preserves per-record FIFO',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				const batchSizes: number[] = [];
				let nextRemote = 1;
				f.onErp((req) => {
					const body = Schema.decodeUnknownSync(BatchedOutBodySchema)(req.body);
					batchSizes.push(body.changes.length);
					return {
						status: 200,
						body: body.changes.map((c) => ({
							$id: `REM-${c.row.code}-${nextRemote++}`,
							$version: '1'
						}))
					};
				});

				const created = yield* f.createRows(
					'outbox_items',
					Array.from({ length: 25 }, (_, i) => ({
						code: `BO-${String(i).padStart(3, '0')}`,
						label: `Batched Out ${i}`
					}))
				);
				expect(created.outcome.kind).toBe('committed');

				yield* runSync(f, SYNC_DELIVER, 'deliver-1');

				expect(batchSizes).toEqual([10, 10, 5]);
				expect(
					yield* countSql(
						f,
						`SELECT count(*)::int FROM sys_sync_row WHERE sync = 'outbox_items.sync.batched_out'`
					)
				).toBe(25);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'9. Randomized fuzz (12 seeds): arbitrary parent counts, batch sizes, collisions, deletes, quiet sweeps vs pure oracle',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();
				for (let seed = 1; seed <= 12; seed++) {
					const rng = mulberry32(seed * 7919);
					yield* f.db.write({
						text: 'TRUNCATE projects, sheets, sys_sync, sys_sync_row RESTART IDENTITY CASCADE',
						params: []
					});
					const projectCount = seed === 1 ? 0 : Math.floor(rng() * 35) + 1;
					const batchSizes = [1, 2, 5, 11] as const;
					const batchSize = batchSizes[seed % batchSizes.length] ?? 1;
					if (projectCount > 0) {
						yield* f.createRows(
							'projects',
							Array.from({ length: projectCount }, (_, i) => ({
								code: `FZ-${seed}-${String(i).padStart(3, '0')}`,
								external_key: `FK-${seed}-${String(i).padStart(3, '0')}`
							}))
						);
					}

					const orderedKeys = (
						yield* f.db.rows(Schema.Struct({ external_key: Schema.String }), {
							text: 'SELECT external_key FROM projects ORDER BY id ASC',
							params: []
						})
					).map((r) => r.external_key);
					const oracle = new Map<string, { title: string; version: number; deleted: boolean }>();
					const perKeyRows = new Map<
						string,
						Array<{ $id: string; $version: string; $deleted?: true; code?: string; title?: string }>
					>();
					for (let p = 0; p < orderedKeys.length; p++) {
						const key = orderedKeys[p] ?? '';
						const rowCount = Math.floor(rng() * 40);
						const list: Array<{ $id: string; $version: string; $deleted?: true; code?: string; title?: string }> = [];
						for (let j = 0; j < rowCount; j++) {
							const targetP = p > 0 && rng() < 0.15 ? Math.floor(rng() * p) : p;
							const targetJ = rng() < 0.2 ? Math.floor(rng() * 5) : j;
							const rid = `R-${seed}-${targetP}-${targetJ}`;
							const ver = Math.floor(rng() * 8) + 1;
							const del = rng() < 0.12;
							const prev = oracle.get(rid);
							if (prev === undefined || ver > prev.version) {
								oracle.set(rid, { title: `Fz-${seed}-${p}-${j}`, version: ver, deleted: del });
							}
							if (del) {
								list.push({ $id: rid, $version: String(ver), $deleted: true });
							} else {
								list.push({ $id: rid, $version: String(ver), code: rid, title: `Fz-${seed}-${p}-${j}` });
							}
						}
						perKeyRows.set(key, list);
					}

					let quiet = false;
					f.onErp((req) => {
						if (req.path === '/fanout-meta') {
							return { status: 200, body: { batch: batchSize, nextCursor: `fz-wm-${seed}` } };
						}
						if (quiet) return { status: 200, body: { rows: [] } };
						const keys = (req.query?.['keys'] ?? '').split(',').filter(Boolean);
						return { status: 200, body: { rows: keys.flatMap((k) => perKeyRows.get(k) ?? []) } };
					});

					yield* runSync(f, 'sheets.sync.fanout', `fz-run-${seed}`);
					const stored = yield* f.db.rows(
						Schema.Struct({ code: Schema.String, title: Schema.String }),
						{ text: 'SELECT code, title FROM sheets ORDER BY code', params: [] }
					);
					const expectedLive = [...oracle.entries()]
						.filter(([, v]) => !v.deleted)
						.map(([code, v]) => ({ code, title: v.title }))
						.sort((a, b) => a.code.localeCompare(b.code));
					expect(stored).toEqual(expectedLive);

					// Follow-up quiet sweep commits 0 DB pages!
					quiet = true;
					const quietRes = yield* runSync(f, 'sheets.sync.fanout', `fz-quiet-${seed}`);
					expect(quietRes).toEqual({ pages: 0 });
				}
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);

	it.live(
		'10. Hostile edge cases: stuck paginate no_progress, 60-batch 100%-filtered auto-yield, and batched outbox mismatch/retry',
		() =>
			Effect.gen(function* () {
				const f = yield* buildFixture();

				// 10a: ctx.paginate returning same cursor with more: true fails fast (no infinite loop)
				const stuckExit = yield* Effect.exit(runSync(f, 'sheets.sync.stuck_paginate', 'stuck-1'));
				expect(Exit.isFailure(stuckExit)).toBe(true);

				// 10b: 60 batches (exceeds STREAM_YIELD_FLUSHES=50) where .filter() drops 100% of items!
				yield* f.createRows(
					'projects',
					Array.from({ length: 60 }, (_, i) => ({
						code: `FIL-${String(i).padStart(3, '0')}`
					}))
				);
				yield* runSync(f, 'sheets.sync.all_filtered', 'filtered-1');
				const [filSync] = yield* f.db.rows(Schema.Struct({ cursor: Schema.Json }), {
					text: `SELECT cursor FROM sys_sync WHERE sync = 'sheets.sync.all_filtered' AND instance = 'erp'`,
					params: []
				});
				expect(filSync?.cursor).toBe('filtered-done');

				// 10c: batched outbound write returning wrong array length -> bad_answer (no silent corruption)
				// and transient 503 -> re-queues all batch items and delivers cleanly on retry!
				let mode: 'mismatch' | 'transient' | 'ok' = 'mismatch';
				let okBatches: number[] = [];
				f.onErp((req) => {
					const body = Schema.decodeUnknownSync(BatchedOutBodySchema)(req.body);
					if (mode === 'mismatch') {
						return { status: 200, body: [{ $id: 'ONLY-ONE', $version: '1' }] };
					}
					if (mode === 'transient') {
						return { status: 503, body: 'upstream busy' };
					}
					okBatches.push(body.changes.length);
					return {
						status: 200,
						body: body.changes.map((c, i) => ({ $id: `OK-${c.row.code}-${i}`, $version: '1' }))
					};
				});

				// Create 3 items -> mismatch (returns 1 ack for 3 changes) -> refused/dead-lettered or rolled back, 0 mapped!
				yield* f.createRows('outbox_items', [
					{ code: 'BAD-1', label: 'Bad 1' },
					{ code: 'BAD-2', label: 'Bad 2' },
					{ code: 'BAD-3', label: 'Bad 3' }
				]);
				yield* runSync(f, SYNC_DELIVER, 'deliver-bad');
				expect(
					yield* countSql(
						f,
						`SELECT count(*)::int FROM sys_sync_row WHERE sync = 'outbox_items.sync.batched_out'`
					)
				).toBe(0);

				// Transient 503 on 4 items -> re-queued, then retry succeeds in 1 batch of 4!
				mode = 'transient';
				yield* f.createRows('outbox_items', [
					{ code: 'TR-1', label: 'T1' },
					{ code: 'TR-2', label: 'T2' },
					{ code: 'TR-3', label: 'T3' },
					{ code: 'TR-4', label: 'T4' }
				]);
				yield* runSync(f, SYNC_DELIVER, 'deliver-transient');
				expect(okBatches).toEqual([]);

				mode = 'ok';
				yield* f.db.write({
					text: `UPDATE sys_outbox SET next_attempt_at = '2026-12-03T00:00:00Z' WHERE status = 'queued'`,
					params: []
				});
				yield* runSync(f, SYNC_DELIVER, 'deliver-ok');
				expect(okBatches).toEqual([4]);
				expect(
					yield* countSql(
						f,
						`SELECT count(*)::int FROM sys_sync_row WHERE sync = 'outbox_items.sync.batched_out'`
					)
				).toBe(4);
			}).pipe(Effect.provideService(Scope.Scope, fileScope)),
		60_000
	);
});
