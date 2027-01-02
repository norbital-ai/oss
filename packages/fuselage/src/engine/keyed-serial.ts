import { Effect, RcMap, Semaphore } from 'effect';

/** One holder per key at a time; a key's lock lives only while someone holds or waits for it. */
export const keyedSerial = Effect.fn('keyedSerial')(function* () {
	const locks = yield* RcMap.make({ lookup: (_key: string) => Semaphore.make(1) });
	return {
		serial:
			(key: string) =>
			<A, E, R>(work: Effect.Effect<A, E, R>) =>
				Effect.scoped(Effect.flatMap(RcMap.get(locks, key), (lock) => lock.withPermit(work))),
		/** `work` unless `key` is held now: then none of it runs, and the answer is none. */
		unlessHeld:
			(key: string) =>
			<A, E, R>(work: Effect.Effect<A, E, R>) =>
				Effect.scoped(
					Effect.flatMap(RcMap.get(locks, key), (lock) => lock.withPermitsIfAvailable(1)(work))
				)
	};
});
export type KeyedSerial = Effect.Success<ReturnType<typeof keyedSerial>>;
