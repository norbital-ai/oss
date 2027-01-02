// Direct-import formal verification of `sheet.kernel.ts`: staged edits, one step from every sheet worth telling apart.
// A sheet holds two cells, each edited or not and refused or not in every combination, with no, one or two steps to
// undo; what a step makes of it is again one of these, so a law of one step is a law of any number of them.
// Proves: undoing a step restores exactly the edits before it, however many cells it staged; a skipped or refused entry
// changes no edit; a refused cell is marked until it takes an entry; undo never holds more than its steps; a step that
// stages nothing leaves nothing to undo; one entry for many cells that any cell refuses stages nothing and marks the
// first to refuse; a cell is staged only with a value other than its saved one; a saved cell stays staged only when it
// was edited again, and nothing can be undone once nothing is staged after a save.
// What is copied and pasted is in `sheet.paste.verify.tla.ts`, each answer case by case in `sheet.cases.verify.tla.ts`.
import {
	UNDO_STEPS,
	noStaged,
	saved,
	stage,
	undoStaged,
	type Staged,
	type Verdict
} from './sheet.kernel.ts';

type Key = 'a' | 'b';
type Entry = 'none' | 'x' | 'y' | 'bad' | 'locked';
/**
 * The second cell's entries: none, a new value, a refusal. Its saved value and a locked cell are judged on the first
 * cell, beside each of these, so every pair of verdicts still meets in one step.
 */
type Beside = 'none' | 'x' | 'bad';
type Edits = Readonly<Partial<Record<Key, string>>>;
type Standing =
	'clean' | 'a edited, b refused' | 'b edited, a refused' | 'edited' | 'refused' | 'both';
type Undone = 0 | 1 | 2;

/** What each cell holds saved: entering it again stages nothing for the cell. */
const SAVED: Readonly<Record<Key, string>> = { a: 'x', b: 'y' };
/** The cells edited, by their value, and those refused: each cell in each of its four ways. */
const STANDING: Readonly<Record<Standing, readonly [edits: Edits, refused: readonly Key[]]>> = {
	clean: [{}, []],
	'a edited, b refused': [{ a: 'y' }, ['b']],
	'b edited, a refused': [{ b: 'x' }, ['a']],
	edited: [{ a: 'y', b: 'x' }, []],
	refused: [{}, ['a', 'b']],
	both: [{ a: 'y', b: 'x' }, ['a', 'b']]
};
/** The edits before each of the last two steps, newest last. */
const HISTORY: readonly Edits[] = [{ b: 'x' }, { a: 'y' }];
const STEPS = 2;

let standing: Standing = 'clean';
let undone: Undone = 0;
let forA: Entry = 'none';
let forB: Beside = 'none';

export function stand(as: Standing, steps: Undone) {
	if (isEntered()) return;
	standing = as;
	undone = steps;
}
/** An entry for each cell, or none. */
export function enter(a: Entry, b: Beside) {
	if (isEntered()) return;
	forA = a;
	forB = b;
}

const isEntered = (): boolean => forA !== 'none' || forB !== 'none';
const history = (): readonly Edits[] => HISTORY.slice(STEPS - undone);
const sheet = (): Staged<string> => {
	const [edits, refused] = STANDING[standing];
	return {
		edits: new Map(Object.entries(edits)),
		undo: history().map((step) => new Map(Object.entries(step))),
		errors: new Map(refused.map((key) => [key, 'refused']))
	};
};
const holds = (map: ReadonlyMap<string, string>, want: Edits): boolean =>
	map.size === Object.keys(want).length &&
	Object.entries(want).every(([key, value]) => map.get(key) === value);
/** Whether a sheet holds these edits, can undo to these, newest last, and marks these cells. */
const reads = (
	state: Staged<string>,
	edits: Edits,
	undo: readonly Edits[],
	refused: readonly Key[]
): boolean =>
	holds(state.edits, edits) &&
	state.undo.length === undo.length &&
	state.undo.every((step, i) => holds(step, undo[i] ?? {})) &&
	state.errors.size === refused.length &&
	refused.every((key) => state.errors.has(key));

const verdictOf = (key: Key, entry: Entry): readonly Verdict<string>[] =>
	entry === 'none'
		? []
		: entry === 'locked'
			? [{ kind: 'skip', reason: 'locked' }]
			: entry === 'bad'
				? [{ kind: 'invalid', key, reason: 'refused' }]
				: entry === SAVED[key]
					? [{ kind: 'same', key }]
					: [{ kind: 'set', key, value: entry }];
const entered = (): readonly Verdict<string>[] => [
	...verdictOf('a', forA),
	...verdictOf('b', forB)
];
const takes = (entry: Entry): boolean => entry === 'x' || entry === 'y';
const taken = (): number => (takes(forA) ? 1 : 0) + (takes(forB) ? 1 : 0);
/** By hand: what a cell is staged with after its entry, and whether it is marked. */
const stagedAs = (key: Key, entry: Entry): Edits => {
	const value = takes(entry)
		? entry === SAVED[key]
			? undefined
			: entry
		: STANDING[standing][0][key];
	return value === undefined ? {} : { [key]: value };
};
const isMarked = (key: Key, entry: Entry): boolean =>
	entry === 'bad' || (!takes(entry) && STANDING[standing][1].includes(key));
/** Whether this is the sheet these entries leave, each cell's taken on its own. */
const isLeft = (state: Staged<string>): boolean => {
	const marked: Key[] = [];
	if (isMarked('a', forA)) marked.push('a');
	if (isMarked('b', forB)) marked.push('b');
	return reads(
		state,
		{ ...stagedAs('a', forA), ...stagedAs('b', forB) },
		taken() > 0 ? [...history(), STANDING[standing][0]].slice(-STEPS) : history(),
		marked
	);
};

/** One step: each cell takes its entry or keeps what it had, and the step is undone to the edits before it. */
export function aStepStagesWhatEachCellTakes() {
	const verdicts = entered();
	const step = stage(sheet(), verdicts, false, STEPS);
	return (
		isLeft(step.state) &&
		step.applied === taken() &&
		step.applied + step.invalid + step.skipped === verdicts.length &&
		(step.applied === 0 || holds(undoStaged(step.state).edits, STANDING[standing][0]))
	);
}

/** The same entries as one entry meant for both: what a step for each leaves, or nothing but the first refusal. */
export function oneEntryForAllIsTakenByAllOrNone() {
	const whole = stage(sheet(), entered(), true, STEPS);
	const first: Key | undefined = forA === 'bad' ? 'a' : forB === 'bad' ? 'b' : undefined;
	if (first === undefined) return isLeft(whole.state) && whole.applied === taken();
	const [edits, refused] = STANDING[standing];
	return (
		whole.applied === 0 &&
		reads(whole.state, edits, history(), refused.includes(first) ? refused : [...refused, first])
	);
}

// (what follows is of the sheet alone: it is told once, beside no entry)
export function undoingAStepLeavesTheEditsBeforeIt() {
	if (isEntered()) return true;
	const before = sheet();
	const after = undoStaged(before);
	const last = history().at(-1);
	return last === undefined
		? after === before
		: reads(after, last, history().slice(0, -1), STANDING[standing][1]);
}

/** A save of one cell returns: with the value it took, or after the cell was edited again. */
export function aSavedCellIsNoLongerStagedUnlessEditedAgain() {
	if (isEntered()) return true;
	const [edits, refused] = STANDING[standing];
	return (['a', 'b'] as const).every((key) => {
		const staged = edits[key];
		if (staged === undefined) return true;
		const took = (value: string) => saved(sheet(), [{ key, value }], (a, b) => a === b);
		const other = key === 'a' ? 'b' : 'a';
		const rest = edits[other];
		return (
			reads(took(`${staged}-earlier`), edits, history(), refused) &&
			reads(
				took(staged),
				rest === undefined ? {} : { [other]: rest },
				rest === undefined ? [] : history(),
				refused
			)
		);
	});
}

/** A discarded sheet holds nothing; and undo keeps, in production, at least the steps told here. */
export function aDiscardedSheetHoldsNothing() {
	return isEntered() || (reads(noStaged<string>(), {}, [], []) && STEPS <= UNDO_STEPS);
}
