// The turns running in this process, at most one per conversation. A second request to run one rings the running turn,
// which takes the new input at its next step, so one conversation never runs twice at once here.
import { uuidv7 } from '@norbital-ai/host-api';
import { Effect, Exit, Fiber, FiberMap, Option, type Scope } from 'effect';
import type { EngineError } from '../errors.ts';
import type { TurnResult } from '../services.ts';
import type { DrainOptions } from './config.ts';
import type { AgentStore } from './messages.ts';
import type { Queue } from './queue.ts';
import type { MessageRow } from './schema.ts';

type RunningTurnsDeps = {
	readonly queue: Pick<Queue, 'ring' | 'waiting'>;
	/** One turn, from its claim to its close. */
	readonly run: (
		id: string,
		turn: string,
		options: DrainOptions
	) => Effect.Effect<TurnResult, EngineError, Scope.Scope>;
	/** An interrupted turn lets go of its conversation. */
	readonly release: AgentStore['release'];
	/** A turn ended with its reply; none when it failed or was interrupted. */
	readonly ended: (id: string, reply: MessageRow | null) => Effect.Effect<void>;
	/** Told how many turns run here as each starts and ends: one works on past the request that started it. */
	readonly count: (running: number) => void;
};

export const makeRunningTurns = Effect.fn('Agents.runningTurns')(function* (
	deps: RunningTurnsDeps
) {
	const { queue, count } = deps;
	const running = yield* FiberMap.make<string, TurnResult, EngineError>();
	let working = 0;
	const counted = <A, E, R>(turn: Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.sync(() => count(++working)),
			() => turn,
			() => Effect.sync(() => count(--working))
		);

	const drain = Effect.fn('Agents.drainManaged')(function* (
		id: string,
		options: DrainOptions = {}
	): Effect.fn.Return<TurnResult, EngineError> {
		if (Option.isSome(yield* FiberMap.get(running, id))) {
			yield* queue.ring(id);
			return { ran: false, reply: null };
		}
		const turn = uuidv7();
		const fiber = yield* FiberMap.run(
			running,
			id,
			counted(Effect.scoped(deps.run(id, turn, options))).pipe(
				Effect.onInterrupt(() => deps.release(id, turn))
			),
			{ onlyIfMissing: true }
		);
		// a stopped sub-agent's turn is interrupted (stop removes it from `running`); its stopper tells the parent
		const exit = yield* Fiber.await(fiber);
		if (Exit.isFailure(exit)) yield* deps.ended(id, null);
		else if (exit.value.ran) yield* deps.ended(id, exit.value.reply);
		return yield* exit;
	});

	/** Runs a conversation once its running turn (if any) ends, so an input that landed as it finished is not left queued. */
	const kick = (id: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const existing = yield* FiberMap.get(running, id);
			if (Option.isSome(existing)) {
				yield* queue.ring(id);
				yield* Fiber.await(existing.value);
			}
			// the turn took it: a drain now would only flash the conversation as running
			if (yield* queue.waiting(id)) yield* drain(id);
		}).pipe(Effect.ignoreCause({ log: 'Warn' }));

	return {
		drain,
		kick,
		/** A turn of the conversation is running here, in the only process that runs them. */
		turning: (id: string) => FiberMap.hasUnsafe(running, id),
		/** Interrupts the conversation's turn, the model call in flight included. */
		interrupt: (id: string) => FiberMap.remove(running, id),
		settled: FiberMap.awaitEmpty(running).pipe(Effect.ignoreCause({ log: 'Warn' }))
	};
});
export type RunningTurns = Effect.Success<ReturnType<typeof makeRunningTurns>>;
