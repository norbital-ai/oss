// A write costs what its own rows cost, never what its tables hold: each act sends the same statements in the same round
// trips, and scans and fetches the same rows, over 1,000 stored rows (and as many of their history rows, closed approvals, used keys,
// receipts, runs, regions, sites, visits and timers, and one record's revisions) as over 2,000. Approval requests,
// history, the audit trail, the outbox, notices and timers ride in the act's own statements: a bulk create of 50 costs what
// a create of one does. So does what a write sets off: a run start, a timer firing, a parent's zone moving its children's.
import { randomUUID } from 'node:crypto';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { PgliteDb } from '@norbital-ai/host-api/node';
import type { AuditPort } from '@norbital-ai/host-api';
import { audit_from_abi } from '../src/engine/audit.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { dispatchTimers, reconcileTimers } from '../src/engine/runs/timers.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace, memory_audit } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const clerkId = '0199d000-0000-7000-8000-000000000001',
	rostererId = '0199d000-0000-7000-8000-000000000002',
	leadId = '0199d000-0000-7000-8000-000000000003',
	box = '0199d000-0000-7000-8000-0000000000b0',
	// the record edited the stored count of times, every revision but its last under the schema before this one
	revised = '0199d000-0000-7000-8000-0000000000c0',
	// the region a round's site moves to
	away = '0199d000-0000-7000-8000-0000000000d0',
	// each round's region, and its one site
	region = (n: number) => `0199d000-0000-7000-8000-0000000000e${n}`;
const NOW = '2026-12-21T08:00:00.000Z';

const manifest: EngineManifest = {
	...base,
	models: {
		boxes: {
			description: 'A box of items',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, size: { kind: 'count', of: 'items' } }
		},
		items: {
			description: 'An item',
			record_label: 'record.code',
			unique: [{ fields: ['code'] }],
			fields: {
				code: { kind: 'text' },
				amount: { kind: 'decimal', scale: 2 },
				status: { kind: 'state', initial: 'open', states: { open: { to: ['done'] }, done: {} } }
			}
		},
		regions: {
			description: 'A region',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, tz: { kind: 'text', format: 'zone', optional: true } }
		},
		sites: {
			description: 'A site',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		visits: {
			description: 'A yearly visit',
			record_label: 'record.code',
			fields: { code: { kind: 'text' }, due: { kind: 'date' } }
		}
	},
	relationships: {
		'items.box': { to: 'boxes', inverse: 'items' },
		'sites.region': { to: 'regions' },
		'visits.site': { to: 'sites' }
	},
	exposures: {
		boxes: { queries: { default: { boxes: { fields: 'all' } } } },
		items: {
			queries: { default: { items: { fields: 'all' } } },
			create: { columns: { items: ['code', 'amount', 'box'] }, transform: true },
			update: { columns: { items: ['amount', 'status'] } },
			delete: {}
		},
		regions: {
			queries: { default: { regions: { fields: 'all' } } },
			update: { columns: { regions: ['tz'] } }
		},
		sites: {
			queries: { default: { sites: { fields: 'all' } } },
			update: { columns: { sites: ['region'] } }
		},
		visits: { queries: { default: { visits: { fields: 'all' } } } }
	},
	policies: {
		clerk: {
			audience: 'member',
			description: 'Keeps items, regions and sites',
			grants: {
				boxes: { queries: { default: {} } },
				items: { queries: { default: {} }, create: {}, update: { moves: 'all' }, delete: {} },
				regions: { queries: { default: {} }, update: {} },
				sites: { queries: { default: {} }, update: {} },
				visits: { queries: { default: {} } }
			}
		},
		rostering: {
			audience: 'member',
			description: 'Adds items, each held for a lead',
			grants: {
				boxes: { queries: { default: {} } },
				items: { queries: { default: {} }, create: { verdict: true } }
			}
		},
		lead: {
			audience: 'member',
			description: 'Approves items',
			grants: {
				boxes: { queries: { default: {} } },
				items: { queries: { default: {} } },
				approval_request: { queries: { default: {} } }
			}
		}
	},
	automations: {
		tally: {
			description: 'Tallies',
			input: { n: { kind: 'int' } },
			policies: ['clerk'],
			starters: ['clerk']
		},
		remind: {
			description: 'Reminds of each visit yearly, at eight in its region',
			policies: ['clerk'],
			on: [{ model: 'visits', at: 'due', every: '1y', time: '08:00', zone: 'site.region.tz' }]
		}
	}
};
// the create callback reads the act's own rows `as_of: 'write'` and their box as stored: both by key
const source = `export default {
	model: { items: { bodies: { create: function* (changes, ctx) {
		const codes = changes.map(({ set }) => set.code);
		yield* ctx.query.items({ name: 'default', as_of: 'write', where: { code: { in: codes } }, });
		yield* ctx.query.boxes({ name: 'default', where: { id: { eq: ${JSON.stringify(box)} } } });
		return changes.map(({ set }) => set);
	} } } },
	policy: { rostering: { grants: { items: {
		create: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Lead review', teams: ['leads'] }] }); } }
	} } } },
	automation: { tally: { body: function* () {} }, remind: { body: function* () {} } }
};`;

const member = (id: string, team: string): Extract<EngineActor, { kind: 'member' }> => ({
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

/** What one act cost: its database round trips and statements, the rows it scanned and fetched, and its audit calls. */
type Cost = {
	readonly trips: number;
	readonly statements: number;
	readonly scanned: number;
	readonly fetched: number;
	readonly audit: number;
};

/** One workspace over `rows` stored items: each act measured once, after a round that warms the same paths. */
const measure = (rows: number) =>
	Effect.scoped(
		Effect.gen(function* () {
			const pg = yield* TestDb.open(manifest);
			// every statement planned for its own values, as an unnamed statement over the wire is
			yield* Effect.promise(() => pg.exec('SET plan_cache_mode = force_custom_plan'));
			const raw = TenantDb.typed(PgliteDb.make(pg));
			const spent = { trips: 0, statements: 0, audit: 0 };
			const db = TenantDb.typed({
				...raw,
				read: (statements) =>
					Effect.suspend(() => {
						spent.trips++;
						spent.statements += statements.length;
						return raw.read(statements);
					}),
				write: (statement, lock) =>
					Effect.suspend(() => {
						spent.trips++;
						spent.statements++;
						return raw.write(statement, lock);
					}),
				transaction: (batch) =>
					Effect.suspend(() => {
						spent.trips++;
						spent.statements += batch.statements.length;
						return raw.transaction(batch);
					})
			});
			const store = memory_audit();
			const port: AuditPort = {
				...store.port,
				append: (events, signal) => {
					spent.audit++;
					return store.port.append(events, signal);
				},
				detail: (id, signal) => {
					spent.audit++;
					return store.port.detail(id, signal);
				}
			};
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					guest: yield* program(source),
					transforms: ['items.create'],
					db: Layer.succeed(TenantDb, db),
					now: NOW,
					ports: audit_from_abi(port).pipe(Layer.provide(BunCrypto.layer))
				})
			);
			const t = Context.get(context, TestWorkspace),
				writes = Context.get(context, Callables),
				approvals = Context.get(context, Approvals);
			yield* raw.write({
				text: teams_sql({
					clerks: { policies: ['clerk'] },
					rosterers: { policies: ['rostering'] },
					leads: { policies: ['lead'] }
				}),
				params: []
			});
			yield* raw.write({
				text: `INSERT INTO sys_user (id, name, kind, team) VALUES ($1, 'Clerk', 'staff', 'clerks'), ($2, 'Rosterer', 'staff', 'rosterers'), ($3, 'Lead', 'staff', 'leads')`,
				params: [clerkId, rostererId, leadId]
			});
			// the stored rows as stored, in one transaction that fires no row trigger (raw SQL's own history among them). The
			// fixture is set up through PGlite itself: the host adapter's 20 s call wall guards a workspace's calls, not a
			// fixture's thousands of rows on a loaded test machine
			yield* Effect.promise(() =>
				pg.transaction(async (tx) => {
					for (const { text, params } of [
						{ text: 'SET LOCAL session_replication_role = replica', params: [] },
						{ text: `INSERT INTO boxes (id, name, size) VALUES ($1, 'Box', 0)`, params: [box] },
						// the stored items, two of them named for each round to update and delete
						{
							text: `INSERT INTO items (id, code, amount, status, box)
							SELECT gen_random_uuid(), 'stored-' || n, n, 'open', $1::uuid FROM generate_series(1, $2::int) n
							UNION ALL SELECT gen_random_uuid(), 'seed-' || r || '-' || s, 1, 'open', $1::uuid FROM generate_series(0, 1) r, unnest(ARRAY['a', 'b']) s`,
							params: [box, rows - 4]
						},
						// what a workspace keeps beside them grows as they do: each one's history, closed approvals, used keys and receipts
						{
							text: `INSERT INTO fus_history (collection, record, revision, op, cause, changes, meta)
							SELECT 'items', i.id, 1, 'create', 'seed', to_jsonb(i), jsonb_build_object('schema', c.schema::text)
							FROM items i, fus_history_current c WHERE c.model = 'items' AND c.active`,
							params: []
						},
						// one record edited as many times, every revision but its last under the schema before this one
						{
							text: `WITH prior AS (INSERT INTO fus_history_schema (lineage, model, definition, fields)
								SELECT s.lineage, s.model, s.definition || '{"prior": true}', s.fields FROM fus_history_schema s
								JOIN fus_history_current c ON c.schema = s.id WHERE c.model = 'items' RETURNING id),
							record AS (INSERT INTO items (id, code, amount, status, box, revision) VALUES ($1, 'revised', 0, 'open', $2, $3))
							INSERT INTO fus_history (collection, record, revision, op, cause, changes, meta)
							SELECT 'items', $1, n, CASE WHEN n = 1 THEN 'create' ELSE 'update' END, 'seed', jsonb_build_object('amount', n),
								jsonb_build_object('schema', CASE WHEN n < $3 THEN (SELECT id FROM prior) ELSE c.schema END::text)
							FROM fus_history_current c, generate_series(1, $3::int) n WHERE c.model = 'items' AND c.active`,
							params: [revised, box, rows]
						},
						{
							text: `INSERT INTO fus_approvals (id, state, step, collection, record, action, requestor, route, records, at, closed_at)
							SELECT gen_random_uuid(), 'Approved', 0, 'items', i.id::text, 'create', $1, '{}', jsonb_build_array(jsonb_build_object('collection', 'items', 'id', i.id::text)), now(), now()
							FROM items i`,
							params: [rostererId]
						},
						{
							text: `INSERT INTO approval_request (id, model, record, action, requester, status, step, steps, step_names, approver_teams, approver_users, superseder_teams, closed_at, created_at)
							SELECT a.id, 'items', a.record, 'create', $1, 'Approved', 0, 1, '["Lead review"]', '["leads"]', '[]', '[]', now(), now() FROM fus_approvals a WHERE a.state = 'Approved'`,
							params: [rostererId]
						},
						{
							text: `INSERT INTO fus_idem (key, digest, issued_at) SELECT 'used-' || n, 'digest', now() - interval '2 days' FROM generate_series(1, $1::int) n`,
							params: [rows]
						},
						{
							text: `INSERT INTO fus_audit_receipt (operation, at, expires_at, acknowledged_at)
							SELECT 'acknowledged-' || n, now() - interval '2 days', now() + interval '28 days', now() - interval '2 days' FROM generate_series(1, $1::int) n`,
							params: [rows]
						},
						// the clerk's finished runs of the automation they start
						{
							text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, attempts, actor)
							SELECT gen_random_uuid()::text, 'tally', jsonb_build_object('n', n), now() - interval '2 days', 'start', 0, 'succeeded', 1, $1
							FROM generate_series(1, $2::int) n`,
							params: [`member:${clerkId}`, rows]
						},
						// the stored regions, each with a site of a visit and its yearly timer (below); each round's region holds one site
						// of two visits, the first due at that round's firing
						{
							text: `WITH stored AS (SELECT n, gen_random_uuid() AS id FROM generate_series(1, $4::int) n),
							region AS (INSERT INTO regions (id, name, tz) SELECT id, 'Stored ' || n, 'Asia/Singapore' FROM stored
								UNION ALL VALUES ($1::uuid, 'Held', 'Asia/Singapore'), ($2, 'Round 0', 'UTC'), ($3, 'Round 1', 'UTC')),
							site AS (INSERT INTO sites (id, name, region) SELECT id, 'Stored ' || n, id FROM stored
								UNION ALL VALUES ($2, 'Round 0', $2), ($3, 'Round 1', $3))
							INSERT INTO visits (id, code, due, site)
							SELECT gen_random_uuid(), 'stored-' || n, date '2027-01-01' + n % 300, id FROM stored
							UNION ALL SELECT gen_random_uuid(), 'round-' || r || '-' || n, date '2026-12-21' + r + n * 30, s
							FROM (VALUES (0, $2::uuid), (1, $3::uuid)) round(r, s), generate_series(0, 1) n`,
							params: [away, region(0), region(1), rows]
						}
					])
						await tx.query(text, [...params]);
				})
			);
			yield* reconcileTimers(manifest, raw, NOW);
			// every database as compact as a fresh one: one the kit's pool restored after another test still holds that test's
			// dead rows and pages, and the planner and the index walks would see them
			yield* Effect.promise(() => pg.exec('VACUUM (FULL, ANALYZE)'));
			const authority = (id: string, team: string, policy: string) =>
				compile_authority(
					manifest,
					{ actor: member(id, team), policies: [policy], admin: false },
					id
				);
			const clerk = yield* authority(clerkId, 'clerks', 'clerk'),
				rosterer = yield* authority(rostererId, 'rosterers', 'rostering'),
				lead = yield* authority(leadId, 'leads', 'lead');
			const bindings = () => {
				const now = t.clock.now();
				return { now, today: now.slice(0, 10), tz: 'UTC' };
			};
			const act = (
				who: typeof clerk,
				model: string,
				verb: 'create' | 'update' | 'delete',
				input: Json
			) =>
				Effect.suspend(() => {
					const key = randomUUID();
					return writes
						.acts(
							one_act({
								model,
								verb,
								input,
								key,
								invocationId: key,
								issuedAt: t.clock.now(),
								authority: who,
								bindings: bindings()
							})
						)
						.pipe(Effect.map((answer) => answer.outcome));
				});
			/**
			 * The rows read so far by scans of whole tables and fetched through indexes: a lookup by key fetches what it finds
			 * whatever its table holds, a scan reads the table, and a walk of an index range (a record's history) every row in
			 * it. (Buffers also count an index's height and the planner's own probes, which grow with its logarithm: no count of
			 * them is equal across sizes.)
			 */
			const read = Effect.promise(async () => {
				await pg.query('SELECT pg_stat_force_next_flush()');
				const { rows } = await pg.query<{ scanned: number; fetched: number }>(
					'SELECT sum(seq_tup_read)::int AS scanned, sum(idx_tup_fetch)::int AS fetched FROM pg_stat_user_tables'
				);
				return { scanned: rows[0]?.scanned ?? 0, fetched: rows[0]?.fetched ?? 0 };
			});
			/** `work`'s cost, its answer checked by `settled`. */
			const cost = <A, E>(work: Effect.Effect<A, E>, settled: (answer: A) => void) =>
				Effect.gen(function* () {
					const before = { ...spent },
						from = yield* read;
					const answer = yield* work;
					const to = yield* read;
					settled(answer);
					return {
						trips: spent.trips - before.trips,
						statements: spent.statements - before.statements,
						scanned: to.scanned - from.scanned,
						fetched: to.fetched - from.fetched,
						audit: spent.audit - before.audit
					} satisfies Cost;
				});
			const committed = (outcome: { readonly kind: string }) => {
				if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
			};
			/** Every act once, on rows of its own round. */
			const round = (n: number) =>
				Effect.gen(function* () {
					const code = (name: string) => `${name}-${n}`;
					const [seeded] = yield* raw.read([
						{
							text: `SELECT id::text AS id FROM items WHERE code IN ($1, $2) ORDER BY code`,
							params: [`seed-${n}-a`, `seed-${n}-b`]
						}
					]);
					const [updated = '', deleted = ''] = (seeded?.rows ?? []).map((row) => String(row['id']));
					const create = yield* cost(
						act(clerk, 'items', 'create', [{ code: code('one'), amount: '1.50', box }]),
						committed
					);
					const update = yield* cost(
						act(clerk, 'items', 'update', [
							{ target: updated, set: { amount: '2.25', status: 'done' } }
						]),
						committed
					);
					const remove = yield* cost(
						act(clerk, 'items', 'delete', [{ target: deleted }]),
						committed
					);
					let request = '';
					const held = yield* cost(
						act(rosterer, 'items', 'create', [{ code: code('held'), amount: '3.00', box }]),
						(outcome) => {
							if (outcome.kind !== 'pending_approval') throw new Error(JSON.stringify(outcome));
							request = outcome.request_id;
						}
					);
					const approve = yield* cost(
						Effect.suspend(() =>
							approvals.decide({
								request_id: request,
								decision: 'approve',
								authority: lead,
								now: t.clock.now()
							})
						),
						(decided) => expect(decided).toMatchObject({ kind: 'decided', status: 'Approved' })
					);
					const bulk = yield* cost(
						act(
							clerk,
							'items',
							'create',
							Array.from({ length: 50 }, (_, i) => ({
								code: code(`bulk-${i}`),
								amount: `${i}.00`,
								box
							}))
						),
						committed
					);
					// an update of the record with a revision for each stored row
					const revise = yield* cost(
						act(clerk, 'items', 'update', [{ target: revised, set: { amount: `${n}.50` } }]),
						committed
					);
					// a start under a key of its own, which the run table holds none of
					const start = yield* cost(
						Effect.suspend(() =>
							writes.start({
								automation: 'tally',
								runs: [{ id: randomUUID(), input: { n } }],
								authority: clerk,
								bindings: bindings()
							})
						),
						committed
					);
					// the round's first visit falls due: its timer fires once, queues its run and moves to next year
					const fire = yield* cost(
						Effect.suspend(() =>
							dispatchTimers(manifest, db, () => 0, Date.parse(NOW) + n * 86_400_000 + 1_000)
						),
						(fired) => expect(fired).toEqual({ dispatched: 1, full: false })
					);
					// the round's region moves to another zone, then its site to another region: each re-arms two visits
					const zone = yield* cost(
						act(clerk, 'regions', 'update', [{ target: region(n), set: { tz: 'Asia/Tokyo' } }]),
						committed
					);
					const move = yield* cost(
						act(clerk, 'sites', 'update', [{ target: region(n), set: { region: away } }]),
						committed
					);
					return {
						create,
						update,
						delete: remove,
						held,
						approve,
						bulk,
						revise,
						start,
						fire,
						zone,
						move
					};
				});
			yield* round(0);
			return yield* round(1);
		})
	);

it.live(
	'each act sends the same statements in the same round trips and reads the same rows, over 1,000 rows as over 2,000',
	() =>
		Effect.gen(function* () {
			const small = yield* measure(1_000),
				large = yield* measure(2_000);
			expect(large).toEqual(small);
			// what each act sends, whatever its tables hold and however many rows it writes; the audit trail takes two calls,
			// the intent before the write and its outcome after; the scans read only the history's 17-row model catalogue and
			// this workspace's one box and three members; an update reads its record's latest revision, whatever it has; a
			// start by hand reads the count of its limit
			expect(small).toEqual({
				create: { trips: 5, statements: 8, scanned: 22, fetched: 27, audit: 2 },
				update: { trips: 3, statements: 4, scanned: 18, fetched: 18, audit: 2 },
				delete: { trips: 3, statements: 4, scanned: 18, fetched: 19, audit: 2 },
				held: { trips: 5, statements: 8, scanned: 28, fetched: 27, audit: 2 },
				approve: { trips: 8, statements: 8, scanned: 32, fetched: 42, audit: 2 },
				bulk: { trips: 5, statements: 8, scanned: 22, fetched: 76, audit: 2 },
				revise: { trips: 3, statements: 4, scanned: 18, fetched: 18, audit: 2 },
				start: { trips: 4, statements: 6, scanned: 6, fetched: 3, audit: 2 },
				fire: { trips: 2, statements: 2, scanned: 6, fetched: 19, audit: 0 },
				zone: { trips: 3, statements: 4, scanned: 20, fetched: 24, audit: 2 },
				move: { trips: 3, statements: 4, scanned: 20, fetched: 31, audit: 2 }
			});
		}),
	120_000
);
