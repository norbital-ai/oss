import { expect, it } from '@effect/vitest';
import { Clock, Effect, Exit, Fiber, Scope } from 'effect';
import { callbackCompletion, signInPage } from '../src/oauth.ts';
import { HOOK } from './kit.ts';

it.effect(
	'publishes a shared completion even when its first waiter is interrupted as it starts',
	() =>
		Effect.gen(function* () {
			const completion = yield* callbackCompletion,
				scope = yield* Scope.Scope;
			let pending: { state: string; at: number } | null = {
				state: 'one-attempt',
				at: yield* Clock.currentTimeMillis
			};
			let first: Fiber.Fiber<unknown, unknown> | undefined;
			let runs = 0;
			const callback = () =>
				completion.run(
					'one-attempt',
					() => pending,
					() => new Response('expired', { status: 400 }),
					() =>
						Effect.gen(function* () {
							pending = null;
							runs++;
							if (first !== undefined)
								yield* Effect.forkIn(Fiber.interrupt(first), scope, { startImmediately: true });
							return new Response('completed');
						})
				);
			const abandoned = yield* Effect.forkChild(
				Effect.withFiber((fiber) => {
					first = fiber;
					return callback();
				})
			);
			expect(Exit.isFailure(yield* Fiber.await(abandoned))).toBe(true);
			const response = yield* callback();
			expect(response.status).toBe(200);
			expect(yield* Effect.promise(() => response.text())).toBe('completed');
			expect(runs).toBe(1);
		})
);

it.effect(
	'a finished sign-in closes its window or goes back to the workspace; a refused one says why',
	() =>
		Effect.gen(function* () {
			const html = (response: Response) => Effect.promise(() => response.text());
			const done = signInPage(
				{ webhook_url: HOOK },
				'/workspace/connection/integrations',
				'Signed in',
				true
			);
			expect([done.status, done.headers.get('content-type')]).toEqual([
				200,
				'text/html; charset=utf-8'
			]);
			const page = yield* html(done);
			expect(page).toContain('window.close()');
			expect(page).toContain('href="https://ws.example/acme/workspace/connection/integrations"');
			const refused = signInPage({ webhook_url: HOOK }, '/', 'Not signed in: <b>no</b>', false);
			expect(refused.status).toBe(400);
			const reason = yield* html(refused);
			expect(reason).toContain('Not signed in: &#60;b&#62;no&#60;/b&#62;');
			expect(reason).toContain('href="https://ws.example/acme/"');
			expect(reason).not.toContain('<script>');
		})
);
