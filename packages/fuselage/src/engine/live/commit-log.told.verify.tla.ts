// Direct-import formal verification of production `commit-log.kernel.ts`: what the log answers a view that comes back,
// exactly. Proves that a view told at any position is told `unchanged` where nothing it reads changed after it and the
// log still holds every commit since, and is sent the whole for the one reason that stands in the way otherwise; that
// the log keeps as many commits as it may and no fewer; and that a boundary or a commit the log did not take leaves
// nothing told at or before it standing, and what is told after it standing. Each answer is worked out from the events
// themselves, never from the log. Bounds: three events over a log of two commits.
import {
	appendCommitLog,
	COMMIT_LOG_MAX,
	createCommitLog,
	invalidateCommitLog,
	planDeltaCatchUp,
	type CommitLogCapture,
	type CommitLogState
} from './commit-log.kernel.ts';

/**
 * A commit to what the view reads, or beside it (another column, and another model's column of the name it reads); one
 * the log does not take; the day turns, an identity changes, or the release does, at the position the last commit left.
 */
type Happening = 'read' | 'beside' | 'lost' | 'day' | 'identity' | 'release';
const KEPT = 2;

const edit = (model: string, column: string): CommitLogCapture => ({
	model,
	old: { id: 'r', status: 0, note: 0 },
	new: { id: 'r', status: 0, note: 0, [column]: 1 },
	changed: new Set([column])
});
const COMMITS = {
	read: [edit('orders', 'status')],
	beside: [edit('orders', 'note'), edit('products', 'status')]
} as const;

let log: CommitLogState = createCommitLog('e1', 'monday', 0);
let happened: readonly Happening[] = [];

const takesAPlace = (what: Happening): boolean =>
	what === 'read' || what === 'beside' || what === 'lost';
/** The hub's position once the first `count` events have happened: each commit takes one. */
const positionAfter = (count: number): number =>
	happened.slice(0, count).filter(takesAPlace).length;

export function happens(what: Happening) {
	if (happened.length === 3) return;
	const at = positionAfter(happened.length);
	happened = [...happened, what];
	if (what === 'lost') log = invalidateCommitLog(log, at + 1);
	else if (what === 'day') log = invalidateCommitLog(log, at, { today: 'tuesday' });
	else if (what === 'identity') log = invalidateCommitLog(log, at, { identityEpoch: 1 });
	else if (what === 'release') log = invalidateCommitLog(log, at, { epoch: 'e2' });
	else log = appendCommitLog(log, at + 1, COMMITS[what], KEPT);
}

/** The lowest position that may still stand: past the last event that left nothing standing, and past every commit dropped. */
const standsFrom = (): number => {
	let from = 0;
	for (const [i, what] of happened.entries())
		if (what !== 'read' && what !== 'beside') from = positionAfter(i + 1) + 1;
	return Math.max(from, positionAfter(happened.length) - KEPT);
};
const ask = (
	sinceV: number | undefined,
	mark: {
		readonly epoch?: string | undefined;
		readonly today?: string;
		readonly identity?: number;
	} = {}
): string => {
	const plan = planDeltaCatchUp(log, {
		epoch: 'epoch' in mark ? mark.epoch : happened.includes('release') ? 'e2' : 'e1',
		sinceV,
		today: mark.today ?? (happened.includes('day') ? 'tuesday' : 'monday'),
		identityEpoch: mark.identity ?? (happened.includes('identity') ? 1 : 0),
		models: new Set(['orders']),
		columns: new Map([['orders', new Set(['status'])]])
	});
	return plan.kind === 'unchanged' ? 'unchanged' : plan.reason;
};

/** Every position, and one the lane has not reached. */
export function aViewIsToldUnchangedExactlyWhereItIs() {
	const now = positionAfter(happened.length),
		from = standsFrom();
	return [0, 1, 2, 3, 4].every((since) => {
		const changedAfter = happened.some(
			(what, i) => what === 'read' && positionAfter(i + 1) > since
		);
		return (
			ask(since) ===
			(since > now || since < from ? 'overflow' : changedAfter ? 'changed' : 'unchanged')
		);
	});
}

/** One mark of another epoch, identity or day is enough, each by itself; so is a view told nothing. */
export function oneForeignMarkIsEnough() {
	if (happened.length > 1) return true;
	const now = positionAfter(happened.length);
	return (
		ask(now, { epoch: undefined }) === 'epoch_mismatch' &&
		ask(now, { epoch: 'e3' }) === 'epoch_mismatch' &&
		ask(now, { identity: 2 }) === 'identity_changed' &&
		ask(now, { today: 'sunday' }) === 'day_changed' &&
		ask(undefined) === 'overflow'
	);
}

/** The log holds the last commits it may since the last boundary, in order, at the hub's position. */
export function theLogHoldsTheLastCommits() {
	const now = positionAfter(happened.length);
	const held = [1, 2, 3].filter((at) => at <= now && at >= standsFrom());
	// a commit dropped for room is not held, though what was told at its position stands
	const expected = held.slice(Math.max(0, held.length - KEPT));
	return log.currentV === now && log.entries.map(({ v }) => v).join() === expected.join();
}

/** By itself the log keeps `COMMIT_LOG_MAX` commits: with one more, the first is dropped and only what was told at it stands. */
export function theLogKeepsAsManyAsItSays() {
	if (happened.length > 0) return true;
	const entries = Array.from({ length: 255 }, (_, at) => ({ v: at + 1, models: new Map() }));
	const full = appendCommitLog({ ...log, currentV: 255, entries }, 256, []),
		past = appendCommitLog(full, 257, []);
	return (
		COMMIT_LOG_MAX === 256 &&
		// a log begun without an identity epoch begins at the first
		createCommitLog('e1', 'monday').identityEpoch === 0 &&
		full.entries.length === 256 &&
		full.baseV === 0 &&
		past.entries.length === 256 &&
		past.baseV === 1
	);
}
