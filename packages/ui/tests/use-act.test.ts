// `use_act`: one run at a time, its outcome toasted in the shared words, its success or typed failure handed back.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import type { Outcome as WireOutcome } from '../../fuselage/build/protocol/schema.js';
import { TransportFailed } from '../../fuselage/build/decl/errors/browser.js';
import { mount_edge } from '../src/effect/index.ts';
import { committed } from './act-envelope.ts';
import { browser, viewFixture, type ViewScript } from './view-fixture.ts';

const { use_act } = await import('../src/actions/act.svelte.ts');
const { toasts } = await import('../src/toast/toast.svelte.ts');

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
	toasts.splice(0);
});
const shown = () => toasts.map(({ tone, text }) => ({ tone, text }));
const settle = async () => {
	for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A page's `use_act` and one write, which `act` answers. */
const page = (act: ViewScript['act']) =>
	Effect.gen(function* () {
		// another file's toasts may still show: test files share their modules
		toasts.splice(0);
		const { fuselage } = yield* browser(() => viewFixture({ act }));
		close = mount_edge(ManagedRuntime.make(Layer.empty));
		return {
			save: use_act({ ui: { fuselage, kinds: {} } }),
			write: () =>
				fuselage.act({
					'jobs.update': [{ target: { id: 'j1', revision: 1 }, set: { title: 'A' } }]
				})
		};
	});

it.live(
	'a refusal is toasted and reaches `catch`; a run asked for meanwhile is dropped, and the next one starts',
	() =>
		Effect.gen(function* () {
			const answer = yield* Deferred.make<void>();
			const refusal: WireOutcome = { kind: 'refused', code: 'check', message: 'Too small' };
			let sent = 0;
			const { save, write } = yield* page((body) => {
				sent++;
				return sent === 1 ? Effect.as(Deferred.await(answer), refusal) : committed(body);
			});

			const ended = yield* Deferred.make<string>();
			save.run(write(), {
				then: () => Deferred.doneUnsafe(ended, Effect.succeed('then')),
				catch: (error) => Deferred.doneUnsafe(ended, Effect.succeed(error._tag))
			});
			assert.equal(save.pending, true);
			const dropped: string[] = [];
			save.run(write(), { then: () => dropped.push('then'), catch: () => dropped.push('catch') });

			yield* Deferred.succeed(answer, undefined);
			assert.equal(yield* Deferred.await(ended), 'ActRefused');
			yield* browser(settle);
			assert.deepEqual(shown(), [{ tone: 'error', text: 'Too small' }]);
			assert.equal(save.pending, false);
			assert.equal(sent, 1);
			assert.deepEqual(dropped, []);

			const saved = yield* Deferred.make<void>();
			save.run(write(), { then: () => Deferred.doneUnsafe(saved, Effect.void) });
			yield* Deferred.await(saved);
			assert.equal(sent, 2);
		})
);

it.live('`then` and `catch` may start the next run, which holds `pending` until it ends', () =>
	Effect.gen(function* () {
		const answer = yield* Deferred.make<void>();
		let sent = 0;
		const { save, write } = yield* page((body) => {
			sent++;
			if (sent === 1) return committed(body);
			return Effect.as(Deferred.await(answer), {
				kind: 'refused',
				code: 'check',
				message: 'Too small'
			} satisfies WireOutcome);
		});
		const began = yield* Deferred.make<void>(),
			again = yield* Deferred.make<void>();
		save.run(write(), {
			then: () => {
				save.run(write(), {
					catch: () => save.run(write(), { catch: () => Deferred.doneUnsafe(again, Effect.void) })
				});
				Deferred.doneUnsafe(began, Effect.void);
			}
		});
		yield* Deferred.await(began);
		yield* browser(settle);
		assert.equal(sent, 2);
		assert.equal(save.pending, true);
		yield* Deferred.succeed(answer, undefined);
		yield* Deferred.await(again);
		yield* browser(settle);
		assert.equal(sent, 3);
		assert.equal(save.pending, false);
	})
);

it.live(
	'a chain is one run: a later request that fails is toasted, reaches `catch` and ends `pending`',
	() =>
		Effect.gen(function* () {
			const { save, write } = yield* page(committed);
			const ended = yield* Deferred.make<string>();
			// the write commits, then the chain's follow-up never reaches the host
			const lost = new TransportFailed({ status: 503 });
			save.run(Effect.andThen(write(), Effect.fail(lost)), {
				then: () => Deferred.doneUnsafe(ended, Effect.succeed('then')),
				catch: (error) => Deferred.doneUnsafe(ended, Effect.succeed(error._tag))
			});
			assert.equal(save.pending, true);
			assert.equal(yield* Deferred.await(ended), 'TransportFailed');
			yield* browser(settle);
			assert.deepEqual(shown(), [{ tone: 'error', text: lost.message }]);
			assert.equal(save.pending, false);
		})
);

it.live(
	'a write that may stand is a warning in the failure’s own words, a lost race an error in its own',
	() =>
		Effect.gen(function* () {
			let answers: readonly WireOutcome[] = [
				{ kind: 'unknown', invocation: 'k1' },
				{ kind: 'conflict', records: [] }
			];
			const { save, write } = yield* page(() => {
				const [answer, ...rest] = answers;
				answers = rest;
				assert.ok(answer);
				return answer;
			});
			const said: { tone: string; text: string }[] = [];
			for (const tone of ['warning', 'error']) {
				const ended = yield* Deferred.make<string>();
				save.run(write(), {
					catch: (error) => Deferred.doneUnsafe(ended, Effect.succeed(error.message))
				});
				said.push({ tone, text: yield* Deferred.await(ended) });
				yield* browser(settle);
			}
			assert.deepEqual(shown(), said);
		})
);
