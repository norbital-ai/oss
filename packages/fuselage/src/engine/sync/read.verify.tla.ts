// Direct-import formal verification of production `read.kernel.ts`.
// A run of a sync goes step by step over a source of two rows, one snapshot in, while other runs commit in between.
// Quiet reads, a new snapshot (two pages, the first in one or two commits), a lost history and a changed declaration
// come in any order, and the source drops its rows.
// Proves, over every interleaving:
// 1. Only a closed snapshot deletes, and only rows none of its commits saw.
// 2. A commit moves the state's version by one, and the cursor goes back only where a snapshot begins again: the source
//    lost its history, began one itself, or what is read was declared anew.
// 3. A closed snapshot is swept before the next page is read, however many commits that takes.
// 4. A page that brings and moves nothing commits nothing, any other commits, and one that would be read again for ever
//    is refused.
// The statement's guard is modelled as it is written: a commit lands only on the version it was planned from.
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

type Remote = 'a' | 'b';
type Answer = 'page' | 'same' | 'lost';
type Run = {
	readonly state: ReadState;
	/** It started under another declaration than the last commit's. */
	readonly anew: boolean;
	readonly done: boolean;
	/** The answered page waiting to land, in one commit or after its rows did. */
	readonly page: 'none' | 'whole' | 'cursor';
	readonly rows: readonly Remote[];
};

const ROWS = ['a', 'b'] as const;
/** One row a sweep commit, so a sweep of two takes three. */
const SWEEP = 1;
/** Past this many commits no run starts and no history is lost; a run that started goes on to its end. */
const COMMITS = 2;

let source: readonly Remote[] = ROWS;
let digest = 'first';
let stored: ReadState = { cursor: 'end', cycle: 1, phase: 'read', version: 0, digest: 'first' };
/** The id map: the cycle that last saw each row, or `null` for one it does not hold. */
let seen: readonly [number | null, number | null] = [1, 1];
let run: Run | null = null;
/** What the newest snapshot saw and whether it closed: kept beside the kernel's cycles, never read from them. */
let closed = true;
let saw: readonly Remote[] = ROWS;
let fault: 'none' | 'deleted' | 'regressed' | 'misjudged' = 'none';

const stepOf = (at: Run) => readStep(at.state, { done: at.done, pages: 0, most: 1 });
/** Whether the commit landed: a run whose planned state another moved on fails. */
const commits = (from: ReadState, next: ReadState, begins: boolean): boolean => {
	if (stored.version !== from.version) return false;
	if (next.version !== from.version + 1) fault = 'regressed';
	if (!begins && next.cursor !== stored.cursor && stored.cursor === 'end') fault = 'regressed';
	stored = next;
	return true;
};
/** The run as it goes on, or none once it finished: never with a closed snapshot still to sweep. */
const goOn = (at: Run): Run | null => {
	if (stepOf(at).kind !== 'finished') return at;
	if (at.state.phase === 'reconcile') fault = 'misjudged';
	return null;
};

const started = (): Run => {
	const state = resumeState(stored, digest);
	if (state.version !== stored.version || state.digest !== digest) fault = 'misjudged';
	if (readStep(state, { done: false, pages: 1, most: 1 }).kind !== 'hand_over') fault = 'misjudged';
	return { state, anew: stored.digest !== digest, done: false, page: 'none', rows: [] };
};
/** The verdict on a page past a snapshot that brings `rows` and `consumed`, and moves what `moved` names. */
const verdictOn = (
	page: { readonly rows?: 1; readonly consumed?: 1; readonly more?: true },
	moved: { readonly cursor?: true; readonly health?: true }
) =>
	pageVerdict(
		{
			rows: page.rows ?? 0,
			consumed: page.consumed ?? 0,
			more: page.more ?? false,
			snapshot: undefined,
			retained: undefined
		},
		{ cursor: moved.cursor ?? false, health: moved.health ?? false, declaration: false },
		false
	);
const answered = (at: Run, answer: Answer): Run | null => {
	const { cursor } = at.state;
	const snapshot = answer === 'same' ? undefined : cursor === 'middle' ? 'end' : 'begin';
	const rows =
		answer === 'page' ? source.filter((row) => row === (cursor === 'middle' ? 'b' : 'a')) : [];
	const verdict = pageVerdict(
		{
			rows: rows.length,
			consumed: 0,
			more: snapshot === 'begin',
			snapshot,
			retained: answer === 'lost' ? false : undefined
		},
		{ cursor: answer !== 'same', health: false, declaration: at.anew },
		cursor === null
	);
	const want =
		answer === 'page'
			? 'commit'
			: answer === 'same'
				? 'quiet'
				: cursor === null
					? 'lost_history'
					: 'restart';
	if (verdict !== want) fault = 'misjudged';
	if (
		answer === 'same' &&
		(verdictOn({ more: true }, {}) !== 'no_progress' ||
			[
				verdictOn({ rows: 1 }, {}),
				verdictOn({ consumed: 1 }, {}),
				verdictOn({}, { cursor: true }),
				verdictOn({}, { health: true }),
				verdictOn({ more: true }, { cursor: true })
			].some((other) => other !== 'commit'))
	)
		fault = 'misjudged';
	if (verdict === 'commit') return { ...at, page: 'whole', rows };
	if (verdict !== 'restart') return null;
	const next = afterRestart(at.state);
	if (next.cursor !== null || next.phase !== 'read') fault = 'misjudged';
	return commits(at.state, next, true) ? goOn({ ...at, state: next }) : null;
};
/** The page lands: whole, or its rows first (`flushFull`) and the cursor with the next commit. */
const landed = (at: Run, part: 'rows' | 'whole'): Run | null => {
	const { state, page, rows } = at;
	const ends = state.cursor === 'middle';
	const next = afterPage(state, {
		cursor: part === 'rows' ? state.cursor : ends ? 'end' : 'middle',
		snapshot: part === 'rows' ? undefined : ends ? 'end' : 'begin',
		opens: opensCycle({
			opened: page === 'cursor',
			snapshot: ends ? 'end' : 'begin',
			fromStart: state.cursor === null
		})
	});
	if (!commits(state, next, !ends)) return null;
	if (!ends && page === 'whole') saw = [];
	closed = ends;
	saw = ROWS.filter((row) => saw.includes(row) || rows.includes(row));
	seen = [rows.includes('a') ? next.cycle : seen[0], rows.includes('b') ? next.cycle : seen[1]];
	return part === 'rows'
		? { ...at, state: next, page: 'cursor', rows: [] }
		: goOn({ ...at, state: next, page: 'none', rows: [], done: ends });
};
/** Deletes rows last seen before the closed snapshot, `SWEEP` a commit. */
const swept = (at: Run, below: number): Run | null => {
	const unseen = ROWS.filter((_, i) => (seen[i] ?? below) < below).slice(0, SWEEP);
	const next = afterSweep(at.state, unseen.length, SWEEP);
	if (!commits(at.state, next, false)) return null;
	if (unseen.some((row) => !closed || saw.includes(row))) fault = 'deleted';
	seen = [unseen.includes('a') ? null : seen[0], unseen.includes('b') ? null : seen[1]];
	return goOn({ ...at, state: next });
};

export function runStarts() {
	if (run === null && stored.version < COMMITS) run = started();
}

/** The source answers the read this run is at: a page, its cursor again, or that its history is gone. */
export function sourceAnswers(answer: Answer) {
	if (run === null || run.page !== 'none' || stepOf(run).kind !== 'read') return;
	if (answer === 'same' && run.state.cursor !== 'end') return;
	if (answer === 'lost' && stored.version >= COMMITS) return;
	run = answered(run, answer);
}

export function pageLands(part: 'rows' | 'whole') {
	if (run === null || run.page === 'none') return;
	if (part === 'rows' && (run.rows.length === 0 || run.state.cursor === 'middle')) return;
	run = landed(run, part);
}

export function runSweeps() {
	if (run === null || run.page !== 'none') return;
	const step = stepOf(run);
	if (step.kind === 'sweep') run = swept(run, step.below);
}

/** Another run commits its next page or sweep, whatever this one has planned. */
export function anotherRunCommits(answer: 'page' | 'lost') {
	if (stored.version >= COMMITS) return;
	const other = started();
	const step = stepOf(other);
	if (step.kind === 'sweep') {
		swept(other, step.below);
		return;
	}
	const read = answered(other, answer);
	if (read !== null && read.page !== 'none') landed(read, 'whole');
}

/** Both rows go, before, between or after the pages that would list them. */
export function sourceDrops() {
	source = [];
}

export function declaredAnew() {
	digest = 'second';
}

export function onlyAClosedSnapshotDeletesWhatItNeverSaw() {
	return fault !== 'deleted';
}

export function theCursorNeverRegresses() {
	return fault !== 'regressed';
}

/** With a closed snapshot swept, the map holds only what it saw. */
export function sweptMeansSwept() {
	return (
		stored.phase === 'reconcile' ||
		!closed ||
		ROWS.every((row, i) => seen[i] === null || saw.includes(row))
	);
}

export function everyPageIsJudgedRight() {
	return fault !== 'misjudged';
}
