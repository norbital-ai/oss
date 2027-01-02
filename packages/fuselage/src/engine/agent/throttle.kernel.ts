// What a conversation's pending in-app messages wait for (`throttle.ts`, `throttle.verify.tla.ts`). The rule is that of
// its twin for channels (`conversations/triage.kernel.ts`): a burst is held once, while nobody but its writer has anything
// to do, and a queued run covers every message that waits, which a decision never removes while one does.

/** A hold due within this is over: the run that ends it may be claimed already. */
export const HOLD_DUE_MS = 25;

/**
 * Where a burst stands. `Over`: nothing is pending, or the conversation stopped, so its run goes. `Held`: its one hold
 * still runs, and that run decides. `Due`: it is decided now.
 */
export const burstStands = (
	burst: {
		readonly stopped: boolean;
		readonly pending: number;
		/** Its run: whether it ends a hold, and when it is due (null: that hold is over, and the run was claimed). */
		readonly run: { readonly held: boolean; readonly due: number | null } | null;
	},
	now: number
): 'Over' | 'Held' | 'Due' => {
	const { stopped, pending, run } = burst;
	if (stopped || pending === 0) return 'Over';
	return run !== null && run.held && run.due !== null && run.due - now > HOLD_DUE_MS
		? 'Held'
		: 'Due';
};

/**
 * Whether a due burst may wait for the rest of what its writer is writing: once, while no turn runs (one hears it at its
 * next step), and without files, which the composer sends with their words in one message.
 */
export const holdable = (burst: {
	/** Its hold is spent: the run that ended it asks, or is about to. */
	readonly held: boolean;
	readonly running: boolean;
	readonly files: boolean;
}): boolean => !burst.held && !burst.running && !burst.files;

/** What a burst that may be held comes to, once System 1 said whether its writer has finished. */
export const burstAction = (partial: boolean): 'wait' | 'respond' => (partial ? 'wait' : 'respond');
