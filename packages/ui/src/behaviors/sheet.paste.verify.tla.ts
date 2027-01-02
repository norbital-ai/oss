// Direct-import formal verification of `sheet.kernel.ts`: what is copied, and where what is pasted lands.
// Proves:
// 1. Text: what `sheetText` writes, `sheetCells` reads back cell for cell, with tabs, line breaks and quotes
//    inside cells; a line break at the end, of either kind, opens no empty row.
// 2. Paste: every entry lands inside the grid and inside the planned area; one cell fills the whole selection;
//    a block that fits lands every one of its cells once.
// 3. Paste text: a copy the system clipboard never took wins; otherwise the clipboard's text, then the copy.
import { pastePlan, pasteText, sheetCells, sheetText } from './sheet.kernel.ts';

type Shape = 'plain' | 'tab' | 'line' | 'quote' | 'gaps' | 'mixed';
type Block = 'cell' | 'row' | 'column' | 'square';
type Span = 1 | 2 | 3;

let shape: Shape = 'plain';
let block: Block = 'cell';
let rows: Span = 1;
let cols: Span = 1;

// (copied or pasted: crossing the two would only repeat each)
export function copy(next: Shape) {
	if (block === 'cell' && rows === 1 && cols === 1) shape = next;
}
export function paste(next: Block, down: Span, across: Span) {
	if (shape !== 'plain') return;
	block = next;
	rows = down;
	cols = across;
}

const SHAPES: Readonly<Record<Shape, readonly (readonly string[])[]>> = {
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

export function whatIsCopiedIsReadBack() {
	const cells = SHAPES[shape];
	return ['', '\n', '\r\n'].every((ending) =>
		sameCells(sheetCells(sheetText(cells) + ending), cells)
	);
}

const BLOCKS: Readonly<Record<Block, readonly (readonly string[])[]>> = {
	cell: [['1']],
	row: [['1', '2']],
	column: [['1'], ['2']],
	square: [
		['1', '2'],
		['3', '4']
	]
};
const GRID = { rows: 3, cols: 3 };
const INDEXES = [0, 1, 2];

/** From each cell of the grid: every cell covered takes, once, the cell of the block that falls on it. */
export function aPasteLandsInsideTheGridAndCoversItsAreaOnce() {
	const cells = BLOCKS[block];
	const height = cells.length;
	const width = cells[0]?.length ?? 0;
	const tiles =
		(height === 1 && width === 1) || (rows >= height && cols >= width && rows * cols > 1);
	return INDEXES.every((row) =>
		INDEXES.every((col) => {
			const plan = pastePlan(cells, { row, col }, { rows, cols }, GRID);
			const covered = new Set(plan.entries.map((entry) => `${entry.row}:${entry.col}`));
			return (
				plan.rows === Math.min(tiles ? rows : height, GRID.rows - row) &&
				plan.cols === Math.min(tiles ? cols : width, GRID.cols - col) &&
				covered.size === plan.entries.length &&
				covered.size === plan.rows * plan.cols &&
				plan.entries.every(
					(entry) =>
						entry.row >= row &&
						entry.col >= col &&
						entry.row < row + plan.rows &&
						entry.col < col + plan.cols &&
						entry.raw === cells[(entry.row - row) % height]?.[(entry.col - col) % width]
				)
			);
		})
	);
}

/** What was copied here, what the clipboard holds, and what a paste takes. */
const TAKEN: readonly (readonly [
	copied: { readonly text: string; readonly osWritten: boolean } | null,
	clipboard: string,
	taken: string
])[] = [
	[null, '', ''],
	[null, 'theirs', 'theirs'],
	[{ text: 'own', osWritten: false }, '', 'own'],
	[{ text: 'own', osWritten: false }, 'theirs', 'own'],
	[{ text: 'own', osWritten: true }, '', 'own'],
	[{ text: 'own', osWritten: true }, 'theirs', 'theirs']
];
export function aPasteTakesTheNewestCopy() {
	return (
		shape !== 'plain' ||
		block !== 'cell' ||
		(sheetCells('').length === 0 &&
			TAKEN.every(([copied, clipboard, taken]) => pasteText(copied, clipboard) === taken))
	);
}
