// Pure zero-dependency generation-scoped commit delta ring buffer kernel (`hub.ts` and `commit-log.verify.tla.ts`).
// Lets re-registering live views skip full Postgres re-queries (`{ t: 'same' }`) when their retained image comes from
// the same generation epoch, identity epoch, and calendar day, and no commit since `sinceV` touched any watched column.
import type { Json } from '../../decl/values.ts';
import { captureTouchesColumns } from './patch.kernel.ts';

/** Maximum number of commits retained in one generation's delta ring buffer. */
export const COMMIT_LOG_MAX = 256;

export type CommitLogCapture = {
	readonly model: string;
	readonly old: Readonly<Record<string, Json>> | null;
	readonly new: Readonly<Record<string, Json>> | null;
	readonly changed: ReadonlySet<string>;
};

export type CommitLogEntry = {
	readonly v: number;
	readonly captures: readonly CommitLogCapture[];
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

/** Appends one commit to the ring buffer, advancing `baseV` whenever an older entry is evicted past `maxCommits`. */
export function appendCommitLog(
	state: CommitLogState,
	commitV: number,
	captures: readonly CommitLogCapture[],
	maxCommits: number = COMMIT_LOG_MAX
): CommitLogState {
	const nextEntries = [...state.entries, { v: commitV, captures }];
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
 * Invalidates all buffered delta history across a reset, release cutover, day rollover, or identity change.
 * Advances `baseV` past `currentV` so no pre-invalidation `sinceV` can ever match as unchanged.
 */
export function invalidateCommitLog(
	state: CommitLogState,
	next: {
		readonly epoch?: string;
		readonly today?: string;
		readonly identityEpoch?: number;
	} = {}
): CommitLogState {
	const nextBase = state.currentV + 1;
	return {
		epoch: next.epoch ?? state.epoch,
		today: next.today ?? state.today,
		identityEpoch: next.identityEpoch ?? state.identityEpoch,
		currentV: state.currentV,
		baseV: nextBase,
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
		for (const capture of entry.captures) {
			if (!request.models.has(capture.model)) continue;
			if (
				captureTouchesColumns(
					capture.old,
					capture.new,
					capture.changed,
					request.columns.get(capture.model)
				)
			) {
				return { kind: 'full_snapshot', reason: 'changed' };
			}
		}
	}
	return { kind: 'unchanged' };
}
