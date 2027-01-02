// What a generation remembers of its database. An answer is kept beside how many of the writes that can change it had
// finished before its read began, so a write that lands at any point after makes the answer stale at once.
import { Clock, Effect, Exit } from 'effect';
import { type ReadBegan, stands, unwritten } from './held.kernel.ts';

/** How long an answer stands with no write seen: another activation's write applies within it, this one's own at once. */
export const MEMO_MS = 5_000;

/** An answer as it was read. Only `Held.reading` makes one, and it counts the writes before it reads. */
export class Held<A> {
	readonly value: A;
	private readonly began: ReadBegan;
	private readonly writes: () => number;
	private constructor(value: A, began: ReadBegan, writes: () => number) {
		this.value = value;
		this.began = began;
		this.writes = writes;
	}
	/** `read`, told when it began, kept beside what `writes` counted before it. */
	static reading<A, E, R>(
		writes: () => number,
		read: (at: number) => Effect.Effect<A, E, R>
	): Effect.Effect<Held<A>, E, R> {
		return Effect.flatMap(Clock.currentTimeMillis, (at) => {
			const began = { at, writes: writes() };
			return Effect.map(read(at), (value) => new Held(value, began, writes));
		});
	}
	/** When its read began. */
	get at(): number {
		return this.began.at;
	}
	/** No write that can change it has finished since its read began. */
	get unwritten(): boolean {
		return unwritten(this.began, this.writes());
	}
	/** It may answer again at `now`: unwritten, and its memo has not passed. */
	stands(now: number): boolean {
		return stands(this.began, this.writes(), now, MEMO_MS);
	}
}

/** `read` of each database, one at a time and answered from memory while it stands; a failed read is not kept. */
export const remembered = <D extends object, A, E>(
	writes: (db: D) => number,
	read: (db: D) => Effect.Effect<A, E>
) => {
	const memos = new WeakMap<
		D,
		readonly [answer: Effect.Effect<Held<A>, E>, forget: Effect.Effect<void>]
	>();
	return Effect.fnUntraced(function* (db: D) {
		const memo =
			memos.get(db) ??
			(yield* Effect.cachedInvalidateWithTTL(
				Held.reading(
					() => writes(db),
					() => read(db)
				),
				(exit) => (Exit.isSuccess(exit) ? MEMO_MS : 0)
			));
		memos.set(db, memo);
		const [answer, forget] = memo;
		const held = yield* answer;
		if (held.unwritten) return held.value;
		yield* forget;
		return (yield* answer).value;
	});
};
