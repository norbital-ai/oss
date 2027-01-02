// Direct-import formal verification of production `flush.kernel.ts` `takenLate` and `visibleIn`, exactly. Proves that in
// whatever order a record's commits reach the lane, one is late where a commit that landed after it was taken before it
// and only there, a commit taken twice never; that what the lane may have forgotten counts as late for its span to the
// position, and no longer; and that an answer saw a commit exactly where its snapshot says so. Bounds: three captures
// of one record, out of its five commits.
import { takenLate, visibleIn, type Taken } from './flush.kernel.ts';

/** A record's commits in the order they land: a delete carries the revision it removes, and what follows it the next. */
type Commit = 'created' | 'dropped' | 'created_again' | 'dropped_again' | 'created_last';
const LANDS: readonly Commit[] = [
	'created',
	'dropped',
	'created_again',
	'dropped_again',
	'created_last'
];
const CAPTURE: {
	readonly [C in Commit]: {
		readonly op: 'create' | 'update' | 'delete';
		readonly revision: number;
	};
} = {
	created: { op: 'create', revision: 1 },
	dropped: { op: 'delete', revision: 1 },
	created_again: { op: 'create', revision: 2 },
	dropped_again: { op: 'delete', revision: 2 },
	created_last: { op: 'update', revision: 3 }
};
const ROOMY = { room: 4, span: 2 };

const taken: Taken = { records: new Map(), dropped: undefined };
let took: readonly Commit[] = [];
/** Whether the last one taken was said to be late. */
let late = false;

export function takes(commit: Commit) {
	if (took.length === 3) return;
	const { op, revision } = CAPTURE[commit];
	late = takenLate(taken, 'r', op, revision, took.length + 1, ROOMY);
	took = [...took, commit];
}

/** Late is exactly: a commit of the record that landed after it was taken already. */
export function lateIsAfterALaterCommitOfTheRecord() {
	const last = took.at(-1);
	if (last === undefined) return !late;
	return (
		late === took.slice(0, -1).some((other) => LANDS.indexOf(other) > LANDS.indexOf(last)) &&
		taken.records.size === 1 &&
		taken.records.get('r')?.at === took.length
	);
}

/**
 * A lane with room for one record: another, taken `gap` positions after it, drops it. Within the span the lane minds,
 * and for a span from there every capture of a record it does not hold is late; past either, none is.
 */
export function theLaneMindsWhatItDroppedForExactlyItsSpan() {
	if (took.length > 0) return true;
	return ([1, 2, 3] as const).every((gap) =>
		([1, 2, 3] as const).every((after) => {
			const lane: Taken = { records: new Map(), dropped: undefined },
				bounds = { room: 1, span: 2 },
				at = 1 + gap;
			const began = takenLate(lane, 'x', 'update', 5, 1, bounds),
				other = takenLate(lane, 'y', 'update', 5, at, bounds);
			const minds = gap <= 2;
			return (
				!began &&
				!other &&
				lane.dropped === (minds ? at : undefined) &&
				[...lane.records.keys()].join() === 'y' &&
				takenLate(lane, 'x', 'create', 1, at + after, bounds) === (minds && after <= 2)
			);
		})
	);
}

/** A snapshot with 11 and 113 still running: it saw what had finished, never them, nor what began after it. */
export function anAnswerSawWhatItsSnapshotSays() {
	if (took.length > 0) return true;
	const snapshot = { minimum: 11n, maximum: 115n, active: ',11,113,', bytes: 0 };
	return (
		['1', '9', '10', '12', '13', '112', '114'].every((xid) => visibleIn(xid, snapshot)) &&
		['11', '113', '115', '116', '1000'].every((xid) => !visibleIn(xid, snapshot)) &&
		visibleIn('114', { minimum: 115n, maximum: 115n, active: ',,', bytes: 0 }) &&
		!visibleIn('115', { minimum: 115n, maximum: 115n, active: ',,', bytes: 0 })
	);
}
