import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { Live, Manifest, Reads, type ReadsShape } from '../src/engine/services.ts';
import { aggregate } from '@norbital-ai/store';
import { read, type ReadIR } from '../src/protocol/reads.ts';
import type { Json } from '../src/decl/values.ts';
import { compile_authority, withHeld } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { Authority, Captured, EngineActor } from '../src/engine/contracts.ts';
import { liveHub, type LiveHubOptions } from '../src/engine/live/hub.ts';
import { viewReads } from '../src/engine/live/fields.ts';
import { patched } from '../src/engine/live/patch.kernel.ts';
import { NoDb } from './support/no-db.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Frame } from '../src/protocol/wire.ts';
import { sha256_hex } from '@norbital-ai/store/hash';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'Orders',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				owner: { kind: 'text' }
			}
		},
		notes: {
			description: 'Notes',
			record_label: 'record.body',
			fields: {
				body: { kind: 'text' }
			}
		}
	},
	relationships: {
		'orders.team': { to: 'sys_team' }
	},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: ['title', 'owner', 'team'] } } },
			create: { columns: { orders: ['title', 'owner', 'team'] } },
			update: { columns: { orders: ['title', 'owner', 'team'] } },
			delete: {}
		},
		notes: {
			queries: { default: { notes: { fields: ['body'] } } },
			create: { columns: { notes: ['body'] } },
			update: { columns: { notes: ['body'] } },
			delete: {}
		}
	},
	policies: {
		team_reader: {
			audience: 'member',
			description: 'Reads orders by team',
			grants: {
				orders: {
					queries: { default: { scopes: { orders: { team: { in: { var: 'actor.teams' } } } } } }
				},
				notes: {
					queries: { default: {} }
				}
			}
		},
		owner_reader: {
			audience: 'member',
			description: 'Reads only own orders',
			grants: {
				orders: {
					queries: { default: { scopes: { orders: { owner: { eq: { var: 'actor.id' } } } } } }
				}
			}
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

const cat = catalog_of(manifest);
/** Who shares a read's answer with `authority` (`viewReads`): equal for two readers exactly where they share it. */
const shareOf = (catalog: typeof cat, authority: Authority, read: ReadIR) =>
	Effect.map(
		viewReads(catalog, read, authority, {
			now: '2026-09-25T10:00:00.000Z',
			today: '2026-09-25',
			tz: 'UTC'
		}),
		({ share }) => share
	);

const member = (id: string, teams: readonly string[] = []): EngineActor => ({
	kind: 'member',
	id,
	email: `${id}@example.com`,
	phone: null,
	external: false,
	teams,
	team_path: [],
	admin: false,
	party: null
});

const cap = (model: string, id: string, next: { [k: string]: Json }): Captured => ({
	model,
	id,
	op: 'update',
	revision: 2,
	transaction: '1',
	old: null,
	new: { id, ...next, revision: 2 },
	cause: 'direct'
});

const makeHub = (run: ReadsShape['run'], options?: LiveHubOptions) =>
	Effect.map(
		Layer.build(
			liveHub(options).pipe(
				Layer.provide(
					Layer.mergeAll(Layer.succeed(Manifest, manifest), Layer.succeed(Reads, { run }), NoDb)
				)
			)
		),
		(context) => Context.get(context, Live)
	);

const openConn = Effect.fn('Test.openConn')(function* (
	hub: ReturnType<typeof Live.of>,
	authority: Authority
) {
	const frames: Frame[] = [];
	const ready = yield* Deferred.make<string>();
	const fiber = yield* hub.connect(authority).pipe(
		Stream.runForEach((frame) =>
			Effect.sync(() => {
				frames.push(frame);
				if (frame.t === 'hello') Deferred.doneUnsafe(ready, Effect.succeed(frame.conn));
			})
		),
		Effect.forkScoped
	);
	return { id: yield* Deferred.await(ready), frames, fiber };
});

describe('LiveHub shared view snapshots & cross-node delta hooks', () => {
	it.effect(
		'two users sharing identical team policy scope share 1 DB read on register() and flush()',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const u1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['team_reader'], admin: false },
						'u1-key'
					);
					const u2 = yield* compile_authority(
						manifest,
						{ actor: member('u2', ['team-a']), policies: ['team_reader'], admin: false },
						'u2-key'
					);
					const u3 = yield* compile_authority(
						manifest,
						{ actor: member('u3', ['team-a']), policies: ['team_reader'], admin: false },
						'u3-key'
					);

					let dbReads = 0;
					let version = 1;
					const baseOrdersRead = yield* read(cat, 'orders', { limit: 10 });
					const ordersRead: ReadIR =
						baseOrdersRead.kind === 'read' ? { ...baseOrdersRead, total: true } : baseOrdersRead;

					const hub = yield* makeHub((batch) =>
						Effect.sync(() => {
							dbReads += batch.length;
							return batch.map(() => ({
								rows: [
									{
										id: 'o1',
										title: `desk-v${version}`,
										owner: 'u1',
										team: 'team-a',
										revision: version
									}
								],
								next: null
							}));
						})
					);

					const c1 = yield* openConn(hub, u1);
					const c2 = yield* openConn(hub, u2);
					const c3 = yield* openConn(hub, u3);

					// First register hits DB once and populates snapshotCache
					yield* hub.register(c1.id, 'v1', { read: ordersRead });
					expect(dbReads).toBe(1);

					// Second user with same team policy scope hits snapshotCache (0 DB reads!)
					yield* hub.register(c2.id, 'v1', { read: ordersRead });
					expect(dbReads).toBe(1);
					yield* Effect.yieldNow;

					// Both connections received the answer
					const ans1 = c1.frames.find((f) => f.t === 'answer');
					const ans2 = c2.frames.find((f) => f.t === 'answer');
					expect(ans1).toBeDefined();
					expect(ans2).toBeDefined();
					if (ans1?.t === 'answer' && ans2?.t === 'answer') {
						expect(ans2.value).toEqual(ans1.value);
					}

					// Mutate orders -> flush() re-reads ONCE for both c1 and c2 (like pred is non-decidable -> full re-read)
					// AND repopulates snapshotCache!
					version = 2;
					hub.publish([cap('orders', 'o1', { title: 'desk-v2', owner: 'u1', team: 'team-a' })]);
					yield* hub.settled;
					expect(dbReads).toBe(2);

					// Third user registering after flush hits the snapshotCache populated by flush() (0 DB reads!)
					yield* hub.register(c3.id, 'v1', { read: ordersRead });
					expect(dbReads).toBe(2);

					// Concurrent register misses coalesce via inflight
					const gate = yield* Deferred.make<void>();
					let concurrentDbReads = 0;
					const hub2 = yield* makeHub((batch) =>
						Effect.gen(function* () {
							concurrentDbReads += batch.length;
							yield* Deferred.await(gate);
							return batch.map(() => ({
								rows: [{ id: 'o1', title: 'desk', owner: 'u1', team: 'team-a', revision: 1 }],
								next: null
							}));
						})
					);
					const cc1 = yield* openConn(hub2, u1);
					const cc2 = yield* openConn(hub2, u2);
					const f1 = yield* Effect.forkChild(hub2.register(cc1.id, 'v1', { read: ordersRead }));
					const f2 = yield* Effect.forkChild(hub2.register(cc2.id, 'v1', { read: ordersRead }));
					yield* Effect.yieldNow;
					yield* Deferred.succeed(gate, undefined);
					yield* Fiber.join(f1);
					yield* Fiber.join(f2);
					expect(concurrentDbReads).toBe(1);
				})
			)
	);

	it.effect(
		'actor.id-scoped reads and actor-private reads NEVER share snapshots across users',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const u1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['owner_reader'], admin: false },
						'u1-owner'
					);
					const u2 = yield* compile_authority(
						manifest,
						{ actor: member('u2', ['team-a']), policies: ['owner_reader'], admin: false },
						'u2-owner'
					);

					let dbReads = 0;
					const ordersRead = yield* read(cat, 'orders', { limit: 10 });
					const hub = yield* makeHub((batch, reader) =>
						Effect.sync(() => {
							dbReads += batch.length;
							const id =
								reader.as === 'caller' && reader.authority.actor.kind === 'member'
									? reader.authority.actor.id
									: 'unknown';
							return batch.map(() => ({
								rows: [
									{
										id: `order-${id}`,
										title: `owned-by-${id}`,
										owner: id,
										team: 'team-a',
										revision: 1
									}
								],
								next: null
							}));
						})
					);

					const c1 = yield* openConn(hub, u1);
					const c2 = yield* openConn(hub, u2);

					yield* hub.register(c1.id, 'v1', { read: ordersRead });
					yield* hub.register(c2.id, 'v1', { read: ordersRead });
					expect(dbReads).toBe(2);
					yield* Effect.yieldNow;

					const ans1 = c1.frames.find((f) => f.t === 'answer');
					const ans2 = c2.frames.find((f) => f.t === 'answer');
					expect(ans1?.t === 'answer' && ans1.value).toEqual({
						rows: [
							{ id: 'order-u1', title: 'owned-by-u1', owner: 'u1', team: 'team-a', revision: 1 }
						],
						next: null
					});
					expect(ans2?.t === 'answer' && ans2.value).toEqual({
						rows: [
							{ id: 'order-u2', title: 'owned-by-u2', owner: 'u2', team: 'team-a', revision: 1 }
						],
						next: null
					});

					// Who shares, told directly: actor-scoped and actor-private reads are each reader's own; so is one a held
					// record widens
					expect(yield* shareOf(cat, u1, ordersRead)).not.toBe(yield* shareOf(cat, u2, ordersRead));
					const inbox: ReadIR = { kind: 'inbox', model: 'sys_notification', member: 'u1' };
					expect(yield* shareOf(cat, u1, inbox)).not.toBe(yield* shareOf(cat, u2, inbox));
					const team1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['team_reader'], admin: false },
						'u1-team'
					);
					const team2 = yield* compile_authority(
						manifest,
						{ actor: member('u2', ['team-a']), policies: ['team_reader'], admin: false },
						'u2-team'
					);
					const team1Held = yield* withHeld(manifest, team1, [
						{ collection: 'orders', id: '00000000-0000-4000-8000-000000000099' }
					]);
					expect(yield* shareOf(cat, team1, ordersRead)).toBe(
						yield* shareOf(cat, team2, ordersRead)
					);
					expect(yield* shareOf(cat, team1Held, ordersRead)).not.toBe(
						yield* shareOf(cat, team2, ordersRead)
					);
					// a print reads no translations: its statement is another, and so is who shares its answer
					expect(yield* shareOf(cat, { ...team1, render: true }, ordersRead)).not.toBe(
						yield* shareOf(cat, team1, ordersRead)
					);
				})
			)
	);

	it.effect(
		'model-scoped invalidation preserves unrelated cached snapshots and clears on today rollover',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const u1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['team_reader'], admin: false },
						'u1-key'
					);
					const u2 = yield* compile_authority(
						manifest,
						{ actor: member('u2', ['team-a']), policies: ['team_reader'], admin: false },
						'u2-key'
					);

					const readCounts = { orders: 0, notes: 0 };
					const ordersRead = yield* read(cat, 'orders', { limit: 10 });
					const notesRead = yield* read(cat, 'notes', { limit: 10 });

					const hub = yield* makeHub((batch) =>
						Effect.sync(() =>
							batch.map((item) => {
								if (item.kind === 'read' && item.model === 'orders') {
									readCounts.orders++;
									return {
										rows: [{ id: 'o1', title: 'desk', owner: 'u1', team: 'team-a', revision: 1 }],
										next: null
									};
								}
								readCounts.notes++;
								return { rows: [{ id: 'n1', body: 'hello', revision: 1 }], next: null };
							})
						)
					);

					const c1 = yield* openConn(hub, u1);
					const c2 = yield* openConn(hub, u2);

					yield* hub.register(c1.id, 'orders', { read: ordersRead });
					yield* hub.register(c1.id, 'notes', { read: notesRead });
					expect(readCounts).toEqual({ orders: 1, notes: 1 });

					// Mutate ONLY `orders`: evicts `orders` cache, preserves `notes` cache!
					hub.publish([cap('orders', 'o1', { title: 'chair', owner: 'u1', team: 'team-a' })]);
					yield* hub.settled;

					// Registering `notes` on c2 still hits snapshotCache (0 DB reads for notes!)
					yield* hub.register(c2.id, 'notes', { read: notesRead });
					expect(readCounts.notes).toBe(1);

					// Roll over `today` -> full snapshotCache clear!
					yield* TestClock.setTime(Date.parse('2026-09-26T00:05:00.000Z'));
					yield* hub.register(c2.id, 'notes2', { read: notesRead });
					expect(readCounts.notes).toBe(2);
				})
			)
	);

	it.effect(
		'ingestDelta updates local subscribers and invalidates cache without re-firing onDelta',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const u1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['team_reader'], admin: false },
						'u1-key'
					);
					const u2 = yield* compile_authority(
						manifest,
						{ actor: member('u2', ['team-a']), policies: ['team_reader'], admin: false },
						'u2-key'
					);

					const broadcast: (readonly Captured[])[] = [];
					let dbReads = 0;
					let title = 'v1';
					const baseOrdersRead = yield* read(cat, 'orders', { limit: 10 });
					const ordersRead: ReadIR =
						baseOrdersRead.kind === 'read' ? { ...baseOrdersRead, total: true } : baseOrdersRead;

					const hub = yield* makeHub(
						(batch) =>
							Effect.sync(() => {
								dbReads += batch.length;
								return batch.map(() => ({
									rows: [{ id: 'o1', title, owner: 'u1', team: 'team-a', revision: 1 }],
									next: null
								}));
							}),
						{ onDelta: (captured) => broadcast.push(captured) }
					);

					const c1 = yield* openConn(hub, u1);
					const c2 = yield* openConn(hub, u2);
					yield* hub.register(c1.id, 'v1', { read: ordersRead });
					expect(dbReads).toBe(1);

					// Local publish fires onDelta
					const localChange = [cap('orders', 'o1', { title: 'v2', owner: 'u1', team: 'team-a' })];
					title = 'v2';
					hub.publish(localChange);
					yield* hub.settled;
					expect(broadcast).toHaveLength(1);
					expect(broadcast[0]).toEqual(localChange);
					expect(dbReads).toBe(2);

					// Remote ingestDelta updates local subscriber AND invalidates snapshotCache, WITHOUT firing onDelta!
					const remoteChange = [cap('orders', 'o1', { title: 'v3', owner: 'u1', team: 'team-a' })];
					title = 'v3';
					yield* hub.ingestDelta(remoteChange);
					yield* hub.settled;
					yield* Effect.yieldNow;
					expect(broadcast).toHaveLength(1); // still 1 — no broadcast loop!
					expect(dbReads).toBe(3);

					// each re-read reaches the stream as the field it changed
					const latest = c1.frames.reduce<Json | undefined>(
						(image, f) =>
							f.t === 'answer' ? f.value : f.t === 'delta' ? patched(image, f.ops, 'page') : image,
						undefined
					);
					expect(latest).toEqual({
						rows: [{ id: 'o1', title: 'v3', owner: 'u1', team: 'team-a', revision: 1 }],
						next: null
					});

					// New subscriber after ingestDelta gets the fresh v3 snapshot from cache (0 extra DB reads)
					yield* hub.register(c2.id, 'v1', { read: ordersRead });
					yield* Effect.yieldNow;
					expect(dbReads).toBe(3);
					const c2Ans = c2.frames.find((f) => f.t === 'answer');
					expect(c2Ans?.t === 'answer' && c2Ans.value).toEqual({
						rows: [{ id: 'o1', title: 'v3', owner: 'u1', team: 'team-a', revision: 1 }],
						next: null
					});
				})
			)
	);

	it.effect(
		'shares a read that compiles alike for two readers whatever else they are granted, keeps a history each reader’s own, and bypasses cache for policy age predicates',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const secManifest: EngineManifest = {
						needs: [],
						workspace: { tz: 'UTC', locale: 'en' },
						models: {
							accounts: {
								description: 'Accounts',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' },
									region: { kind: 'text' }
								},
								search: { text: ['name'] }
							},
							invoices: {
								description: 'Invoices',
								record_label: 'record.title',
								fields: {
									title: { kind: 'text' },
									secret: { kind: 'text', optional: true },
									amount: { kind: 'int' }
								},
								search: { text: ['title', 'account'] }
							}
						},
						relationships: {
							'invoices.account': { to: 'accounts' }
						},
						exposures: {
							accounts: {
								queries: { default: { accounts: { fields: ['name', 'region'] } } },
								create: { columns: { accounts: ['name', 'region'] } },
								update: { columns: { accounts: ['name', 'region'] } },
								delete: {}
							},
							invoices: {
								queries: {
									default: {
										invoices: { fields: ['title', 'secret', 'amount', 'account'] },
										'invoices.account': { fields: ['name', 'region'] }
									},
									slim: { invoices: { fields: ['title', 'amount'] } }
								},
								create: { columns: { invoices: ['title', 'secret', 'amount', 'account'] } },
								update: { columns: { invoices: ['title', 'secret', 'amount', 'account'] } },
								delete: {}
							}
						},
						policies: {
							all_accounts: {
								audience: 'member',
								description: 'All invoices and all accounts',
								grants: {
									invoices: { queries: { default: { history: true } } },
									accounts: { queries: { default: {} } }
								}
							},
							eu_accounts: {
								audience: 'member',
								description: 'All invoices and only EU accounts',
								grants: {
									invoices: { queries: { default: { history: true } } },
									accounts: {
										queries: { default: { scopes: { accounts: { region: { eq: 'EU' } } } } }
									}
								}
							},
							slim_history: {
								audience: 'member',
								description: 'Slim-only invoice query with history',
								grants: {
									invoices: { queries: { slim: { history: true } } }
								}
							},
							recent_only: {
								audience: 'member',
								description: 'Age-scoped invoices',
								grants: {
									invoices: {
										queries: {
											default: { scopes: { invoices: { created_at: { older_than: '5min' } } } }
										}
									}
								}
							}
						},
						integrations: {},
						automations: {},
						apps: {},
						custom_fields: {},
						agent: { skills: {} }
					};
					const secCat = catalog_of(secManifest);
					const makeSecHub = (run: ReadsShape['run']) =>
						Effect.map(
							Layer.build(
								liveHub().pipe(
									Layer.provide(
										Layer.mergeAll(
											Layer.succeed(Manifest, secManifest),
											Layer.succeed(Reads, { run }),
											NoDb
										)
									)
								)
							),
							(context) => Context.get(context, Live)
						);

					const allAcc = yield* compile_authority(
						secManifest,
						{ actor: member('u-all'), policies: ['all_accounts'], admin: false },
						'u-all'
					);
					const euAcc = yield* compile_authority(
						secManifest,
						{ actor: member('u-eu'), policies: ['eu_accounts'], admin: false },
						'u-eu'
					);
					const slimHist = yield* compile_authority(
						secManifest,
						{ actor: member('u-slim'), policies: ['slim_history'], admin: false },
						'u-slim'
					);
					const recent1 = yield* compile_authority(
						secManifest,
						{ actor: member('u-rec-1'), policies: ['recent_only'], admin: false },
						'u-rec-1'
					);
					const recent2 = yield* compile_authority(
						secManifest,
						{ actor: member('u-rec-2'), policies: ['recent_only'], admin: false },
						'u-rec-2'
					);

					let dbReads = 0;
					const hub = yield* makeSecHub((batch, reader) =>
						Effect.sync(() => {
							dbReads += batch.length;
							const key = reader.as === 'caller' ? reader.authority.key : 'ws';
							return batch.map((ir) =>
								ir.kind === 'history'
									? [
											{
												revision: 1,
												changes: key === 'u-all' ? { title: 'A', secret: 'S' } : { title: 'A' }
											}
										]
									: { rows: [{ id: `row-${key}`, key }], next: null }
							);
						})
					);

					// (a) A linked search and an aggregate by account.region of invoices ask each reader for the arms of the invoice
					// and of the account layer under it, never for those of the accounts model's own query: the two readers
					// differ only there, so each read is one statement for both, and one answer
					const searchIr = yield* read(secCat, 'invoices', { search: 'Acme', limit: 10 });
					const aggIr = yield* aggregate(secCat, 'invoices', {
						by: ['account.region'],
						count: true,
						all: true
					});
					expect(yield* shareOf(secCat, allAcc, searchIr)).toBe(
						yield* shareOf(secCat, euAcc, searchIr)
					);
					expect(yield* shareOf(secCat, allAcc, aggIr)).toBe(yield* shareOf(secCat, euAcc, aggIr));
					const cAll = yield* openConn(hub, allAcc);
					const cEu = yield* openConn(hub, euAcc);
					yield* hub.register(cAll.id, 'search', { read: searchIr });
					yield* hub.register(cEu.id, 'search', { read: searchIr });
					expect(dbReads).toBe(1);

					yield* hub.register(cAll.id, 'agg', { read: aggIr });
					yield* hub.register(cEu.id, 'agg', { read: aggIr });
					expect(dbReads).toBe(2);
					// the accounts themselves are read by each as its own grant scopes them
					const accountsIr = yield* read(secCat, 'accounts', { limit: 10 });
					expect(yield* shareOf(secCat, allAcc, accountsIr)).not.toBe(
						yield* shareOf(secCat, euAcc, accountsIr)
					);

					// (b) A history read is no statement the compiler proves: each reader's own (here the omitted `query` even
					// resolves to another, default vs slim)
					const histIr: ReadIR = {
						kind: 'history',
						model: 'invoices',
						id: '00000000-0000-4000-8000-000000000001'
					};
					expect(yield* shareOf(secCat, allAcc, histIr)).not.toBe(
						yield* shareOf(secCat, slimHist, histIr)
					);
					const cSlim = yield* openConn(hub, slimHist);
					yield* hub.register(cAll.id, 'hist', { read: histIr });
					yield* hub.register(cSlim.id, 'hist', { read: histIr });
					expect(dbReads).toBe(4);
					yield* Effect.yieldNow;
					const slimHistFrame = cSlim.frames.find((f) => f.t === 'answer' && f.view === 'hist');
					expect(slimHistFrame?.t === 'answer' && slimHistFrame.value).toEqual([
						{ revision: 1, changes: { title: 'A' } }
					]);

					// (c) Policy `age` predicate bypasses snapshotCache even for two users with identical policy scope
					const listIr = yield* read(secCat, 'invoices', { limit: 10 });
					const cRec1 = yield* openConn(hub, recent1);
					const cRec2 = yield* openConn(hub, recent2);
					yield* hub.register(cRec1.id, 'recent', { read: listIr });
					yield* hub.register(cRec2.id, 'recent', { read: listIr });
					expect(dbReads).toBe(6);
				})
			)
	);
	it.effect(
		'a registration naming the image it holds is answered from the snapshot cache, as `same`',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const u1 = yield* compile_authority(
						manifest,
						{ actor: member('u1', ['team-a']), policies: ['team_reader'], admin: false },
						'u1-key'
					);
					let dbReads = 0;
					const notesRead = yield* read(cat, 'notes', { limit: 10 });
					const hub = yield* makeHub((batch) =>
						Effect.sync(() => {
							dbReads += batch.length;
							return batch.map(() => ({
								rows: [{ id: 'n1', body: 'hello', revision: 1 }],
								next: null
							}));
						})
					);
					const first = yield* openConn(hub, u1);
					yield* hub.register(first.id, 'notes', { read: notesRead });
					yield* Effect.yieldNow;
					expect(dbReads).toBe(1);
					const answered = first.frames.find((f) => f.t === 'answer');
					if (answered?.t !== 'answer') throw new Error('No first answer');
					// the page comes back after its views lapsed: its retained image is `known`
					const known = sha256_hex(JSON.stringify(answered.value));
					const back = yield* openConn(hub, u1);
					yield* hub.register(back.id, 'notes', { read: notesRead, known });
					yield* Effect.yieldNow;
					expect(dbReads).toBe(1);
					expect(back.frames.filter((f) => f.t !== 'hello')).toEqual([
						{ t: 'same', view: 'notes', v: 0, known }
					]);
				})
			)
	);

	it.effect(
		'a cached answer outlives writes it cannot show: bookkeeping on a person, an approval on another model',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse('2026-09-25T10:00:00.000Z'));
					const tasks: EngineManifest = {
						...manifest,
						models: {
							...manifest.models,
							tasks: {
								description: 'Tasks',
								record_label: 'record.title',
								fields: { title: { kind: 'text' } }
							}
						},
						relationships: { ...manifest.relationships, 'tasks.assignee': { to: 'sys_user' } },
						exposures: {
							...manifest.exposures,
							tasks: {
								queries: { default: { tasks: { fields: ['title', 'assignee'] } } },
								create: { columns: { tasks: ['title', 'assignee'] } },
								update: { columns: { tasks: ['title', 'assignee'] } },
								delete: {}
							}
						}
					};
					const admin = yield* compile_authority(
						tasks,
						{ actor: member('u1'), policies: [], admin: true },
						'admin-key'
					);
					const reads = { tasks: 0 };
					const tasksRead = yield* read(catalog_of(tasks), 'tasks', { limit: 10 });
					const hub = yield* Effect.map(
						Layer.build(
							liveHub().pipe(
								Layer.provide(
									Layer.mergeAll(
										Layer.succeed(Manifest, tasks),
										Layer.succeed(Reads, {
											run: (batch) =>
												Effect.sync(() => {
													reads.tasks += batch.length;
													return batch.map(() => ({
														rows: [{ id: 't1', title: 'pack', assignee: 'u2', revision: 1 }],
														next: null
													}));
												})
										}),
										NoDb
									)
								)
							)
						),
						(context) => Context.get(context, Live)
					);
					const user = (old: { [k: string]: Json }, next: { [k: string]: Json }): Captured => ({
						model: 'sys_user',
						id: 'u2',
						op: 'update',
						revision: 2,
						transaction: '1',
						old: { id: 'u2', ...old },
						new: { id: 'u2', ...next },
						cause: 'direct'
					});
					const request = (collection: string): Captured => ({
						model: 'fus_approvals',
						id: `a-${collection}`,
						op: 'create',
						revision: 1,
						transaction: '1',
						old: null,
						new: { id: `a-${collection}`, state: 'Pending', records: [{ collection, id: 'x1' }] },
						cause: 'direct'
					});
					// a page that opened the tasks and left: only the cache holds its answer, no live view re-reads it
					const registered = (n: number) =>
						Effect.gen(function* () {
							const conn = yield* openConn(hub, admin);
							yield* hub.register(conn.id, `t${n}`, { read: tasksRead });
							yield* hub.drop(conn.id, `t${n}`);
						});
					yield* registered(1);
					expect(reads.tasks).toBe(1);
					// the hourly `last_seen` of the person a task names, and a request holding an order: the cache stays
					hub.publish([
						user(
							{ name: 'Ada', email: 'ada@example.com', last_seen: '2026-09-25T08:00:00.000Z' },
							{ name: 'Ada', email: 'ada@example.com', last_seen: '2026-09-25T10:00:00.000Z' }
						)
					]);
					hub.publish([request('orders')]);
					yield* hub.settled;
					yield* registered(2);
					expect(reads.tasks).toBe(1);
					// the name a task shows, and a request holding a task: each clears it
					hub.publish([
						user(
							{ name: 'Ada', email: 'ada@example.com' },
							{ name: 'Ada L', email: 'ada@example.com' }
						)
					]);
					yield* hub.settled;
					yield* registered(3);
					expect(reads.tasks).toBe(2);
					hub.publish([request('tasks')]);
					yield* hub.settled;
					yield* registered(4);
					expect(reads.tasks).toBe(3);
				})
			)
	);
});
