// Crons on the host's clock: `Runs.crons` lists what the manifest declares, and `Runs.fire` runs one slot once.
// A fired run writes its `sys_run` row only with its first effect, so a run that only reads leaves nothing behind.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Cause, Effect, Exit, Layer, Option, Schema } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { id_of } from '../src/decl/id.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Callables, Runs } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import whatsapp from '../src/system/integration/whatsapp/+integration.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';

const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } }
		},
		products: {
			description: 'An ERP product',
			record_label: 'record.name',
			key: ['code'],
			unique: [{ fields: ['code'], import_key: true }],
			fields: { code: { kind: 'text' }, name: { kind: 'text' } }
		},
		chats: {
			description: 'A chat line',
			record_label: 'record.text',
			fields: { text: { kind: 'text' } }
		},
		entries: {
			description: 'An entry',
			record_label: 'record.text',
			fields: { text: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		quotes: {
			queries: { default: { quotes: { fields: 'all' } } },
			create: { columns: { quotes: ['title'] } }
		},
		products: {
			queries: { default: { products: { fields: 'all' } } },
			create: { columns: { products: ['code', 'name'] } },
			update: { columns: { products: ['code', 'name'] } },
			syncs: { erp: { with: 'erp', policies: ['feeds'], read: true } }
		},
		chats: {
			queries: { default: { chats: { fields: 'all' } } },
			syncs: { desk: { with: 'desk', read: true } }
		},
		entries: {
			queries: { default: { entries: { fields: 'all' } } },
			syncs: { cal: { with: 'cal', read: true } }
		}
	},
	integrations: {
		erp: {
			description: 'An ERP database',
			driver: 'sqlserver',
			every: '30min',
			// a fake remote is never paced: a test's clock would not wake the wait, and the test would hang
			rate: '1/h',
			credential: { connection: { kind: 'text' } }
		},
		desk: { description: 'The desk', driver: whatsapp.spec.driver },
		cal: { description: 'Calendars', driver: 'calendar' }
	},
	policies: {
		ops: {
			audience: 'member',
			description: 'Ops',
			grants: { quotes: { queries: { default: {} }, create: {} } }
		},
		feeds: {
			audience: 'member',
			description: 'Writes synced rows',
			grants: { products: { queries: { default: {} }, create: {}, update: {} } }
		}
	},
	automations: {
		tidy: { description: 'Files a quote', on: [{ cron: '*/15 * * * *' }], policies: ['ops'] },
		nothing: {
			description: 'Has nothing to read',
			on: [{ cron: '*/5 * * * *' }],
			output: { kind: 'int' },
			policies: ['ops']
		},
		watch: {
			description: 'A safety net over the quotes',
			on: [{ cron: '* * * * *', rest: '1d' }],
			policies: ['ops']
		},
		peek: {
			description: 'Counts the quotes',
			on: [{ cron: '@daily', zone: 'Asia/Singapore' }],
			output: { kind: 'int' },
			policies: ['ops']
		},
		heard: {
			description: 'Hears connection health',
			on: [{ model: 'sys_integration', verbs: ['update'] }],
			policies: ['ops']
		}
	},

	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;
const guestSource = `export default {
	automation: {
		tidy: { body: function* (input, ctx) {
			yield* ctx.create.quotes([{ title: ctx.trigger.kind === 'system' ? ctx.trigger.cause : 'requested' }]); } },
		nothing: { body: function* () { return 0; } },
		watch: { body: function* (input, ctx) { yield* ctx.query.quotes({ name: 'default' }); } },
		peek: { body: function* (input, ctx) {
			const n = (yield* ctx.query.quotes({ name: 'default' })).rows.length;
			if (n > 1) throw new Error('too many quotes');
			return n;
		} },
		heard: { body: function* () {} }
	},
	model: {
		products: { bodies: { syncs: { erp: { read: function* ({cursor, local_unchanged}, ctx) {
			if (!local_unchanged) yield* ctx.query.quotes({ name: 'default' });
			return (yield* ctx.request({ op: 'values', values: {cursor, local_unchanged} })).rows[0].page; } } } } },
		chats: { bodies: { syncs: { desk: { read: function* () { return { rows: [] }; } } } } },
		entries: { bodies: { syncs: { cal: { read: function* () { return { rows: [] }; } } } } }
	}
};`;
const SLOT = '2026-09-25T10:15:00.000Z',
	NEXT = '2026-09-25T10:30:00.000Z';

// One workspace, its tests in order: each slot it fires stays fired for the tests after it.
const Fixture = Layer.unwrap(
	Effect.map(program(guestSource), (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			now: '2026-09-25T10:15:02.000Z',
			seed: {
				sys_integration: [
					{ id: 'erp1', integration: 'erp', name: 'ERP one' },
					{ id: 'desk1', integration: 'desk', name: 'Desk one' },
					{ id: 'cal1', integration: 'cal', name: 'Cal one' }
				]
			}
		})
	)
);
const setup = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		runs = yield* Runs,
		context = yield* Effect.context<TestWorkspace | Runs>();
	const sql = (text: string, params: Json[] = []) =>
		t.db.read([{ text, params }]).pipe(Effect.map(([result]) => result?.rows ?? []));
	return {
		t,
		sql,
		fire: (id: string, slot: string) => runs.fire(id, slot).pipe(Effect.provide(context)),
		crons: runs.crons
	};
});

layer(Fixture, { excludeTestServices: true })('crons on the host clock', (it) => {
	it.effect('refuses a sync identity through automation start without queuing it', () =>
		Effect.gen(function* () {
			const { t, sql } = yield* setup;
			const id = randomUUID();
			expect(
				yield* (yield* Callables).start({
					automation: 'products.sync.erp',
					runs: [{ id, input: {} }],
					authority: (yield* t.as(t.admin)).authority,
					bindings: { now: t.clock.now(), today: '2026-09-25', tz: 'UTC' }
				})
			).toMatchObject({ kind: 'refused', code: 'not_found' });
			expect(yield* sql('SELECT id FROM sys_run WHERE id=$1', [id])).toEqual([]);
		})
	);
	it.effect(
		"lists each automation's cron in its zone and one timer for each integration something reads through",
		() =>
			Effect.gen(function* () {
				const { crons } = yield* setup;
				expect(yield* crons).toEqual([
					{ id: 'tidy', cron: '*/15 * * * *', zone: 'UTC' },
					{ id: 'nothing', cron: '*/5 * * * *', zone: 'UTC' },
					{ id: 'watch', cron: '* * * * *', zone: 'UTC' },
					{ id: 'peek', cron: '0 0 * * *', zone: 'Asia/Singapore' },
					{ id: 'sync.read.erp', cron: '*/30 * * * *', zone: 'UTC' },
					{ id: 'sync.read.desk', cron: '*/15 * * * *', zone: 'UTC' },
					{ id: 'sync.read.cal', cron: '*/15 * * * *', zone: 'UTC' }
				]);
			})
	);

	it.effect(
		'a run that only reads writes no row; a run that writes has its row, with no starter and the cron as its trigger; each slot runs once',
		() =>
			Effect.gen(function* () {
				const { fire, sql } = yield* setup;
				expect(yield* fire('peek', '2026-09-24T16:00:00.000Z')).toEqual({ ran: false });
				expect(yield* sql(`SELECT count(*)::int AS n FROM sys_run`)).toEqual([{ n: 0 }]);
				expect(yield* fire('tidy', SLOT)).toEqual({ ran: true });
				expect(yield* fire('tidy', SLOT)).toEqual({ ran: false });
				expect(
					yield* sql(
						`SELECT automation, cause, state, attempts, due_at = $1::timestamptz AS at_slot, starter, trigger FROM sys_run`,
						[SLOT]
					)
				).toEqual([
					{
						automation: 'tidy',
						cause: 'cron',
						state: 'succeeded',
						attempts: 1,
						at_slot: true,
						starter: null,
						trigger: { kind: 'system', cause: 'cron', zone: 'UTC', at: SLOT }
					}
				]);
				// the run held `ops` as the system; its body read the cron as its trigger
				expect(yield* sql(`SELECT title FROM quotes`)).toEqual([{ title: 'cron' }]);
				expect(yield* fire('tidy', NEXT)).toEqual({ ran: true });
				// the read-only run that fails keeps its row
				expect(yield* fire('peek', '2026-09-25T16:00:00.000Z')).toEqual({ ran: true });
				expect(yield* sql(`SELECT state FROM sys_run WHERE automation = 'peek'`)).toEqual([
					{ state: 'failed' }
				]);
			})
	);

	it.effect(
		'a sync cron claims its slot once it fails or writes, retries a failed attempt without refiring its slot, and persists its cursor',
		() =>
			Effect.gen(function* () {
				const { t, fire, sql } = yield* setup;
				let requests = 0;
				t.fakes.links.answer = () =>
					Effect.gen(function* () {
						requests++;
						// a read claims nothing before it asks: a quiet slot leaves the database asleep
						expect(
							yield* sql(
								"SELECT state, attempts FROM sys_run WHERE automation = 'sync.read.erp'"
							).pipe(Effect.orDie)
						).toEqual(requests === 1 ? [] : [{ state: 'running', attempts: requests }]);
						if (requests === 1)
							return yield* Effect.fail(
								new FacilityFailure({ kind: 'upstream', message: 'ERP unavailable' })
							);
						return {
							rows: [
								{ page: { rows: [{ $id: 'A', code: 'A', name: 'Alpha' }], cursor: 1, more: false } }
							]
						};
					});
				expect(yield* fire('sync.read.erp', NEXT)).toEqual({ ran: true });
				expect(
					yield* sql("SELECT state, attempts FROM sys_run WHERE automation = 'sync.read.erp'")
				).toEqual([{ state: 'queued', attempts: 1 }]);
				expect(yield* fire('sync.read.erp', NEXT)).toMatchObject({ ran: false });
				expect(requests).toBe(1);
				t.clock.advance('30s');
				yield* t.run_due();
				expect(requests).toBe(2);
				expect(
					yield* sql(
						"SELECT cause, state, attempts FROM sys_run WHERE automation = 'sync.read.erp'"
					)
				).toEqual([{ cause: 'cron', state: 'succeeded', attempts: 2 }]);
				expect(yield* sql('SELECT code, name FROM products')).toEqual([
					{ code: 'A', name: 'Alpha' }
				]);
				expect(yield* sql(`SELECT sync, cursor FROM sys_sync WHERE instance = 'erp1'`)).toEqual([
					{ sync: 'products.sync.erp', cursor: 1 }
				]);
			})
	);

	const noRows = { rows: [{ page: { rows: [], cursor: 1, more: false } }] };
	const atMinutes = (minutes: number) =>
		new Date(Date.parse(NEXT) + minutes * 60_000).toISOString();
	const restOf = (
		sql: (text: string) => Effect.Effect<readonly { readonly [key: string]: unknown }[], unknown>
	) =>
		sql(
			`SELECT health ->> 'state' AS state, health ->> 'failures' AS failures, health ->> 'retry_at' AS retry FROM sys_sync WHERE instance = 'erp1'`
		).pipe(Effect.orDie);
	it.effect('a SQL sync with a rejected request rests and skips slots while the rest lasts', () =>
		Effect.gen(function* () {
			const { t, fire, sql } = yield* setup;
			let requests = 0;
			t.fakes.links.answer = () =>
				Effect.suspend(() => {
					requests++;
					return Effect.fail(
						new FacilityFailure({ kind: 'invalid', message: 'ERP request refused' })
					);
				});
			const heard = sql(
				`SELECT trigger FROM sys_run WHERE automation = 'heard' AND cause = 'write'`
			);
			const earlier = (yield* heard).length;
			expect(yield* fire('sync.read.erp', atMinutes(100))).toEqual({ ran: true });
			expect(requests).toBe(1);
			expect(yield* restOf(sql)).toMatchObject([{ state: 'attention', failures: '1' }]);
			// the health change is a `sys_integration` update: its listener is queued, nothing sweeps for it
			const runs = yield* heard;
			expect(runs).toHaveLength(earlier + 1);
			expect(runs).toContainEqual({
				trigger: {
					kind: 'system',
					cause: 'write',
					changes: [{ model: 'sys_integration', verb: 'update', id: 'erp1' }]
				}
			});
			const [integration] = yield* sql(
				`SELECT revision, status FROM sys_integration WHERE id = 'erp1'`
			);
			// the connection names the failing sync and since when: what it last read is at most that old
			const failedAt = t.clock.now();
			expect(integration?.['status']).toMatchObject({ failing: { 'products.sync.erp': failedAt } });
			t.clock.advance('2min');
			expect(yield* fire('sync.read.erp', atMinutes(110))).toEqual({ ran: true });
			expect(requests).toBe(2);
			const [rest] = yield* restOf(sql);
			expect(rest).toMatchObject({ failures: '2' });
			// the rest stays on the sync: the integration's health did not move, so nobody is notified again
			expect(yield* sql(`SELECT revision, status FROM sys_integration WHERE id = 'erp1'`)).toEqual([
				integration
			]);
			expect(JSON.stringify(integration)).not.toContain('retry_at');
			expect(yield* heard).toHaveLength(earlier + 1);
			const before = yield* sql(
				`SELECT count(*)::int AS n FROM sys_run WHERE automation = 'sync.read.erp'`
			);
			expect(yield* fire('sync.read.erp', atMinutes(120))).toMatchObject({ ran: false });
			expect(requests).toBe(2);
			expect(
				yield* sql(`SELECT count(*)::int AS n FROM sys_run WHERE automation = 'sync.read.erp'`)
			).toEqual(before);
		})
	);
	it.effect('a person starting a resting sync reads at once, and its success ends the rest', () =>
		Effect.gen(function* () {
			const { t, fire, sql } = yield* setup;
			const callables = yield* Callables;
			let requests = 0;
			t.fakes.links.answer = () =>
				Effect.sync(() => {
					requests++;
					return noRows;
				});
			yield* t.db.write({
				text: `UPDATE sys_sync SET health = $1::jsonb WHERE instance = 'erp1'`,
				params: [
					JSON.stringify({
						state: 'attention',
						failures: 4,
						retry_at: new Date(Date.parse(t.clock.now()) + 3_600_000).toISOString()
					})
				]
			});
			expect(yield* fire('sync.read.erp', atMinutes(130))).toMatchObject({ ran: false });
			expect(requests).toBe(0);
			yield* callables.sync_control({
				model: 'products',
				sync: 'erp',
				id: randomUUID(),
				input: {},
				authority: (yield* t.as(t.admin)).authority,
				bindings: { now: t.clock.now(), today: '2026-09-25', tz: 'UTC' }
			});
			yield* t.run_due();
			expect(requests).toBe(1);
			expect(yield* restOf(sql)).toEqual([{ state: 'ready', failures: null, retry: null }]);
			// a read that succeeds leaves the connection's failing syncs
			expect(
				yield* sql(`SELECT status -> 'failing' AS failing FROM sys_integration WHERE id = 'erp1'`)
			).toEqual([{ failing: {} }]);
			// the next slot reads again; it found nothing, so it records no run
			expect(yield* fire('sync.read.erp', atMinutes(140))).toEqual({ ran: false });
			expect(requests).toBe(2);
		})
	);
	it.effect("turning a connection off and on again ends its syncs' rest", () =>
		Effect.gen(function* () {
			const { t, fire, sql } = yield* setup;
			let requests = 0;
			t.fakes.links.answer = () =>
				Effect.sync(() => {
					requests++;
					return noRows;
				});
			yield* t.db.write({
				text: `UPDATE sys_sync SET health = $1::jsonb WHERE instance = 'erp1'`,
				params: [
					JSON.stringify({
						state: 'attention',
						failures: 4,
						retry_at: new Date(Date.parse(t.clock.now()) + 3_600_000).toISOString()
					})
				]
			});
			const AccountPage = Schema.Struct({
				rows: Schema.Array(Schema.Struct({ id: id_of('sys_integration'), revision: Schema.Int }))
			});
			const active = (value: boolean) =>
				Effect.gen(function* () {
					const instances = yield* (yield* t.as(t.admin)).query
						.sys_integration({ name: 'default' })
						.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AccountPage)));
					const target = instances.rows.find((row) => row.id === 'erp1');
					if (target === undefined) return yield* Effect.die('no erp1');
					return yield* (yield* t.as(t.admin)).wire_act({
						'sys_integration.update': [{ target, set: { active: value } }]
					});
				});
			yield* active(false);
			yield* active(true);
			expect(yield* restOf(sql)).toMatchObject([
				{ state: 'attention', failures: null, retry: null }
			]);
			expect(yield* fire('sync.read.erp', atMinutes(150))).toEqual({ ran: true });
			expect(requests).toBe(1);
		})
	);
	it.effect('a resting connection does not hold back a healthy one', () =>
		Effect.gen(function* () {
			const { t, fire, sql } = yield* setup;
			const read: string[] = [];
			t.fakes.links.answer = (instance) =>
				Effect.sync(() => {
					read.push(instance);
					return noRows;
				});
			yield* t.db.write({
				text: `INSERT INTO sys_integration (id, integration, name, active) VALUES ('erp2', 'erp', 'ERP two', true)`,
				params: []
			});
			yield* t.db.write({
				text: `UPDATE sys_sync SET health = $1::jsonb WHERE instance = 'erp1'`,
				params: [
					JSON.stringify({
						state: 'attention',
						failures: 4,
						retry_at: new Date(Date.parse(t.clock.now()) + 3_600_000).toISOString()
					})
				]
			});
			expect(yield* fire('sync.read.erp', atMinutes(160))).toEqual({ ran: true });
			expect(read).toEqual(['erp2']);
			yield* t.db.write({ text: `DELETE FROM sys_sync WHERE instance = 'erp2'`, params: [] });
			yield* t.db.write({ text: `DELETE FROM sys_integration WHERE id = 'erp2'`, params: [] });
			yield* t.db.write({
				text: `UPDATE sys_sync SET health = NULL WHERE instance = 'erp1'`,
				params: []
			});
		})
	);
	it.effect("the kit's clock fires a slot it lands on exactly, once", () =>
		Effect.gen(function* () {
			const { t, sql } = yield* setup;
			const ticks = `SELECT count(*)::int AS n FROM quotes`;
			const [before] = yield* sql(ticks);
			t.clock.set('2026-09-25T10:45:00.000Z');
			// the calendar connection has no link in this workspace: its slot fails, and says so
			expect((yield* Effect.flip(t.run_due())).runs).toMatchObject([
				{ automation: 'sync.read.cal' }
			]);
			yield* t.run_due();
			const [after] = yield* sql(ticks);
			expect(Number(after?.['n'])).toBe(Number(before?.['n']) + 1);
		})
	);

	it.effect("the kit's clock set back to a slot that wrote says so, rather than run nothing", () =>
		Effect.gen(function* () {
			const { t } = yield* setup;
			t.clock.set('2026-09-25T10:45:00.000Z');
			const exit = yield* Effect.exit(t.run_due());
			expect(Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty)).toContain(
				'tidy at 2026-09-25T10:45:00.000Z already ran'
			);
		})
	);
});

// A database billed by the second stays asleep until a slot needs its data.
const Sleeping = Layer.unwrap(
	Effect.map(program(guestSource), (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			now: '2026-09-25T10:15:02.000Z',
			seed: {
				sys_integration: [
					{ id: 'desk1', integration: 'desk', name: 'Desk one' },
					{ id: 'cal1', integration: 'cal', name: 'Cal one' },
					{ id: 'erp1', integration: 'erp', name: 'ERP one' }
				]
			}
		})
	)
);
layer(Sleeping, { excludeTestServices: true })('a sleeping database', (it) => {
	it.effect(
		'a cold start makes no trip; an authored slot checks disabled state quietly once and a warm-cache slot makes no trip',
		() =>
			Effect.gen(function* () {
				const { t, fire } = yield* setup;
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				const writesBefore = t.db.writes();
				expect(yield* fire('nothing', SLOT)).toEqual({ ran: false });
				expect(t.db.writes()).toBe(writesBefore);
				// Warm disabled-automations cache: a subsequent slot that reads nothing makes zero DB trips.
				t.count.reset();
				expect(yield* fire('nothing', NEXT)).toEqual({ ran: false });
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
			})
	);
	it.effect('a cron that rests reads once, and again only once the workspace was used', () =>
		Effect.gen(function* () {
			const { t, fire, sql } = yield* setup;
			// a generation's own start-up work lies behind it
			yield* sql('SELECT 1');
			t.clock.advance('6min');
			yield* t.settled();
			const first = yield* fire('watch', '2026-09-25T10:20:00.000Z');
			expect(first).toMatchObject({ ran: false, until: '2026-09-26T00:00:00.000Z' });
			expect(t.count.reads).toBeGreaterThan(0);
			t.count.reset();
			// a read that found nothing still stands: nothing touched the database since
			expect(yield* fire('watch', '2026-09-25T10:21:00.000Z')).toEqual(first);
			expect(t.count).toMatchObject({ reads: 0, writes: 0 });
			// someone used the workspace, so the read is worth making again
			yield* t.db.write({
				text: `INSERT INTO sys_config (key, value) VALUES ('a person', 'was here')`,
				params: []
			});
			t.count.reset();
			expect(yield* fire('watch', '2026-09-25T10:22:00.000Z')).toEqual(first);
			expect(t.count.reads).toBeGreaterThan(0);
		})
	);

	it.effect(
		'a healthy sync over a driver that pushes rests until tomorrow, on no trip; a quiet read commits nothing; a failing one keeps its own rest',
		() =>
			Effect.gen(function* () {
				const { t, fire, sql } = yield* setup;
				let pages = 0;
				t.fakes.links.page = () =>
					Effect.sync(() => {
						pages++;
						return { items: [], cursor: 'token', more: false };
					});
				const SYNC = 'entries.sync.cal',
					TIMER = 'sync.read.cal';
				const slotAt = () => t.clock.now();
				const asleep = Effect.gen(function* () {
					t.clock.advance('6min');
					yield* t.settled();
					t.count.reset();
				});
				const version = () =>
					sql(`SELECT version FROM sys_sync WHERE instance = 'cal1'`).pipe(
						Effect.map((rows) => rows[0]?.['version'])
					);
				yield* fire(TIMER, slotAt());
				expect(pages).toBe(1);
				const midnight = new Date((Math.floor(Date.parse(slotAt()) / 86_400_000) + 1) * 86_400_000);
				const until = midnight.toISOString();
				yield* asleep;
				expect(yield* fire(TIMER, slotAt())).toEqual({ ran: false, until });
				expect(pages).toBe(1);
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				// tomorrow's first slot reads; nothing arrived, so its page commits nothing, and the rest holds on no trip
				const stored = yield* version();
				t.clock.set(new Date(Date.parse(until) + 60_000).toISOString());
				yield* t.settled();
				t.count.reset();
				yield* fire(TIMER, slotAt());
				expect(pages).toBe(2);
				expect(yield* version()).toEqual(stored);
				yield* asleep;
				expect(yield* fire(TIMER, slotAt())).toEqual({
					ran: false,
					until: new Date(Date.parse(until) + 86_400_000).toISOString()
				});
				expect(pages).toBe(2);
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				// a conversation's sync rests the same way
				yield* fire('sync.read.desk', slotAt());
				yield* asleep;
				expect(yield* fire('sync.read.desk', slotAt())).toMatchObject({ ran: false });
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				// a hint's read that fails is a sync in trouble: its slots come back after its own rest, not tomorrow
				t.fakes.links.page = () =>
					Effect.suspend(() => {
						pages++;
						return Effect.fail(new FacilityFailure({ kind: 'upstream', message: 'no calendar' }));
					});
				yield* t.syncs.read(SYNC).pipe(Effect.flip);
				expect(pages).toBe(3);
				yield* asleep;
				yield* fire(TIMER, slotAt());
				expect(pages).toBe(4);
			})
	);

	it.effect(
		'a polled sync whose source is quiet asks its database nothing and records no run; a write here or a change there reads as before',
		() =>
			Effect.gen(function* () {
				const { t, fire, sql } = yield* setup;
				const SYNC = 'sync.read.erp';
				const told: boolean[] = [];
				const asked = Schema.decodeUnknownOption(
					Schema.Struct({ values: Schema.Struct({ local_unchanged: Schema.Boolean }) })
				);
				let rows: Json[] = [];
				t.fakes.links.answer = (_instance, op) =>
					Effect.sync(() => {
						const question = asked(op);
						if (Option.isSome(question)) told.push(question.value.values.local_unchanged);
						return { rows: [{ page: { rows, cursor: 'c1', more: false } }] };
					});
				const asleep = Effect.gen(function* () {
					t.clock.advance('30min');
					yield* t.settled();
					t.count.reset();
				});
				const runs = () =>
					sql(`SELECT state FROM sys_run WHERE automation = '${SYNC}'`).pipe(Effect.orDie);
				// the first read moves the cursor: that slot writes, and records its run
				expect(yield* fire(SYNC, t.clock.now())).toEqual({ ran: true });
				expect(yield* runs()).toEqual([{ state: 'succeeded' }]);
				// the next slot finds the source quiet, and nothing its read queried was written: it reads the states that write
				// left, and writes nothing
				yield* asleep;
				expect(yield* fire(SYNC, t.clock.now())).toEqual({ ran: false });
				expect(t.count.writes).toBe(0);
				// from then on a quiet slot makes no trip at all, and its read is told nothing changed here
				yield* asleep;
				expect(yield* fire(SYNC, t.clock.now())).toEqual({ ran: false });
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				expect(told).toEqual([false, true, true]);
				expect(yield* runs()).toEqual([{ state: 'succeeded' }]);
				// someone wrote what the read queried: the next one is told so
				yield* fire('tidy', t.clock.now());
				t.clock.advance('30min');
				yield* fire(SYNC, t.clock.now());
				expect(told.at(-1)).toBe(false);
				// a slot the host delivers twice is entered once, without asking the database
				t.count.reset();
				expect(yield* fire(SYNC, t.clock.now())).toEqual({ ran: false });
				expect(told).toHaveLength(4);
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				// the source moved: its page commits and the slot records its run, as before
				rows = [{ $id: 'B', code: 'B', name: 'Beta' }];
				t.clock.advance('30min');
				expect(yield* fire(SYNC, t.clock.now())).toEqual({ ran: true });
				expect(yield* sql('SELECT code FROM products')).toEqual([{ code: 'B' }]);
				expect(yield* runs()).toHaveLength(2);
			})
	);

	it.effect(
		'clean boot performs zero writes under quietly (db.awake stays false), and an unconnected remote sync rests a year until a workspace write wakes it',
		() =>
			Effect.gen(function* () {
				const { t, fire } = yield* setup;
				const runs = yield* Runs;
				const SYNC = 'sync.read.erp';
				let requests = 0;
				t.fakes.links.answer = () =>
					Effect.sync(() => {
						requests++;
						return { rows: [{ page: { rows: [], cursor: 'c2', more: false } }] };
					});
				// clean boot: no running runs or conversations -> read-only check, zero writes, db stays asleep
				t.clock.advance('6min');
				yield* t.settled();
				t.count.reset();
				expect(yield* t.db.awake).toBe(false);
				expect(yield* t.db.quietly(runs.boot())).toEqual([]);
				expect(t.count.writes).toBe(0);
				expect(yield* t.db.awake).toBe(false);

				// deactivate the ERP connection so the sync has zero active connections
				yield* t.db.write({
					text: `UPDATE sys_integration SET active = false WHERE id = 'erp1'`,
					params: []
				});
				t.clock.advance('6min');
				yield* t.settled();
				t.count.reset();
				expect(yield* t.db.awake).toBe(false);

				const first = yield* fire(SYNC, t.clock.now());
				expect(first.ran).toBe(false);
				expect(first.until).toBeDefined();
				const restMs = Date.parse(first.until ?? '') - Date.parse(t.clock.now());
				expect(restMs).toBe(365 * 86_400_000);
				expect(t.count.writes).toBe(0);
				expect(yield* t.db.awake).toBe(false);
				expect(requests).toBe(0);

				// 30 days later while still idle: no database reads or writes at all
				t.clock.set(new Date(Date.parse(t.clock.now()) + 30 * 86_400_000).toISOString());
				yield* t.settled();
				t.count.reset();
				expect(yield* fire(SYNC, t.clock.now())).toEqual(first);
				expect(t.count).toMatchObject({ reads: 0, writes: 0 });
				expect(requests).toBe(0);

				// activating the integration wakes the sync on the next slot
				yield* t.db.write({
					text: `UPDATE sys_integration SET active = true WHERE id = 'erp1'`,
					params: []
				});
				t.clock.advance('30min');
				yield* fire(SYNC, t.clock.now());
				expect(requests).toBe(1);
			})
	);
});
