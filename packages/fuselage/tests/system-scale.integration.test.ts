// The engine's own bookkeeping costs what its work costs, never what its system tables hold: a boot's checks (the
// backfills a connection needs, the runs and conversations in flight), a run claim, a sync delivery (one that resumes a
// batch among them), a raw SQL update's history and an erasure each send the same statements and read the same rows,
// and the same index pages but for the odd one, over 1,000 finished runs, past backfills, conversations, acknowledged and
// uncertain deliveries, their sends and replicas, closed approvals, used keys, audit receipts, history rows and one
// record's revisions as over 2,000. An erasure finds its requests' notices by their keys, and those linking to a record it
// removes among every notice, which retention bounds: the fixture keeps 100, few enough that each lookup reads them all.
// `write-scale` measures the acts.
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Callables, RunHandlers, Runs } from '../src/engine/services.ts';
import type { Json } from '../src/decl/values.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { acts_on, one_act } from './support/act-one.ts';

const NOW = '2026-12-21T08:00:00.000Z';
const SYNC = 'contacts.sync.crm';
/** The company every contact works at: a raw update checks it still stands. */
const company = '0199e000-0000-7000-8000-0000000000a0';
/** The contact edited the stored count of times, every revision but its last under the schema before this one. */
const revised = '0199e000-0000-7000-8000-0000000000c0';
/**
 * Each round's contacts: one delivered; one whose delivery resumes a batch that another, still waiting, shared; one erased
 * as audited, and one removed and one anonymised without an audit store.
 */
const ROLES = {
	delivered: '0d',
	rebatched: '1b',
	waiting: '1c',
	erased: '0e',
	removed: '0f',
	anonymised: '1a'
} as const;
const contactId = (round: number, code: string) =>
	`0199e000-0000-7000-8000-00000000${round}${code}0`;
const contact = (round: number, role: keyof typeof ROLES) => contactId(round, ROLES[role]);

const manifest: EngineManifest = {
	...base,
	models: {
		companies: {
			description: 'A company',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		contacts: {
			description: 'A contact',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		}
	},
	relationships: { 'contacts.company': { to: 'companies', optional: true } },
	exposures: {
		companies: { queries: { default: { companies: { fields: 'all' } } } },
		contacts: {
			queries: { default: { contacts: { fields: 'all' } } },
			create: { columns: { contacts: ['name', 'company'] } },
			update: { columns: { contacts: ['name'] } },
			delete: {},
			// a contact is a person: the model opts into erasure
			erase: { fields: ['name'] },
			syncs: { crm: { with: 'crm', write: true } }
		}
	},
	integrations: {
		crm: {
			description: 'CRM',
			driver: 'http',
			http: { base_url: 'https://crm.test', idempotent_writes: true }
		}
	},
	policies: {
		clerk: {
			audience: 'member',
			description: 'Reads contacts',
			grants: { contacts: { queries: { default: {} } } }
		}
	},
	automations: {
		tally: { description: 'Tallies', input: { n: { kind: 'int' } }, policies: ['clerk'] }
	}
};
const source = `export default {
	model: { contacts: { bodies: { syncs: { crm: { write: function* (changes, ctx) {
		const acks = [];
		for (const { op, row, $id } of changes)
			acks.push(yield* ctx.request({ method: op === 'create' ? 'POST' : op === 'delete' ? 'DELETE' : 'PATCH', path: $id ? '/contacts/' + $id : '/contacts', body: { name: row?.name ?? null } }));
		return acks;
	} } } } } },
	automation: { tally: { body: function* () {} } }
};`;

/** What one piece of work cost: its round trips and statements, the rows it scanned and fetched, the index pages it read. */
type Cost = {
	readonly trips: number;
	readonly statements: number;
	readonly scanned: number;
	readonly fetched: number;
	readonly pages: number;
};

/** One workspace over `rows` stored rows of each kind: each path measured once, after a round that warms the same paths. */
const measure = (rows: number) =>
	Effect.scoped(
		Effect.gen(function* () {
			const pg = yield* TestDb.open(manifest);
			// every statement planned for its own values, as an unnamed statement over the wire is
			yield* Effect.promise(() => pg.exec('SET plan_cache_mode = force_custom_plan'));
			const raw = TenantDb.typed(PgliteDb.make(pg));
			const spent = { trips: 0, statements: 0 };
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
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					guest: yield* program(source),
					db: Layer.succeed(TenantDb, db),
					now: NOW,
					seed: { sys_integration: [{ id: 'crm', integration: 'crm', name: 'CRM', active: true }] }
				})
			);
			const t = Context.get(context, TestWorkspace),
				writes = Context.get(context, Callables),
				runs = Context.get(context, Runs),
				handlers = Context.get(context, RunHandlers);
			const admin = (yield* t.as(t.admin)).authority;
			if (admin.actor.kind !== 'member') throw new Error('Expected a member administrator');
			const adminId = admin.actor.id;
			yield* raw.write({
				text: "INSERT INTO sys_user (id, name, kind, admin) VALUES ($1, 'Admin', 'staff', true) ON CONFLICT DO NOTHING",
				params: [admin.actor.id]
			});
			let remote = 0;
			t.fakes.links.answer = () =>
				Effect.succeed({ status: 200, body: { $id: `remote-${++remote}`, $version: '1' } });
			// the stored rows as stored, in one transaction that fires no row trigger (raw SQL's own history among them). The
			// fixture is set up through PGlite itself: the host adapter's 20 s call wall guards a workspace's calls, not a
			// fixture's thousands of rows on a loaded test machine
			yield* Effect.promise(() =>
				pg.transaction(async (tx) => {
					for (const { text, params } of [
						{ text: 'SET LOCAL session_replication_role = replica', params: [] },
						// today's retention pass ran: no claim here prunes
						{
							text: `INSERT INTO sys_config (key, value) VALUES ('retention.pass', $1)`,
							params: [NOW.slice(0, 10)]
						},
						{
							// the contacts' company stored last: a check that walks the table finds it last
							text: `INSERT INTO companies (id, name) SELECT gen_random_uuid(), 'Company ' || n FROM generate_series(1, $2::int) n
							UNION ALL SELECT $1::uuid, 'Company'`,
							params: [company, rows]
						},
						// the stored contacts, three named for each round, each with its history
						{
							text: `INSERT INTO contacts (id, name, company)
							SELECT gen_random_uuid(), 'Stored ' || n, $1::uuid FROM generate_series(1, $2::int) n
							UNION ALL SELECT id::uuid, 'Round ' || id, $1::uuid FROM jsonb_array_elements_text($3::jsonb) id`,
							params: [
								company,
								rows,
								JSON.stringify(
									[0, 1].flatMap((r) => Object.values(ROLES).map((code) => contactId(r, code)))
								)
							]
						},
						{
							text: `INSERT INTO fus_history (collection, record, revision, op, cause, changes, meta)
							SELECT 'contacts', x.id, 1, 'create', 'seed', to_jsonb(x), jsonb_build_object('schema', c.schema::text)
							FROM contacts x, fus_history_current c WHERE c.model = 'contacts' AND c.active`,
							params: []
						},
						// one contact edited as many times, every revision but its last under the schema before this one
						{
							text: `WITH prior AS (INSERT INTO fus_history_schema (lineage, model, definition, fields)
								SELECT s.lineage, s.model, s.definition || '{"prior": true}', s.fields FROM fus_history_schema s
								JOIN fus_history_current c ON c.schema = s.id WHERE c.model = 'contacts' RETURNING id),
							record AS (INSERT INTO contacts (id, name, company, revision) VALUES ($1, 'Revised', $2, $3))
							INSERT INTO fus_history (collection, record, revision, op, cause, changes, meta)
							SELECT 'contacts', $1, n, CASE WHEN n = 1 THEN 'create' ELSE 'update' END, 'seed', jsonb_build_object('name', 'Revised ' || n),
								jsonb_build_object('schema', CASE WHEN n < $3 THEN (SELECT id FROM prior) ELSE c.schema END::text)
							FROM fus_history_current c, generate_series(1, $3::int) n WHERE c.model = 'contacts' AND c.active`,
							params: [revised, company, rows]
						},
						// closed approvals of the stored contacts, each holding its contact and the company
						{
							text: `INSERT INTO fus_approvals (id, state, step, collection, record, action, requestor, route, records, at, closed_at)
							SELECT gen_random_uuid(), 'Approved', 0, 'contacts', x.id::text, 'update', $1, '{}',
								jsonb_build_array(jsonb_build_object('collection', 'contacts', 'id', x.id::text), jsonb_build_object('collection', 'companies', 'id', $2::text)), now(), now()
							FROM contacts x WHERE x.name LIKE 'Stored %'`,
							params: [adminId, company]
						},
						{
							text: `INSERT INTO approval_request (id, model, record, action, requester, status, step, steps, step_names, approver_teams, approver_users, superseder_teams, closed_at, created_at)
							SELECT a.id, 'contacts', a.record, 'update', $1, 'Approved', 0, 1, '["Review"]', '[]', '[]', '[]', now(), now() FROM fus_approvals a`,
							params: [adminId]
						},
						// the notices a retention pass keeps, a hundred whatever the workspace holds: an erasure still reads them all
						{
							text: `INSERT INTO sys_notification (id, recipient, member, title, link, once, attachments, at, read_at)
							SELECT 'approval:' || a.id || ':1:requester', jsonb_build_object('member', $1::text), $1, 'Approved', jsonb_build_object('model', 'contacts', 'id', a.record),
								'approval:' || a.id || ':1:requester', '[]', now(), now() FROM fus_approvals a ORDER BY a.id LIMIT 100`,
							params: [adminId]
						},
						// the acknowledged deliveries of the stored contacts, and the message each one's write sent once acknowledged
						{
							text: `INSERT INTO sys_outbox (id, sync, instance, model, record, op, record_revision, key, status, attempts, next_attempt_at, acked_at, result, at)
							SELECT gen_random_uuid(), $1, 'crm', 'contacts', x.id::text, 'update', 1, 'acked-' || x.id, 'acked', 1, now(), now(),
								jsonb_build_object('$id', 'remote-' || x.id, '$version', '1'), now()
							FROM contacts x WHERE x.name LIKE 'Stored %'`,
							params: [SYNC]
						},
						// the replica each acknowledged delivery mapped
						{
							text: `INSERT INTO sys_sync_row (id, sync, instance, partition, remote_id, record, remote_version, cycle, acked_revision)
							SELECT gen_random_uuid(), o.sync, o.instance, '', o.result ->> '$id', o.record, '1', 0, 1 FROM sys_outbox o`,
							params: []
						},
						// the deliveries left uncertain, each its batch's
						{
							text: `INSERT INTO sys_outbox (id, sync, instance, model, record, op, record_revision, key, status, attempts, next_attempt_at, result, at)
							SELECT gen_random_uuid(), $1, 'crm', 'contacts', x.id::text, 'update', 1, 'dead-' || x.id, 'dead', 8, now(),
								jsonb_build_object('batch', 'batch-' || x.id), now()
							FROM contacts x WHERE x.name LIKE 'Stored %'`,
							params: [SYNC]
						},
						{
							text: `INSERT INTO sys_message (id, created_at, integration, direction, status, meta, message, sent_at)
							SELECT 'sent-' || o.key, now(), 'crm', 'outbound', 'sent', jsonb_build_object('sync_write', o.key), '{}', now()
							FROM sys_outbox o WHERE o.status = 'acked'`,
							params: []
						},
						// the idempotency keys and audit receipts every past act left
						{
							text: `INSERT INTO fus_idem (key, digest, issued_at) SELECT 'used-' || n, 'digest', now() - interval '2 days' FROM generate_series(1, $1::int) n`,
							params: [rows]
						},
						{
							text: `INSERT INTO fus_audit_receipt (operation, at, expires_at, acknowledged_at)
							SELECT 'acknowledged-' || n, now() - interval '2 days', now() + interval '28 days', now() - interval '2 days' FROM generate_series(1, $1::int) n`,
							params: [rows]
						},
						// the conversations had, each settled
						{
							text: `INSERT INTO sys_conversation (id, title, owner, status, updated_at)
							SELECT gen_random_uuid()::text, 'Chat ' || n, $1, 'idle', now() FROM generate_series(1, $2::int) n`,
							params: [adminId, rows]
						},
						// finished runs: the automation's, and past backfills (an earlier generation each)
						{
							text: `INSERT INTO sys_run (id, automation, input, due_at, key, cause, depth, state, attempts, finished_at)
							SELECT gen_random_uuid()::text, 'tally', jsonb_build_object('n', n), now() - interval '2 days', NULL, 'start', 0, 'succeeded', 1, now() FROM generate_series(1, $2::int) n
							UNION ALL SELECT gen_random_uuid()::text, 'sync.backfill',
								jsonb_build_object('sync', $1::text, 'instance', 'crm', 'generation', 'past-' || n, 'after', NULL),
								now() - interval '2 days', 'fuselage.sync.backfill:' || $1 || ':crm:past-' || n || ':', 'schedule', 0, 'succeeded', 1, now()
							FROM generate_series(1, $2::int) n`,
							params: [SYNC, rows]
						}
					])
						await tx.query(text, [...params]);
				})
			);
			// the boot that admits the connection's own backfill, which ran long ago
			yield* runs.boot();
			yield* raw.write({
				text: `UPDATE sys_run SET state = 'succeeded', finished_at = now() WHERE state = 'queued'`,
				params: []
			});
			// every database as compact as a fresh one: one the kit's pool restored after another test still holds that test's
			// dead rows and pages, and the planner and the index walks would see them. Each btree is rebuilt half full, so no
			// entry the rounds add splits a page: the index pages a path reads are its descents and walks alone
			yield* Effect.promise(() =>
				pg.exec(`DO $$ DECLARE i record; BEGIN
					FOR i IN SELECT c.oid::regclass AS name FROM pg_class c JOIN pg_am a ON a.oid = c.relam JOIN pg_namespace n ON n.oid = c.relnamespace
						WHERE c.relkind = 'i' AND a.amname = 'btree' AND n.nspname = 'public'
					LOOP EXECUTE format('ALTER INDEX %s SET (fillfactor = 50)', i.name); END LOOP;
				END $$`)
			);
			yield* Effect.promise(() => pg.exec('VACUUM (FULL, ANALYZE)'));
			/** The rows read so far by scans of whole tables and fetched through indexes, and the index pages read. */
			const read = Effect.promise(async () => {
				await pg.query('SELECT pg_stat_force_next_flush()');
				const { rows } = await pg.query<{ scanned: number; fetched: number; pages: number }>(
					`SELECT sum(t.seq_tup_read)::int AS scanned, sum(t.idx_tup_fetch)::int AS fetched,
						(SELECT sum(idx_blks_hit + idx_blks_read)::int FROM pg_statio_user_tables) AS pages FROM pg_stat_user_tables t`
				);
				return {
					scanned: rows[0]?.scanned ?? 0,
					fetched: rows[0]?.fetched ?? 0,
					pages: rows[0]?.pages ?? 0
				};
			});
			const cost = <A, E>(
				work: Effect.Effect<A, E>,
				settled: (answer: A) => void = () => undefined
			) =>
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
						pages: to.pages - from.pages
					} satisfies Cost;
				});
			const request = (verb: 'update' | 'erase', input: Json) => {
				const key = randomUUID(),
					now = t.clock.now();
				return one_act({
					model: 'contacts',
					verb,
					input,
					key,
					invocationId: key,
					issuedAt: now,
					authority: admin,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				});
			};
			const act = (verb: 'update' | 'erase', input: Json) =>
				Effect.suspend(() => writes.acts(request(verb, input))).pipe(
					Effect.map((answer) => answer.outcome)
				);
			/** An act no audit store records: its erasure purges the history it names in its own statement. */
			const unaudited = (input: Json) =>
				Effect.suspend(() => acts_on({ manifest, db })(request('erase', input))).pipe(
					Effect.map((answer) => answer.outcome)
				);
			const committed = (outcome: { readonly kind: string }) => {
				if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
			};
			const deliver = Effect.gen(function* () {
				const handler = yield* handlers.handler('sync.deliver');
				if (Option.isNone(handler)) throw new Error('Missing the delivery handler');
				return yield* handler.value({}, { id: randomUUID(), starter: null });
			}).pipe(Effect.provide(context));
			const count = (text: string, params: readonly Json[]) =>
				raw.value(Schema.Number, { text, params: [...params] });
			/** Every path once, on rows of its own round. */
			const round = (n: number) =>
				Effect.gen(function* () {
					// a boot that finds the connection's backfill admitted, among every past one
					const boot = yield* cost(runs.boot(), (released) => expect(released).toEqual([]));
					// a claim of the one due run among the finished ones
					yield* raw.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ($1, 'tally', $2, $3, 'start', 0)`,
						params: [randomUUID(), { n }, t.clock.now()]
					});
					const claim = yield* cost(runs.tick);
					expect(
						yield* count(
							`SELECT count(*)::int FROM sys_run WHERE state IN ('queued', 'running')`,
							[]
						)
					).toBe(0);
					// a change's delivery, settled beside every acknowledged one: it supersedes the contact's uncertain one, and the
					// message that one's write held back goes unsent
					yield* raw.transaction({
						statements: [
							{
								text: `INSERT INTO sys_outbox (id, sync, instance, model, record, op, delivery_op, record_revision, key, status, attempts, next_attempt_at, result, at)
									VALUES (gen_random_uuid(), $1, 'crm', 'contacts', $2, 'update', 'update', 1, $3, 'dead', 8, $4, jsonb_build_object('batch', $3::text), $4)`,
								params: [SYNC, contact(n, 'delivered'), `uncertain-${n}`, t.clock.now()]
							},
							{
								text: `INSERT INTO sys_message (id, created_at, integration, direction, status, meta, message)
									VALUES ($1, $2, 'crm', 'outbound', 'queued', jsonb_build_object('sync_write', $1::text), '{}')`,
								params: [`uncertain-${n}`, t.clock.now()]
							}
						]
					});
					committed(
						yield* act('update', [
							{ target: contact(n, 'delivered'), set: { name: `Delivered ${n}` } }
						])
					);
					const delivery = yield* cost(deliver);
					expect(
						yield* count(
							`SELECT count(*)::int FROM sys_outbox WHERE record = $1 AND status IN ('acked', 'skipped')`,
							[contact(n, 'delivered')]
						)
					).toBe(2);
					expect(
						yield* count(
							`SELECT count(*)::int FROM sys_message WHERE id = $1 AND status = 'skipped'`,
							[`uncertain-${n}`]
						)
					).toBe(1);
					// a delivery that resumes alone a batch it shared with a change still waiting for its retry: it waits too
					for (const role of ['rebatched', 'waiting'] as const)
						committed(
							yield* act('update', [{ target: contact(n, role), set: { name: `${role} ${n}` } }])
						);
					yield* raw.write({
						text: `UPDATE sys_outbox SET attempts = 1, delivery_op = 'update', result = jsonb_build_object('batch', $1::text),
							next_attempt_at = CASE WHEN record = $2 THEN $4::timestamptz - interval '1 minute' ELSE $4::timestamptz + interval '1 hour' END
							WHERE record IN ($2, $3) AND status = 'queued'`,
						params: [`shared-${n}`, contact(n, 'rebatched'), contact(n, 'waiting'), t.clock.now()]
					});
					const rebatch = yield* cost(deliver);
					expect(
						yield* count(
							`SELECT count(*)::int FROM sys_outbox WHERE record = $1 AND status = 'queued' AND error ->> 'message' LIKE 'Waiting%'`,
							[contact(n, 'rebatched')]
						)
					).toBe(1);
					// a raw SQL update of the contact with a revision for each stored row: its trigger writes the history
					const trigger = yield* cost(
						db.write({
							text: `UPDATE contacts SET name = $1, revision = revision + 1 WHERE id = $2`,
							params: [`Raw ${n}`, revised]
						})
					);
					const erase = yield* cost(act('erase', { target: contact(n, 'erased') }), committed);
					const remove = yield* cost(unaudited({ target: contact(n, 'removed') }), committed);
					const anonymise = yield* cost(
						unaudited({ target: contact(n, 'anonymised'), set: { name: 'Anonymised' } }),
						committed
					);
					// what the round left waiting (the erasures' deliveries) is no work of the next round's
					yield* raw.transaction({
						statements: [
							{
								text: `UPDATE sys_run SET state = 'skipped', finished_at = now() WHERE state = 'queued'`,
								params: []
							},
							{
								text: `UPDATE sys_outbox SET status = 'skipped' WHERE status IN ('queued', 'sending')`,
								params: []
							}
						]
					});
					return { boot, claim, delivery, rebatch, trigger, erase, remove, anonymise };
				});
			yield* round(0);
			return yield* round(1);
		})
	);

it.live(
	'each system path sends the same statements and reads the same rows, over 1,000 stored rows as over 2,000',
	() =>
		Effect.gen(function* () {
			const small = yield* measure(1_000),
				large = yield* measure(2_000);
			const rows = ({ pages: _, ...cost }: Cost) => cost;
			const larger = new Map(Object.entries(large));
			for (const [path, cost] of Object.entries(small)) {
				const other = larger.get(path);
				if (other === undefined) throw new Error(`Missing ${path}`);
				expect(rows(other), path).toEqual(rows(cost));
				// the index pages within the odd page a B-tree insert visits at a leaf's edge: a walk of an index grows with it
				expect(Math.abs(other.pages - cost.pages), path).toBeLessThanOrEqual(2);
			}
			// the scans read the history's model catalogue (once per revision an erasure purges), the configuration, the one
			// connection and the members; an erasure, the notices: for its requests' keys, for links, and to delete them
			expect(
				Object.fromEntries(Object.entries(small).map(([path, cost]) => [path, rows(cost)]))
			).toEqual({
				boot: { trips: 1, statements: 1, scanned: 9, fetched: 1 },
				claim: { trips: 6, statements: 8, scanned: 4, fetched: 16 },
				delivery: { trips: 11, statements: 11, scanned: 4, fetched: 27 },
				rebatch: { trips: 11, statements: 11, scanned: 4, fetched: 35 },
				trigger: { trips: 1, statements: 1, scanned: 28, fetched: 5 },
				erase: { trips: 6, statements: 6, scanned: 360, fetched: 40 },
				remove: { trips: 2, statements: 2, scanned: 356, fetched: 18 },
				anonymise: { trips: 2, statements: 2, scanned: 659, fetched: 72 }
			});
		}),
	120_000
);
