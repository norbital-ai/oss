import { Effect, Predicate } from 'effect';
import type { ActFailure, OutcomeFeedback, ReadError, UiContext } from '../client/contract.js';
import { fuselage_of } from '../client/context.js';
import { fork } from '../effect/index.js';
import { follow_run, starts_run } from '../runs/follow.js';
import { notify } from './outcome.js';

/** What a held or queued write answers; any other success is a commit. */
const held = (value: unknown): value is { kind: 'pending_approval' | 'running' } =>
	Predicate.hasProperty(value, 'kind') && (value.kind === 'pending_approval' || value.kind === 'running');

/** A run's typed failure in the shared words: a refusal's or failed request's own message, else a conflict or unknown. */
const failed = (error: ActFailure | ReadError): OutcomeFeedback =>
	error._tag === 'ActConflict'
		? { kind: 'conflict' }
		: error._tag === 'ActUnknown'
			? { kind: 'unknown' }
			: { kind: 'refused', message: error.message };

/**
 * A page's writes in one call each (call it while the component initializes): `const save = use_act(ctx)`, then
 * `save.run(ctx.act({ … }), { saved, then, catch })`. The effect may be a whole chain (an upload, its write, a
 * follow-up): `pending` is true until all of it ends; a run asked for meanwhile is dropped, never queued, so a
 * repeated click writes once (disable its control on `pending`). The commit, the hold or the typed failure is toasted
 * in the shared words (`saved` replaces "Saved"), then `then` receives the success or `catch` the failure: a refusal, a
 * conflict, an unknown outcome, or a request of the chain (an upload, a read) that failed. Either may start the next
 * run. A job (`save.run(ctx.run(…))`)
 * succeeds once it is queued, and how it ended is toasted when it has, wherever the person is by then (`follow_run`).
 * A fiber ends with the mounted edge.
 */
export function use_act(ctx: UiContext) {
	let pending = $state(false);
	return {
		get pending() {
			return pending;
		},
		run<A, E extends ActFailure | ReadError>(
			effect: Effect.Effect<A, E>,
			options: {
				readonly saved?: string;
				readonly then?: (success: A) => void;
				readonly catch?: (failure: E) => void;
			} = {}
		): void {
			if (pending) return;
			const fuselage = fuselage_of(ctx);
			pending = true;
			fork(
				effect.pipe(
					// free before `then` or `catch` hears of it: either may start the next run
					Effect.ensuring(
						Effect.sync(() => {
							pending = false;
						})
					),
					Effect.tap((success) =>
						Effect.sync(() => {
							notify(
								fuselage,
								held(success) ? success : starts_run(effect) ? { kind: 'running' } : { kind: 'committed' },
								options.saved
							);
							if (starts_run(effect)) follow_run(ctx, effect);
							options.then?.(success);
						})
					),
					Effect.catch((error: E) =>
						Effect.sync(() => {
							notify(fuselage, failed(error));
							options.catch?.(error);
						})
					)
				)
			);
		}
	};
}
