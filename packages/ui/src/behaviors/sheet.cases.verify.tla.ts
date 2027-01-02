// Direct-import formal verification of `sheet.kernel.ts`: the exact text a copy writes and a paste reads, where pasted
// cells land, and what one step of entries answers, case by case. The tables are written from how spreadsheets write
// tab-separated text and fit a paste, and from what a person is told about a step. Every field of each answer is read.
import {
	UNDO_STEPS,
	pastePlan,
	saved,
	sheetCells,
	sheetText,
	stage,
	undoStaged,
	type Staged,
	type Verdict
} from './sheet.kernel.ts';

type Part = 'text' | 'paste' | 'step' | 'history' | 'save';
type Cells = readonly (readonly string[])[];
type Size = readonly [rows: number, cols: number];
type Pairs = Readonly<Record<string, string>>;

/** Cells and the text they are copied as: only a cell that holds a tab, a line break or a quote is quoted. */
const WRITTEN: readonly (readonly [cells: Cells, text: string])[] = [
	[[], ''],
	[[['a']], 'a'],
	[
		[
			['a', 'b'],
			['c', 'd']
		],
		'a\tb\nc\td'
	],
	[[['1,5', 'x y', "it's", '']], "1,5\tx y\tit's\t"],
	[[['a\tb', 'c']], '"a\tb"\tc'],
	[[['a\nb'], ['c\rd']], '"a\nb"\n"c\rd"'],
	[[['say "hi"', '"']], '"say ""hi"""\t""""']
];

/** Text and the cells it is read as. */
const READ: readonly (readonly [text: string, cells: Cells])[] = [
	['', []],
	['a', [['a']]],
	['a\tb', [['a', 'b']]],
	['\t', [['', '']]],
	['a\t', [['a', '']]],
	// every kind of line break ends a row, and one at the very end opens no other
	['a\nb', [['a'], ['b']]],
	['a\rb', [['a'], ['b']]],
	['a\r\nb', [['a'], ['b']]],
	['a\r', [['a']]],
	['a\n', [['a']]],
	['a\r\n', [['a']]],
	['a\t\n', [['a', '']]],
	// an empty line is a row with one empty cell
	['a\n\nb', [['a'], [''], ['b']]],
	['a\r\rb', [['a'], [''], ['b']]],
	['a\r\n\r\nb', [['a'], [''], ['b']]],
	['a\n\rb', [['a'], [''], ['b']]],
	['\n', [['']]],
	['\na', [[''], ['a']]],
	['a\n\n', [['a'], ['']]],
	// a quote opens a quoted cell only where the cell starts, and is a letter anywhere else
	['"a\tb"\tc', [['a\tb', 'c']]],
	['"a\r\nb"\nc', [['a\r\nb'], ['c']]],
	['"a""b"', [['a"b']]],
	['""""', [['"']]],
	['""\tb', [['', 'b']]],
	['"a"\n', [['a']]],
	['5" pipe\tx', [['5" pipe', 'x']]],
	['a""b', [['a""b']]],
	// a quote nobody closed takes the rest
	['"a\tb\nc', [['a\tb\nc']]]
];

/** The cells pasted, where the selection starts, its size and the grid's, and what lands: `row:col=text`. */
const PASTED: readonly (readonly [
	cells: Cells,
	at: Size,
	selected: Size,
	grid: Size,
	covered: Size,
	lands: readonly string[]
])[] = [
	[[['1']], [1, 2], [1, 1], [3, 3], [1, 1], ['1:2=1']],
	// one cell fills the selection
	[[['1']], [0, 0], [2, 2], [3, 3], [2, 2], ['0:0=1', '0:1=1', '1:0=1', '1:1=1']],
	// a block repeats over a selection that holds it, and lands whole from one that does not
	[
		[['1', '2']],
		[0, 0],
		[2, 3],
		[3, 3],
		[2, 3],
		['0:0=1', '0:1=2', '0:2=1', '1:0=1', '1:1=2', '1:2=1']
	],
	[
		[['1'], ['2']],
		[0, 1],
		[3, 1],
		[3, 3],
		[3, 1],
		['0:1=1', '1:1=2', '2:1=1']
	],
	[
		[
			['1', '2'],
			['3', '4']
		],
		[0, 1],
		[1, 1],
		[3, 3],
		[2, 2],
		['0:1=1', '0:2=2', '1:1=3', '1:2=4']
	],
	[
		[
			['1', '2'],
			['3', '4']
		],
		[0, 0],
		[1, 3],
		[3, 3],
		[2, 2],
		['0:0=1', '0:1=2', '1:0=3', '1:1=4']
	],
	// what would land past the grid is left out
	[
		[
			['1', '2'],
			['3', '4']
		],
		[2, 2],
		[1, 1],
		[3, 3],
		[1, 1],
		['2:2=1']
	],
	[[['1']], [2, 1], [4, 1], [3, 3], [1, 1], ['2:1=1']],
	// a selection left where the grid no longer is takes nothing
	[[['1']], [3, 0], [1, 1], [3, 3], [0, 1], []],
	[[['1']], [5, 0], [1, 1], [3, 3], [0, 1], []],
	[[['1']], [0, 3], [1, 1], [3, 3], [1, 0], []],
	[[['1']], [0, 5], [1, 1], [3, 3], [1, 0], []],
	[[['1']], [0, 0], [1, 1], [0, 0], [0, 0], []],
	// nothing pasted lands nowhere
	[[], [0, 0], [2, 2], [3, 3], [0, 0], []],
	[[[]], [0, 0], [2, 2], [3, 3], [0, 0], []]
];

const set = (key: string, value: string): Verdict<string> => ({ kind: 'set', key, value });
const back = (key: string): Verdict<string> => ({ kind: 'same', key });
const bad = (key: string, reason: string): Verdict<string> => ({ kind: 'invalid', key, reason });
const skip = (reason?: string): Verdict<string> => ({ kind: 'skip', reason });

/** One step from a sheet where `a` is edited and `b` was refused: what it then holds, and what the person is told. */
const STEPPED: readonly (readonly [
	entries: readonly Verdict<string>[],
	whole: boolean,
	after: {
		readonly edits: Pairs;
		readonly errors: Pairs;
		readonly undone: number;
		readonly applied: number;
		readonly invalid: number;
		readonly skipped: number;
		readonly refusal: string | null;
	}
])[] = [
	[
		[],
		false,
		{
			edits: { a: '1' },
			errors: { b: 'old' },
			undone: 0,
			applied: 0,
			invalid: 0,
			skipped: 0,
			refusal: null
		}
	],
	[
		[set('b', '2'), set('c', '3')],
		false,
		{
			edits: { a: '1', b: '2', c: '3' },
			errors: {},
			undone: 1,
			applied: 2,
			invalid: 0,
			skipped: 0,
			refusal: null
		}
	],
	[
		[back('a'), back('b')],
		false,
		{ edits: {}, errors: {}, undone: 1, applied: 2, invalid: 0, skipped: 0, refusal: null }
	],
	// what is refused marks its cell and keeps nobody else back
	[
		[set('c', '3'), bad('a', 'first'), bad('d', 'second'), skip('locked')],
		false,
		{
			edits: { a: '1', c: '3' },
			errors: { a: 'first', b: 'old', d: 'second' },
			undone: 1,
			applied: 1,
			invalid: 2,
			skipped: 1,
			refusal: 'first'
		}
	],
	// the first reason is told, whether the cell was refused or takes no entry
	[
		[skip(), skip('locked'), bad('b', 'new')],
		false,
		{
			edits: { a: '1' },
			errors: { b: 'new' },
			undone: 0,
			applied: 0,
			invalid: 1,
			skipped: 2,
			refusal: 'locked'
		}
	],
	[
		[skip()],
		false,
		{
			edits: { a: '1' },
			errors: { b: 'old' },
			undone: 0,
			applied: 0,
			invalid: 0,
			skipped: 1,
			refusal: null
		}
	],
	// one entry for many cells: none takes it when one refuses it, and only the first to refuse is marked
	[
		[set('b', '2'), bad('c', 'first'), bad('d', 'second'), skip('locked')],
		true,
		{
			edits: { a: '1' },
			errors: { b: 'old', c: 'first' },
			undone: 0,
			applied: 0,
			invalid: 2,
			skipped: 1,
			refusal: 'first'
		}
	],
	// a cell that takes no entry at all is no refusal
	[
		[set('b', '2'), skip('locked')],
		true,
		{
			edits: { a: '1', b: '2' },
			errors: {},
			undone: 1,
			applied: 1,
			invalid: 0,
			skipped: 1,
			refusal: 'locked'
		}
	]
];

/** What a save took, what is staged when it returns, and what is staged after. */
const SAVES: readonly (readonly [took: Pairs, staged: Pairs, left: Pairs])[] = [
	[{ a: '1' }, { a: '1' }, {}],
	[{ a: '1', b: '2' }, { a: '1', b: '2' }, {}],
	[{ a: '1' }, { a: '1', b: '2' }, { b: '2' }],
	[{ a: '1', b: '2' }, { a: '9', b: '2' }, { a: '9' }],
	[{ a: '1' }, { b: '2' }, { b: '2' }],
	[{}, { a: '1' }, { a: '1' }],
	[{ a: '1' }, {}, {}]
];

let part: Part = 'text';

export function look(next: Part) {
	part = next;
}

const sameCells = (a: Cells, b: Cells): boolean => JSON.stringify(a) === JSON.stringify(b);
const holds = (map: ReadonlyMap<string, string>, want: Pairs): boolean =>
	map.size === Object.keys(want).length &&
	Object.entries(want).every(([key, value]) => map.get(key) === value);
const sheet = (edits: Pairs, errors: Pairs, undo: readonly Pairs[] = []): Staged<string> => ({
	edits: new Map(Object.entries(edits)),
	errors: new Map(Object.entries(errors)),
	undo: undo.map((step) => new Map(Object.entries(step)))
});

/** A copy writes plain cells as they are and quotes only those it must. */
export const aCopyQuotesOnlyWhatItMust = () =>
	part !== 'text' || WRITTEN.every(([cells, text]) => sheetText(cells) === text);

/** A paste reads each row and each cell, and loses no letter and no empty line. */
export const aPasteReadsEveryCell = () =>
	part !== 'text' || READ.every(([text, cells]) => sameCells(sheetCells(text), cells));

/** Pasted cells land where a spreadsheet puts them, and the area covered is told. */
export const pastedCellsLandInTheirPlace = () =>
	part !== 'paste' ||
	PASTED.every(([cells, [row, col], [rows, cols], [gridRows, gridCols], [down, across], lands]) => {
		const plan = pastePlan(cells, { row, col }, { rows, cols }, { rows: gridRows, cols: gridCols });
		return (
			plan.rows === down &&
			plan.cols === across &&
			plan.entries.map((entry) => `${entry.row}:${entry.col}=${entry.raw}`).join() === lands.join()
		);
	});

/** A step stages what it may, marks what is refused, and tells how many cells of each and the first reason. */
export const aStepTellsWhatItDid = () =>
	part !== 'step' ||
	STEPPED.every(([entries, whole, after]) => {
		const before = sheet({ a: '1' }, { b: 'old' });
		const step = stage(before, entries, whole);
		return (
			holds(step.state.edits, after.edits) &&
			holds(step.state.errors, after.errors) &&
			step.state.undo.length === after.undone &&
			step.state.undo.every((edits) => holds(edits, { a: '1' })) &&
			step.applied === after.applied &&
			step.invalid === after.invalid &&
			step.skipped === after.skipped &&
			step.refusal === after.refusal &&
			holds(before.edits, { a: '1' }) &&
			holds(before.errors, { b: 'old' })
		);
	});

/** Entries are judged one by one unless they are said to be one entry for all. */
export const entriesStandAloneUnlessSaid = () => {
	if (part !== 'step') return true;
	const step = stage(sheet({}, {}), [set('a', '1'), bad('b', 'refused')]);
	return (
		step.applied === 1 &&
		holds(step.state.edits, { a: '1' }) &&
		holds(step.state.errors, { b: 'refused' })
	);
};

/** The last thirty steps can be undone, newest first, or as many as asked for, and refused cells stay marked. */
export const theLastStepsCanBeUndone = () => {
	if (part !== 'history') return true;
	const after = (steps: number, kept?: number): Staged<string> => {
		let state = sheet({}, { z: 'refused' });
		for (let n = 1; n <= steps; n++) state = stage(state, [set('a', `${n}`)], false, kept).state;
		return state;
	};
	const undone = (state: Staged<string>, steps: number): Staged<string> => {
		let now = state;
		for (let n = 0; n < steps; n++) now = undoStaged(now);
		return now;
	};
	const reads = (state: Staged<string>, edits: Pairs, steps: number) =>
		holds(state.edits, edits) &&
		state.undo.length === steps &&
		holds(state.errors, { z: 'refused' });
	return (
		UNDO_STEPS === 30 &&
		reads(after(29), { a: '29' }, 29) &&
		reads(after(30), { a: '30' }, 30) &&
		reads(after(31), { a: '31' }, 30) &&
		reads(undone(after(31), 1), { a: '30' }, 29) &&
		reads(undone(after(31), 30), { a: '1' }, 0) &&
		reads(undone(after(31), 31), { a: '1' }, 0) &&
		reads(undone(after(2), 2), {}, 0) &&
		reads(after(3, 1), { a: '3' }, 1) &&
		reads(undone(after(3, 1), 1), { a: '2' }, 0) &&
		reads(after(3, 0), { a: '3' }, 0)
	);
};

/** What was saved as it still stands is no longer staged; an edit made meanwhile is, and with it what can be undone. */
export const aSaveClearsWhatItTook = () =>
	part !== 'save' ||
	SAVES.every(([took, staged, left]) => {
		const entries = Object.entries(took).map(([key, value]) => ({ key, value }));
		const after = saved(sheet(staged, { z: 'refused' }, [{}]), entries, (a, b) => a === b);
		return (
			holds(after.edits, left) &&
			holds(after.errors, { z: 'refused' }) &&
			after.undo.length === (Object.keys(left).length === 0 ? 0 : 1)
		);
	});
