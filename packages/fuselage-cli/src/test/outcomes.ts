// What a test expects of a write, said once: it committed, it is held for approval, or it was refused.
import { Effect } from 'effect';
import type { Id, ModelName } from '@norbital-ai/fuselage';
import { ActRefused } from '@norbital-ai/fuselage/errors';

type Written = { readonly model: string; readonly id: string; readonly revision: number };
type Outcome = { readonly kind: string; readonly records?: readonly Written[] };

/**
 * A write that committed: its answer, with `of(model)`, the first record of `model` it wrote as the `{ id, revision }`
 * a later write's `target` takes. Any other outcome fails the test.
 */
export const committed = <A extends Outcome>(
	answer: A
): A & {
	readonly kind: 'committed';
	readonly of: <C extends ModelName>(model: C) => { id: Id<C>; revision: number };
} => {
	const done = (a: A): a is A & { readonly kind: 'committed' } => a.kind === 'committed';
	if (!done(answer)) throw new Error(`Not committed: ${JSON.stringify(answer)}`);
	const records: Outcome['records'] = answer.records;
	return {
		...answer,
		of: <C extends ModelName>(model: C) => {
			// a written record's model is its id's brand
			const record = records?.find(
				(row): row is Written & { readonly id: Id<C> } => row.model === model
			);
			if (record === undefined) throw new Error(`The write committed no ${model}`);
			return { id: record.id, revision: record.revision };
		}
	};
};

/** A write held for approval: its request's id, as `approvals.decide` takes it. Any other outcome fails the test. */
export const held = (answer: { readonly kind: string; readonly request_id?: string }) => {
	if (answer.kind !== 'pending_approval' || answer.request_id === undefined)
		throw new Error(`Not held for approval: ${JSON.stringify(answer)}`);
	return answer.request_id;
};

/** The refusal a write fails with (`key`, `values`, `field`, `message`). A write that goes through, or fails another way, fails the test. */
export const refusal = <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<ActRefused, A, R> =>
	Effect.flip(write).pipe(
		Effect.flatMap((failure) =>
			failure instanceof ActRefused ? Effect.succeed(failure) : Effect.die(failure)
		)
	);
