// The turns running in this process, at most one per conversation (`conversation.kernel.ts`). A second request to run one
// rings the running turn, which takes the new input at its next step or, where it has none left, leaves it to the next
// turn, so one conversation never runs twice at once here.
import { uuidv7 } from '@norbital-ai/host-api';
import { Effect, Exit, Fiber, FiberMap, Option, type Scope } from 'effect';
import type { EngineError } from '../errors.ts';
import type { TurnResult } from '../services.ts';
import type { DrainOptions } from './config.ts';
import { asked, ended, starts } from './conversation.kernel.ts';
import type { Left } from './lifecycle.kernel.ts';
import type { AgentStore } from './messages.ts';
import type { Queue } from './queue.ts';
import type { MessageRow } from './schema.ts';
import type { TurnEnd } from './turn-state.ts';

type RunningTurnsDeps = {
	readonly queue: Pick<Queue, 'ring' | 'waiting'>;
	/** One turn, from its claim to its close. */
	readonly run: (
		id: string,
		turn: string,
		options: DrainOptions
	) => Effect.Effect<TurnEnd, EngineError, Scope.Scope>;
	/** Runs a conversation by whoever takes its turns (`Turns`): `drain`, and for an envoy's, its replies sent. */
	readonly attend: (id: string) => Effect.Effect<unknown, EngineError>;
	/** An interrupted turn lets go of its conversation. */
	readonly release: AgentStore['release'];
	/** A turn ended with its reply (none when it failed or was interrupted), and left its conversation so. */
	readonly ended: (id: string, reply: MessageRow | null, left: Left) => Effect.Effect<void>;
	/** Told how many turns run here as each starts and ends: one works on past the request that started it. */
	readonly count: (running: number) => void;
};

export const makeRunningTurns = Effect.fn('Agents.runningTurns')(function* (
	deps: RunningTurnsDeps
) {
	const { queue, count } = deps;
	const running = yield* FiberMap.make<string, TurnEnd, EngineError>();
	/** The conversations whose running turn was rung by one that left its input to it. */
	const rung = new Set<string>();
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
		const existing = Option.getOrUndefined(yield* FiberMap.get(running, id));
		if (asked('drain', existing)._tag === 'Ring') {
			rung.add(id);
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
		const exit = yield* Fiber.await(fiber),
			next = ended(rung.delete(id));
		if (Exit.isFailure(exit)) yield* deps.ended(id, null, 'cut');
		else if (exit.value.ran) yield* deps.ended(id, exit.value.reply, exit.value.left);
		// input left to a turn that had no step left for it
		if (next === 'look') yield* look(id).pipe(Effect.ignoreCause({ log: 'Warn' }));
		return yield* exit;
	});

	/** A turn for input that waits: with none, it would only flash the conversation as running. */
	const look = Effect.fnUntraced(function* (id: string) {
		if (starts(yield* queue.waiting(id))) yield* deps.attend(id);
	});

	/** Runs a conversation once its running turn (if any) ends, so an input that landed as it finished is not left queued. */
	const kick = (id: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const existing = Option.getOrUndefined(yield* FiberMap.get(running, id));
			const next = asked('kick', existing);
			if (next._tag === 'Follow') {
				yield* queue.ring(id);
				yield* Fiber.await(next.turn);
			}
			yield* look(id);
		}).pipe(Effect.ignoreCause({ log: 'Warn' }));

	return {
		drain,
		kick,
		/** A turn of the conversation is running here, in the only process that runs them. */
		turning: (id: string) => FiberMap.hasUnsafe(running, id),
		/** Interrupts the conversation's turn, the model call in flight included. */
		interrupt: (id: string) => FiberMap.remove(running, id)
	};
});
export type RunningTurns = Effect.Success<ReturnType<typeof makeRunningTurns>>;
