// What the panel asks of the host: every act runs in one set that ends with the panel, and one that did not happen says why.
import { attach, fork } from '@norbital-ai/ui/effect';
import { Effect, FiberSet, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { ShellApi } from '../api-types.ts';

export type Act = ReturnType<ShellApi['agent']['stop']>;
type Told = { readonly message: string };

export class AgentPanelFailed extends Schema.TaggedError<AgentPanelFailed>()('AgentPanelFailed', {
	message: Schema.String,
	cause: Schema.Defect()
}) {}

/** What an act committed, undefined while it is still held; a refusal fails with its own words. */
export const output_of = (
	call: Act
): Effect.Effect<Json | undefined, Effect.Error<Act> | AgentPanelFailed> =>
	Effect.flatMap(call, (outcome) =>
		outcome.kind === 'refused'
			? Effect.fail(new AgentPanelFailed({ message: outcome.message, cause: outcome }))
			: Effect.succeed(outcome.kind === 'committed' ? outcome.output : undefined)
	);
/** Why an act did not happen; null once it did. */
export const problem_of = (call: Act): Effect.Effect<string | null> =>
	Effect.match(output_of(call), {
		onFailure: (cause) => cause.message,
		onSuccess: () => null
	});

export class PanelActs {
	/** Why the last act did not happen, above the composer. */
	problem = $state<string | null>(null);
	#running: FiberSet.FiberSet<void, never> | null = null;

	/** The set lives while its element does; `opening` is its first work. */
	lifetime(opening: Effect.Effect<void, Told>) {
		return attach(() =>
			Effect.gen({ self: this }, function* () {
				const running = yield* FiberSet.make<void, never>();
				this.#running = running;
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => {
						if (this.#running === running) this.#running = null;
					})
				);
				this.run(opening);
				yield* Effect.never;
			})
		);
	}
	run(work: Effect.Effect<void, Told>): void {
		if (this.#running === null) return;
		const told = work.pipe(
			Effect.catch((cause) =>
				Effect.sync(() => {
					this.problem = cause.message;
				})
			)
		);
		fork(FiberSet.run(this.#running, told));
	}
	/** Runs one act; `settled` hears why it did not happen, or null once it did. */
	act(call: Act, settled?: (problem: string | null) => void): void {
		this.run(
			Effect.map(problem_of(call), (problem) => {
				this.problem = problem;
				settled?.(problem);
			})
		);
	}
}
