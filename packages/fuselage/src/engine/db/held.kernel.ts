// Pure zero-dependency kernel of an answer a generation remembers of its database (`held.ts`, `held.verify.tla.ts`): how
// long it may be given again. The writes that can change it are counted as they finish, and the count is noted before the
// answer's read begins: a write that finishes while the read runs may be one the read did not see.

/** What is noted as a read begins, before its first statement. */
export type ReadBegan = {
	readonly at: number;
	/** How many of the writes that can change the answer had finished. */
	readonly writes: number;
};

/** No write that can change the answer has finished since its read began. */
export const unwritten = (began: ReadBegan, writes: number): boolean => began.writes === writes;

/** The answer may be given again at `now`: unwritten, and its read began less than `memoMs` away, whichever way the clock went. */
export const stands = (began: ReadBegan, writes: number, now: number, memoMs: number): boolean =>
	unwritten(began, writes) && Math.abs(now - began.at) < memoMs;
