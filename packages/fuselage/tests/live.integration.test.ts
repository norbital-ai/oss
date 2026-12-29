// The browser path end to end on PGlite: $fuselage → fetch → the /__fuselage handler → engine → live hub → SSE → $fuselage.
// One guarantee per test. Two cells, each shared by its suite in order: a test reads only the
// rows it wrote, or compares a view with a fresh read.
import { randomUUID } from 'node:crypto';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { expect, layer } from '@effect/vitest';
import {
	Context,
	Deferred,
	Effect,
	FiberSet,
	Layer,
	Predicate,
	Queue,
	Schema,
	Stream
} from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { SqlReadCapture, type SqlReadCaptureService } from '../src/engine/db/tenant-db.ts';
import { EngineLive } from '../src/engine/host.ts';
import { Agents, Live, Reads, Callables, type LiveView } from '../src/engine/services.ts';
import { q_reply, route_fixture } from './support/route-fixture.ts';
import { sse } from './support/live-fuselage.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import type { Json } from '../src/decl/values.ts';
import { create_fuselage, patched } from '../src/page/fuselage.ts';
import type { ActOutcome as Outcome, Authority } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import type { Frame } from '../src/protocol/wire.ts';
import type { ReadIR } from '../src/protocol/reads.ts';
import { captureRows } from '../src/engine/db/captured.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { Chain, noticeInsert } from '../src/engine/write/sql.ts';
import { runPiece } from '../src/engine/runs/rows.ts';
import { ACME, callbacks, guest, manifest as base, seed, SHADY } from './engine-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { finance: { name: 'Finance', policies: [] } };

const present = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};

const NOW = '2026-09-25T10:00:00.000Z';
const manifest = base;
const rep = present(base.policies['rep']);
const repOrders = present(rep.grants['orders']);
/** Orders without a write `check`: no grant routes them to approval, so a committed image carries every field a read
 * would (`$approval` is read, never in an image) and a hit patches from it. */
const imaged: EngineManifest = {
	...manifest,
	policies: {
		...manifest.policies,
		rep: {
			...rep,
			grants: { ...rep.grants, orders: { ...repOrders, create: {}, update: {}, delete: {} } }
		}
	}
};
const bindings = () => ({ now: NOW, today: NOW.slice(0, 10), tz: 'UTC' });
const Row = Schema.Record(Schema.String, Schema.Json);
const Rows = Schema.Struct({ rows: Schema.Array(Row) });
const BrowserPage = Schema.Struct({
	rows: Schema.Array(Row),
	next: Schema.NullOr(Schema.String)
});
const Captures = Schema.Array(
	Schema.Struct({
		model: Schema.String,
		id: Schema.String,
		op: Schema.Literals(['create', 'update', 'delete']),
		revision: Schema.Number,
		transaction: Schema.String,
		old: Schema.NullOr(Row),
		new: Schema.NullOr(Row),
		cause: Schema.Literals(['direct', 'cascade', 'derived', 'erased'])
	})
);

const cellOf = (m: EngineManifest, source: string) =>
	Effect.gen(function* () {
		let reads = 0;
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest: m,
				guest: yield* program(source),
				seed,
				now: NOW
			})
		);
		const t = Context.get(context, TestWorkspace),
			live = Context.get(context, Live),
			writes = Context.get(context, Callables),
			queries = Context.get(context, Reads),
			agents = Context.get(context, Agents),
			route = yield* route_fixture(context);
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		const nativeQuery = queries.run;
		const countedQuery: typeof queries.run = (...args: Parameters<typeof queries.run>) =>
			Effect.gen(function* () {
				const previous = yield* SqlReadCapture;
				const capture: SqlReadCaptureService = {
					read: (statements, execute) => {
						const counted: typeof execute = (sql) =>
							Effect.suspend(() => {
								reads += sql.length;
								return execute(sql);
							});
						return previous === undefined
							? counted(statements)
							: previous.read(statements, counted);
					}
				};
				return yield* nativeQuery(...args).pipe(Effect.provideService(SqlReadCapture, capture));
			});
		// counted for the cell's life (a spy would be restored before each test of the shared suite)
		const own = { configurable: true, writable: true };
		Object.defineProperty(queries, 'run', { ...own, value: countedQuery });
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => Object.defineProperty(queries, 'run', { ...own, value: nativeQuery }))
		);
		const rep = (yield* t.as(t.member(['rep']))).authority;
		const run = yield* FiberSet.makeRuntimePromise().pipe(Effect.provide(context));
		const fetch: typeof globalThis.fetch = (input, init) => {
			const request = new Request(
				new URL(
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
					'http://cell'
				),
				input instanceof Request ? input : init
			);
			return run(route.handle(rep, request), { signal: request.signal });
		};
		// a client per test, closed with the test's scope: a shared one keeps its views live into the next test
		const client = Effect.gen(function* () {
			const openStream = yield* sse((url) =>
				route.handle(rep, new Request(new URL(url, 'http://cell')))
			).pipe(Effect.provide(context));
			const created = yield* create_fuselage({
				operation_outputs: { automations: {} },
				actor: null,
				policies: [],
				locale: 'en',
				base: 'http://cell',
				fetch,
				open_stream: openStream
			}).pipe(Effect.provide(context));
			const fuselage = {
				...created,
				act: (...args: Parameters<typeof created.native_act>) =>
					created.native_act(...args).pipe(Effect.provide(context))
			};
			const orders = () =>
				Effect.gen(function* () {
					const seen: (readonly Readonly<Record<string, unknown>>[])[] = [],
						answered = yield* Queue.unbounded<typeof BrowserPage.Type>();
					let current: typeof BrowserPage.Type | undefined;
					yield* fuselage
						.observe({ read: { m: 'view', a: [{ orders: {} }] } }, Schema.Unknown)
						.pipe(
							Stream.runForEach((answer) =>
								Effect.gen(function* () {
									const page = Predicate.hasProperty(answer, 'orders') ? answer.orders : undefined;
									if (!Schema.is(BrowserPage)(page)) throw new Error('Invalid live order page');
									current = page;
									seen.push(page.rows);
									yield* Queue.offer(answered, page);
								})
							),
							Effect.forkScoped
						);
					yield* Queue.take(answered);
					return {
						seen,
						rows: () => {
							if (current === undefined) throw new Error('Missing live order page');
							return current.rows;
						}
					};
				});
			return { fuselage, orders, shell: shell_api(fetch, { base: 'http://cell' }) };
		});
		const flushes: (() => Effect.Effect<void>)[] = [];
		const watcher = (authority: Authority) =>
			Effect.gen(function* () {
				const held = new Map<string, Json | undefined>(),
					frames: Frame[] = [],
					received = yield* Queue.unbounded<Frame>(),
					hello = yield* Deferred.make<string>();
				yield* live.connect(authority).pipe(
					Stream.runForEach((frame) =>
						Effect.gen(function* () {
							frames.push(frame);
							if (frame.t === 'answer') held.set(frame.view, frame.value);
							if (frame.t === 'delta')
								held.set(frame.view, patched(held.get(frame.view), frame.ops, 'page'));
							yield* Queue.offer(received, frame);
							if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
						})
					),
					Effect.forkScoped
				);
				const conn = yield* Deferred.await(hello);
				const flush = () =>
					Effect.gen(function* () {
						const v = yield* live.v;
						yield* live.reached(authority);
						while (!frames.some((frame) => 'v' in frame && frame.v >= v))
							yield* Queue.take(received);
					});
				flushes.push(flush);
				// a closed watcher's stream ends: `settled` stops waiting on it
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => void flushes.splice(flushes.indexOf(flush), 1))
				);
				return { conn, held, frames, received };
			});
		const register = (
			watch: Effect.Success<ReturnType<typeof watcher>>,
			view: string,
			read: LiveView
		) =>
			Effect.gen(function* () {
				yield* live.register(watch.conn, view, read);
				while (!watch.frames.some((frame) => frame.t === 'answer' && frame.view === view))
					yield* Queue.take(watch.received);
			});
		const settled = Effect.gen(function* () {
			yield* live.settled;
			for (const flush of flushes) yield* flush();
		});
		const write = (
			authority: Authority,
			verb: 'create' | 'update' | 'delete',
			input: readonly Json[]
		) =>
			Effect.gen(function* () {
				const result = yield* writes.acts(
					one_act({
						model: 'orders',
						verb,
						input,
						key: randomUUID(),
						issuedAt: NOW,
						authority,
						bindings: bindings(),
						invocationId: randomUUID()
					})
				);
				expect(result.outcome.kind).toBe('committed');
				yield* settled;
				if (result.outcome.kind !== 'committed') throw new Error(JSON.stringify(result.outcome));
				return result.outcome.records.map((record) => record.id);
			});
		// another cell's writer: its commits never reach this cell's live lane on their own
		const another = yield* Layer.build(
			EngineLive(m).pipe(
				Layer.provide(Layer.mergeAll(BunCrypto.layer, Layer.succeedContext(context)))
			)
		).pipe(Effect.map((context) => Context.get(context, Callables)));
		const other = () => Effect.succeed(another);
		return {
			t,
			context,
			route,
			client,
			rep,
			live,
			writes,
			queries,
			agents,
			count: {
				get reads() {
					return reads;
				},
				reset: () => {
					reads = 0;
				}
			},
			watcher,
			register,
			settled,
			write,
			other
		};
	});
const kind = (o: Pick<Outcome, 'kind'>) => o.kind;
class Cell extends Context.Service<Cell, Effect.Success<ReturnType<typeof cellOf>>>()(
	'test/LiveCell'
) {}
const cell = Cell;
const b = () => bindings();
const titled = <R extends Readonly<Record<string, unknown>>>(
	rows: readonly R[],
	title: string
): R => present(rows.find((r) => r['title'] === title));

// rep's create check approves a row titled 'held'; the create transform refuses a blocked customer
const check = 'create: { verdict: function* (changes, ctx) {';
const approving = guest.source.replace(
	check,
	`${check} if (changes.some(({ after }) => after.title === 'held')) return ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] });`
);
layer(Layer.effect(Cell, cellOf(callbacks, approving)), {
	excludeTestServices: true
})('optimistic writes on PGlite', (it) => {
	it.effect('a refused optimistic write painted while in flight and leaves no painted row', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { client } = yield* cell;
				const { fuselage, orders } = yield* client;
				const view = yield* orders();
				const o = yield* fuselage
					.act({ 'orders.create': [{ title: 'shady', region: 'north', customer: SHADY }] })
					.pipe(Effect.flip);
				expect(o).toMatchObject({
					_tag: 'ActRefused',
					message: 'Shady is blocked',
					field: 'customer'
				});
				expect(view.seen.some((rows) => rows.some((r) => r['title'] === 'shady'))).toBe(true);
				expect(view.rows()).toEqual([]);
			})
		)
	);

	it.effect('a 202 puts the held row on the live read at once, carrying its `$approval`', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, client } = yield* cell;
				const { fuselage, orders } = yield* client;
				const view = yield* orders();
				expect(
					yield* fuselage.act({
						'orders.create': [{ title: 'held', region: 'north', customer: ACME }]
					})
				).toMatchObject({ kind: 'pending_approval', records: [{ model: 'orders' }] });
				expect(view.rows()).toMatchObject([
					{
						title: 'held',
						$approval: {
							status: 'Pending',
							step: 0,
							steps: [{ name: 'Finance', teams: ['finance'], users: [] }]
						}
					}
				]);
				expect(
					(yield* t.db.read([
						{ text: "SELECT title FROM orders WHERE title = 'held'", params: [] }
					]))[0]?.rows
				).toEqual([{ title: 'held' }]);
			})
		)
	);
});

// Orders without a write `check` (`imaged`): a committed image carries every field a read would.
layer(Layer.effect(Cell, cellOf(imaged, guest.source)), { excludeTestServices: true })(
	'live + protocol + $fuselage on PGlite',
	(it) => {
		it.effect(
			'an act resolves only once its committed row is on the live read; await q reads once',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { client } = yield* cell;
						const { fuselage, orders } = yield* client;
						const view = yield* orders();
						expect(
							kind(
								yield* fuselage.act({
									'orders.create': [{ title: 'desk', region: 'north', customer: ACME }]
								})
							)
						).toBe('committed');
						expect(view.rows().map((r) => r['title'])).toEqual(['desk']);
						const id = String(present(view.rows()[0])['id']);
						expect(id).not.toMatch(/^pending:/);
						expect(
							yield* fuselage.native_query(
								{ m: 'view', a: [{ orders: { where: { id: { eq: id } } } }] },
								Schema.Unknown
							)
						).toMatchObject({ orders: { rows: [{ title: 'desk' }] } });
						expect(
							yield* fuselage
								.native_query({ m: 'view', a: [{ nope: {} }] }, Schema.Unknown)
								.pipe(Effect.flip)
						).toMatchObject({
							code: expect.any(String)
						});
					})
				)
		);

		it.effect(
			'an update carries the revision the page read; a row that moved since is conflict and the paint lifts',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { client, rep, other } = yield* cell;
						const { fuselage, orders } = yield* client;
						const view = yield* orders();
						yield* fuselage.act({
							'orders.create': [{ title: 'raced', region: 'north', customer: ACME }]
						});
						const target = titled(view.rows(), 'raced');
						const id = String(target['id']);
						const moved = yield* (yield* other()).acts(
							one_act({
								model: 'orders',
								verb: 'update',
								input: [{ target: id, set: { title: 'moved' } }],
								key: randomUUID(),
								issuedAt: NOW,
								authority: rep,
								bindings: bindings(),
								invocationId: randomUUID()
							})
						);
						expect(kind(moved.outcome)).toBe('committed');
						expect(
							yield* fuselage
								.act({ 'orders.update': [{ target, set: { title: 'mine' } }] })
								.pipe(Effect.flip)
						).toMatchObject({ _tag: 'ActConflict' });
						expect(present(view.rows().find((r) => r['id'] === id))['title']).toBe('raced');
					})
				)
		);

		it.effect("a committed act reaches a view as a delta stamped with the act's sequence", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, rep, writes, watcher, register, settled } = yield* cell;
					const w = yield* watcher(rep);
					yield* register(w, 'orders', {
						read: yield* lower_read(manifest, 'read', [
							'orders',
							{ all: true, select: { title: true } }
						])
					});
					const r = yield* writes.acts(
						one_act({
							model: 'orders',
							verb: 'create',
							input: [{ title: 'stamped', region: 'north', customer: ACME }],
							key: randomUUID(),
							issuedAt: t.clock.now(),
							authority: rep,
							bindings: b(),
							invocationId: randomUUID()
						})
					);
					expect(r.outcome.kind).toBe('committed');
					yield* settled;
					const last = w.frames.findLast((frame) => frame.t === 'delta');
					if (last?.t !== 'delta') throw new Error('Missing committed delta');
					expect(last.v).toBe(r.v);
					expect(last.ops).toEqual([
						expect.objectContaining({
							op: 'upsert',
							row: expect.objectContaining({ title: 'stamped' })
						})
					]);
				})
			)
		);

		it.effect(
			'the owner re-registers under a changed authority and is answered again; another member is refused',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, rep, route, watcher } = yield* cell;
						const w = yield* watcher(rep);
						let who: Authority = rep;
						const register = (view: string) =>
							route.handle(
								who,
								new Request('http://cell/__fuselage/live', {
									method: 'POST',
									headers: { 'content-type': 'application/json' },
									body: JSON.stringify({
										conn: w.conn,
										add: [{ view, read: { m: 'conversations', a: [] } }]
									})
								})
							);
						const answers = (view: string) =>
							w.frames.filter((frame) => frame.t === 'answer' && frame.view === view).length;
						const until = (done: () => boolean) =>
							Effect.gen(function* () {
								while (!done()) yield* Queue.take(w.received);
							});
						expect((yield* register('a')).status).toBe(200);
						yield* until(() => answers('a') === 1);
						// bound to a record: the authority (its key) changes, the identity does not
						if (rep.actor.kind !== 'member') throw new Error('Missing member');
						who = {
							...rep,
							key: `${rep.key}:bound`,
							actor: { ...rep.actor, party: { model: 'customers', id: 'c1' } }
						};
						expect((yield* register('b')).status).toBe(200);
						yield* until(() => answers('a') === 2 && answers('b') === 1);
						who = (yield* t.as(t.member(['rep']))).authority;
						expect((yield* register('c')).status).toBe(403);
					})
				)
		);

		it.effect('a commit that hits a simple view is patched with 0 view reads', () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { rep, live, queries, count, watcher, register, settled, other } = yield* cell;
					const w = yield* watcher(rep);
					const simple = yield* lower_read(manifest, 'read', [
						'orders',
						{ select: { title: true, status: true }, all: true }
					]);
					yield* register(w, 'simple', { read: simple });
					// another cell's writer commits; its RETURNING set is then routed through this hub alone
					const r = yield* (yield* other()).acts(
						one_act({
							model: 'orders',
							verb: 'create',
							input: [{ title: 'simple', region: 'north', customer: ACME }],
							key: randomUUID(),
							issuedAt: NOW,
							authority: rep,
							bindings: b(),
							invocationId: randomUUID()
						})
					);
					count.reset();
					live.publish(r.captured);
					yield* settled;
					expect(count.reads).toBe(0);
					expect(w.frames.at(-2)).toMatchObject({ t: 'delta', view: 'simple' });
					expect(w.held.get('simple')).toEqual(
						(yield* queries.run([simple], { as: 'caller', authority: rep }, b()))[0]
					);
				})
			)
		);

		it.effect(
			'a decimal and a roll-up sum keep their scale in the patch, with 0 reads (numerics cross the RETURNING image as text)',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { rep, live, queries, count, watcher, register, settled, other } = yield* cell;
						const w = yield* watcher(rep);
						const totals = yield* lower_read(manifest, 'read', [
							'orders',
							{ select: { title: true, total: true }, all: true }
						]);
						yield* register(w, 'totals', { read: totals });
						const r = yield* (yield* other()).acts(
							one_act({
								model: 'orders',
								verb: 'create',
								input: [
									{
										title: 'decimal',
										region: 'north',
										customer: ACME,
										lines: [
											{ label: 'a', amount: '1.20' },
											{ label: 'b', amount: '2.00' }
										]
									}
								],
								key: randomUUID(),
								issuedAt: NOW,
								authority: rep,
								bindings: b(),
								invocationId: randomUUID()
							})
						);
						// both rows keep their scale; capture order between them is not part of the contract
						expect(
							r.captured
								.filter((x) => x.model === 'lines')
								.map((x) => x.new?.['amount'])
								.sort()
						).toEqual(['1.20', '2.00']);
						count.reset();
						live.publish(r.captured);
						yield* settled;
						expect(count.reads).toBe(0);
						expect(
							titled(Schema.decodeUnknownSync(Rows)(w.held.get('totals')).rows, 'decimal')['total']
						).toEqual('3.20');
						expect(w.held.get('totals')).toEqual(
							(yield* queries.run([totals], { as: 'caller', authority: rep }, b()))[0]
						);
					})
				)
		);

		it.effect(
			"a change to a layer row refreshes the read request whose root holds it, under the root's policy alone",
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { rep, live, queries, watcher, register, settled, other } = yield* cell;
						const w = yield* watcher(rep);
						const tree = yield* lower_read(manifest, 'view', [
							{ orders: { fields: ['title'], lines: { fields: ['label', 'amount'] } } }
						]);
						const another = yield* other();
						const write = (model: string, verb: 'create' | 'update', input: readonly Json[]) =>
							another.acts(
								one_act({
									model,
									verb,
									input,
									key: randomUUID(),
									issuedAt: NOW,
									authority: rep,
									bindings: b(),
									invocationId: randomUUID()
								})
							);
						const made = yield* write('orders', 'create', [
							{
								title: 'layered',
								region: 'north',
								customer: ACME,
								lines: [{ label: 'a', amount: '1.00' }]
							}
						]);
						live.publish(made.captured);
						yield* settled;
						yield* register(w, 'tree', { read: tree });
						const line = present(made.captured.find((x) => x.model === 'lines'));
						// the line changes through its own access point; the view's root is the order that holds it
						const changed = yield* write('lines', 'update', [
							{ target: line.id, set: { amount: '2.50' } }
						]);
						live.publish(changed.captured);
						yield* settled;
						const held = Schema.decodeUnknownSync(Schema.Struct({ orders: Rows }))(
							w.held.get('tree')
						);
						expect(titled(held.orders.rows, 'layered')).toMatchObject({
							lines: [{ label: 'a', amount: '2.50' }]
						});
						expect(w.held.get('tree')).toEqual(
							(yield* queries.run([tree], { as: 'caller', authority: rep }, b()))[0]
						);
						// a root row the policy admits arrives with its count: the live total stays the read's
						const total = () =>
							Schema.decodeUnknownSync(
								Schema.Struct({ orders: Schema.Struct({ total: Schema.Number }) })
							)(w.held.get('tree')).orders.total;
						const before = total();
						const added = yield* write('orders', 'create', [
							{ title: 'counted', region: 'north', customer: ACME }
						]);
						live.publish(added.captured);
						yield* settled;
						expect(total()).toBe(before + 1);
						expect(w.held.get('tree')).toEqual(
							(yield* queries.run([tree], { as: 'caller', authority: rep }, b()))[0]
						);
					})
				)
		);

		it.effect(
			'connections holding one authority read a changed row once, however many hold its view',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { rep, live, queries, count, watcher, register, settled, other } = yield* cell;
						const tree = yield* lower_read(manifest, 'view', [
							{ orders: { fields: ['title'], lines: { fields: ['label', 'amount'] } } }
						]);
						const another = yield* other();
						const write = (model: string, verb: 'create' | 'update', input: readonly Json[]) =>
							another.acts(
								one_act({
									model,
									verb,
									input,
									key: randomUUID(),
									issuedAt: NOW,
									authority: rep,
									bindings: b(),
									invocationId: randomUUID()
								})
							);
						const made = yield* write('orders', 'create', [
							{
								title: 'shared',
								region: 'north',
								customer: ACME,
								lines: [{ label: 'a', amount: '1.00' }]
							}
						]);
						live.publish(made.captured);
						yield* settled;
						const line = present(made.captured.find((x) => x.model === 'lines'));
						const edit = (amount: string) =>
							Effect.gen(function* () {
								const changed = yield* write('lines', 'update', [
									{ target: line.id, set: { amount } }
								]);
								count.reset();
								live.publish(changed.captured);
								yield* settled;
								return count.reads;
							});
						const first = yield* watcher(rep);
						yield* register(first, 'tree', { read: tree });
						const alone = yield* edit('2.00');
						const more = [yield* watcher(rep), yield* watcher(rep)];
						for (const w of more) yield* register(w, 'tree', { read: tree });
						const together = yield* edit('3.00');
						expect(together).toBe(alone);
						const answer = (yield* queries.run([tree], { as: 'caller', authority: rep }, b()))[0];
						for (const w of [first, ...more]) expect(w.held.get('tree')).toEqual(answer);
					})
				)
		);

		it.effect(
			'a named root takes a one-row edit as that row alone, an insert and a delete with its total, each a fresh read',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { rep, live, queries, count, watcher, register, settled, write, other } =
							yield* cell;
						const note = randomUUID();
						const ids = yield* write(
							rep,
							'create',
							Array.from({ length: 7 }, (_, i) => ({
								title: `row ${i}`,
								region: 'north',
								customer: ACME,
								note
							}))
						);
						const w = yield* watcher(rep);
						const roots = yield* lower_read(manifest, 'view', [
							{
								orders: { fields: ['title'], where: { note: { eq: note } } },
								customers: { fields: ['name'] }
							}
						]);
						yield* register(w, 'roots', { read: roots });
						expect(w.held.get('roots')).toMatchObject({ orders: { total: 7 } });
						const another = yield* other();
						/** Another cell's writer commits; its RETURNING set is routed through this hub alone, with no read. */
						const commit = (verb: 'create' | 'update' | 'delete', input: readonly Json[]) =>
							Effect.gen(function* () {
								const r = yield* another.acts(
									one_act({
										model: 'orders',
										verb,
										input,
										key: randomUUID(),
										issuedAt: NOW,
										authority: rep,
										bindings: b(),
										invocationId: randomUUID()
									})
								);
								if (r.outcome.kind !== 'committed') throw new Error(JSON.stringify(r.outcome));
								count.reset();
								live.publish(r.captured);
								yield* settled;
								expect(count.reads).toBe(0);
								const frame = w.frames.at(-2);
								if (frame?.t !== 'delta' || frame.view !== 'roots')
									throw new Error('Missing named-root delta');
								// the client's image, the old one with the delta applied, is a fresh read at the same state
								expect(w.held.get('roots')).toEqual(
									(yield* queries.run([roots], { as: 'caller', authority: rep }, b()))[0]
								);
								return { frame, ids: r.outcome.records.map((record) => record.id) };
							});

						const target = present(ids[3]);
						const edit = yield* commit('update', [{ target, set: { title: 'edited' } }]);
						expect(edit.frame.ops).toEqual([
							{
								op: 'patch',
								path: ['orders'],
								id: target,
								set: expect.objectContaining({ title: 'edited' })
							}
						]);
						// the changed fields and bounded framing: no unchanged row, no other root
						const text = JSON.stringify(edit.frame);
						const edited = present(edit.frame.ops[0]);
						const bytes = (value: unknown) =>
							new TextEncoder().encode(JSON.stringify(value)).byteLength;
						expect(bytes(edit.frame)).toBeLessThanOrEqual(
							bytes(edited.op === 'patch' ? edited.set : null) + 200
						);
						for (const id of ids) if (id !== target) expect(text).not.toContain(id);
						expect(text).not.toContain('Acme');

						const added = yield* commit('create', [
							{ title: 'eighth', region: 'north', customer: ACME, note }
						]);
						expect(added.frame.ops).toEqual([
							{ op: 'meta', path: ['orders'], key: 'total', value: 8 },
							{
								op: 'upsert',
								path: ['orders'],
								index: expect.any(Number),
								row: expect.objectContaining({ id: added.ids[0], title: 'eighth' })
							}
						]);

						const removed = yield* commit('delete', [{ target: present(ids[0]) }]);
						expect(removed.frame.ops).toEqual([
							{ op: 'meta', path: ['orders'], key: 'total', value: 7 },
							{ op: 'remove', path: ['orders'], id: ids[0] }
						]);
					})
				)
		);

		it.effect(
			'the inbox refreshes its complete unread count and marks only committed arrivals',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, client, rep, live, queries, count, watcher, register, settled } =
							yield* cell;
						const { shell } = yield* client;
						if (rep.actor.kind !== 'member') throw new Error('Expected a member');
						const me = rep.actor.id;
						yield* t.db.write({
							text: `INSERT INTO sys_user (id, email, name) VALUES ($1, 'rep@acme.test', 'rep') ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, name=EXCLUDED.name`,
							params: [me]
						});
						const w = yield* watcher(rep);
						const inbox: ReadIR = { kind: 'inbox', model: 'sys_notification', member: me };
						yield* register(w, 'inbox', { read: inbox });
						const fresh = () =>
							queries
								.run([inbox], { as: 'caller', authority: rep }, b())
								.pipe(Effect.map(([answer]) => answer));
						expect(w.held.get('inbox')).toEqual({ rows: [], unread: 0 });
						const i18n = {
							title: { key: 'Your change was refused' },
							body: { key: 'sync.refusal.missing', values: { record: 'A-17' } }
						};
						// the one writer hands its inserted rows to the lane, as every writer's statement does
						const c = new Chain();
						noticeInsert(
							c,
							'n',
							[
								{
									id: 'n1',
									to: [{ user: me }],
									title: 'To you',
									body: 'A-17: No match.',
									i18n,
									attachments: []
								},
								{ id: 'n2', to: [{ team: 'nobody' }], title: 'Nobody', attachments: [] }
							],
							NOW,
							'true'
						);
						count.reset();
						live.publish(
							yield* Schema.decodeUnknownEffect(Captures)(
								(yield* t.db.write(c.sql(`${captureRows(c)} AS captured`))).rows[0]?.['captured']
							)
						);
						yield* settled;
						// the image patches the page and its unread counter: no re-read
						expect(count.reads).toBe(0);
						expect(w.frames.at(-2)).toMatchObject({
							view: 'inbox',
							arrivals: [{ id: `n1:${me}`, i18n }]
						});
						expect(Schema.decodeUnknownSync(Rows)(w.held.get('inbox')).rows).toMatchObject([
							{ id: `n1:${me}`, title: 'To you', i18n, read: false }
						]);
						expect(Schema.decodeUnknownSync(Rows)(w.held.get('inbox')).rows[0]).not.toHaveProperty(
							'recipient'
						);
						expect(w.held.get('inbox')).toEqual(yield* fresh());
						expect(w.held.get('inbox')).toMatchObject({ unread: 1 });
						// markRead publishes the member's changed rows: `read` flips without a reload
						expect(kind(yield* shell.mark_notices_read([`n1:${me}`]))).toBe('committed');
						yield* settled;
						expect(Schema.decodeUnknownSync(Rows)(w.held.get('inbox')).rows).toMatchObject([
							{ id: `n1:${me}`, read: true }
						]);
						expect(w.held.get('inbox')).toEqual(yield* fresh());
						expect(w.held.get('inbox')).toMatchObject({ unread: 0 });
						expect(w.frames.at(-2)).not.toHaveProperty('arrivals');
					})
				)
		);

		it.effect('a run reaches a runs view with the input its captured image leaves out', () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, live, queries, watcher, register, settled } = yield* cell;
					const admin = (yield* t.as(t.admin)).authority;
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('imaged', 'review', '{"rows":["a"]}', $1::timestamptz + interval '1 day', 'schedule', 0)`,
						params: [NOW]
					});
					const w = yield* watcher(admin);
					const runs: ReadIR = { kind: 'runs', model: 'sys_run', limit: 10, id: 'imaged' };
					yield* register(w, 'runs', { read: runs });
					const c = new Chain();
					runPiece(
						c,
						'started',
						`UPDATE sys_run SET state = 'running', attempts = 1, started_at = ${c.p(NOW)}::timestamptz WHERE id = 'imaged'`
					);
					const captured = yield* Schema.decodeUnknownEffect(Captures)(
						(yield* t.db.write(c.sql(`${captureRows(c)} AS captured`))).rows[0]?.['captured']
					);
					expect(
						captured.map((x) => [x.old, x.new].map((image) => image !== null && 'input' in image))
					).toEqual([[false, false]]);
					live.publish(captured);
					yield* settled;
					expect(Schema.decodeUnknownSync(Rows)(w.held.get('runs')).rows).toMatchObject([
						{ id: 'imaged', status: 'running', input: { rows: ['a'] } }
					]);
					const [fresh] = yield* queries.run([runs], { as: 'caller', authority: admin }, b());
					expect(w.held.get('runs')).toEqual(fresh);
				})
			)
		);

		it.effect('a runs read applies `where` on the host, before `limit` counts the runs', () =>
			Effect.gen(function* () {
				const { t, route, rep } = yield* cell;
				const admin = (yield* t.as(t.admin)).authority;
				if (rep.actor.kind !== 'member') throw new Error('Expected a member');
				// one automation's runs, oldest first; then the newest run, another automation's, with a matching input
				yield* t.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, actor) VALUES
						('where-rep', 'where_review', '{"meeting":"r"}', $1::timestamptz - interval '5 hours', 'effect', 0, $2),
						('where-a', 'where_review', '{"meeting":"a"}', $1::timestamptz - interval '4 hours', 'schedule', 0, NULL),
						('where-b', 'where_review', '{"meeting":"b"}', $1::timestamptz - interval '3 hours', 'schedule', 0, NULL),
						('where-c', 'where_review', '{"meeting":"c"}', $1::timestamptz - interval '2 hours', 'schedule', 0, NULL),
						('where-d', 'where_review', '{"meeting":"d"}', $1::timestamptz - interval '1 hour', 'schedule', 0, NULL),
						('where-x', 'where_other', '{"meeting":"b"}', $1::timestamptz, 'schedule', 0, NULL)`,
					params: [NOW, `member:${rep.actor.id}`]
				});
				const runs = (authority: Authority, where: Json, limit = 1) =>
					q_reply(route, authority, {
						reads: [{ m: 'runs', a: [{ automation: 'where_review', where, limit }] }]
					}).pipe(
						Effect.map((reply) =>
							Schema.decodeUnknownSync(Rows)(reply.answers[0]).rows.map((row) => row['id'])
						)
					);
				expect(yield* runs(admin, { input: { eq: { meeting: 'b' } } })).toEqual(['where-b']);
				// an earlier run by id (RunStatus) is read as itself
				expect(yield* runs(admin, { id: { eq: 'where-a' } })).toEqual(['where-a']);
				expect(
					yield* runs(admin, { input: { eq: { meeting: 'b' } }, status: { eq: 'running' } }, 5)
				).toEqual([]);
				// the member sees the run their write caused only in summary: an input condition never matches it
				expect(yield* runs(rep, { id: { eq: 'where-rep' } })).toEqual(['where-rep']);
				expect(yield* runs(rep, { input: { eq: { meeting: 'r' } } })).toEqual([]);
				// a condition runs do not filter on is refused, never ignored
				expect(
					yield* runs(admin, { automation: { eq: 'where_review' } }).pipe(Effect.flip)
				).toMatchObject({
					code: 'invalid'
				});
			})
		);

		it.effect(
			'a runs view with `where` takes a newly queued matching run and leaves out one that does not match',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, live, queries, watcher, register, settled } = yield* cell;
						const admin = (yield* t.as(t.admin)).authority;
						yield* t.db.write({
							text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('live-b', 'live_review', '{"meeting":"b"}', $1::timestamptz + interval '1 day', 'schedule', 0)`,
							params: [NOW]
						});
						const w = yield* watcher(admin);
						const runs: ReadIR = {
							kind: 'runs',
							model: 'sys_run',
							limit: 1,
							automation: 'live_review',
							match: { input: { eq: { meeting: 'b' } } }
						};
						yield* register(w, 'runs', { read: runs });
						const held = () =>
							Schema.decodeUnknownSync(Rows)(w.held.get('runs')).rows.map((row) => row['id']);
						expect(held()).toEqual(['live-b']);
						const queue = (id: string, meeting: string, hours: number) =>
							Effect.gen(function* () {
								const c = new Chain();
								runPiece(
									c,
									'queued',
									`INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
								VALUES (${c.p(id)}, 'live_review', ${c.p(JSON.stringify({ meeting }))}::jsonb,
								${c.p(NOW)}::timestamptz + interval '1 day' + make_interval(hours => ${c.p(hours)}::int), 'schedule', 0)`
								);
								live.publish(
									yield* Schema.decodeUnknownEffect(Captures)(
										(yield* t.db.write(c.sql(`${captureRows(c)} AS captured`))).rows[0]?.[
											'captured'
										]
									)
								);
								yield* settled;
								const [fresh] = yield* queries.run([runs], { as: 'caller', authority: admin }, b());
								expect(w.held.get('runs')).toEqual(fresh);
							});
						// a newer run of another input stays out of the page
						yield* queue('live-e', 'e', 1);
						expect(held()).toEqual(['live-b']);
						// a newer matching run takes the page's one place
						yield* queue('live-b2', 'b', 2);
						expect(held()).toEqual(['live-b2']);
					})
				)
		);

		it.effect(
			"a runs read walks one automation's runs newest first and stops at `limit` (`by_automation_due`)",
			() =>
				Effect.gen(function* () {
					const { t, queries } = yield* cell;
					const admin = (yield* t.as(t.admin)).authority;
					// two automations' finished runs, each input one of eight meetings
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, finished_at)
						SELECT 'plan-' || n, CASE WHEN n % 2 = 0 THEN 'plan_review' ELSE 'plan_other' END,
							jsonb_build_object('meeting', 'm' || n % 8), $1::timestamptz - make_interval(mins => n), 'schedule', 0,
							'succeeded', $1::timestamptz
						FROM generate_series(1, 4000) n`,
						params: [NOW]
					});
					yield* t.db.write({ text: 'ANALYZE sys_run', params: [] });
					const statements: Parameters<SqlReadCaptureService['read']>[0][number][] = [];
					const capture: SqlReadCaptureService = {
						read: (sql, execute) => {
							statements.push(...sql);
							return execute(sql);
						}
					};
					const read: ReadIR = {
						kind: 'runs',
						model: 'sys_run',
						limit: 1,
						automation: 'plan_review',
						match: { input: { eq: { meeting: 'm4' } } }
					};
					const [answer] = yield* queries
						.run([read], { as: 'caller', authority: admin }, b())
						.pipe(Effect.provideService(SqlReadCapture, capture));
					expect(Schema.decodeUnknownSync(Rows)(answer).rows.map((row) => row['id'])).toEqual([
						'plan-4'
					]);
					const listed = present(statements.find((sql) => sql.text.includes('FROM sys_run')));
					const [plan, index] = yield* t.db.read([
						{ text: `EXPLAIN ${listed.text}`, params: listed.params },
						{
							text: `SELECT indexname FROM pg_indexes WHERE tablename = 'sys_run' AND indexdef LIKE '%(automation, due_at)'`,
							params: []
						}
					]);
					const lines = (plan?.rows ?? []).map((row) => String(row['QUERY PLAN'])).join('\n');
					expect(lines).toMatch(/^Limit/);
					expect(lines).toContain(
						`Index Scan Backward using ${String(index?.rows[0]?.['indexname'])} on sys_run`
					);
				}).pipe(
					Effect.ensuring(
						Effect.gen(function* () {
							const { t } = yield* cell;
							yield* t.db.write({ text: `DELETE FROM sys_run WHERE id LIKE 'plan-%'`, params: [] });
						}).pipe(Effect.orDie)
					)
				)
		);

		it.effect(
			'unread count includes notices beyond the inbox page and mark all read covers them without touching another member',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, client, rep, watcher, register, settled } = yield* cell;
						const { shell } = yield* client;
						if (rep.actor.kind !== 'member') throw new Error('Expected a member');
						const me = rep.actor.id;
						// one past the inbox page of 200
						yield* t.db.write({
							text: `INSERT INTO sys_notification (id, member, recipient, title, at)
			SELECT 'bulk-' || n, $1, '{}'::jsonb, 'Historical', $2::timestamptz FROM generate_series(1, 201) n`,
							params: [me, NOW]
						});
						yield* t.db.write({
							text: `INSERT INTO sys_notification (id, member, recipient, title, at) VALUES ('other-notice', 'someone-else', '{}', 'Private', $1)`,
							params: [NOW]
						});
						const w = yield* watcher(rep),
							inbox: ReadIR = { kind: 'inbox', model: 'sys_notification', member: me };
						yield* register(w, 'inbox', { read: inbox });
						expect(w.held.get('inbox')).toMatchObject({ unread: 201 });
						expect(Schema.decodeUnknownSync(Rows)(w.held.get('inbox')).rows.length).toBe(200);
						expect(w.frames.at(-1)).not.toHaveProperty('arrivals');
						expect(kind(yield* shell.mark_all_notices_read())).toBe('committed');
						yield* settled;
						expect(w.held.get('inbox')).toMatchObject({ unread: 0 });
						const [other] = yield* t.db.read([
							{ text: "SELECT read_at FROM sys_notification WHERE id = 'other-notice'", params: [] }
						]);
						expect(other?.rows[0]?.['read_at']).toBeNull();
					})
				)
		);

		it.effect('the agent transcript takes each written message as a patch, with no re-read', () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { rep, agents, count, watcher, register, settled } = yield* cell;
					const id = yield* agents.start({
						owner: rep.actor.kind === 'member' ? rep.actor.id : null
					});
					const w = yield* watcher(rep);
					yield* register(w, 't', {
						read: { kind: 'transcript', model: 'sys_message', conversation: id, access: 'writable' }
					});
					expect(w.held.get('t')).toEqual({ status: 'idle', rows: [], access: 'writable' });
					count.reset();
					const row = yield* agents.post({
						conversation: id,
						as: { member: 'someone' },
						text: 'hello',
						author: 'Ann'
					});
					yield* settled;
					yield* agents.stop(id); // cancels the queued input: it leaves the transcript
					yield* settled;
					expect(count.reads).toBe(0);
					// Post + stop updated the live transcript with zero DB re-reads (min-bytes chose answer or delta)
					const updates = w.frames.filter(
						(frame) => (frame.t === 'delta' || frame.t === 'answer') && frame.view === 't'
					);
					expect(updates.length).toBeGreaterThanOrEqual(3);
					expect(w.held.get('t')).toEqual({ status: 'stopped', rows: [], access: 'writable' });
				})
			)
		);

		it.effect(
			'a transcript window `from` a seq holds only the messages from it on; older ones are read by page',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { rep, agents, watcher, register, settled } = yield* cell;
						const id = yield* agents.start({
							owner: rep.actor.kind === 'member' ? rep.actor.id : null
						});
						const a = yield* agents.post({
							conversation: id,
							as: { member: 'someone' },
							text: 'first',
							author: 'Ann'
						});
						const seqA = Number(
							present((yield* agents.transcript(id)).find((r) => r.id === a.id)).seq
						);
						const w = yield* watcher(rep);
						yield* register(w, 'w', {
							read: {
								kind: 'transcript',
								model: 'sys_message',
								conversation: id,
								access: 'writable',
								from: seqA + 1
							}
						});
						expect(w.held.get('w')).toEqual({
							status: 'idle',
							rows: [],
							from: seqA + 1,
							access: 'writable'
						});
						const second = yield* agents.post({
							conversation: id,
							as: { member: 'someone' },
							text: 'second',
							author: 'Ann'
						});
						yield* settled;
						expect(
							Schema.decodeUnknownSync(
								Schema.Struct({ rows: Schema.Array(Schema.Struct({ id: Schema.String })) })
							)(w.held.get('w')).rows.map((r) => r.id)
						).toEqual([second.id]);
						const seqB = Number(
							present((yield* agents.transcript(id)).find((r) => r.id === second.id)).seq
						);
						expect(
							(yield* agents.transcript(id, { before: seqB, limit: 1 })).map((r) => r.id)
						).toEqual([a.id]);
						yield* agents.stop(id);
					})
				)
		);
	}
);

const autoManifest: EngineManifest = {
	...manifest,
	policies: {
		...manifest.policies,
		rep: {
			...rep,
			capabilities: { automations: ['extract'] },
			grants: {
				...rep.grants,
				orders: { ...repOrders, create: {}, update: { verdict: true }, delete: {} }
			}
		},
		worker: {
			description: 'Automation worker',
			grants: {
				orders: { queries: { default: {} }, update: { verdict: true } }
			}
		}
	},
	automations: {
		extract: {
			description: 'Background update to an order',
			input: { target: { kind: 'rows', of: 'orders' } },
			policies: ['worker']
		}
	}
};
const autoGuest = `const updateVerdict = function* (changes, ctx) {
	return changes.some(({ after }) => after.title === 'held-by-run')
		? ctx.approve({ steps: [{ name: 'Finance', teams: ['finance'] }] })
		: ctx.allow();
};
export default {
	policy: {
		rep: { grants: { orders: { update: { verdict: updateVerdict } } } },
		worker: { grants: { orders: { update: { verdict: updateVerdict } } } }
	},
	automation: {
		extract: {
			body: function* ({ target }, ctx) {
				for (const row of target) {
					yield* ctx.update.orders([{ target: row, set: { title: 'held-by-run' } }]);
				}
			}
		}
	}
};`;

layer(Layer.effect(Cell, cellOf(autoManifest, autoGuest)), { excludeTestServices: true })(
	'background automation live patches on PGlite',
	(it) => {
		it.effect(
			'a by_id live query receives an automation update held for approval without re-reading',
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, rep, client } = yield* cell;
						const { fuselage } = yield* client;
						const created = yield* fuselage.act({
							'orders.create': [{ title: 'uploaded', region: 'north', customer: ACME }]
						});
						expect(created.kind).toBe('committed');
						if (created.kind !== 'committed') return;
						const id = present(created.records[0]).id;
						const q = yield* Queue.unbounded<Record<string, unknown>>();
						yield* fuselage
							.observe(
								{ read: { m: 'view', a: [{ orders: { where: { id: { eq: id } }, limit: 1 } }] } },
								Schema.Unknown
							)
							.pipe(
								Stream.runForEach((answer) =>
									Effect.gen(function* () {
										const row =
											Predicate.hasProperty(answer, 'orders') &&
											Predicate.isObject(answer.orders) &&
											Array.isArray(answer.orders.rows)
												? answer.orders.rows[0]
												: undefined;
										if (Predicate.isObject(row)) yield* Queue.offer(q, row);
									})
								),
								Effect.forkScoped
							);
						expect(yield* Queue.take(q)).toMatchObject({ id, title: 'uploaded' });
						const caller = yield* t.as(rep);
						const runName: string = 'extract';
						yield* caller.run(runName, { target: [id] }, Schema.Unknown);
						yield* t.run_due();
						let latest = yield* Queue.take(q);
						while (latest['title'] !== 'held-by-run') latest = yield* Queue.take(q);
						expect(latest).toMatchObject({
							id,
							title: 'held-by-run',
							$approval: {
								status: 'Pending',
								step: 0,
								steps: [{ name: 'Finance', teams: ['finance'], users: [] }]
							}
						});
					})
				)
		);
	}
);
