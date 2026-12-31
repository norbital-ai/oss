// Direct-import formal verification of production `commit-log.kernel.ts`.
// Proves bounded ring-buffer memory, fail-closed full_snapshot across epoch/reset/role/day boundaries and across a
// commit the log does not take (an identity write, a commit whose answer was lost), fail-closed full_snapshot on buffer
// overflow, zero false-unchanged verdicts when watched columns mutate, and that a logged commit, which keeps no row,
// says of any column what its captures say.
import {
	appendCommitLog,
	changeTouchesColumns,
	createCommitLog,
	invalidateCommitLog,
	logCommit,
	planDeltaCatchUp,
	type CommitLogCapture,
	type CommitLogState
} from './commit-log.kernel.ts';
import { captureTouchesColumns } from './patch.kernel.ts';

const MAX_COMMITS = 2;
const WATCHED_MODELS = new Set(['orders']);
const WATCHED_COLUMNS = new Map<string, ReadonlySet<string> | 'all'>([
	['orders', new Set(['status'])]
]);
const CAPTURE_OTHER = {
	model: 'products',
	old: { id: 'p1', name: 'A' },
	new: { id: 'p1', name: 'B' },
	changed: new Set(['name'])
} as const;
const CAPTURE_UNWATCHED = {
	model: 'orders',
	old: { id: 'o1', status: 'open', note: 'a' },
	new: { id: 'o1', status: 'open', note: 'b' },
	changed: new Set(['note'])
} as const;
const CAPTURE_WATCHED = {
	model: 'orders',
	old: { id: 'o1', status: 'open', note: 'a' },
	new: { id: 'o1', status: 'closed', note: 'a' },
	changed: new Set(['status'])
} as const;
/** Its images were not read whole: the status may have changed unseen. */
const CAPTURE_PARTIAL = {
	model: 'orders',
	old: { id: 'o1', status: 'open', note: 'a' },
	new: { id: 'o1', note: 'b' },
	changed: new Set(['note'])
} as const;
const CAPTURE_CREATED = {
	model: 'orders',
	old: null,
	new: { id: 'o2', status: 'open', note: 'a' },
	changed: new Set<string>()
} as const;

let state: CommitLogState = createCommitLog('e1', '2026-12-30', 0);
/** The hub's own position: every commit takes one, whether or not the log takes the commit. */
let hubV = 0;
let clientEpoch = 'e1';
let clientV = 0;
let clientIdentity = 0;
let clientToday = '2026-12-30';
/** Ground-truth oracle: true if any watched commit or invalidation happened since client's last snapshot. */
let clientDirty = false;
let safetyViolated = false;
let logMisread = false;

export function commitChange(target: 'watched_col' | 'unwatched_col' | 'other_model') {
	if (hubV >= 3) return;
	const nextV = ++hubV;
	const capture =
		target === 'other_model'
			? CAPTURE_OTHER
			: target === 'unwatched_col'
				? CAPTURE_UNWATCHED
				: CAPTURE_WATCHED;
	state = appendCommitLog(state, nextV, [capture], MAX_COMMITS);
	if (target === 'watched_col') clientDirty = true;
}

/** A commit the log does not take: what it changed is not kept, so nothing told before it may count as unchanged. */
export function commitUnlogged() {
	if (hubV >= 3) return;
	state = invalidateCommitLog(state, ++hubV);
	clientDirty = true;
}

export function boundaryEvent(kind: 'reset_epoch' | 'role_change' | 'day_rollover') {
	if (kind === 'reset_epoch') {
		if (state.epoch === 'e2') return;
		state = invalidateCommitLog(state, hubV, { epoch: 'e2' });
	} else if (kind === 'role_change') {
		if (state.identityEpoch >= 1) return;
		state = invalidateCommitLog(state, hubV, { identityEpoch: state.identityEpoch + 1 });
	} else {
		if (state.today === '2026-12-31') return;
		state = invalidateCommitLog(state, hubV, { today: '2026-12-31' });
	}
	clientDirty = true;
}

const KINDS: readonly CommitLogCapture[] = [
	CAPTURE_UNWATCHED,
	CAPTURE_WATCHED,
	CAPTURE_PARTIAL,
	CAPTURE_CREATED
];

/**
 * A commit of two captures of one model, logged after another, touches a column where one of its captures does. It
 * reads no state: the first state asks every pair.
 */
export function checkLogged() {
	if (state.currentV > 0 || state.baseV > 0 || clientDirty) return;
	const before = [{ v: 1, models: logCommit([CAPTURE_WATCHED], []) }];
	for (const first of KINDS)
		for (const second of KINDS) {
			const captures = [first, second];
			const change = logCommit(captures, before).get('orders');
			for (const column of ['status', 'note', 'id']) {
				const columns = new Set([column]);
				const touched = captures.some((c) =>
					captureTouchesColumns(c.old, c.new, c.changed, columns)
				);
				if (change === undefined || changeTouchesColumns(change, columns) !== touched)
					logMisread = true;
			}
		}
}

export function clientReconnectAndCheck() {
	const plan = planDeltaCatchUp(state, {
		epoch: clientEpoch,
		sinceV: clientV,
		today: clientToday,
		identityEpoch: clientIdentity,
		models: WATCHED_MODELS,
		columns: WATCHED_COLUMNS
	});
	// Safety: must NEVER return 'unchanged' if watched column mutated OR any boundary invalidated!
	if (plan.kind === 'unchanged' && clientDirty) {
		safetyViolated = true;
	}
	// Safety: must NEVER return 'unchanged' if clientV was evicted from ring buffer!
	if (plan.kind === 'unchanged' && clientV < state.baseV) {
		safetyViolated = true;
	}
	// Client refreshes to latest snapshot on full_snapshot, or advances version on unchanged.
	clientEpoch = state.epoch;
	clientV = hubV;
	clientIdentity = state.identityEpoch;
	clientToday = state.today;
	clientDirty = false;
}

export function commitLogCatchUpAlwaysSafeAndBounded() {
	return !safetyViolated && !logMisread && state.entries.length <= MAX_COMMITS;
}
