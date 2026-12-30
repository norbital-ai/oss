// A page's inactive answers: both limits bound the answers and their expiry timers, and whatever leaves takes its timer.
import { Clock, type Duration, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from '@effect/vitest';
import { retained_answers } from '../src/page/retained-answers.ts';

/** Runs `body` on the test clock, counting the sleeps still pending on it. */
const counted = <A, E, R>(body: (pending: () => number) => Effect.Effect<A, E, R>) =>
	TestClock.testClockWith((clock) => {
		let pending = 0;
		const sleep = (duration: Duration.Duration) =>
			Effect.suspend(() => {
				pending++;
				return clock.sleep(duration).pipe(Effect.ensuring(Effect.sync(() => void pending--)));
			});
		// still the test clock, so `TestClock.adjust` in `body` moves it
		const counting: Clock.Clock = { ...clock, sleep };
		return body(() => pending).pipe(Effect.provideService(Clock.Clock, counting));
	});
const keys = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`);
const small = (i: number) => ({ rows: [{ id: `r${i}` }] });
const large = (i: number) => ({
	rows: [{ id: `r${String(i).padStart(3, '0')}`, text: 'x'.repeat(128 * 1024) }]
});
const FIVE_MINUTES = 5 * 60 * 1000;

describe('page retained answers', () => {
	it.effect(
		'256 small answers keep the newest 64 with 64 timers; re-entry of every key leaves none',
		() =>
			counted((pending) =>
				Effect.gen(function* () {
					const retained = yield* retained_answers;
					yield* Effect.forEach(keys(256), (key, i) => retained.save(key, small(i)), {
						discard: true
					});
					expect(pending()).toBe(64);
					const taken = yield* Effect.forEach(keys(256), (key) => retained.take(key));
					expect(taken).toEqual(
						keys(256).map((_, i) => (i < 192 ? undefined : { value: small(i) }))
					);
					expect(pending()).toBe(0);
				})
			)
	);
	it.effect('large answers keep the newest that fit 4 MiB, one timer each', () =>
		counted((pending) =>
			Effect.gen(function* () {
				const retained = yield* retained_answers;
				yield* Effect.forEach(keys(100), (key, i) => retained.save(key, large(i)), {
					discard: true
				});
				expect(pending()).toBe(31);
				const taken = yield* Effect.forEach(keys(100), (key) => retained.take(key));
				expect(taken).toEqual(
					keys(100).map((_, i) => (i < 69 ? undefined : { value: large(i) }))
				);
				expect(pending()).toBe(0);
			})
		)
	);
	it.effect('an answer and its timer go exactly 5 minutes after it is saved', () =>
		counted((pending) =>
			Effect.gen(function* () {
				const retained = yield* retained_answers;
				yield* retained.save('k', small(0));
				yield* TestClock.adjust(FIVE_MINUTES - 1);
				expect(pending()).toBe(1);
				yield* TestClock.adjust(1);
				expect(pending()).toBe(0);
				expect(yield* retained.take('k')).toBeUndefined();
			})
		)
	);
	it.effect('a drop and a clear release their answers and timers', () =>
		counted((pending) =>
			Effect.gen(function* () {
				const retained = yield* retained_answers;
				yield* Effect.forEach(keys(10), (key, i) => retained.save(key, small(i)), {
					discard: true
				});
				yield* retained.drop('k0');
				expect(pending()).toBe(9);
				yield* retained.clear;
				expect(pending()).toBe(0);
				const taken = yield* Effect.forEach(keys(10), (key) => retained.take(key));
				expect(taken.every((value) => value === undefined)).toBe(true);
			})
		)
	);
	it.effect('an answer saved again near the old deadline outlives the old timer', () =>
		counted((pending) =>
			Effect.gen(function* () {
				const retained = yield* retained_answers;
				yield* retained.save('k', small(1));
				yield* TestClock.adjust(FIVE_MINUTES - 1);
				yield* retained.save('k', small(2));
				yield* TestClock.adjust(1);
				expect(pending()).toBe(1);
				expect(yield* retained.take('k')).toEqual({ value: small(2) });
				expect(pending()).toBe(0);
			})
		)
	);
	it.effect('preserves generation cursor metadata (v, epoch) alongside the saved value', () =>
		counted((pending) =>
			Effect.gen(function* () {
				const retained = yield* retained_answers;
				yield* retained.save('k', small(7), { v: 42, epoch: 'epoch-1' });
				expect(pending()).toBe(1);
				expect(yield* retained.take('k')).toEqual({
					value: small(7),
					v: 42,
					epoch: 'epoch-1'
				});
				expect(pending()).toBe(0);
			})
		)
	);
});
