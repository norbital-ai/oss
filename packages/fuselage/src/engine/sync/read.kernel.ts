// Pure zero-dependency sync read kernel (`read.ts` and `read.verify.tla.ts`): where a read stands, what a run does next,
// what each commit moves it to, and when the records a snapshot never saw may go.
import type { Json } from '../../decl/values.ts';

/**
 * Where a sync's read of one partition stands. `cycle` counts its snapshots: each row carries the cycle that last saw
 * it. `phase` is `reconcile` from the commit that closed a snapshot until no row of an older cycle is left. `version`
 * counts the commits, and a commit lands only on the version it was planned from.
 */
export type ReadState = {
	readonly cursor: Json;
	readonly cycle: number;
	readonly phase: 'read' | 'reconcile';
	readonly version: number;
	readonly digest: string;
};
type Snapshot = 'begin' | 'end' | undefined;

/** Where a run begins: where the last commit left it, or no cursor when what is read was declared anew. */
export const resumeState = (stored: ReadState | undefined, digest: string): ReadState =>
	stored !== undefined && stored.digest === digest
		? stored
		: {
				cursor: null,
				cycle: stored?.cycle ?? 0,
				phase: 'read',
				version: stored?.version ?? 0,
				digest
			};

export type ReadStep =
	/** Delete what the closed snapshot never saw: rows last seen before cycle `below`. */
	| { readonly kind: 'sweep'; readonly below: number }
	| { readonly kind: 'read' }
	/** This run has read its share: the rest goes on in a run of its own. */
	| { readonly kind: 'hand_over' }
	| { readonly kind: 'finished' };
/** What a run does next, `pages` in, of at most `most`. `done`: its last page said there is no more. */
export const readStep = (
	state: ReadState,
	run: { readonly done: boolean; readonly pages: number; readonly most: number }
): ReadStep =>
	state.phase !== 'reconcile' && run.done
		? { kind: 'finished' }
		: run.pages >= run.most
			? { kind: 'hand_over' }
			: state.phase === 'reconcile'
				? { kind: 'sweep', below: state.cycle }
				: { kind: 'read' };

export type PageVerdict =
	/** Nothing arrived and nothing moved: no commit. */
	| 'quiet'
	/** The source no longer holds what the cursor names: read again from no cursor. */
	| 'restart'
	| 'lost_history'
	| 'no_progress'
	| 'commit';
/** What becomes of an answered page. `moved` compares it with the state it was read from. */
export const pageVerdict = (
	page: {
		readonly rows: number;
		readonly consumed: number;
		readonly more: boolean;
		readonly snapshot: Snapshot;
		readonly retained: false | undefined;
	},
	moved: { readonly cursor: boolean; readonly health: boolean; readonly declaration: boolean },
	fromStart: boolean
): PageVerdict => {
	if (page.retained === false) return fromStart ? 'lost_history' : 'restart';
	if (page.more) return moved.cursor ? 'commit' : 'no_progress';
	return page.rows === 0 &&
		page.consumed === 0 &&
		page.snapshot === undefined &&
		!moved.cursor &&
		!moved.health &&
		!moved.declaration
		? 'quiet'
		: 'commit';
};

/** Whether this commit begins a snapshot: a read's first one, from no cursor or a page marked `begin`. */
export const opensCycle = (read: {
	readonly opened: boolean;
	readonly snapshot: Snapshot;
	readonly fromStart: boolean;
}): boolean => !read.opened && (read.snapshot === 'begin' || read.fromStart);

/** The state a page's commit leaves. Only the page marked `end` closes the snapshot. */
export const afterPage = <S extends ReadState>(
	state: S,
	page: { readonly cursor: Json; readonly snapshot: Snapshot; readonly opens: boolean }
): S => ({
	...state,
	cursor: page.cursor,
	cycle: page.opens ? state.cycle + 1 : state.cycle,
	phase: page.snapshot === 'end' ? 'reconcile' : 'read',
	version: state.version + 1
});
/** The state a `restart` leaves: no cursor, so the next page opens a snapshot. Nothing is deleted before it closes. */
export const afterRestart = <S extends ReadState>(state: S): S => ({
	...state,
	cursor: null,
	phase: 'read',
	version: state.version + 1
});
/** The state a sweep of `found` rows leaves, `limit` at a time: a full one may have left more. */
export const afterSweep = <S extends ReadState>(state: S, found: number, limit: number): S => ({
	...state,
	phase: found === limit ? 'reconcile' : 'read',
	version: state.version + 1
});
