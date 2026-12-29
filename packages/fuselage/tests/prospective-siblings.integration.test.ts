// An `as_of: 'write'` root reads every key of the act: a callback on one key sees the other keys' creates, updates'
// after-images and deletes, each key as it was written (before its own callbacks), whichever order the keys are planned in.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Predicate, Schema } from 'effect';
import { read } from '@norbital-ai/store';
import { catalog } from '../src/protocol/catalog.ts';
import { from_store } from '../src/protocol/errors.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { ActsRequest, GuestShape } from '../src/engine/services.ts';
import type { GuestOutcome, Invocation } from '../src/engine/contracts.ts';
import type { Bridge } from '../src/engine/services.ts';
import { admin, manifest as base, NOW, TODAY } from './write-fixture.ts';
import { bridge_on, open } from './write-p2.fixture.ts';
import { acts_on } from './support/act-one.ts';
import { with_each } from './support/guest-each.ts';

const lineCols = ['label', 'amount'];
// `tags.create` and `lines.create` read the act; `orders` upper-cases the title it is written with and a create fills its note
const manifest: EngineManifest = {
	...base,
	// a line is named by its order's number, which only the commit generates: a read of the act's lines leaves the name out
	models: {
		...base.models,
		lines: {
			description: 'A line',
			record_label: "record.order.number + ' · ' + record.label",
			fields: { label: { kind: 'text' }, amount: { kind: 'decimal', scale: 2 } }
		}
	},
	exposures: {
		...base.exposures,
		orders: {
			queries: {
				default: {
					orders: { fields: 'all' },
					'orders.lines': { fields: 'all' },
					'orders.tags': { fields: 'all' }
				}
			},
			create: {
				columns: { orders: ['title', 'note', 'status'], 'orders.lines': lineCols },
				transform: true
			},
			update: {
				columns: { orders: ['title', 'note', 'status'], 'orders.lines': lineCols },
				transform: true
			},
			delete: {}
		},
		lines: {
			...base.exposures.lines,
			queries: { default: { lines: { fields: 'all' } } },
			create: { columns: { lines: ['order', ...lineCols] }, transform: true },
			update: { columns: { lines: lineCols } },
			delete: {}
		},
		tags: {
			queries: { default: { tags: { fields: 'all' } } },
			create: { columns: { tags: ['name'] }, transform: true }
		}
	}
};
const cat = catalog(manifest);
const Changes = Schema.Array(Schema.Struct({ set: Schema.Record(Schema.String, Schema.Json) }));
const Seen = Schema.Struct({
	orders: Schema.Struct({
		rows: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String }))
	}),
	lines: Schema.Struct({
		rows: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				label: Schema.String,
				amount: Schema.String,
				order: Schema.String
			})
		)
	})
});
type Seen = typeof Seen.Type;

const fixture = Effect.gen(function* () {
	const { db } = yield* open(manifest);
	const seen: Seen[] = [];
	/** `tags.create` reads orders and lines as the act leaves them, in one request; `orders` upper-cases its title and a create fills its note. */
	const invoke = (inv: Invocation, bridge: Bridge): Effect.Effect<GuestOutcome> =>
		Effect.gen(function* () {
			const changes = yield* Schema.decodeUnknownEffect(Changes)(inv.input).pipe(Effect.orDie);
			const sets = changes.map(({ set }) => set);
			if (inv.target === 'orders')
				return {
					kind: 'ok' as const,
					output: sets.map((set) =>
						typeof set['title'] === 'string'
							? {
									...set,
									title: set['title'].toUpperCase(),
									...(inv.kind === 'create'
										? { note: set['note'] ?? `filled:${set['title']}` }
										: {})
								}
							: set
					)
				};
			if (inv.target === 'lines') {
				const orders = yield* read(cat, 'orders', {
					all: true,
					select: { title: true, note: true }
				}).pipe(Effect.mapError(from_store), Effect.orDie);
				const [answer] = yield* bridge.cross([
					{
						_tag: 'read',
						read: { kind: 'request', roots: [{ root: 'orders', read: orders, prospective: true }] }
					}
				]);
				if (answer?.ok !== true || !Predicate.isObject(answer.value))
					return { kind: 'refused' as const, message: JSON.stringify(answer) };
				const ParentOrders = Schema.Struct({
					orders: Schema.Struct({
						rows: Schema.Array(
							Schema.Struct({ id: Schema.String, note: Schema.NullOr(Schema.String) })
						)
					})
				});
				const { orders: parentOrders } = yield* Schema.decodeUnknownEffect(ParentOrders)(
					answer.value
				).pipe(Effect.orDie);
				for (const set of sets) {
					const parent = parentOrders.rows.find((r) => r.id === set['order']);
					if (set['label'] === 'needs-filled' && parent?.note !== 'filled:FilledParent')
						return {
							kind: 'refused' as const,
							message: `missing filled note: ${String(parent?.note)}`
						};
				}
				return { kind: 'ok' as const, output: sets };
			}
			const orders = yield* read(cat, 'orders', { all: true, select: { title: true } }).pipe(
				Effect.mapError(from_store),
				Effect.orDie
			);
			const lines = yield* read(cat, 'lines', {
				all: true,
				select: { label: true, amount: true, order: true }
			}).pipe(Effect.mapError(from_store), Effect.orDie);
			const [answer] = yield* bridge.cross([
				{
					_tag: 'read',
					read: {
						kind: 'request',
						roots: [
							{ root: 'orders', read: orders, prospective: true },
							{ root: 'lines', read: lines, prospective: true }
						]
					}
				}
			]);
			if (answer?.ok !== true || !Predicate.isObject(answer.value))
				return { kind: 'refused' as const, message: JSON.stringify(answer) };
			seen.push(yield* Schema.decodeUnknownEffect(Seen)(answer.value).pipe(Effect.orDie));
			return { kind: 'ok' as const, output: sets };
		});
	const guest: GuestShape = with_each({
		invoke,
		invokeProgram: () => Effect.die('The fixture invokes native callbacks only.')
	});
	let serial = 0;
	const acts = (list: ActsRequest['acts']) => {
		const at = serial++;
		return acts_on({ manifest, db, guest, bridge: bridge_on(db, manifest) })({
			name: list.map((act) => `${act.model}.${act.verb}`).join(','),
			acts: list,
			from: 'Client',
			key: `siblings-${at}`,
			invocationId: `siblings-${at}`,
			issuedAt: NOW,
			authority: admin,
			bindings: { now: NOW, today: TODAY, tz: 'UTC' }
		});
	};
	/** The id the one-row act created. */
	const created = (list: ActsRequest['acts']) =>
		Effect.gen(function* () {
			const { outcome } = yield* acts(list);
			if (outcome.kind !== 'committed') return yield* Effect.die(JSON.stringify(outcome));
			const id = outcome.records[0]?.id;
			if (id === undefined) return yield* Effect.die('The act created no row.');
			return id;
		});
	return { db, seen, acts, created };
});
const label = (rows: Seen['lines']['rows']) =>
	rows
		.map((row) => ({ label: row.label, amount: Number(row.amount) }))
		.sort((a, b) => a.label.localeCompare(b.label));

describe('an as_of act read across the keys of one act', () => {
	it.effect("sees every other key's create, update and delete, each as it was written", () =>
		Effect.gen(function* () {
			const { db, seen, acts, created } = yield* fixture;
			const order = yield* created([
				{ model: 'orders', verb: 'create', input: [{ title: 'Old' }] }
			]);
			const gone = yield* created([
				{ model: 'lines', verb: 'create', input: [{ order, label: 'gone', amount: '1' }] }
			]);
			const kept = yield* created([
				{ model: 'lines', verb: 'create', input: [{ order, label: 'kept', amount: '2' }] }
			]);
			// the reading key comes first: the keys after it are planned at once, never before it
			const { outcome } = yield* acts([
				{ model: 'tags', verb: 'create', input: [{ name: 'reader' }] },
				{ model: 'orders', verb: 'update', input: [{ target: order, set: { title: 'New' } }] },
				{ model: 'lines', verb: 'delete', input: [{ target: gone }] },
				{ model: 'lines', verb: 'update', input: [{ target: kept, set: { amount: '5' } }] },
				{ model: 'lines', verb: 'create', input: [{ order, label: 'added', amount: '3' }] }
			]);
			expect(outcome.kind).toBe('committed');
			expect(seen).toHaveLength(1);
			const [act] = seen;
			// the update as written: its own callback upper-cases it after the reader staged it
			expect(act?.orders.rows.map((row) => row.title)).toEqual(['New']);
			expect(label(act?.lines.rows ?? [])).toEqual([
				{ label: 'added', amount: 3 },
				{ label: 'kept', amount: 5 }
			]);
			const [titles] = yield* db.read([{ text: 'SELECT title FROM orders', params: [] }]);
			expect(titles?.rows).toEqual([{ title: 'NEW' }]);
		})
	);

	it.effect(
		'sees the later keys of an act planned in order, which name the rows it creates under minted ids',
		() =>
			Effect.gen(function* () {
				const { seen, acts } = yield* fixture;
				const minted = '0199a000-0000-7000-8000-0000000000f1';
				// a writer-minted id plans the batch in order: the reader, first, still reads both keys after it
				const { outcome } = yield* acts([
					{ model: 'tags', verb: 'create', input: [{ name: 'reader' }] },
					{ model: 'orders', verb: 'create', input: [{ id: minted, title: 'Minted' }] },
					{
						model: 'lines',
						verb: 'create',
						input: [{ order: minted, label: 'child', amount: '4' }]
					}
				]);
				expect(outcome.kind).toBe('committed');
				expect(seen).toHaveLength(1);
				const [act] = seen;
				expect(act?.orders.rows).toEqual([{ id: minted, title: 'Minted' }]);
				expect(act?.lines.rows.map((row) => ({ label: row.label, order: row.order }))).toEqual([
					{ label: 'child', order: minted }
				]);
			})
	);

	it.effect(
		'sees an earlier key’s post-transform values when planned in order after a writer-minted create',
		() =>
			Effect.gen(function* () {
				const { seen, acts } = yield* fixture;
				const minted = '0199a000-0000-7000-8000-0000000000f2';
				// `orders.create` runs first and upper-cases `title`; the later sibling `tags.create` reads that post-transform value
				const { outcome } = yield* acts([
					{ model: 'orders', verb: 'create', input: [{ id: minted, title: 'Minted' }] },
					{
						model: 'lines',
						verb: 'create',
						input: [{ order: minted, label: 'child', amount: '4' }]
					},
					{ model: 'tags', verb: 'create', input: [{ name: 'reader-after' }] }
				]);
				expect(outcome.kind).toBe('committed');
				expect(seen).toHaveLength(1);
				const [act] = seen;
				expect(act?.orders.rows).toEqual([{ id: minted, title: 'MINTED' }]);
				expect(act?.lines.rows.map((row) => ({ label: row.label, order: row.order }))).toEqual([
					{ label: 'child', order: minted }
				]);
			})
	);

	it.effect(
		'in an ordered batch, a later key sees columns filled by an earlier key transform',
		() =>
			Effect.gen(function* () {
				const { db, acts } = yield* fixture;
				const minted = '0199a000-0000-7000-8000-0000000000f2';
				const { outcome } = yield* acts([
					{ model: 'orders', verb: 'create', input: [{ id: minted, title: 'FilledParent' }] },
					{
						model: 'lines',
						verb: 'create',
						input: [{ order: minted, label: 'needs-filled', amount: '9' }]
					}
				]);
				expect(outcome.kind).toBe('committed');
				const [orders] = yield* db.read([
					{ text: 'SELECT note FROM orders WHERE id = $1', params: [minted] }
				]);
				expect(orders?.rows).toEqual([{ note: 'filled:FilledParent' }]);
			})
	);
});
