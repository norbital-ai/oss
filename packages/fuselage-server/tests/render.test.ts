// The browser the standalone host prints with (`src/render.ts`), a stand-in for Chromium that dies and starts as told:
// one browser serves every print, a dead one is replaced by the next print, and a start that was cut short is kept.
import { afterEach, describe, expect, it } from '@effect/vitest';
import type { RenderPort } from '@norbital-ai/host-api';
import { Deferred, Effect, Fiber } from 'effect';
import { vi } from 'vitest';
import { chromium_render } from '../src/render.ts';

/** What Chromium does here: each start waits for `starting`, and a dead browser opens nothing. */
const chromium = vi.hoisted(() => {
	const closed: number[] = [],
		dead = new Set<number>();
	const state = {
		started: 0,
		closed,
		dead,
		starting: (): Promise<void> => Promise.resolve(),
		launch: async () => {
			const nth = ++state.started;
			await state.starting();
			const page = {
				emulateMedia: async () => {},
				goto: async () => {},
				waitForFunction: async () => ({ jsonValue: async () => 'ready' }),
				pdf: async () => Uint8Array.of(nth)
			};
			return {
				isConnected: () => !dead.has(nth),
				newContext: async () => {
					if (dead.has(nth)) throw new Error('Target page, context or browser has been closed');
					return { route: async () => {}, newPage: async () => page, close: async () => {} };
				},
				close: async () => void closed.push(nth)
			};
		}
	};
	return state;
});
vi.mock('playwright', () => ({ chromium }));
afterEach(() => {
	chromium.started = 0;
	chromium.closed.length = 0;
	chromium.dead.clear();
	chromium.starting = () => Promise.resolve();
});

/** Prints a record; the stand-in answers the number of the browser that printed it. */
const print = (port: RenderPort, signal = new AbortController().signal) =>
	Effect.promise(async () => [
		...(await port.pdf({ path: '/?record=invoice/1&print', authorization: 'Bearer g' }, signal))
	]);
const render = chromium_render('http://host.test', null);

describe('the print browser', () => {
	it.effect('is one for every print, and closes with the host', () =>
		Effect.gen(function* () {
			yield* Effect.scoped(
				Effect.gen(function* () {
					const port = yield* render;
					expect(yield* Effect.all([print(port), print(port)], { concurrency: 2 })).toEqual([
						[1],
						[1]
					]);
					expect(yield* print(port)).toEqual([1]);
				})
			);
			expect(chromium.closed).toEqual([1]);
		})
	);

	it.effect('is replaced by the next print once it died, by one for two that come together', () =>
		Effect.gen(function* () {
			const port = yield* render;
			expect(yield* print(port)).toEqual([1]);
			chromium.dead.add(1);
			expect(yield* Effect.all([print(port), print(port)], { concurrency: 2 })).toEqual([[2], [2]]);
			expect(chromium.started).toBe(2);
		})
	);

	it.effect('is kept for the next print where the one that started it was called off', () =>
		Effect.gen(function* () {
			const port = yield* render,
				asked = yield* Deferred.make<void>(),
				up = yield* Deferred.make<void>();
			chromium.starting = () =>
				Effect.runPromise(
					Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(up)))
				);
			const off = new AbortController();
			const first = yield* Effect.forkChild(Effect.exit(print(port, off.signal)));
			yield* Deferred.await(asked);
			off.abort();
			const second = yield* Effect.forkChild(print(port));
			yield* Effect.yieldNow;
			yield* Deferred.succeed(up, undefined);
			expect((yield* Fiber.join(first))._tag).toBe('Failure');
			expect(yield* Fiber.join(second)).toEqual([1]);
			expect(chromium.started).toBe(1);
		})
	);

	it.effect(
		'is started again where its start failed, by a print that waited for it or the next',
		() =>
			Effect.gen(function* () {
				const port = yield* render;
				chromium.starting = () =>
					chromium.started === 1 ? Promise.reject(new Error('no room')) : Promise.resolve();
				const both = yield* Effect.all([Effect.exit(print(port)), print(port)], { concurrency: 2 });
				expect(both[0]._tag).toBe('Failure');
				expect(both[1]).toEqual([2]);
				expect(yield* print(port)).toEqual([2]);
			})
	);

	it.effect('lets a print that waits for it be called off', () =>
		Effect.gen(function* () {
			const port = yield* render,
				asked = yield* Deferred.make<void>(),
				up = yield* Deferred.make<void>();
			chromium.starting = () =>
				Effect.runPromise(
					Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(up)))
				);
			const first = yield* Effect.forkChild(print(port));
			yield* Deferred.await(asked);
			const off = new AbortController();
			const second = yield* Effect.forkChild(Effect.exit(print(port, off.signal)));
			yield* Effect.yieldNow;
			off.abort();
			expect((yield* Fiber.join(second))._tag).toBe('Failure');
			yield* Deferred.succeed(up, undefined);
			expect(yield* Fiber.join(first)).toEqual([1]);
		})
	);
});
