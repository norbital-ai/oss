// End-to-end verification of Phase 2 structural efficiency & sync-contention isolation:
// 1. LiveHub generation-scoped commit delta log (`{ t: 'same' }` with 0 DB reads when unchanged; fail-closed otherwise).
// 2. Client 5-min LRU view linger kernel eviction bounds.
// 3. TenantDb priority lane isolation (background capped <= 2 idle / 1 under interactive load; interactive never blocked).
import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { sha256_hex } from '@norbital-ai/store/hash';
import type { RawDb, Rows } from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { Captured, EngineActor } from '../src/engine/contracts.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { COMMIT_LOG_MAX } from '../src/engine/live/commit-log.kernel.ts';
import { LiveHubLive } from '../src/engine/live/hub.ts';
import { Live, Manifest, Reads, type ReadsShape } from '../src/engine/services.ts';
import { selectLingerEvictions } from '../src/page/linger.kernel.ts';
import { read } from '../src/protocol/reads.ts';
import type { Frame } from '../src/protocol/wire.ts';
import { manifest as fixture } from './engine-fixture.ts';
import { NoDb } from './support/no-db.ts';

const must = <T>(value: T | undefined, label: string): T => {
	if (value === undefined) throw new Error(`Expected ${label}`);
	return value;
};

const cat = catalog_of(fixture);
const member = (id: string): EngineActor => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null
});
const admin = Effect.runSync(
	compile_authority(fixture, { actor: member('root'), policies: [], admin: true }, 'admin')
);
const rep = Effect.runSync(
	compile_authority(fixture, { actor: member('u1'), policies: ['rep'], admin: false }, 'rep')
);

const cap = (
	old: { [k: string]: Json } | null,
	next: { [k: string]: Json } | null,
	model = 'orders'
): Captured => {
	const row = next ?? old;
	if (row === null) throw new Error('A capture needs a pre- or post-image');
	return {
		model,
		id: String(row['id']),
		op: old === null ? 'create' : next === null ? 'delete' : 'update',
		revision: 1,
		transaction: '1',
		old,
		new: next,
		cause: 'direct'
	};
};

const ordersReq = Effect.runSync(read(cat, 'orders', { query: 'default', limit: 20 }));

const makeLiveHarness = () =>
	Effect.gen(function* () {
		let readCalls = 0;
		const payload: Json = {
			orders: { rows: [{ id: 'o1', title: 'desk', region: 'north', status: 'draft' }], next: null }
		};
		const run: ReadsShape['run'] = (batch) =>
			Effect.sync(() => {
				readCalls += batch.length;
				return batch.map(() => payload);
			});
		const ctx = yield* Layer.build(
			LiveHubLive.pipe(
				Layer.provide(
					Layer.mergeAll(Layer.succeed(Manifest, fixture), Layer.succeed(Reads, { run }), NoDb)
				)
			)
		);
		const hub = Context.get(ctx, Live);
		const frames: Frame[] = [];
		const ready = yield* Deferred.make<{ readonly id: string; readonly epoch: string }>();
		yield* hub.connect(admin).pipe(
			Stream.runForEach((f) =>
				Effect.sync(() => {
					frames.push(f);
					if (f.t === 'hello' && f.epoch !== undefined) {
						Deferred.doneUnsafe(ready, Exit.succeed({ id: f.conn, epoch: f.epoch }));
					}
				})
			),
			Effect.forkScoped
		);
		const hello = yield* Deferred.await(ready);
		return {
			hub,
			connId: hello.id,
			frames,
			epoch: hello.epoch,
			getReads: () => readCalls,
			resetReads: () => {
				readCalls = 0;
			}
		};
	});

describe('LiveHub generation-scoped delta catch-up', () => {
	it.effect('answers { t: same } with zero Reads executions after unrelated commits', () =>
		Effect.gen(function* () {
			const h = yield* makeLiveHarness();
			// First registration executes one read to obtain the snapshot.
			yield* h.hub.register(h.connId, 'v1', { read: ordersReq });
			yield* TestClock.adjust(0);
			expect(h.getReads()).toBe(1);
			const answer = must(
				h.frames.find((f): f is Extract<Frame, { t: 'answer' }> => f.t === 'answer'),
				'initial answer frame'
			);
			const known = sha256_hex(JSON.stringify(answer.value));
			yield* h.hub.drop(h.connId, 'v1');

			// Commit on an unrelated model (`customers`) advances commit version without touching `orders`.
			h.hub.publish([cap(null, { id: 'c1', name: 'Acme', blocked: false }, 'customers')]);
			yield* h.hub.settled;
			yield* TestClock.adjust(0);
			h.resetReads();

			// Re-registering with matching (known, since_v, epoch) answers `{ t: 'same' }` with ZERO DB reads.
			yield* h.hub.register(h.connId, 'v2', {
				read: ordersReq,
				known,
				since_v: answer.v,
				epoch: h.epoch
			});
			yield* TestClock.adjust(0);
			expect(h.getReads()).toBe(0);
			const same = must(
				h.frames.find((f): f is Extract<Frame, { t: 'same' }> => f.t === 'same' && f.view === 'v2'),
				'same catch-up frame'
			);
			expect(same.known).toBe(known);
		})
	);

	it.effect(
		'fails closed to a full snapshot read on watched mutation, epoch mismatch, authorize, and ring overflow',
		() =>
			Effect.gen(function* () {
				const h = yield* makeLiveHarness();
				yield* h.hub.register(h.connId, 'v1', { read: ordersReq });
				yield* TestClock.adjust(0);
				const answer = must(
					h.frames.find((f): f is Extract<Frame, { t: 'answer' }> => f.t === 'answer'),
					'initial answer frame'
				);
				const known = sha256_hex(JSON.stringify(answer.value));
				yield* h.hub.drop(h.connId, 'v1');

				// 1. Wrong epoch -> fails closed (never trusts stale `known`, sends full `answer` instead of `same`)
				h.resetReads();
				yield* h.hub.register(h.connId, 'v-bad-epoch', {
					read: ordersReq,
					known: 'stale-hash-from-prior-gen',
					since_v: answer.v,
					epoch: 'stale-epoch'
				});
				yield* TestClock.adjust(0);
				const badEpochFrame = must(
					h.frames.find(
						(f): f is Extract<Frame, { t: 'same' } | { t: 'answer' }> =>
							(f.t === 'same' || f.t === 'answer') && f.view === 'v-bad-epoch'
					),
					'v-bad-epoch frame'
				);
				expect(badEpochFrame.t).toBe('answer');
				yield* h.hub.drop(h.connId, 'v-bad-epoch');

				// 2. Watched model mutation -> full read
				h.hub.publish([
					cap(
						{ id: 'o1', title: 'desk', region: 'north', status: 'draft' },
						{ id: 'o1', title: 'table', region: 'north', status: 'draft' },
						'orders'
					)
				]);
				yield* h.hub.settled;
				h.resetReads();
				yield* h.hub.register(h.connId, 'v-mutated', {
					read: ordersReq,
					known,
					since_v: answer.v,
					epoch: h.epoch
				});
				yield* TestClock.adjust(0);
				expect(h.getReads()).toBe(1);
				const afterMut = must(
					h.frames.find(
						(f): f is Extract<Frame, { t: 'same' } | { t: 'answer' }> =>
							(f.t === 'same' || f.t === 'answer') && f.view === 'v-mutated'
					),
					'v-mutated frame'
				);
				yield* h.hub.drop(h.connId, 'v-mutated');

				// 3. Identity / authorization change -> invalidates commit log -> full read
				yield* h.hub.authorize(h.connId, rep);
				h.resetReads();
				yield* h.hub.register(h.connId, 'v-reauth', {
					read: ordersReq,
					known,
					since_v: afterMut.v,
					epoch: h.epoch
				});
				yield* TestClock.adjust(0);
				expect(h.getReads()).toBe(1);
				const afterAuth = must(
					h.frames.find(
						(f): f is Extract<Frame, { t: 'same' } | { t: 'answer' }> =>
							(f.t === 'same' || f.t === 'answer') && f.view === 'v-reauth'
					),
					'v-reauth frame'
				);
				yield* h.hub.drop(h.connId, 'v-reauth');

				// 4. Buffer overflow (> COMMIT_LOG_MAX unrelated commits) -> fail closed (never trusts stale `known`)
				for (let i = 0; i <= COMMIT_LOG_MAX + 2; i++) {
					h.hub.publish([cap(null, { id: `c-${i}`, name: `C${i}`, blocked: false }, 'customers')]);
				}
				yield* h.hub.settled;
				h.resetReads();
				yield* h.hub.register(h.connId, 'v-overflow', {
					read: ordersReq,
					known: 'stale-hash-before-overflow',
					since_v: afterAuth.v,
					epoch: h.epoch
				});
				yield* TestClock.adjust(0);
				const overflowFrame = must(
					h.frames.find(
						(f): f is Extract<Frame, { t: 'same' } | { t: 'answer' }> =>
							(f.t === 'same' || f.t === 'answer') && f.view === 'v-overflow'
					),
					'v-overflow frame'
				);
				expect(overflowFrame.t).toBe('answer');
			})
	);
});

describe('Client view linger LRU bounds', () => {
	it('evicts oldest dormant views when exceeding view count or byte budget', () => {
		const evictedByCount = selectLingerEvictions(
			[
				{ id: 'v1', bytes: 100 },
				{ id: 'v2', bytes: 100 },
				{ id: 'v3', bytes: 100 }
			],
			2,
			1024
		);
		expect(evictedByCount).toEqual(['v1']);

		const evictedByBytes = selectLingerEvictions(
			[
				{ id: 'v1', bytes: 600 },
				{ id: 'v2', bytes: 500 },
				{ id: 'v3', bytes: 300 }
			],
			10,
			900
		);
		expect(evictedByBytes).toEqual(['v1']);
	});
});

describe('TenantDb priority lane isolation', () => {
	const okRows: Rows = { rows: [], affected: 0 };

	it.effect(
		'caps concurrent background SQL at <= 2 idle / 1 busy while admitting interactive SQL immediately',
		() =>
			Effect.gen(function* () {
				let activeTotal = 0;
				let activeBg = 0;
				let peakBgIdle = 0;
				let peakBgWhileInteractive = 0;
				let interactiveStartedWhileBgQueued = false;
				const gates = new Map<string, Deferred.Deferred<void>>();
				const started = yield* Queue.unbounded<string>();

				const adapter: RawDb = {
					read: (statements) =>
						Effect.gen(function* () {
							const tag = statements[0]?.text ?? 'unknown';
							const isBg = tag.startsWith('bg:');
							activeTotal++;
							if (isBg) {
								activeBg++;
								peakBgIdle = Math.max(peakBgIdle, activeBg);
							}
							if (db.interactiveActive() > 0 && isBg) {
								peakBgWhileInteractive = Math.max(peakBgWhileInteractive, activeBg);
							}
							if (!isBg && activeBg > 0) {
								interactiveStartedWhileBgQueued = true;
							}
							yield* Queue.offer(started, tag);
							const gate = gates.get(tag);
							if (gate !== undefined) yield* Deferred.await(gate);
							return statements.map(() => okRows);
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									const tag = statements[0]?.text ?? 'unknown';
									activeTotal--;
									if (tag.startsWith('bg:')) activeBg--;
								})
							)
						),
					write: () => Effect.succeed(okRows),
					transaction: (batch) => Effect.succeed(batch.statements.map(() => okRows))
				};
				const db = TenantDb.typed(adapter);

				for (const name of ['bg:1', 'bg:2', 'bg:3', 'bg:4', 'ui:1']) {
					gates.set(name, yield* Deferred.make<void>());
				}
				const gate = (name: string) => must(gates.get(name), `gate ${name}`);

				// Fire 4 background reads concurrently: only 2 may enter the DB adapter while idle.
				const bgFibers = yield* Effect.forEach(['bg:1', 'bg:2', 'bg:3', 'bg:4'], (name) =>
					db.background(db.read([{ text: name, params: [] }])).pipe(Effect.forkScoped)
				);
				expect(yield* Queue.take(started)).toBe('bg:1');
				expect(yield* Queue.take(started)).toBe('bg:2');
				yield* Effect.yieldNow;
				expect(yield* Queue.size(started)).toBe(0);
				expect(peakBgIdle).toBe(2);

				// Interactive query starts immediately even though 2 background reads are active & 2 are queued.
				const uiFiber = yield* db.read([{ text: 'ui:1', params: [] }]).pipe(Effect.forkScoped);
				expect(yield* Queue.take(started)).toBe('ui:1');
				expect(interactiveStartedWhileBgQueued).toBe(true);
				expect(db.interactiveActive()).toBe(1);

				// Completing bg:1 while interactive is STILL active must NOT admit bg:3 (busy cap is 1!).
				yield* Deferred.succeed(gate('bg:1'), undefined);
				yield* Fiber.join(must(bgFibers[0], 'bg:1 fiber'));
				yield* Effect.yieldNow;
				expect(yield* Queue.size(started)).toBe(0);
				expect(activeBg).toBe(1);

				// Completing bg:2 while interactive is STILL active DOES admit bg:3 (1 slot -> zero starvation!).
				yield* Deferred.succeed(gate('bg:2'), undefined);
				yield* Fiber.join(must(bgFibers[1], 'bg:2 fiber'));
				expect(yield* Queue.take(started)).toBe('bg:3');
				expect(peakBgWhileInteractive).toBe(1);

				// Interrupting queued waiter bg:4 leaks zero permits.
				yield* Fiber.interrupt(must(bgFibers[3], 'bg:4 fiber'));

				// Finishing interactive + remaining background leaves lanes completely clean.
				yield* Deferred.succeed(gate('ui:1'), undefined);
				yield* Fiber.join(uiFiber);
				yield* Deferred.succeed(gate('bg:3'), undefined);
				yield* Fiber.join(must(bgFibers[2], 'bg:3 fiber'));
				expect(db.interactiveActive()).toBe(0);
				expect(activeTotal).toBe(0);
				expect(activeBg).toBe(0);
			})
	);
});
