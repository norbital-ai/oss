// Direct-import formal verification of `sheet.kernel.ts`.
// Proves:
// 1. Text: what `sheetText` writes, `sheetCells` reads back cell for cell, with tabs, line breaks and quotes
//    inside cells; a line break at the end, of either kind, opens no empty row.
// 2. Paste: every entry lands inside the grid and inside the planned area; one cell fills the whole selection;
//    a block that fits lands every one of its cells once.
// 3. Paste text: a copy the system clipboard never took wins; otherwise the clipboard's text, then the copy.
// 4. Staged edits: undoing a step restores exactly the edits before it, however many cells it staged; a
//    skipped or refused entry changes no edit; a refused cell is marked until it takes an entry; undo never
//    holds more than its steps; a step that stages nothing leaves nothing to undo; one entry for many cells
//    that any cell refuses stages nothing and marks the first to refuse; a saved cell stays staged only when
//    it was edited again, and nothing can be undone once nothing is staged after a save.
import {
	UNDO_STEPS,
	noStaged,
	pastePlan,
	pasteText,
	saved,
	sheetCells,
	sheetText,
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
type Pair = readonly [string, string];

/** What each cell holds saved: entering it again stages nothing for the cell. */
const SAVED: Readonly<Record<Key, string>> = { a: 'x', b: 'y' };
const STEPS = 2;

let edits: readonly Pair[] = [];
let undo: readonly (readonly Pair[])[] = [];
let marked: readonly string[] = [];
let violation = false;

const pairs = (map: ReadonlyMap<string, string>): readonly Pair[] =>
	[...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const held = (): Staged<string> => ({
	edits: new Map(edits),
	undo: undo.map((step) => new Map(step)),
	errors: new Map(marked.map((key) => [key, 'refused']))
});
const keep = (next: Staged<string>) => {
	edits = pairs(next.edits);
	undo = next.undo.map(pairs);
	marked = [...next.errors.keys()].sort();
};
const sameMap = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean => {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) if (b.get(key) !== value) return false;
	return true;
};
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

const sameStaged = (a: Staged<string>, b: Staged<string>): boolean =>
	sameMap(a.edits, b.edits) &&
	sameMap(a.errors, b.errors) &&
	a.undo.length === b.undo.length &&
	a.undo.every((step, i) => {
		const other = b.undo[i];
		return other !== undefined && sameMap(step, other);
	});

/**
 * One step: an entry for each cell, or none. The same entries taken as one entry meant for both are judged beside it,
 * from the same sheet: what that leaves, a step for each cell reaches too.
 */
export function enter(forA: Entry, forB: Beside) {
	const before = held();
	const verdicts = [...verdictOf('a', forA), ...verdictOf('b', forB)];
	const step = stage(before, verdicts, false, STEPS);
	const after = step.state;
	if (after.undo.length > STEPS) violation = true;
	if (step.applied + step.invalid + step.skipped !== verdicts.length) violation = true;
	if (step.applied === 0) {
		if (!sameMap(after.edits, before.edits) || after.undo.length !== before.undo.length)
			violation = true;
	} else if (!sameMap(undoStaged(after).edits, before.edits)) violation = true;
	for (const [key, entry] of [
		['a', forA],
		['b', forB]
	] as const) {
		if (entry === 'none') continue;
		const refused = entry === 'bad' || entry === 'locked';
		if (refused && after.edits.get(key) !== before.edits.get(key)) violation = true;
		if (entry === 'bad' && !after.errors.has(key)) violation = true;
		if (entry === 'locked' && after.errors.has(key) !== before.errors.has(key)) violation = true;
		if (!refused && after.errors.has(key)) violation = true;
		if (!refused && after.edits.get(key) !== (entry === SAVED[key] ? undefined : entry))
			violation = true;
	}
	const whole = stage(before, verdicts, true, STEPS);
	const first = forA === 'bad' ? 'a' : forB === 'bad' ? 'b' : undefined;
	if (first === undefined) {
		if (whole.applied !== step.applied || !sameStaged(whole.state, after)) violation = true;
	} else if (
		whole.applied !== 0 ||
		!sameMap(whole.state.edits, before.edits) ||
		whole.state.undo.length !== before.undo.length ||
		!sameMap(whole.state.errors, new Map(before.errors).set(first, 'refused'))
	)
		violation = true;
	keep(after);
}

export function undoStep() {
	const before = held();
	const after = undoStaged(before);
	const last = before.undo.at(-1);
	if (last === undefined ? after !== before : !sameMap(after.edits, last)) violation = true;
	if (last !== undefined && after.undo.length !== before.undo.length - 1) violation = true;
	if (!sameMap(after.errors, before.errors)) violation = true;
	keep(after);
}

export function discard() {
	const none = noStaged<string>();
	if (none.edits.size !== 0 || none.undo.length !== 0 || none.errors.size !== 0) violation = true;
	keep(none);
}

/** A save of one cell returns: with the value it took, or after the cell was edited again. */
export function saveReturns(key: Key, editedSince: boolean) {
	const before = held();
	const staged = before.edits.get(key);
	if (staged === undefined) return;
	const after = saved(
		before,
		[{ key, value: editedSince ? `${staged}-earlier` : staged }],
		(a, b) => a === b
	);
	if (after.edits.has(key) !== editedSince) violation = true;
	if (after.edits.size === 0 ? after.undo.length !== 0 : after.undo.length !== before.undo.length)
		violation = true;
	keep(after);
}

const SHAPES: Readonly<Record<string, readonly (readonly string[])[]>> = {
	plain: [
		['a', 'b'],
		['c', 'd']
	],
	tab: [['a\tb', 'c']],
	line: [['a\nb', 'c\r\nd'], ['e']],
	quote: [
		['say "hi"', '"'],
		['""', 'x']
	],
	gaps: [
		['', 'a', ''],
		['', '', 'b']
	],
	mixed: [
		['1,5', '"a"\t\n'],
		['', 'z']
	]
};
const sameCells = (a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean =>
	a.length === b.length &&
	a.every((row, r) => {
		const other = b[r];
		return (
			other !== undefined &&
			row.length === other.length &&
			row.every((cell, c) => cell === other[c])
		);
	});

/** The probes below do not depend on what is staged: one pass, from the empty sheet, covers every case. */
const untouched = (): boolean => edits.length === 0 && undo.length === 0 && marked.length === 0;

export function probeText() {
	if (!untouched()) return;
	if (sheetCells('').length !== 0) violation = true;
	for (const cells of Object.values(SHAPES))
		for (const ending of ['', '\n', '\r\n'])
			if (!sameCells(sheetCells(sheetText(cells) + ending), cells)) violation = true;
}

const BLOCKS: readonly (readonly (readonly string[])[])[] = [
	[['1']],
	[['1', '2']],
	[['1'], ['2']],
	[
		['1', '2'],
		['3', '4']
	]
];
const GRID = { rows: 3, cols: 3 };
const SPANS = [1, 2, 3];
const INDEXES = [0, 1, 2];

const checkPaste = (
	cells: readonly (readonly string[])[],
	rows: number,
	cols: number,
	row: number,
	col: number
) => {
	const height = cells.length;
	const width = cells[0]?.length ?? 0;
	const plan = pastePlan(cells, { row, col }, { rows, cols }, GRID);
	const seen = new Set<string>();
	for (const entry of plan.entries) {
		if (entry.row < row || entry.col < col) violation = true;
		if (entry.row >= row + plan.rows || entry.col >= col + plan.cols) violation = true;
		if (entry.row >= GRID.rows || entry.col >= GRID.cols) violation = true;
		const source = cells[(entry.row - row) % height]?.[(entry.col - col) % width];
		if (entry.raw !== source) violation = true;
		seen.add(`${entry.row}:${entry.col}`);
	}
	if (seen.size !== plan.entries.length || seen.size !== plan.rows * plan.cols) violation = true;
	const tiles =
		(height === 1 && width === 1) || (rows >= height && cols >= width && rows * cols > 1);
	const wantRows = Math.min(tiles ? rows : height, GRID.rows - row);
	const wantCols = Math.min(tiles ? cols : width, GRID.cols - col);
	if (plan.rows !== wantRows || plan.cols !== wantCols) violation = true;
};

export function probePaste() {
	if (!untouched()) return;
	for (const cells of BLOCKS)
		for (const rows of SPANS)
			for (const cols of SPANS)
				for (const row of INDEXES)
					for (const col of INDEXES) checkPaste(cells, rows, cols, row, col);
}

export function probePasteText() {
	if (!untouched()) return;
	const held: readonly [null | { text: string; osWritten: boolean }, string, string][] = [
		[null, '', ''],
		[null, 'theirs', 'theirs'],
		[{ text: 'own', osWritten: false }, '', 'own'],
		[{ text: 'own', osWritten: false }, 'theirs', 'own'],
		[{ text: 'own', osWritten: true }, '', 'own'],
		[{ text: 'own', osWritten: true }, 'theirs', 'theirs']
	];
	for (const [copied, clipboard, want] of held)
		if (pasteText(copied, clipboard) !== want) violation = true;
}

/** Every probe and every step so far held what the header promises. */
export function sheetEditingSound() {
	return !violation;
}

/** Undo holds at most its steps, here and in production. */
export function undoStaysBounded() {
	return undo.length <= STEPS && STEPS <= UNDO_STEPS;
}

/** A cell is staged only with a value other than its saved one. */
export function stagedDiffersFromSaved() {
	return edits.every(([key, value]) => (key === 'a' || key === 'b') && SAVED[key] !== value);
}
