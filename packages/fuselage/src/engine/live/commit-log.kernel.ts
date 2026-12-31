// Pure zero-dependency generation-scoped commit delta ring buffer kernel (`hub.ts` and `commit-log.verify.tla.ts`).
// Lets re-registering live views skip full Postgres re-queries (`{ t: 'same' }`) when their retained image comes from
// the same generation epoch, identity epoch, and calendar day, and no commit since `sinceV` touched any watched column.
import type { Json } from '../../decl/values.ts';

/** Maximum number of commits retained in one generation's delta ring buffer. */
export const COMMIT_LOG_MAX = 256;

export type CommitLogCapture = {
	readonly model: string;
	readonly old: Readonly<Record<string, Json>> | null;
	readonly new: Readonly<Record<string, Json>> | null;
	readonly changed: ReadonlySet<string>;
};

/**
 * What one commit may have changed of one model: `'all'` where a row came or went, else the columns its updates changed
 * and those every one of their images carried (a column outside them may have changed unseen). Never the rows themselves:
 * the log would hold the last commits' records whole.
 */
export type CommitLogChange =
	'all' | { readonly changed: ReadonlySet<string>; readonly carried: ReadonlySet<string> };

export type CommitLogEntry = {
	readonly v: number;
	readonly models: ReadonlyMap<string, CommitLogChange>;
};

export type CommitLogState = {
	readonly epoch: string;
	readonly today: string;
	readonly identityEpoch: number;
	readonly currentV: number;
	/** Oldest commit version guaranteed covered without a gap (`sinceV >= baseV` has zero evicted commits). */
	readonly baseV: number;
	readonly entries: readonly CommitLogEntry[];
};

export type CatchUpPlan =
	| { readonly kind: 'unchanged' }
	| {
			readonly kind: 'full_snapshot';
			readonly reason:
				'epoch_mismatch' | 'identity_changed' | 'day_changed' | 'overflow' | 'changed';
	  };

/** Initializes an empty generation-scoped commit log at version `0`. */
export function createCommitLog(epoch: string, today: string, identityEpoch = 0): CommitLogState {
	return {
		epoch,
		today,
		identityEpoch,
		currentV: 0,
		baseV: 0,
		entries: []
	};
}

const sameNames = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
	if (a.size !== b.size) return false;
	for (const name of a) if (!b.has(name)) return false;
	return true;
};

/** One commit's changes by model, sharing with the commits logged before it the columns a model's images all carry. */
export function logCommit(
	captures: readonly CommitLogCapture[],
	logged: readonly CommitLogEntry[]
): ReadonlyMap<string, CommitLogChange> {
	const models = new Map<string, 'all' | { changed: Set<string>; carried: Set<string> }>();
	for (const { model, old, new: next, changed } of captures) {
		const held = models.get(model);
		if (held === 'all') continue;
		if (old === null || next === null) {
			models.set(model, 'all');
			continue;
		}
		if (held === undefined) {
			const carried = new Set<string>();
			for (const column of Object.keys(next)) if (Object.hasOwn(old, column)) carried.add(column);
			models.set(model, { changed: new Set(changed), carried });
			continue;
		}
		for (const column of changed) held.changed.add(column);
		for (const column of held.carried)
			if (!Object.hasOwn(next, column) || !Object.hasOwn(old, column)) held.carried.delete(column);
	}
	const out = new Map<string, CommitLogChange>();
	for (const [model, change] of models) {
		const last = logged.findLast((entry) => entry.models.has(model))?.models.get(model);
		out.set(
			model,
			change !== 'all' &&
				last !== undefined &&
				last !== 'all' &&
				sameNames(last.carried, change.carried)
				? { changed: change.changed, carried: last.carried }
				: change
		);
	}
	return out;
}

/** Whether a logged change may affect a statement reading `columns` of its model, as its captures would tell it. */
export function changeTouchesColumns(
	change: CommitLogChange,
	columns: ReadonlySet<string> | 'all' | undefined
): boolean {
	if (change === 'all' || columns === undefined || columns === 'all') return true;
	for (const column of columns)
		if (change.changed.has(column) || !change.carried.has(column)) return true;
	return false;
}

/** Appends one commit to the ring buffer, advancing `baseV` whenever an older entry is evicted past `maxCommits`. */
export function appendCommitLog(
	state: CommitLogState,
	commitV: number,
	captures: readonly CommitLogCapture[],
	maxCommits: number = COMMIT_LOG_MAX
): CommitLogState {
	const nextEntries = [
		...state.entries,
		{ v: commitV, models: logCommit(captures, state.entries) }
	];
	let nextBase = state.baseV;
	while (nextEntries.length > maxCommits) {
		const evicted = nextEntries.shift();
		if (evicted !== undefined && evicted.v > nextBase) {
			nextBase = evicted.v;
		}
	}
	return {
		...state,
		currentV: Math.max(state.currentV, commitV),
		baseV: nextBase,
		entries: nextEntries
	};
}

/**
 * Invalidates all buffered delta history across a reset, release cutover, day rollover, identity change, or a commit
 * the log does not take, at the hub's position `at`. Advances `baseV` past it so no `sinceV` told at or before the
 * invalidation can ever match as unchanged.
 */
export function invalidateCommitLog(
	state: CommitLogState,
	at: number,
	next: {
		readonly epoch?: string;
		readonly today?: string;
		readonly identityEpoch?: number;
	} = {}
): CommitLogState {
	// the log lags the hub by every commit it did not take: the reset stands at the hub's position
	const currentV = Math.max(state.currentV, at);
	return {
		epoch: next.epoch ?? state.epoch,
		today: next.today ?? state.today,
		identityEpoch: next.identityEpoch ?? state.identityEpoch,
		currentV,
		baseV: currentV + 1,
		entries: []
	};
}

/**
 * Determines whether a re-registering view with `(epoch, sinceV)` is guaranteed unchanged since `sinceV`
 * without executing a Postgres query, or must fall back to a full snapshot read.
 */
export function planDeltaCatchUp(
	state: CommitLogState,
	request: {
		readonly epoch: string | undefined;
		readonly sinceV: number | undefined;
		readonly today: string;
		readonly identityEpoch: number;
		readonly models: ReadonlySet<string>;
		readonly columns: ReadonlyMap<string, ReadonlySet<string> | 'all'>;
	}
): CatchUpPlan {
	if (request.epoch === undefined || request.epoch !== state.epoch) {
		return { kind: 'full_snapshot', reason: 'epoch_mismatch' };
	}
	if (request.identityEpoch !== state.identityEpoch) {
		return { kind: 'full_snapshot', reason: 'identity_changed' };
	}
	if (request.today !== state.today) {
		return { kind: 'full_snapshot', reason: 'day_changed' };
	}
	if (
		request.sinceV === undefined ||
		request.sinceV < state.baseV ||
		request.sinceV > state.currentV
	) {
		return { kind: 'full_snapshot', reason: 'overflow' };
	}
	if (request.sinceV === state.currentV) {
		return { kind: 'unchanged' };
	}
	for (const entry of state.entries) {
		if (entry.v <= request.sinceV) continue;
		for (const [model, change] of entry.models) {
			if (request.models.has(model) && changeTouchesColumns(change, request.columns.get(model)))
				return { kind: 'full_snapshot', reason: 'changed' };
		}
	}
	return { kind: 'unchanged' };
}
