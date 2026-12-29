// The one wire shape per kind, both ways: a decimal is its exact text, a date and an instant their ISO text,
// a period `{ from, to }` / `{ start, end }` of those. An act takes exactly what q, live, the callback's `before` and
// `ctx.query`, an aggregate and a seed load give back.
import { describe, expect, it } from '@effect/vitest';
import { afterAll } from 'vitest';
import { Context, Deferred, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { ActOutcome as Outcome } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { aggregate } from '@norbital-ai/store';
import type { Frame } from '../src/protocol/wire.ts';
import { from_store } from '../src/protocol/errors.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { Live, Reads } from '../src/engine/services.ts';
import { act_reply, q_reply, route_fixture } from './support/route-fixture.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';

const columns = ['name', 'amount', 'day', 'at', 'span', 'slot', 'notes'];
const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		items: {
			description: 'An item',
			record_label: 'record.name',
			fields: {
				name: { kind: 'text' },
				amount: { kind: 'decimal', scale: 2 },
				day: { kind: 'date' },
				at: { kind: 'instant' },
				span: { kind: 'period', of: 'date' },
				slot: { kind: 'period', of: 'instant', optional: true },
				notes: { kind: 'json', optional: true },
				seen: { kind: 'json', optional: true }
			}
		}
	},
	relationships: {},
	exposures: {
		items: {
			queries: { default: { items: { fields: 'all' } } },
			create: { columns: { items: columns } },
			update: { columns: { items: columns } }
		}
	},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;

/** An update callback records the stored row beside its set and through one batched workspace query. */
const guest =
	program(`export default { model: { items: { bodies: { update: function* (changes, ctx) {
	const shape = (r) => r === null ? null : { amount: String(r.amount), day: r.day, at: r.at, span: r.span, slot: r.slot };
	const page = yield* ctx.query.items({ name: 'default', where: { id: { in: changes.map(({ before }) => before.id) } } });
	const rows = new Map(page.rows.map((row) => [row.id, row]));
	return changes.map(({ before, set }) => ({ ...set, seen: { before: shape(before), query: shape(rows.get(before.id) ?? null) } }));
} } } } };`);

const input = {
	name: 'a',
	amount: '1.50',
	day: '2026-01-02',
	at: '2026-01-02T03:04:05.000Z',
	span: { from: '2026-01-01', to: null },
	slot: { start: '2026-01-02T09:00:00.000Z', end: null },
	notes: { price: '2.00', on: '2026-03-01' }
} satisfies { readonly [field: string]: Json };
const ID = '0199a000-0000-7000-8000-0000000000a1';
const committed = (o: Outcome) => {
	if (o.kind !== 'committed') throw new Error(JSON.stringify(o));
	return o;
};

const Row = Schema.Record(Schema.String, Schema.Json);
/** A seeded row as a seed pack holds it: a decimal as its exact text. */
const seeded = Schema.decodeUnknownSync(Schema.fromJsonString(Row))(
	JSON.stringify({ id: ID, ...input, amount: '1.50' })
);
// One workspace for the file: the seed pack holds one row, and the update exposure runs the recording callback.
const open = Effect.fn('Test.wireCodec')(function* () {
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest: {
				...manifest,
				exposures: {
					items: {
						...manifest.exposures.items,
						update: { ...manifest.exposures.items.update, transform: true }
					}
				}
			},
			guest: yield* guest,
			transforms: ['items.update'],
			seed: { items: [seeded] }
		})
	);
	const t = Context.get(context, TestWorkspace),
		route = yield* route_fixture(context),
		authority = (yield* t.as(t.admin)).authority;
	const act = (acts: Readonly<Record<string, Json>>) =>
		act_reply(route, authority, { acts, issued_at: t.clock.now() }).pipe(
			Effect.map((reply) => reply.outcome)
		);
	const get = (id: string) =>
		q_reply(route, authority, {
			reads: [{ m: 'view', a: [{ items: { where: { id: { eq: id } } } }] }]
		}).pipe(
			Effect.flatMap((reply) =>
				Schema.decodeUnknownEffect(
					Schema.Struct({ items: Schema.Struct({ rows: Schema.Array(Row) }) })
				)(reply.answers[0])
			),
			Effect.map((answer) => answer.items.rows[0] ?? null)
		);
	return { t, context, route, authority, act, get };
});
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const shared = Effect.runSync(Effect.cached(open().pipe(Scope.provide(fileScope))));
const createdId = (outcome: Outcome) => {
	const first = committed(outcome).records[0];
	if (first === undefined) throw new Error('The create returned no record');
	return first.id;
};

describe('wire codec: one shape per kind, both ways', () => {
	it.live('an aggregate keys a date bucket by its ISO day and sums to decimal text', () =>
		Effect.gen(function* () {
			const a = yield* shared; // before any act: the seeded row alone
			const reads = Context.get(a.context, Reads);
			const [page] = yield* reads.run(
				[
					yield* aggregate(catalog_of(manifest), 'items', {
						by: [{ month: 'day' }],
						count: true,
						sum: ['amount'],
						all: true
					}).pipe(Effect.mapError(from_store))
				],
				{ as: 'workspace' },
				{ now: a.t.clock.now(), today: a.t.clock.now().slice(0, 10), tz: 'UTC' }
			);
			expect(page).toMatchObject({
				rows: [{ key: { day: '2026-01-01' }, count: 1, sum: { amount: '1.50' } }]
			});
		})
	);
	it.live('an aggregate counts a period by the unit it starts in and measures its ends', () =>
		Effect.gen(function* () {
			const { route, authority } = yield* shared;
			const { answers } = yield* q_reply(route, authority, {
				reads: [
					{
						m: 'view',
						a: [
							{
								items: {
									aggregate: {
										count: true,
										by: [{ month: 'slot' }, 'span.from'],
										min: ['slot.start', 'span.to']
									}
								}
							}
						]
					},
					{
						m: 'view',
						a: [{ items: { aggregate: { max: ['slot.start', 'slot.end', 'span.from'] } } }]
					},
					// (a period is as early, and as late, as its start)
					{ m: 'view', a: [{ items: { aggregate: { min: ['slot'], max: ['span'] } } }] }
				]
			});
			const start = '2026-01-02T09:00:00.000Z';
			expect(answers).toEqual([
				{
					items: {
						rows: [
							{
								key: { slot: '2026-01-01', 'span.from': '2026-01-01' },
								count: 1,
								min: { 'slot.start': start, 'span.to': null }
							}
						],
						next: null
					}
				},
				{ items: { max: { 'slot.start': start, 'slot.end': null, 'span.from': '2026-01-01' } } },
				{ items: { min: { slot: start }, max: { span: '2026-01-01' } } }
			]);
		})
	);
	it.live('a seed pack written from plain values loads back as the read shape', () =>
		Effect.gen(function* () {
			expect(seeded['amount']).toEqual('1.50');
			expect(yield* (yield* shared).get(ID)).toMatchObject(input);
		})
	);
	it.live('date both ways: q gives back exactly what act took and the read row goes back in', () =>
		Effect.gen(function* () {
			const a = yield* shared;
			const id = createdId(yield* a.act({ 'items.create': [input] }));
			const row = yield* a.get(id);
			if (row === null) throw new Error('Missing created row');
			expect(row).toMatchObject(input);
			committed(
				yield* a.act({
					'items.update': [
						{
							target: row,
							set: Object.fromEntries(columns.map((f) => [f, row[f] ?? null]))
						}
					]
				})
			);
			expect(yield* a.get(id)).toMatchObject(input);
		})
	);
	it.live('the callback reads the same shapes through before and ctx.query', () =>
		Effect.gen(function* () {
			const a = yield* shared;
			const id = createdId(yield* a.act({ 'items.create': [input] }));
			const before = yield* a.get(id);
			if (before === null) throw new Error('Missing created row');
			committed(yield* a.act({ 'items.update': [{ target: before, set: { name: 'b' } }] }));
			const shape = {
				amount: '1.50',
				day: input.day,
				at: input.at,
				span: input.span,
				slot: input.slot
			};
			expect((yield* a.get(id))?.['seen']).toEqual({ before: shape, query: shape });
		})
	);
	it.live('a read sorts by where a period starts, page after page', () =>
		Effect.gen(function* () {
			const { route, authority, act } = yield* shared;
			const at = (name: string, from: string, start: string | null) => ({
				...input,
				name,
				span: { from, to: null },
				slot: start === null ? null : { start, end: null }
			});
			committed(
				yield* act({
					'items.create': [
						at('second', '2026-05-02', '2026-05-02T09:00:00.000Z'),
						at('unplanned', '2026-05-04', null),
						at('first', '2026-05-01', '2026-05-01T09:00:00.000Z'),
						at('third', '2026-05-03', '2026-05-02T10:00:00.000Z')
					]
				})
			);
			const NamesPage = Schema.Struct({
				items: Schema.Struct({
					rows: Schema.Array(Schema.Struct({ name: Schema.String })),
					next: Schema.NullOr(Schema.String)
				})
			});
			const names = Effect.fnUntraced(function* (order_by: Json) {
				const seen: string[] = [];
				const pages: (string | null)[] = [null];
				for (const after of pages) {
					const reply = yield* q_reply(route, authority, {
						reads: [
							{
								m: 'view',
								a: [
									{
										items: {
											fields: ['name'],
											where: { name: { in: ['first', 'second', 'third', 'unplanned'] } },
											order_by,
											limit: 1,
											...(after === null ? {} : { after })
										}
									}
								]
							}
						]
					});
					const { items } = yield* Schema.decodeUnknownEffect(NamesPage)(reply.answers[0]);
					seen.push(...items.rows.map((row) => row.name));
					if (items.next !== null) pages.push(items.next);
				}
				return seen;
			});
			expect(yield* names({ span: 'asc' })).toEqual(['first', 'second', 'third', 'unplanned']);
			expect(yield* names({ slot: 'asc' })).toEqual(['first', 'second', 'third', 'unplanned']);
			expect(yield* names({ slot: 'desc' })).toEqual(['unplanned', 'third', 'second', 'first']);
		})
	);
	it.live('a live delta carries the shapes a read gives', () =>
		Effect.gen(function* () {
			const a = yield* shared;
			const live = Context.get(a.context, Live);
			const frames: Frame[] = [],
				ready = yield* Deferred.make<string>(),
				received = yield* Queue.unbounded<Frame>();
			yield* live.connect(a.authority).pipe(
				Stream.runForEach((frame) =>
					Effect.sync(() => {
						frames.push(frame);
						Queue.offerUnsafe(received, frame);
						if (frame.t === 'hello') Deferred.doneUnsafe(ready, Effect.succeed(frame.conn));
					})
				),
				Effect.forkScoped
			);
			const conn = yield* Deferred.await(ready);
			const select = Object.fromEntries(columns.map((f) => [f, true]));
			yield* live.register(conn, 'items', {
				read: yield* lower_read(manifest, 'read', ['items', { all: true, select }])
			});
			committed(yield* a.act({ 'items.create': [input] }));
			yield* live.settled;
			let last = frames.filter((frame) => frame.t === 'delta').at(-1);
			while (last === undefined) {
				yield* Queue.take(received);
				last = frames.filter((frame) => frame.t === 'delta').at(-1);
			}
			expect(last.ops).toMatchObject([{ op: 'upsert', row: input }]);
		})
	);
});
