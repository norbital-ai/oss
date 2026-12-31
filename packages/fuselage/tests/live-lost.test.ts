// The live hub's answer to a commit whose rows never arrived (`Live.lost`): nothing it holds stands, so the answer
// cache goes and every connection ends, to open again and read anew. When it is told so is
// `write/publication.verify.tla.ts`'s.
import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { compile_authority } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import { liveHub } from '../src/engine/live/hub.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Live, Manifest, Reads, type LiveShape } from '../src/engine/services.ts';
import { read } from '../src/protocol/reads.ts';
import type { Frame } from '../src/protocol/wire.ts';
import { NoDb } from './support/no-db.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		orders: {
			description: 'Orders',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		orders: {
			queries: { default: { orders: { fields: ['title'] } } },
			update: { columns: { orders: ['title'] } }
		}
	},
	policies: {
		reader: {
			audience: 'member',
			description: 'Reads orders',
			grants: { orders: { queries: { default: {} } } }
		}
	},
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const member = (id: string): EngineActor => ({
	kind: 'member',
	id,
	email: `${id}@example.com`,
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: false,
	party: null
});
const open = Effect.fn('Test.open')(function* (hub: LiveShape, authority: Authority) {
	const frames: Frame[] = [];
	const ready = yield* Deferred.make<string>();
	const fiber = yield* hub.connect(authority).pipe(
		Stream.runForEach((frame) =>
			Effect.sync(() => {
				frames.push(frame);
				if (frame.t === 'hello') Deferred.doneUnsafe(ready, Effect.succeed(frame.conn));
			})
		),
		Effect.forkScoped
	);
	return { id: yield* Deferred.await(ready), frames, fiber };
});

describe('LiveHub: a commit whose answer never arrived', () => {
	it.effect('drops the answer cache and ends every connection: who comes back reads again', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const reader = (id: string) =>
					compile_authority(
						manifest,
						{ actor: member(id), policies: ['reader'], admin: false },
						id
					);
				const u1 = yield* reader('u1'),
					u2 = yield* reader('u2');
				const orders = { read: yield* read(catalog_of(manifest), 'orders', { limit: 10 }) };
				let reads = 0,
					title = 'as it was';
				const hub = Context.get(
					yield* Layer.build(
						liveHub().pipe(
							Layer.provide(
								Layer.mergeAll(
									Layer.succeed(Manifest, manifest),
									Layer.succeed(Reads, {
										run: (batch) =>
											Effect.sync(() => {
												reads += batch.length;
												return batch.map(() => ({
													rows: [{ id: 'o1', title, revision: 1 }],
													next: null
												}));
											})
									}),
									NoDb
								)
							)
						)
					),
					Live
				);
				const c1 = yield* open(hub, u1),
					c2 = yield* open(hub, u2);
				yield* hub.register(c1.id, 'page', orders);
				// the second reader of the scope is answered from the cache
				yield* hub.register(c2.id, 'page', orders);
				yield* Effect.yieldNow;
				expect(reads).toBe(1);
				expect(c2.frames.find((frame) => frame.t === 'answer')).toMatchObject({
					value: { rows: [{ id: 'o1', title: 'as it was' }] }
				});
				const before = yield* hub.v;

				// the commit landed, and the engine never heard what it wrote
				title = 'as the lost commit left it';
				yield* hub.lost;
				yield* Fiber.join(c1.fiber);
				yield* Fiber.join(c2.fiber);
				expect(yield* hub.v).toBe(before + 1);
				expect(hub.written('orders')).toBe(before + 1);
				expect(yield* hub.authorityOf(c1.id)).toMatchObject({ _tag: 'None' });

				// nothing held answers the reader who comes back
				const again = yield* open(hub, u1);
				yield* hub.register(again.id, 'page', orders);
				yield* Effect.yieldNow;
				expect(reads).toBe(2);
				expect(again.frames.find((frame) => frame.t === 'answer')).toMatchObject({
					value: { rows: [{ id: 'o1', title: 'as the lost commit left it' }] }
				});
			})
		)
	);
});
