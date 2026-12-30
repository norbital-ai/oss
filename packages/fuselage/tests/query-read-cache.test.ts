import type { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Predicate, Schema } from 'effect';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { db_error, type Sql } from '@norbital-ai/host-api';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { compile_authority, withHeld } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { EngineActor, Reader } from '../src/engine/contracts.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { read_engine, readTargets } from '../src/engine/query/engine.ts';
import { aggregate } from '@norbital-ai/store';
import { get, read } from '../src/protocol/reads.ts';

const UUID_1 = '00000000-0000-4000-8000-000000000001';
const UUID_2 = '00000000-0000-4000-8000-000000000002';
const UUID_3 = '00000000-0000-4000-8000-000000000003';
const UUID_4 = '00000000-0000-4000-8000-000000000004';
const CUST_1 = '00000000-0000-4000-8100-000000000001';
const CUST_2 = '00000000-0000-4000-8100-000000000002';
const TEAM_A = '00000000-0000-4000-8200-00000000000a';
const TEAM_B = '00000000-0000-4000-8200-00000000000b';
const USER_1 = '00000000-0000-4000-8300-000000000001';
const USER_2 = '00000000-0000-4000-8300-000000000002';
const USER_3 = '00000000-0000-4000-8300-000000000003';

const bindings = { now: '2026-09-25T10:00:00.000Z', today: '2026-09-25', tz: 'UTC' };

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'Orders',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				customer: { kind: 'text' },
				email: { kind: 'text', format: 'email', optional: true },
				owner: { kind: 'text' }
			},
			search: { text: ['title'] }
		}
	},
	relationships: {
		'orders.team': { to: 'sys_team' }
	},
	exposures: {
		orders: {
			queries: {
				default: { orders: { fields: ['title', 'customer', 'email', 'owner', 'team'] } }
			},
			create: { columns: { orders: ['title', 'customer', 'email', 'owner', 'team'] } },
			update: { columns: { orders: ['title', 'customer', 'email', 'owner', 'team'] } },
			delete: {}
		}
	},
	policies: {
		team_reader: {
			audience: 'member',
			description: 'Reads orders belonging to caller teams',
			grants: {
				orders: {
					queries: {
						default: {
							scopes: { orders: { team: { in: { var: 'actor.teams' } } } }
						}
					}
				}
			}
		},
		owner_reader: {
			audience: 'member',
			description: 'Reads only own orders',
			grants: {
				orders: {
					queries: {
						default: {
							scopes: { orders: { owner: { eq: { var: 'actor.id' } } } }
						}
					}
				}
			}
		},
		no_orders: {
			audience: 'member',
			description: 'Holds no read grant on orders',
			grants: {}
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

const member = (id: string, teams: readonly string[]): EngineActor => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams,
	team_path: [],
	admin: false,
	party: null
});

const asPage = Schema.decodeUnknownSync(
	Schema.Struct({
		rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
		next: Schema.NullOr(Schema.String)
	})
);

describe('read_engine parameterized & cross-user SQL plan cache', () => {
	it.live(
		'reuses compiled SQL across id/filter/limit/cursor values and across users sharing policy scope with zero cross-leak',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const pg: PGlite = yield* TestDb.open(manifest);
					const executed: Sql[] = [];
					const native: TenantDbShape = TenantDb.typed(PgliteDb.make(pg));
					const db = TenantDb.typed({
						read: (statements) =>
							Effect.suspend(() => {
								executed.push(...statements);
								return native.read(statements);
							}),
						write: (statement, lock) => native.write(statement, lock),
						transaction: (batch) => native.transaction(batch)
					});

					const insertTeam = (id: string, name: string) =>
						Effect.tryPromise({
							try: () =>
								pg.query(
									`INSERT INTO "sys_team" ("id", "name", "policies") VALUES ($1, $2, '{}'::text[])`,
									[id, name]
								),
							catch: db_error
						});
					yield* insertTeam(TEAM_A, 'Team A');
					yield* insertTeam(TEAM_B, 'Team B');

					const insert = (
						id: string,
						title: string,
						customer: string,
						email: string,
						owner: string,
						team: string
					) =>
						Effect.tryPromise({
							try: () =>
								pg.query(
									`INSERT INTO "orders" ("id", "title", "customer", "email", "owner", "team", "created_by") VALUES ($1, $2, $3, $4, $5, $6, $5)`,
									[id, title, customer, email, owner, team]
								),
							catch: db_error
						});

					yield* insert(UUID_1, 'alpha', CUST_1, 'alice@example.com', USER_1, TEAM_A);
					yield* insert(UUID_2, 'beta', CUST_2, 'bob@example.com', USER_2, TEAM_A);
					yield* insert(UUID_3, 'gamma', CUST_1, 'carol@example.com', USER_2, TEAM_A);
					yield* insert(UUID_4, 'delta', CUST_2, 'dave@example.com', USER_3, TEAM_B);

					const engine = read_engine({ db, manifest });
					const cat = catalog_of(manifest);

					const adminAuth = yield* compile_authority(
						manifest,
						{ actor: member(USER_1, [TEAM_A]), policies: [], admin: true },
						'admin-1'
					);
					const adminReader: Reader = { as: 'caller', authority: adminAuth };

					// 1. Parameterized `get(id1)` / `get(id2)` share one compiled SQL plan
					const get1 = yield* get(cat, 'orders', UUID_1, {});
					const get2 = yield* get(cat, 'orders', UUID_2, {});
					const [row1] = yield* engine.run([get1], adminReader, bindings);
					expect(engine.cacheStats().misses).toBe(1);
					expect(engine.cacheStats().hits).toBe(0);
					const sqlGet1 = executed.at(-1)?.text;

					const [row2] = yield* engine.run([get2], adminReader, bindings);
					expect(engine.cacheStats().misses).toBe(1);
					expect(engine.cacheStats().hits).toBe(1);
					const sqlGet2 = executed.at(-1)?.text;
					expect(sqlGet2).toBe(sqlGet1);
					expect(Predicate.isObject(row1) && row1['title']).toBe('alpha');
					expect(Predicate.isObject(row2) && row2['title']).toBe('beta');

					// 2. Parameterized `where` + `limit` + email lowercasing reuse compiled SQL
					const filter1 = yield* read(cat, 'orders', {
						where: { customer: { eq: CUST_1 } },
						limit: 1,
						order: [{ field: 'title', dir: 'asc' }]
					});
					const filter2 = yield* read(cat, 'orders', {
						where: { customer: { eq: CUST_2 } },
						limit: 5,
						order: [{ field: 'title', dir: 'asc' }]
					});

					const beforeFilterMisses = engine.cacheStats().misses;
					const beforeFilterHits = engine.cacheStats().hits;
					const [page1Raw] = yield* engine.run([filter1], adminReader, bindings);
					const page1 = asPage(page1Raw);
					const sqlFilter1 = executed.at(-1)?.text;
					expect(page1.rows.map((r) => r['title'])).toEqual(['alpha']);
					expect(page1.next).not.toBeNull();
					expect(engine.cacheStats().misses).toBe(beforeFilterMisses + 1);

					const [page2Raw] = yield* engine.run([filter2], adminReader, bindings);
					const page2 = asPage(page2Raw);
					const sqlFilter2 = executed.at(-1)?.text;
					expect(sqlFilter2).toBe(sqlFilter1);
					expect(page2.rows.map((r) => r['title'])).toEqual(['beta', 'delta']);
					expect(engine.cacheStats().misses).toBe(beforeFilterMisses + 1);
					expect(engine.cacheStats().hits).toBe(beforeFilterHits + 1);

					// Cursor produced from cached plan for filter1 works cleanly on page 2
					const filter1Next = yield* read(cat, 'orders', {
						where: { customer: { eq: CUST_1 } },
						limit: 1,
						after: page1.next ?? undefined,
						order: [{ field: 'title', dir: 'asc' }]
					});
					const [page1NextRaw] = yield* engine.run([filter1Next], adminReader, bindings);
					expect(asPage(page1NextRaw).rows.map((r) => r['title'])).toEqual(['gamma']);

					// Email filter lowercasing preserved on cache hit
					const email1 = yield* read(cat, 'orders', {
						where: { email: { eq: 'ALICE@EXAMPLE.COM' } },
						limit: 5
					});
					const email2 = yield* read(cat, 'orders', {
						where: { email: { eq: 'BOB@EXAMPLE.COM' } },
						limit: 5
					});
					const hitsBeforeEmail = engine.cacheStats().hits;
					const [eRes1] = yield* engine.run([email1], adminReader, bindings);
					const [eRes2] = yield* engine.run([email2], adminReader, bindings);
					expect(asPage(eRes1).rows.map((r) => r['title'])).toEqual(['alpha']);
					expect(asPage(eRes2).rows.map((r) => r['title'])).toEqual(['beta']);
					expect(engine.cacheStats().hits).toBe(hitsBeforeEmail + 1);

					// 3. `compile_gets` batching caches SQL text across different ID sets
					const get3 = yield* get(cat, 'orders', UUID_3, {});
					const get4 = yield* get(cat, 'orders', UUID_4, {});
					const hitsBeforeGets = engine.cacheStats().hits;
					const [g1, g2] = yield* engine.run([get1, get2], adminReader, bindings);
					const sqlBatch1 = executed.at(-1)?.text;
					const [g3, g4] = yield* engine.run([get3, get4], adminReader, bindings);
					const sqlBatch2 = executed.at(-1)?.text;
					expect(sqlBatch2).toBe(sqlBatch1);
					expect(engine.cacheStats().hits).toBe(hitsBeforeGets + 1);
					expect(Predicate.isObject(g1) && g1['title']).toBe('alpha');
					expect(Predicate.isObject(g2) && g2['title']).toBe('beta');
					expect(Predicate.isObject(g3) && g3['title']).toBe('gamma');
					expect(Predicate.isObject(g4) && g4['title']).toBe('delta');

					// 4. Cross-user cache hit across two users sharing team policy scope + Authority spread
					const teamUser1 = yield* compile_authority(
						manifest,
						{ actor: member(USER_1, [TEAM_A]), policies: ['team_reader'], admin: false },
						'u1-teamA'
					);
					const teamUser2 = yield* compile_authority(
						manifest,
						{ actor: member(USER_2, [TEAM_A]), policies: ['team_reader'], admin: false },
						'u2-teamA'
					);
					const teamUser3 = yield* compile_authority(
						manifest,
						{ actor: member(USER_3, [TEAM_B]), policies: ['team_reader'], admin: false },
						'u3-teamB'
					);

					const listAll = yield* read(cat, 'orders', {
						limit: 10,
						order: [{ field: 'title', dir: 'asc' }]
					});
					const missesBeforeTeam = engine.cacheStats().misses;
					const hitsBeforeTeam = engine.cacheStats().hits;

					const [t1Res] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: teamUser1 },
						bindings
					);
					expect(asPage(t1Res).rows.map((r) => r['title'])).toEqual(['alpha', 'beta', 'gamma']);
					expect(engine.cacheStats().misses).toBe(missesBeforeTeam + 1);

					// Different user in same team + spread copy hits cache!
					const [t2Res] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: { ...teamUser2, membershipDay: '2026-09-25' } },
						bindings
					);
					expect(asPage(t2Res).rows.map((r) => r['title'])).toEqual(['alpha', 'beta', 'gamma']);
					expect(engine.cacheStats().misses).toBe(missesBeforeTeam + 1);
					expect(engine.cacheStats().hits).toBe(hitsBeforeTeam + 1);

					// User in DIFFERENT team STILL hits the parameterized SQL template and sees ONLY Team B's row!
					const [t3Res] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: teamUser3 },
						bindings
					);
					expect(asPage(t3Res).rows.map((r) => r['title'])).toEqual(['delta']);
					expect(engine.cacheStats().misses).toBe(missesBeforeTeam + 1);
					expect(engine.cacheStats().hits).toBe(hitsBeforeTeam + 2);

					// 5. Actor-scoped policy (`owner == actor.id`): shares SQL template, ZERO cross-user data leak
					const owner1 = yield* compile_authority(
						manifest,
						{ actor: member(USER_1, [TEAM_A]), policies: ['owner_reader'], admin: false },
						'owner-1'
					);
					const owner2 = yield* compile_authority(
						manifest,
						{ actor: member(USER_2, [TEAM_A]), policies: ['owner_reader'], admin: false },
						'owner-2'
					);
					const missesBeforeOwner = engine.cacheStats().misses;
					const hitsBeforeOwner = engine.cacheStats().hits;
					const [o1Res] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: owner1 },
						bindings
					);
					const [o2Res] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: owner2 },
						bindings
					);
					expect(asPage(o1Res).rows.map((r) => r['title'])).toEqual(['alpha']);
					expect(asPage(o2Res).rows.map((r) => r['title'])).toEqual(['beta', 'gamma']);
					expect(engine.cacheStats().misses).toBe(missesBeforeOwner + 1);
					expect(engine.cacheStats().hits).toBe(hitsBeforeOwner + 1);

					// 6. `withHeld` changes scopeSignature so held record is visible only to the approver
					const owner1WithHeld = yield* withHeld(manifest, owner1, [
						{ collection: 'orders', id: UUID_4 }
					]);
					const [o1HeldRes] = yield* engine.run(
						[listAll],
						{ as: 'caller', authority: owner1WithHeld },
						bindings
					);
					expect(asPage(o1HeldRes).rows.map((r) => r['title'])).toEqual(['alpha', 'delta']);

					// 7. Caller with no policy grant on `orders` does NOT hit cache and is refused `forbidden`
					const noGrant = yield* compile_authority(
						manifest,
						{ actor: member(USER_3, []), policies: ['no_orders'], admin: false },
						'no-grant'
					);
					const denied = yield* Effect.result(
						engine.run([listAll], { as: 'caller', authority: noGrant }, bindings)
					);
					expect(denied._tag).toBe('Failure');
					if (denied._tag === 'Failure') {
						expect(denied.failure).toMatchObject({ code: 'forbidden' });
					}
				})
			)
	);

	it.live(
		'isolates SQL cache keys when linked search/aggregate target grants differ and settles held approvals before compileGets',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const linkedManifest: EngineManifest = {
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
							vendors: {
								description: 'Vendors',
								record_label: 'record.name',
								fields: {
									name: { kind: 'text' }
								},
								search: { text: ['name'] }
							},
							invoices: {
								description: 'Invoices',
								record_label: 'record.title',
								fields: {
									title: { kind: 'text' },
									amount: { kind: 'int' }
								},
								search: { text: ['title', 'account', 'party'] }
							}
						},
						relationships: {
							'invoices.account': { to: 'accounts' },
							'invoices.party': { to: ['accounts', 'vendors'], optional: true }
						},
						exposures: {
							accounts: {
								queries: { default: { accounts: { fields: ['name', 'region'] } } },
								create: { columns: { accounts: ['name', 'region'] } },
								update: { columns: { accounts: ['name', 'region'] } },
								delete: {}
							},
							vendors: {
								queries: { default: { vendors: { fields: ['name'] } } },
								create: { columns: { vendors: ['name'] } },
								update: { columns: { vendors: ['name'] } },
								delete: {}
							},
							invoices: {
								queries: {
									default: {
										invoices: { fields: ['title', 'amount', 'account', 'party'] },
										'invoices.account': { fields: ['name', 'region'] },
										'invoices.party': { fields: 'all' }
									}
								},
								create: { columns: { invoices: ['title', 'amount', 'account', 'party'] } },
								update: { columns: { invoices: ['title', 'amount', 'account', 'party'] } },
								delete: {}
							}
						},
						policies: {
							all_accounts: {
								audience: 'member',
								description: 'Reads all invoices and all accounts',
								grants: {
									invoices: { queries: { default: {} } },
									accounts: { queries: { default: {} } },
									vendors: { queries: { default: {} } }
								}
							},
							eu_accounts: {
								audience: 'member',
								description: 'Identical invoices grant, restricted accounts grant',
								grants: {
									invoices: { queries: { default: {} } },
									accounts: {
										queries: { default: { scopes: { accounts: { region: { eq: 'EU' } } } } }
									},
									vendors: { queries: { default: {} } }
								}
							}
						},
						integrations: {},
						automations: {},
						apps: {},
						custom_fields: {},
						agent: { skills: {} }
					};

					const pg: PGlite = yield* TestDb.open(linkedManifest);
					const db: TenantDbShape = TenantDb.typed(PgliteDb.make(pg));

					yield* Effect.tryPromise({
						try: async () => {
							await pg.query(
								`INSERT INTO "accounts" ("id", "name", "region") VALUES ($1, $2, $3)`,
								[CUST_1, 'Acme US', 'US']
							);
							await pg.query(
								`INSERT INTO "accounts" ("id", "name", "region") VALUES ($1, $2, $3)`,
								[CUST_2, 'Acme EU', 'EU']
							);
							await pg.query(
								`INSERT INTO "invoices" ("id", "title", "amount", "account", "party__accounts") VALUES ($1, $2, $3, $4, $4)`,
								[UUID_1, 'Inv US', 100, CUST_1]
							);
							await pg.query(
								`INSERT INTO "invoices" ("id", "title", "amount", "account", "party__accounts") VALUES ($1, $2, $3, $4, $4)`,
								[UUID_2, 'Inv EU', 200, CUST_2]
							);
						},
						catch: db_error
					});

					const cat = catalog_of(linkedManifest);
					const allAuth = yield* compile_authority(
						linkedManifest,
						{ actor: member(USER_1, []), policies: ['all_accounts'], admin: false },
						'all-accounts'
					);
					const euAuth = yield* compile_authority(
						linkedManifest,
						{ actor: member(USER_2, []), policies: ['eu_accounts'], admin: false },
						'eu-accounts'
					);

					const heldSet = new Set<string>();
					const engine = read_engine({
						db,
						manifest: linkedManifest,
						held: heldSet,
						ready: Effect.sync(() => {
							heldSet.add('invoices');
						})
					});

					// 1. Linked `search` through `invoices.account` / `invoices.party` includes linked targets and NEVER collides in SQL cache
					const searchIr = yield* read(cat, 'invoices', { search: 'Acme', limit: 10 });
					expect(readTargets(cat, searchIr, allAuth).has('accounts')).toBe(true);
					expect(readTargets(cat, searchIr, allAuth).has('vendors')).toBe(true);
					const [allSearchRaw] = yield* engine.run(
						[searchIr],
						{ as: 'caller', authority: allAuth },
						bindings
					);
					const [euSearchRaw] = yield* engine.run(
						[searchIr],
						{ as: 'caller', authority: euAuth },
						bindings
					);
					expect(
						asPage(allSearchRaw)
							.rows.map((r) => r['title'])
							.sort()
					).toEqual(['Inv EU', 'Inv US']);
					expect(
						asPage(euSearchRaw)
							.rows.map((r) => r['title'])
							.sort()
					).toEqual(['Inv EU', 'Inv US']);
					expect(engine.cacheStats().hits).toBe(0);

					// 2. `aggregate` by `account.region` includes `'accounts'` in readTargets and NEVER collides across different `accounts` grants
					const aggIr = yield* aggregate(cat, 'invoices', {
						by: ['account.region'],
						count: true,
						all: true
					});
					expect(readTargets(cat, aggIr, allAuth).has('accounts')).toBe(true);
					yield* engine.run([aggIr], { as: 'caller', authority: allAuth }, bindings);
					yield* engine.run([aggIr], { as: 'caller', authority: euAuth }, bindings);
					expect(engine.cacheStats().hits).toBe(0);

					// 3. Batch of 2+ `get`s settles `config.ready` / `config.held` BEFORE `compileGets`, so `$approval` is included
					const approvalId = '00000000-0000-4000-8900-000000000001';
					yield* Effect.tryPromise({
						try: () =>
							pg.query(
								`WITH held AS (
								INSERT INTO "fus_approvals" ("id", "state", "step", "collection", "record", "action", "requestor", "requestor_user", "route", "records", "log", "at")
								VALUES ($1::uuid, 'Pending', 0, 'invoices', $2, 'update', $3, NULL, $4::jsonb, $5::jsonb, '[]'::jsonb, $6::timestamptz)
								RETURNING *
							)
							INSERT INTO approval_request (id,model,record,action,requester,status,step,steps,step_names,
								approver_teams,approver_users,superseder_teams,created_at,revision)
							SELECT id,collection,record,action,requestor,state,step,1,'["Review"]',
								'[]',route->'steps'->0->'users','[]',at,7 FROM held`,
								[
									approvalId,
									UUID_1,
									`member:${USER_1}`,
									JSON.stringify({
										steps: [{ name: 'Review', teams: [], users: [USER_1], required: 1 }],
										superseded_by: []
									}),
									JSON.stringify([{ collection: 'invoices', id: UUID_1, op: 'update', before: 1 }]),
									bindings.now
								]
							),
						catch: db_error
					});
					const freshHeld = new Set<string>();
					const batchEngine = read_engine({
						db,
						manifest: linkedManifest,
						held: freshHeld,
						ready: Effect.sync(() => {
							freshHeld.add('invoices');
						})
					});
					const g1 = yield* get(cat, 'invoices', UUID_1, {});
					const g2 = yield* get(cat, 'invoices', UUID_2, {});
					const [res1, res2] = yield* batchEngine.run(
						[g1, g2],
						{ as: 'caller', authority: allAuth },
						bindings
					);
					expect(Predicate.isObject(res1) && Predicate.isObject(res1['$approval'])).toBe(true);
					if (Predicate.isObject(res1) && Predicate.isObject(res1['$approval'])) {
						expect(res1['$approval']).toMatchObject({ request_id: approvalId, revision: 7 });
					}
					expect(Predicate.isObject(res2) && res2['$approval']).toBeUndefined();
				})
			)
	);
});
