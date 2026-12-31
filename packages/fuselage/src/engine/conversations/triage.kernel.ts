// Pure zero-dependency channel triage kernel (`triage.ts` and `triage.verify.tla.ts`): whether a burst waits, where each
// of its messages goes, and which run takes what is left.
//
// A message waits from its arrival until it is settled, once: kept in the history, handed to the workspace's listeners,
// or admitted to an Envoy's conversation. A queued run covers every message that waits. It leaves the queue only by being
// claimed: a decision never removes one, for it cannot know what arrived since it read.

/** Whether a burst may wait for the rest of what its sender is writing: once, in a live chat no turn runs in. */
export const holdable = (burst: {
	/** The run is the end of a hold. */
	readonly held: boolean;
	readonly email: boolean;
	readonly running: boolean;
	readonly live: boolean;
}): boolean => !burst.held && !burst.email && !burst.running && burst.live;

/** What a decided burst comes to. Only one that somebody takes is worth waiting for. */
export const burstAction = (burst: {
	readonly holdable: boolean;
	readonly partial: boolean;
	readonly taken: boolean;
}): 'wait' | 'respond' | 'ignore' =>
	!burst.taken ? 'ignore' : burst.holdable && burst.partial ? 'wait' : 'respond';

/** A message as it was decided: who takes it. */
export type Routed = {
	readonly id: string;
	readonly envoy: boolean;
	readonly workspace: boolean;
};
export type Settlement = {
	/** Settled by this commit: kept in the history. */
	readonly ignored: readonly string[];
	/** Settled by this commit: the workspace's listeners alone take it. */
	readonly workspace: readonly string[];
	/** Settled by the Envoy's admission, which follows this commit. */
	readonly envoy: readonly string[];
	/** What this commit tells the workspace's listeners: a message once, whatever became of its admission. */
	readonly tells: readonly string[];
	/** The read was full: a run is queued for what it did not reach. */
	readonly continues: boolean;
};
/**
 * How `routed` settle. `told`: messages the listeners were told of by a settlement whose admission then failed. `read`:
 * whether the read these came from was full, and how many of its messages wait for a settlement of their own.
 */
export const settlement = (
	routed: readonly Routed[],
	told: ReadonlySet<string>,
	read: { readonly full: boolean; readonly left: number }
): Settlement => {
	const ids = (takes: (row: Routed) => boolean) => routed.filter(takes).map(({ id }) => id);
	return {
		ignored: ids(({ envoy, workspace }) => !envoy && !workspace),
		workspace: ids(({ envoy, workspace }) => !envoy && workspace),
		envoy: ids(({ envoy }) => envoy),
		tells: ids(({ id, workspace }) => workspace && !told.has(id)),
		continues: read.full && read.left === 0
	};
};
