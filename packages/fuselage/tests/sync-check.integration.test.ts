// A connection has one timer. It asks the source once what moved (the integration's `check`), and reads only the syncs that
// may have news: what owns before what it owns, and whatever the stamps say, one that failed, one whose reads here queried
// a model written since, one whose settings changed, and each at least once an hour.
import { expect, layer } from '@effect/vitest';
import { FacilityFailure } from '@norbital-ai/host-api';
import { Effect, Layer, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { RunUnits } from '../src/engine/ports.ts';
import { Approvals, Callables, Runs } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { one_act } from './support/act-one.ts';
import { team_rows } from './support/teams.ts';

const named = (description: string) =>
	({
		description,
		record_label: 'record.name',
		fields: { name: { kind: 'text' } }
	}) as const;
const mirrored = (model: string, fields: readonly string[], more = {}) => ({
	queries: { default: { [model]: { fields: 'all' as const } } },
	create: { columns: { [model]: fields } },
	update: { columns: { [model]: fields } },
	syncs: { erp: { with: 'erp', policies: ['feeds'], read: true as const, ...more } }
});
const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: named('An order'),
		lines: {
			...named('An order line'),
			fields: { name: { kind: 'text' }, order: { kind: 'ref', to: 'orders', optional: true } }
		},
		stock: named('Stock'),
		places: named('A place')
	},
	relationships: { 'lines.order': { to: 'orders', inverse: 'lines', owned: true, optional: true } },
	exposures: {
		orders: mirrored('orders', ['name']),
		lines: mirrored('lines', ['name']),
		stock: mirrored('stock', ['name'], { report_observation: true }),
		places: {
			queries: { default: { places: { fields: 'all' } } },
			create: { columns: { places: ['name'] } }
		}
	},
	integrations: {
		erp: {
			description: 'An ERP database',
			driver: 'sqlserver',
			every: '5min',
			check: true,
			configuration: { branch: { kind: 'text', default: 'main' } },
			credential: { connection: { kind: 'text' } }
		}
	},
	policies: {
		feeds: {
			audience: 'member',
			description: 'Writes synced rows',
			grants: Object.fromEntries(
				['orders', 'lines', 'stock'].map((model) => [
					model,
					{ queries: { default: {} }, create: {}, update: {} }
				])
			)
		},
		asker: {
			audience: 'member',
			description: 'Asks for a place',
			grants: { places: { queries: { default: {} }, create: { verdict: true } } }
		}
	},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;
const read = (
	sync: string,
	before = ''
) => `{ bodies: { syncs: { erp: { read: function* ({ local_unchanged }, ctx) {
	${before}
	return (yield* ctx.request({ op: 'values', values: { ask: '${sync}' } })).rows[0].page; } } } } }`;
const guest = `export default {
	integration_definition: { erp: { bodies: { check: function* (ctx) {
		return (yield* ctx.request({ op: 'values', values: { ask: 'check' } })).rows[0].stamps; } } } },
	model: {
		orders: ${read('orders', "if (!local_unchanged) yield* ctx.query.sys_integration({ name: 'default' });")},
		lines: ${read('lines')},
		stock: ${read('stock', "if (!local_unchanged) yield* ctx.query.places({ name: 'default' });")}
	},
	policy: { asker: { grants: { places: { create: { verdict: function* (_rows, ctx) {
		return ctx.approve({ steps: [{ name: 'Manager', teams: ['managers'] }] }); } } } } } }
};`;
const Asked = Schema.Struct({ values: Schema.Struct({ ask: Schema.String }) });
const Fixture = Layer.unwrap(
	Effect.map(program(guest), (guest) =>
		TestWorkspace.layer({
			manifest,
			guest,
			now: '2026-12-22T01:00:00.000Z',
			seed: {
				sys_team: team_rows({ managers: { policies: [] }, askers: { policies: ['asker'] } }),
				sys_integration: [
					{ id: 'erp1', integration: 'erp', name: 'ERP one', configuration: { branch: 'main' } }
				]
			}
		})
	)
);
/** Tests share the workspace: each starts past the slots of those before it. */
let days = 0;
const setup = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		runs = yield* Runs,
		calls = yield* Callables,
		{ authority } = yield* t.as(t.admin);
	t.clock.advance(`${days++}d`);
	const asked: string[] = [],
		/** What the source looks like: a stamp for each sync, the rows its next read finds, and what it refuses. */
		source: {
			stamps: Record<string, string>;
			rows: Record<string, readonly Json[]>;
			readonly down: Set<string>;
		} = {
			stamps: { 'orders.erp': '1', 'lines.erp': '1', 'stock.erp': '1' },
			rows: {},
			down: new Set()
		};
	t.fakes.links.answer = (_instance, op) =>
		Effect.gen(function* () {
			const name = (yield* Schema.decodeUnknownEffect(Asked)(op).pipe(Effect.orDie)).values.ask;
			asked.push(name);
			if (source.down.has(name))
				return yield* Effect.fail(
					new FacilityFailure({ kind: 'upstream', message: `${name} refused` })
				);
			if (name === 'check') return { rows: [{ stamps: source.stamps }] };
			const rows = source.rows[name] ?? [];
			source.rows[name] = [];
			return { rows: [{ page: { rows, cursor: null, more: false } }] };
		});
	const status = t.db.value(Schema.Json, {
		text: "SELECT status FROM sys_integration WHERE id = 'erp1'",
		params: []
	});
	/** One round of the connection's timer, `minutes` after the last: what the source was asked, in order. */
	const round = (minutes = 5) =>
		Effect.gen(function* () {
			t.clock.advance(`${minutes}min`);
			yield* t.settled();
			asked.length = 0;
			t.count.reset();
			yield* runs.fire('sync.read.erp', t.clock.now());
			return [...asked];
		});
	yield* round();
	yield* round();
	/** Someone here writes a model a read queries. */
	const place = (name: string, as = authority) =>
		Effect.gen(function* () {
			const now = t.clock.now();
			const { outcome, error } = yield* calls.acts(
				one_act({
					model: 'places',
					verb: 'create',
					input: [{ name }],
					authority: as,
					key: name,
					issuedAt: now,
					invocationId: name,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			);
			if (error !== undefined) return yield* Effect.fail(error);
			return outcome;
		});
	return { t, asked, source, round, status, place };
});

layer(Fixture, { excludeTestServices: true })("a connection's one timer", (it) => {
	it.effect(
		'reads everything once, what owns first; then a quiet source costs one question and one note of the time',
		() =>
			Effect.gen(function* () {
				const { t, round, source, status } = yield* setup;
				source.stamps = { 'orders.erp': 'a', 'lines.erp': 'a', 'stock.erp': 'a' };
				const first = yield* round();
				expect(first[0]).toBe('check');
				expect(first.toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
				expect(first.indexOf('orders')).toBeLessThan(first.indexOf('lines'));
				expect(yield* round()).toEqual(['check']);
				expect(t.count.writes).toBe(1);
				// the question itself saw that the stock had not moved: it is as fresh as this round
				expect(yield* status).toMatchObject({ observed: { 'stock.sync.erp': t.clock.now() } });
			})
	);
	it.effect('reads only what moved, and the rows a changed parent owns', () =>
		Effect.gen(function* () {
			const { t, round, source } = yield* setup;
			source.stamps['stock.erp'] = 'moved';
			expect(yield* round()).toEqual(['check', 'stock']);
			source.stamps['orders.erp'] = 'moved';
			source.rows = { orders: [{ $id: 'SO1', name: 'SO1' }] };
			expect(yield* round()).toEqual(['check', 'orders', 'lines']);
			// it followed in the same round: no run of its own is queued
			expect(
				yield* t.db.rows(Schema.Struct({ automation: Schema.String }), {
					text: "SELECT automation FROM sys_run WHERE state = 'queued'",
					params: []
				})
			).toEqual([]);
			expect(yield* round()).toEqual(['check']);
		})
	);
	it.effect(
		'reads again when what a read queried here was written, when the settings change, and once an hour',
		() =>
			Effect.gen(function* () {
				const { t, round, place } = yield* setup;
				yield* place('A place');
				expect(yield* round()).toEqual(['check', 'stock']);
				expect(yield* round()).toEqual(['check']);
				// told twice that nothing was written, it still knows what it once queried
				yield* place('Another');
				expect(yield* round()).toEqual(['check', 'stock']);
				yield* t.db.write({
					text: `UPDATE sys_integration SET configuration = '{"branch":"second"}' WHERE id = 'erp1'`,
					params: []
				});
				expect((yield* round()).toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
				expect(yield* round()).toEqual(['check']);
				expect((yield* round(60)).toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
			})
	);
	it.effect(
		'a decision on a held row is news to a read that queried its model, though it moves no row',
		() =>
			Effect.gen(function* () {
				const { t, round, place } = yield* setup;
				const approvals = yield* Approvals;
				const asker = yield* t.as(t.member(['asker'], { teams: ['askers'] })),
					manager = yield* t.as(t.member([], { teams: ['managers'] }));
				const asked = yield* place('Asked for', asker.authority);
				if (asked?.kind !== 'pending_approval') throw new Error(JSON.stringify(asked));
				expect(yield* round()).toEqual(['check', 'stock']);
				expect(yield* round()).toEqual(['check']);
				expect(
					yield* approvals.decide({
						request_id: asked.request_id,
						decision: 'request_changes',
						reason: 'Which town?',
						authority: manager.authority,
						now: t.clock.now()
					})
				).toMatchObject({ status: 'ChangesRequested' });
				expect(yield* round()).toEqual(['check', 'stock']);
				expect(yield* round()).toEqual(['check']);
			})
	);
	it.effect(
		'a read that failed is tried again alone, tells its connection, and reads whatever its stamp says until it works',
		() =>
			Effect.gen(function* () {
				const { t, asked, round, source, status } = yield* setup;
				source.stamps['stock.erp'] = source.stamps['orders.erp'] = 'failing';
				source.down.add('stock');
				expect((yield* round()).toSorted()).toEqual(['check', 'orders', 'stock']);
				expect(yield* status).toMatchObject({
					health: { state: 'attention' },
					failing: { 'stock.sync.erp': t.clock.now() }
				});
				asked.length = 0;
				t.clock.advance('30s');
				yield* t.run_due();
				expect(asked).toEqual(['stock']);
				source.down.clear();
				expect(yield* round()).toEqual(['check', 'stock']);
				expect(yield* status).toMatchObject({ health: { state: 'ready' }, failing: {} });
				expect(yield* round()).toEqual(['check']);
			})
	);
	it.effect('a pass waits for the host’s memory once, before it starts, whatever it reads', () =>
		Effect.gen(function* () {
			const { round, source } = yield* setup;
			let waits = 0;
			const gated = round().pipe(
				Effect.provideService(RunUnits, { next: () => Effect.sync(() => void waits++) })
			);
			source.stamps = { 'orders.erp': 'all', 'lines.erp': 'all', 'stock.erp': 'all' };
			expect((yield* gated).toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
			expect(waits).toBe(1);
			expect(yield* gated).toEqual(['check']);
			expect(waits).toBe(2);
		})
	);
	it.effect('a question that fails vouches for nothing: everything reads', () =>
		Effect.gen(function* () {
			const { round, source } = yield* setup;
			source.down.add('check');
			expect((yield* round()).toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
			source.down.clear();
			// what was read under no stamp is read once more under one
			expect((yield* round()).toSorted()).toEqual(['check', 'lines', 'orders', 'stock']);
			expect(yield* round()).toEqual(['check']);
			delete source.stamps['lines.erp'];
			expect(yield* round()).toEqual(['check', 'lines']);
		})
	);
});
