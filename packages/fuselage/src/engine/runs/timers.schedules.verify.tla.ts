// Direct-import formal verification of production `timers.kernel.ts` on several schedules and cancels of one key staged
// together. Up to three of them come in any order over a key that holds nothing or a waiting run.
// Proves, over every order:
// 1. What the one reduced choice writes is what each would have left, written by itself and in order: the same run, with
//    the same due time, and of two due at once the one that was there first.
// 2. A schedule that follows a cancel replaces only the run that cancel saw, and one that merely keeps replaces nothing.
// The writes are modelled as `enqueue` makes them: `replace` takes the key, `update` only from a run due later.
import { reduceScheduleChoice, type ScheduleChoice } from './timers.kernel.ts';

type Due = 't1' | 't2' | 't3';
type Conflict = 'replace' | 'keep' | 'earliest';
type Row = { readonly due_at: Due; readonly by: 'waiting' | 'first' | 'second' | 'third' };

const SEEN = 'seen';

/** What the key holds before any of them: read by whoever cancels. */
let waiting: Row | null = null;
let choice: ScheduleChoice<Row> | undefined = undefined;
/** What the key would hold had each been written by itself. */
let inOrder: Row | null = null;
let staged = 0;
/** A cancel is staged and nothing was staged since that takes the key whatever it holds. */
let cancelled = false;
let onlyKept = true;

const written = (): Row | null => {
	if (choice === undefined) return waiting;
	if (choice.kind === 'cancel') return choice.version === SEEN ? null : waiting;
	if (waiting === null || choice.replace) return choice.insert;
	return choice.update !== undefined && choice.update.due_at < waiting.due_at
		? choice.update
		: waiting;
};
const byNow = (): Row['by'] => (staged === 0 ? 'first' : staged === 1 ? 'second' : 'third');

export function aRunWaits(due: Due) {
	if (staged > 0 || waiting !== null) return;
	waiting = { due_at: due, by: 'waiting' };
	inOrder = waiting;
}

export function schedule(conflict: Conflict, due: Due) {
	if (staged >= 3) return;
	const row: Row = { due_at: due, by: byNow() };
	choice = reduceScheduleChoice(choice, { kind: 'schedule', conflict, row });
	if (inOrder === null || conflict === 'replace') inOrder = row;
	else if (conflict === 'earliest' && row.due_at < inOrder.due_at) inOrder = row;
	if (conflict === 'replace') cancelled = false;
	if (conflict !== 'keep') onlyKept = false;
	staged += 1;
}

export function cancel() {
	if (staged >= 3) return;
	choice = reduceScheduleChoice(choice, {
		kind: 'cancel',
		version: waiting === null ? null : SEEN
	});
	inOrder = null;
	cancelled = true;
	onlyKept = false;
	staged += 1;
}

export function oneWriteLeavesWhatEachWouldInOrder() {
	const left = written();
	return left?.due_at === inOrder?.due_at && left?.by === inOrder?.by;
}

export function whatFollowsACancelReplacesOnlyTheRunItSaw() {
	if (!cancelled || choice === undefined) return true;
	if (choice.kind === 'cancel') return choice.version === (waiting === null ? null : SEEN);
	return waiting === null
		? !choice.replace && choice.version === undefined
		: choice.replace && choice.version === SEEN;
}

export function whatOnlyKeepsReplacesNothing() {
	if (!onlyKept || choice === undefined) return true;
	return choice.kind === 'schedule' && !choice.replace && choice.update === undefined;
}
