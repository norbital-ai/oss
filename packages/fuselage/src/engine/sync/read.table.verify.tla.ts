// Direct-import formal verification of production `read.kernel.ts`, its answers one by one.
// A read stands at one state, in a snapshot's pages or in its sweep, and every question a run asks of it is put to the
// kernel beside the answer written here: where a first run begins, what a run does at, under and past its share, what each
// kind of page does, and the whole state each commit leaves, with what it must not touch.
import {
	afterPage,
	afterRestart,
	afterSweep,
	opensCycle,
	pageVerdict,
	readStep,
	resumeState,
	type ReadState
} from './read.kernel.ts';

type State = ReadState & { readonly health: string };

let phase: ReadState['phase'] = 'read';
let cycle: 0 | 1 | 4 = 0;
let done = false;
let pages: 0 | 1 | 2 | 3 = 0;

export function standsAt(next: ReadState['phase'], snapshots: 0 | 1 | 4) {
	phase = next;
	cycle = snapshots;
}
export function runIsAt(read: 0 | 1 | 2 | 3, last: boolean) {
	pages = read;
	done = last;
}

const stored = (): State => ({
	cursor: 'here',
	cycle,
	phase,
	version: 7,
	digest: 'first',
	health: 'ready'
});
const same = (state: ReadState, due: ReadState): boolean =>
	state.cursor === due.cursor &&
	state.cycle === due.cycle &&
	state.phase === due.phase &&
	state.version === due.version &&
	state.digest === due.digest;
const left = (state: State, due: ReadState): boolean =>
	state.health === 'ready' && same(state, due);

/** The first run of all begins at nothing; one declared anew reads from the start and keeps its counts. */
export function aRunBeginsWhereTheLastOneLeftIt() {
	const at = stored();
	return (
		same(resumeState(at, 'first'), at) &&
		same(resumeState(at, 'second'), {
			cursor: null,
			cycle,
			phase: 'read',
			version: 7,
			digest: 'second'
		}) &&
		same(resumeState(undefined, 'first'), {
			cursor: null,
			cycle: 0,
			phase: 'read',
			version: 0,
			digest: 'first'
		})
	);
}

/** A run of at most two pages: it sweeps before it reads, hands over what is left at its share, and ends where nothing is. */
export function aRunDoesItsShareThenHandsOver() {
	const step = readStep(stored(), { done, pages, most: 2 });
	if (phase === 'read' && done) return step.kind === 'finished';
	if (pages >= 2) return step.kind === 'hand_over';
	return phase === 'read' ? step.kind === 'read' : step.kind === 'sweep' && step.below === cycle;
}

const QUIET = { rows: 0, consumed: 0, more: false, snapshot: undefined, retained: undefined };
const STILL = { cursor: false, health: false, declaration: false };
/** What becomes of a page, read from a cursor or from none. */
export function everyPageHasItsVerdict() {
	const both = (
		page: Partial<Parameters<typeof pageVerdict>[0]>,
		moved: Partial<Parameters<typeof pageVerdict>[1]>,
		due: string
	): boolean =>
		[true, false].every(
			(fromStart) => pageVerdict({ ...QUIET, ...page }, { ...STILL, ...moved }, fromStart) === due
		);
	const lost = { ...QUIET, rows: pages, more: done, retained: false } as const;
	return (
		both({}, {}, 'quiet') &&
		both({ rows: 1 }, {}, 'commit') &&
		both({ consumed: 1 }, {}, 'commit') &&
		both({ snapshot: 'begin' }, {}, 'commit') &&
		both({ snapshot: 'end' }, {}, 'commit') &&
		both({}, { cursor: true }, 'commit') &&
		both({}, { health: true }, 'commit') &&
		both({}, { declaration: true }, 'commit') &&
		// more to come needs a cursor that moved, whatever else the page brought
		both({ more: true }, { cursor: true }, 'commit') &&
		both({ more: true }, {}, 'no_progress') &&
		both({ more: true, rows: 1 }, { health: true, declaration: true }, 'no_progress') &&
		// a lost history is read again from the start, and cannot be lost from there
		pageVerdict(lost, { ...STILL, cursor: true }, false) === 'restart' &&
		pageVerdict(lost, { ...STILL, cursor: true }, true) === 'lost_history'
	);
}

/** A snapshot opens once: at a page marked `begin` or the first from no cursor. */
export function aSnapshotOpensOnce() {
	return (['begin', 'end', undefined] as const).every((snapshot) =>
		[true, false].every(
			(fromStart) =>
				opensCycle({ opened: done, snapshot, fromStart }) ===
				(!done && (snapshot === 'begin' || fromStart))
		)
	);
}

/** A page moves the cursor, counts the snapshot it opens and the commit, and closes the snapshot only where it says so. */
export function aPageLeavesItsState() {
	return (['begin', 'end', undefined] as const).every((snapshot) =>
		[true, false].every((opens) =>
			left(afterPage(stored(), { cursor: 'next', snapshot, opens }), {
				cursor: 'next',
				cycle: opens ? cycle + 1 : cycle,
				phase: snapshot === 'end' ? 'reconcile' : 'read',
				version: 8,
				digest: 'first'
			})
		)
	);
}

export function aRestartForgetsTheCursorAlone() {
	return left(afterRestart(stored()), {
		cursor: null,
		cycle,
		phase: 'read',
		version: 8,
		digest: 'first'
	});
}

/** A sweep that took all it may take may have left more. */
export function aFullSweepGoesOn() {
	return [0, 1, 2].every((found) =>
		left(afterSweep(stored(), found, 2), {
			cursor: 'here',
			cycle,
			phase: found === 2 ? 'reconcile' : 'read',
			version: 8,
			digest: 'first'
		})
	);
}
