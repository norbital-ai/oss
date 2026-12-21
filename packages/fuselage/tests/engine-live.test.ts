import { randomUUID } from 'node:crypto';
import { sha256_hex } from '@norbital-ai/store';
import { expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from 'effect';
import { Live, Manifest, Reads, type LiveShape, type ReadsShape } from '../src/engine/services.ts';
import { LiveHubLive } from '../src/engine/live/hub.ts';
import { NoDb } from './support/no-db.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { FuselageError } from '../src/protocol/errors.ts';
import type { Authority } from '../src/engine/contracts.ts';
import type { Captured } from '../src/engine/db/captured.ts';
import type { Frame } from '../src/protocol/wire.ts';
import type { Json } from '../src/decl/values.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { bare_host } from './effect-engine.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { EngineLive } from '../src/engine/host.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { manifest } from './engine-fixture.ts';

const database = TestDb.layer(manifest);
const host = Layer.unwrap(Effect.map(TenantDb, (db) => bare_host(db))).pipe(
	Layer.provideMerge(database)
);
it.effect('builds the native graph and ends connection streams when its generation closes', () =>
	Effect.gen(function* () {
		const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
			Scope.close(scope, Exit.void)
		);
		const context = yield* Layer.build(EngineLive(manifest).pipe(Layer.provide(host))).pipe(
			Scope.provide(scope)
		);
		const live = Context.get(context, Live),
			hello = yield* Deferred.make<void>();
		const authority = yield* compile_authority(
			manifest,
			{ actor: { kind: 'visitor', app: '', visitor: 'test' }, policies: [], admin: false },
			'test'
		);
		const connection = yield* live.connect(authority).pipe(
			Stream.tap((frame) =>
				frame.t === 'hello' ? Deferred.succeed(hello, undefined) : Effect.void
			),
			Stream.runCollect,
			Effect.forkScoped
		);
		yield* Deferred.await(hello);
		yield* Scope.close(scope, Exit.void);
		const frames = yield* Fiber.join(connection);
		expect(frames[0]?.t).toBe('hello');
		expect(yield* live.retained).toBe(0);
	})
);

const hub = (run: ReadsShape['run']) =>
	Layer.build(
		LiveHubLive.pipe(
			Layer.provide(
				Layer.mergeAll(Layer.succeed(Manifest, manifest), Layer.succeed(Reads, { run }), NoDb)
			)
		)
	).pipe(Effect.map((context) => Context.get(context, Live)));
const memberOf = (id: string, admin: boolean) =>
	compile_authority(
		manifest,
		{
			actor: {
				kind: 'member',
				id,
				email: null,
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				admin,
				party: null
			},
			policies: [],
			admin
		},
		`member:${id}:1`
	);
/** A connection's frames as they arrive, and its stream's end. */
const watch = (live: LiveShape, authority: Authority) =>
	Effect.gen(function* () {
		const frames: Frame[] = [],
			hello = yield* Deferred.make<string>();
		const ended = yield* live.connect(authority).pipe(
			Stream.runForEach((frame) =>
				Effect.sync(() => frames.push(frame)).pipe(
					Effect.andThen(frame.t === 'hello' ? Deferred.succeed(hello, frame.conn) : Effect.void)
				)
			),
			Effect.forkScoped
		);
		return { frames, conn: yield* Deferred.await(hello), ended };
	});
const userChange = (
	id: string,
	before: { readonly revision: number; readonly [field: string]: Json },
	after: { readonly revision: number; readonly [field: string]: Json }
): Captured => ({
	model: 'sys_user',
	id,
	op: 'update',
	revision: after.revision,
	transaction: '1',
	cause: 'direct',
	old: { id, team: 'sales', active: true, ...before },
	new: { id, team: 'sales', active: true, ...after }
});

it.effect(
	'a connection ends when its principal changes; a sign-in stamp or its own preferences keep it',
	() =>
		Effect.gen(function* () {
			const live = yield* hub(() => Effect.succeed([]));
			const id = randomUUID();
			const mine = yield* watch(live, yield* memberOf(id, false));
			// a sign-in stamp (`last_seen`) moves no revision: the stream stays
			live.publish([
				userChange(id, { revision: 1 }, { revision: 1, last_seen: '2026-11-20T00:00:00Z' })
			]);
			yield* live.settled;
			// the member's own preferences move the revision, not what the session is judged on: the stream stays
			live.publish([
				userChange(
					id,
					{ revision: 1, preferences: {} },
					{ revision: 2, preferences: { locale: 'zh' } }
				)
			]);
			yield* live.settled;
			// deactivated, moved team or demoted: the stream ends before the commit reaches it
			live.publish([userChange(id, { revision: 2 }, { revision: 3, team: 'finance' })]);
			yield* live.settled;
			yield* Fiber.join(mine.ended);
			expect(mine.frames.map((frame) => frame.t)).toEqual(['hello']);
			// a signed-out session ends its member's streams too
			const again = yield* watch(live, yield* memberOf(id, false));
			live.publish([
				{
					model: 'sys_session',
					id: randomUUID(),
					op: 'delete',
					revision: 0,
					transaction: '2',
					cause: 'direct',
					old: { user: id },
					new: null
				}
			]);
			yield* live.settled;
			yield* Fiber.join(again.ended);
		}).pipe(Effect.scoped)
);

it.effect('a view whose read failed is dropped: a later commit asks it nothing', () =>
	Effect.gen(function* () {
		let reads = 0;
		const live = yield* hub(() =>
			Effect.suspend(() => {
				reads++;
				return Effect.fail(FuselageError.make('internal', 'decode', 'the read failed'));
			})
		);
		const watched = yield* watch(live, yield* memberOf(randomUUID(), true));
		yield* live.register(watched.conn, 'orders', {
			read: yield* lower_read(manifest, 'read', ['orders', { all: true }])
		});
		const asked = reads;
		expect(asked).toBeGreaterThan(0);
		live.publish([
			{
				model: 'orders',
				id: randomUUID(),
				op: 'create',
				revision: 1,
				transaction: '1',
				cause: 'direct',
				old: null,
				new: { title: 'new' }
			}
		]);
		yield* live.settled;
		expect(reads).toBe(asked);
		expect(yield* live.retained).toBe(0);
	}).pipe(Effect.scoped)
);

it.effect(
	'a retained image is never the answer: a registration naming it is answered by a read, or by the cached read of its scope until a commit',
	() =>
		Effect.gen(function* () {
			let count = 0,
				denied = false;
			let value = { orders: { rows: [{ id: 'one', title: 'First' }], next: null } };
			const live = yield* hub((batch) =>
				Effect.suspend(() => {
					count++;
					// the view's read answers its request; a row the hub fetches by id, that row's page
					return denied
						? Effect.fail(FuselageError.make('forbidden', 'admission', 'No access'))
						: Effect.succeed(batch.map((read) => (read.kind === 'request' ? value : value.orders)));
				})
			);
			const watched = yield* watch(live, yield* memberOf(randomUUID(), true));
			const read = yield* lower_read(manifest, 'query', [{ orders: {} }]);
			const known = sha256_hex(JSON.stringify(value));
			const commit = Effect.suspend(() => {
				live.publish([
					{
						model: 'orders',
						id: 'one',
						op: 'update',
						revision: 2,
						transaction: '1',
						cause: 'direct',
						old: { id: 'one', title: 'First' },
						new: { id: 'one', title: 'Changed' }
					}
				]);
				return live.settled;
			});
			yield* live.register(watched.conn, 'cached', { read, known });
			yield* Effect.yieldNow;
			expect(watched.frames.at(-1)).toEqual({ t: 'same', view: 'cached', v: 0, known });
			expect(count).toBe(1);
			expect(yield* live.retained).toBeGreaterThan(0);
			value = { orders: { rows: [{ id: 'one', title: 'Changed' }], next: null } };
			yield* commit;
			// the commit moves no row in or out: the view fetches the one it changed, and its scope's cached read is gone
			const reread = count;
			expect(reread).toBe(2);
			yield* live.register(watched.conn, 'changed', { read, known });
			yield* Effect.yieldNow;
			expect(watched.frames.at(-1)).toMatchObject({ t: 'answer', view: 'changed', value });
			expect(count).toBe(reread + 1);
			denied = true;
			yield* commit;
			yield* live.register(watched.conn, 'denied', { read, known });
			yield* Effect.yieldNow;
			expect(watched.frames.at(-1)).toMatchObject({
				t: 'error',
				view: 'denied',
				code: 'forbidden'
			});
			expect(count).toBeGreaterThan(reread);
		}).pipe(Effect.scoped)
);
