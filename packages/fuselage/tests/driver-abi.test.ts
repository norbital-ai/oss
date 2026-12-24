// The driver ABI, the engine's side: a provider's Promise link as Effects. Interrupting a call aborts the
// provider's signal, an answer is decoded, a send's refusal is the engine's `SendRefused` (from any module graph, by
// name), and a member the provider lacks is `Unavailable`.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Fiber, FiberSet } from 'effect';
import { FacilityFailure, type Link, SendRefused, Unavailable } from '@norbital-ai/host-api';
import { linkCalls } from '../src/engine/integrations/abi.ts';

describe('the driver ABI, engine side', () => {
	it.effect('interrupting a call aborts the signal the provider was given', () =>
		Effect.gen(function* () {
			let aborted = false,
				started = false;
			const link: Link = {
				close: async () => {},
				request: (_op, signal) =>
					new Promise(() => {
						started = true;
						signal.addEventListener('abort', () => {
							aborted = true;
						});
					})
			};
			const run = yield* FiberSet.makeRuntimePromise<never>();
			const fiber = yield* Effect.forkChild(
				linkCalls(link, run, 'test').request({ method: 'GET' })
			);
			yield* Effect.yieldNow;
			expect(started).toBe(true);
			yield* Fiber.interrupt(fiber);
			expect(aborted).toBe(true);
		})
	);

	it.effect('a reconcile page is decoded: a `since` that is no instant is refused', () =>
		Effect.gen(function* () {
			const run = yield* FiberSet.makeRuntimePromise<never>();
			let since = '2026-10-01T00:00:00.000Z';
			const link: Link = {
				close: async () => {},
				reconcile: async (thread) => ({ messages: [{ id: thread }], complete: true, since })
			};
			const calls = linkCalls(link, run, 'test');
			expect(yield* calls.reconcile('t1', '2026-09-01T00:00:00.000Z')).toEqual({
				messages: [{ id: 't1' }],
				complete: true,
				since
			});
			since = 'next page';
			expect(yield* Effect.flip(calls.reconcile('t1', since))).toMatchObject({
				_tag: 'FacilityFailure',
				kind: 'upstream'
			});
			const absent: Link = { close: async () => {} };
			expect(
				yield* Effect.flip(linkCalls(absent, run, 'test').reconcile('t1', since))
			).toBeInstanceOf(Unavailable);
		})
	);

	it.effect(
		'decodes answers, classifies a send refusal by name, and fails an absent member as Unavailable',
		() =>
			Effect.gen(function* () {
				// a `SendRefused` from another module graph: an Error named so, with its code and permanence
				const foreign = Object.assign(new Error('the number is not on WhatsApp'), {
					name: 'SendRefused',
					code: '63003',
					permanent: true
				});
				let sent = 0;
				const link: Link = {
					close: async () => {},
					send: async () => {
						sent++;
						if (sent === 1) return { provider_id: 'p1', presume_after_ms: 60_000 };
						throw foreign;
					},
					renew: async () => '2026-10-15T00:00:00.000Z',
					read: async () => ({ items: [{ id: 'e1' }], cursor: 'c2', more: false })
				};
				const run = yield* FiberSet.makeRuntimePromise<never>();
				const calls = linkCalls(link, run, 'test');
				expect(yield* calls.send({ to: '+65', text: 'hi' })).toEqual({
					provider_id: 'p1',
					presume_after_ms: 60_000
				});
				const refused = yield* Effect.flip(calls.send({ to: '+65', text: 'hi' }));
				expect(refused).toBeInstanceOf(SendRefused);
				expect(refused).toMatchObject({
					message: 'the number is not on WhatsApp',
					code: '63003',
					permanent: true
				});
				// A foreign JavaScript provider can violate the ABI despite this graph's typed interface.
				Object.defineProperty(link, 'send', { value: async () => ({ provider_id: 7 }) });
				expect(
					yield* Effect.flip(linkCalls(link, run, 'test').send({ to: '+65', text: 'hi' }))
				).toMatchObject({ _tag: 'FacilityFailure', kind: 'upstream' });
				expect(yield* calls.renew).toBe('2026-10-15T00:00:00.000Z');
				expect(yield* calls.read('events', 'all', null)).toEqual({
					items: [{ id: 'e1' }],
					cursor: 'c2',
					more: false
				});
				const absent = yield* Effect.flip(calls.typing('+65', true));
				expect(absent).toBeInstanceOf(Unavailable);
				expect(absent).toMatchObject({ facility: 'link.typing' });
				expect(yield* Effect.flip(calls.discover)).toBeInstanceOf(Unavailable);
			})
	);

	it.effect('a provider whose answer is not its result is upstream', () =>
		Effect.gen(function* () {
			const link: Link = { close: async () => {} };
			Object.defineProperty(link, 'discover', { value: async () => [{ id: 1 }] });
			const run = yield* FiberSet.makeRuntimePromise<never>();
			const e = yield* Effect.flip(linkCalls(link, run, 'test').discover);
			expect(e).toBeInstanceOf(FacilityFailure);
			expect(e).toMatchObject({
				kind: 'upstream',
				message: 'link answered something that is not its result'
			});
		})
	);
});
