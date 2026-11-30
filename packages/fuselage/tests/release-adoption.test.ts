// @vitest-environment happy-dom
// The shell's release watcher: first attachment, reconnects, guards (a save in flight, an unsent draft), metadata
// failures, a missing lazy module and rollback, each against a host whose selection the test sets.
import { expect, it } from '@effect/vitest';
import { Effect, Fiber, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import type { SyncStatus } from '../src/page/fuselage.ts';
import { ShellError } from '../src/shell/api-types.ts';
import { adopt_release, module_loaded, release_step } from '../src/shell/release-adoption.ts';
import './setup-happy-dom.ts';

/** The host's selection: each read answers the next client, or fails with a status (the last answer repeats). */
const host = (...answers: readonly (string | number)[]) => {
	let reads = 0;
	const selected = Effect.suspend(() => {
		const answer = answers[Math.min(reads++, answers.length - 1)] ?? 503;
		return typeof answer === 'number'
			? Effect.fail(new ShellError({ code: 'unavailable', message: 'Unavailable', status: answer }))
			: Effect.succeed({ client: answer });
	});
	return { selected, reads: () => reads };
};

const watcher = (o: {
	readonly states: readonly SyncStatus[];
	readonly selected: ReturnType<typeof host>['selected'];
	readonly running: string;
	readonly failed?: string;
	readonly wakes?: number;
}) => {
	let reloads = 0;
	return {
		run: adopt_release({
			states: Stream.fromIterable(o.states),
			wake: Stream.fromIterable(Array.from({ length: o.wakes ?? 0 }, () => undefined)),
			selected: o.selected,
			running: o.running,
			failed: () => o.failed ?? null,
			reload: Effect.sync(() => {
				reloads++;
			})
		}),
		reloads: () => reloads
	};
};

/** A page guard, as a form's `beforeunload`: it vetoes leaving while `held`, and counts how often it was asked. */
const guard = (held: () => boolean) => {
	let probes = 0;
	const listener = (event: Event) => {
		probes++;
		if (held()) event.preventDefault();
	};
	return Effect.acquireRelease(
		Effect.sync(() => window.addEventListener('beforeunload', listener)),
		() => Effect.sync(() => window.removeEventListener('beforeunload', listener))
	).pipe(Effect.as(() => probes));
};

const elapse = (seconds: number) =>
	Effect.gen(function* () {
		for (let i = 0; i < seconds; i++) yield* TestClock.adjust('1 second');
	});

it('adopts only a known, different selection and retries a failed module once', () => {
	expect(release_step('a', 'a', 'loaded')).toBe('current');
	expect(release_step('a', 'b', 'loaded')).toBe('adopt');
	expect(release_step('b', 'a', 'loaded')).toBe('adopt');
	expect(release_step('a', undefined, 'loaded')).toBe('current');
	expect(release_step(undefined, 'a', 'loaded')).toBe('current');
	expect(release_step('a', 'a', 'failed')).toBe('retry');
	expect(release_step('a', 'a', 'retried')).toBe('current');
	expect(release_step('a', 'b', 'retried')).toBe('adopt');
});

it.effect(
	'checks the first attachment: a hello after the cutover adopts, an unchanged client stays',
	() =>
		Effect.gen(function* () {
			const late = watcher({
				states: ['connecting', 'live'],
				selected: host('b').selected,
				running: 'a'
			});
			yield* late.run;
			expect(late.reloads()).toBe(1);
			const unchanged = host('a');
			const clean = watcher({
				states: ['connecting', 'live'],
				selected: unchanged.selected,
				running: 'a'
			});
			yield* clean.run;
			expect({ reads: unchanged.reads(), reloads: clean.reloads() }).toEqual({
				reads: 1,
				reloads: 0
			});
		})
);

it.effect('an online tab and one that missed the release close both adopt on reconnect', () =>
	Effect.gen(function* () {
		for (const states of [
			['connecting', 'live', 'closed', 'connecting', 'live'],
			['connecting', 'live', 'connecting', 'live']
		] as const) {
			const cutover = host('a', 'b');
			const tab = watcher({ states, selected: cutover.selected, running: 'a' });
			yield* tab.run;
			expect({ reads: cutover.reads(), reloads: tab.reloads() }).toEqual({ reads: 2, reloads: 1 });
		}
	})
);

it.effect('a save in flight defers adoption until it settles, then adopts the selection', () =>
	Effect.scoped(
		Effect.gen(function* () {
			let saving = true;
			const probes = yield* guard(() => saving);
			const promoted = host('b');
			const tab = watcher({
				states: ['connecting', 'live'],
				selected: promoted.selected,
				running: 'a'
			});
			const fiber = yield* Effect.forkChild(tab.run);
			yield* elapse(10);
			expect(tab.reloads()).toBe(0);
			expect(probes()).toBeGreaterThan(1);
			saving = false;
			yield* elapse(2);
			yield* Fiber.join(fiber);
			expect({ reads: promoted.reads(), reloads: tab.reloads() }).toEqual({ reads: 2, reloads: 1 });
		})
	)
);

it.effect(
	'an unsent draft defers adoption; a rollback while it waits keeps the running graph',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				let draft = true;
				yield* guard(() => draft);
				const promoted = host('b');
				const tab = watcher({
					states: ['connecting', 'live'],
					selected: promoted.selected,
					running: 'a'
				});
				const fiber = yield* Effect.forkChild(tab.run);
				yield* elapse(10);
				expect(tab.reloads()).toBe(0);
				draft = false;
				yield* elapse(2);
				yield* Fiber.join(fiber);
				expect(tab.reloads()).toBe(1);

				draft = true;
				const rolledBack = host('b', 'a');
				const held = watcher({
					states: ['connecting', 'live'],
					selected: rolledBack.selected,
					running: 'a'
				});
				const waiting = yield* Effect.forkChild(held.run);
				yield* elapse(10);
				draft = false;
				yield* elapse(2);
				yield* Fiber.join(waiting);
				expect({ reads: rolledBack.reads(), reloads: held.reloads() }).toEqual({
					reads: 2,
					reloads: 0
				});
			})
		)
);

it.effect('a tab on the promoted client adopts the rollback', () =>
	Effect.gen(function* () {
		const tab = watcher({
			states: ['connecting', 'live'],
			selected: host('a').selected,
			running: 'b'
		});
		yield* tab.run;
		expect(tab.reloads()).toBe(1);
	})
);

it.effect('failed metadata keeps the running graph and retries; a refusal is not retried', () =>
	Effect.gen(function* () {
		const flaky = host(503, 0, 'a');
		const recovered = watcher({
			states: ['connecting', 'live'],
			selected: flaky.selected,
			running: 'a'
		});
		const first = yield* Effect.forkChild(recovered.run);
		yield* elapse(30);
		yield* Fiber.join(first);
		expect({ reads: flaky.reads(), reloads: recovered.reloads() }).toEqual({
			reads: 3,
			reloads: 0
		});

		const down = host(503);
		const outage = watcher({
			states: ['connecting', 'live'],
			selected: down.selected,
			running: 'a'
		});
		const second = yield* Effect.forkChild(outage.run);
		yield* elapse(30);
		yield* Fiber.join(second);
		expect({ reads: down.reads(), reloads: outage.reloads() }).toEqual({ reads: 5, reloads: 0 });

		const denied = host(403);
		const refused = watcher({
			states: ['connecting', 'live'],
			selected: denied.selected,
			running: 'a'
		});
		yield* refused.run;
		expect({ reads: denied.reads(), reloads: refused.reloads() }).toEqual({ reads: 1, reloads: 0 });

		const promoted = host(503, 'b');
		const late = watcher({
			states: ['connecting', 'live'],
			selected: promoted.selected,
			running: 'a'
		});
		const third = yield* Effect.forkChild(late.run);
		yield* elapse(30);
		yield* Fiber.join(third);
		expect(late.reloads()).toBe(1);
	})
);

it.effect(
	'a missing lazy module reloads the same release once, and again only after it loads',
	() =>
		Effect.gen(function* () {
			sessionStorage.clear();
			const missing = () =>
				watcher({
					states: [],
					wakes: 1,
					selected: host('a').selected,
					running: 'a',
					failed: 'crm/dashboard'
				});
			const first = missing();
			yield* first.run;
			expect(first.reloads()).toBe(1);
			// the reloaded document misses the same module again: it keeps its error, no second reload and no loop
			const again = missing();
			yield* again.run;
			expect(again.reloads()).toBe(0);
			module_loaded('a', 'crm/dashboard');
			const later = missing();
			yield* later.run;
			expect(later.reloads()).toBe(1);
			module_loaded('a', 'crm/dashboard');
		})
);
