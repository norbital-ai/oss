// @vitest-environment happy-dom
// A member's page asks again who it is for on a dropped link, the network's return and a back/forward-cache restore:
// a definitive refusal denies it, a transient failure keeps it, and a restore paints nothing until it is confirmed.
import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import type { SyncStatus } from '../src/page/fuselage.ts';
import { ShellError } from '../src/shell/api-types.ts';
import { confirm_member } from '../src/shell/membership.ts';
import './setup-happy-dom.ts';

const refused = (status: number, code: string) =>
	new ShellError({ code, message: 'You are no longer a member of this workspace.', status });
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true });
/** The browser keeps the page in, or restores it from, its back/forward cache. */
const cache = (type: 'pagehide' | 'pageshow', persisted = true) =>
	Effect.sync(() => window.dispatchEvent(Object.assign(new Event(type), { persisted }))).pipe(
		Effect.andThen(settle)
	);
const link = (states: Queue.Queue<SyncStatus>, ...next: readonly SyncStatus[]) =>
	Effect.forEach(next, (state) => Queue.offer(states, state), { discard: true }).pipe(
		Effect.andThen(settle)
	);

/** The member `m1`'s page: what it showed (`true`) or hid (`false`), and its denials, as the workspace answers. */
const page = (answer: () => Effect.Effect<string | null, ShellError>) =>
	Effect.gen(function* () {
		const states = yield* Queue.unbounded<SyncStatus>(),
			shown: boolean[] = [],
			denied: string[] = [];
		let asked = 0;
		const fiber = yield* Effect.forkChild(
			confirm_member({
				states: Stream.fromQueue(states),
				member: 'm1',
				authority: Effect.suspend(() => {
					asked++;
					return answer();
				}),
				conceal: (hidden) => void shown.push(!hidden),
				deny: (error) => Effect.sync(() => void denied.push(`${error.status} ${error.code}`))
			})
		);
		yield* settle;
		return { states, shown, denied, asked: () => asked, fiber };
	});
/** Answers held until the test settles each: a recheck in flight. */
const pending = () => {
	const asked: Deferred.Deferred<string | null, ShellError>[] = [];
	return {
		asked,
		answer: () =>
			Effect.flatMap(Deferred.make<string | null, ShellError>(), (deferred) => {
				asked.push(deferred);
				return Deferred.await(deferred);
			})
	};
};

it.effect(
	'a link that was live and drops asks again, and a definitive refusal denies the page',
	() =>
		Effect.gen(function* () {
			const p = yield* page(() => Effect.fail(refused(401, 'notMember')));
			yield* link(p.states, 'connecting', 'live');
			// the first connection is no drop
			expect(p.asked()).toBe(0);
			yield* link(p.states, 'connecting');
			expect(p.asked()).toBe(1);
			expect(p.denied).toEqual(['401 notMember']);
			expect(p.shown).toEqual([]);
			yield* Fiber.interrupt(p.fiber);
		})
);

it.effect(
	'a transient failure decides nothing: bounded retries keep the page, and the network’s return asks again',
	() =>
		Effect.gen(function* () {
			let online = false;
			const p = yield* page(() =>
				online ? Effect.succeed('m1') : Effect.fail(refused(0, 'offline'))
			);
			yield* link(p.states, 'connecting', 'live', 'connecting');
			for (let second = 0; second < 10; second++) {
				yield* TestClock.adjust('1 second');
				yield* settle;
			}
			// one ask and four bounded retries, then the page stays as an offline page does
			expect(p.asked()).toBe(5);
			expect(p.denied).toEqual([]);
			expect(p.shown).toEqual([true]);
			online = true;
			yield* Effect.sync(() => window.dispatchEvent(new Event('online')));
			yield* settle;
			expect(p.asked()).toBe(6);
			expect(p.shown).toEqual([true, true]);
			expect(p.denied).toEqual([]);
			yield* Fiber.interrupt(p.fiber);
		})
);

it.effect(
	'a cached page is hidden as it leaves and stays hidden on restore until its member is confirmed',
	() =>
		Effect.gen(function* () {
			const held = pending(),
				p = yield* page(held.answer);
			// hidden inside the event itself: the browser freezes the page before any later turn
			window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
			expect(p.shown).toEqual([false]);
			// an ordinary navigation back, a fresh document, is the host's to authorize: no ask here
			yield* cache('pageshow', false);
			expect(p.asked()).toBe(0);
			yield* cache('pageshow');
			expect(p.asked()).toBe(1);
			expect(p.shown).toEqual([false]);
			yield* Deferred.succeed(held.asked[0] ?? (yield* Effect.die('no ask')), 'm1');
			yield* settle;
			expect(p.shown).toEqual([false, true]);

			// restored after the member lost the page: it never shows again, and the denial does
			yield* cache('pagehide');
			yield* cache('pageshow');
			yield* Deferred.succeed(held.asked[1] ?? (yield* Effect.die('no ask')), null);
			yield* settle;
			expect(p.shown).toEqual([false, true, false]);
			expect(p.denied).toEqual(['401 notMember']);
			yield* Fiber.interrupt(p.fiber);
		})
);

it.effect('a recheck in flight as the page leaves for the cache never reveals the restore', () =>
	Effect.gen(function* () {
		const held = pending(),
			p = yield* page(held.answer);
		yield* link(p.states, 'connecting', 'live', 'connecting');
		expect(p.asked()).toBe(1);
		yield* cache('pagehide');
		yield* Deferred.succeed(held.asked[0] ?? (yield* Effect.die('no ask')), 'm1');
		yield* settle;
		expect(p.shown).toEqual([false]);
		yield* cache('pageshow');
		yield* Deferred.succeed(held.asked[1] ?? (yield* Effect.die('no ask')), 'm1');
		yield* settle;
		expect(p.shown).toEqual([false, true]);
		yield* Fiber.interrupt(p.fiber);
	})
);
