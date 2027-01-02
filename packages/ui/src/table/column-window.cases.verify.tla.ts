// Direct-import formal verification of `column-window.kernel.ts`: which columns are drawn and what stands for the rest,
// case by case. The tables are written from the rule: the pinned columns and the asked run of the others are drawn, and
// each side's left-out columns become one spacer of their width, or none when they have no width. The whole layout is read.
import {
	computeColumnWindow,
	type ColumnWindowInput,
	type ColumnWindowLayout
} from './column-window.kernel.ts';

type Table = 'scrolled' | 'thin' | 'outside' | 'whole';
type Ask = readonly [
	widths: readonly number[],
	pinned: number,
	active: boolean,
	start: number,
	end: number
];
/** The columns drawn beside the pinned ones, and the width of what is left out on each side: `null` where no spacer is. */
type Drawn = readonly [
	pinned: number,
	from: number,
	to: number,
	left: number | null,
	right: number | null,
	cells: number
];

const WIDE = [100, 110, 120, 130, 140, 150];

const CASES: Readonly<Record<Table, readonly (readonly [Ask, Drawn])[]>> = {
	scrolled: [
		[
			[WIDE, 0, true, 0, 2],
			[0, 0, 2, null, 540, 3]
		],
		[
			[WIDE, 0, true, 1, 2],
			[0, 1, 2, 100, 540, 3]
		],
		[
			[WIDE, 0, true, 2, 4],
			[0, 2, 4, 210, 290, 4]
		],
		[
			[WIDE, 0, true, 4, 6],
			[0, 4, 6, 460, null, 3]
		],
		[
			[WIDE, 0, true, 0, 6],
			[0, 0, 6, null, null, 6]
		],
		// the run is counted from the first column that is not pinned
		[
			[WIDE, 2, true, 0, 1],
			[2, 2, 3, null, 420, 4]
		],
		[
			[WIDE, 2, true, 1, 3],
			[2, 3, 5, 120, 150, 6]
		],
		[
			[WIDE, 2, true, 3, 4],
			[2, 5, 6, 390, null, 4]
		],
		[
			[WIDE, 1, true, 2, 2],
			[1, 3, 3, 230, 420, 3]
		],
		[
			[WIDE, 5, true, 0, 1],
			[5, 5, 6, null, null, 6]
		],
		[
			[WIDE, 5, true, 1, 1],
			[5, 6, 6, 150, null, 6]
		]
	],
	// a spacer stands for any width at all and for no less
	thin: [
		[
			[[1, 50, 1], 0, true, 1, 2],
			[0, 1, 2, 1, 1, 3]
		],
		[
			[[0.5, 50, 0.5], 0, true, 1, 2],
			[0, 1, 2, 0.5, 0.5, 3]
		],
		[
			[[0, 50, 0], 0, true, 1, 2],
			[0, 1, 2, null, null, 1]
		],
		[
			[[0, 0, 50, 0, 0], 0, true, 2, 3],
			[0, 2, 3, null, null, 1]
		],
		[
			[[0, 30, 50, 40, 0], 0, true, 2, 3],
			[0, 2, 3, 30, 40, 3]
		],
		[
			[[-5, 30, 50, 40, -5], 0, true, 2, 3],
			[0, 2, 3, 30, 40, 3]
		]
	],
	// what is asked past the columns stops at them
	outside: [
		[
			[WIDE, 0, true, -3, 2],
			[0, 0, 2, null, 540, 3]
		],
		[
			[WIDE, 0, true, 4, 99],
			[0, 4, 6, 460, null, 3]
		],
		[
			[WIDE, 0, true, 99, 99],
			[0, 6, 6, 750, null, 1]
		],
		[
			[WIDE, 0, true, 3, 1],
			[0, 3, 3, 330, 420, 2]
		],
		[
			[WIDE, 0, true, 2.9, 4.9],
			[0, 2, 4, 210, 290, 4]
		],
		[
			[WIDE, -1, true, 0, 2],
			[0, 0, 2, null, 540, 3]
		],
		[
			[WIDE, 1.9, true, 0, 2],
			[1, 1, 3, null, 420, 4]
		],
		[
			[WIDE, 6, true, 2, 4],
			[6, 6, 6, null, null, 6]
		],
		[
			[WIDE, 9, true, 0, 2],
			[6, 6, 6, null, null, 6]
		],
		[
			[[], 0, true, 0, 2],
			[0, 0, 0, null, null, 0]
		],
		[
			[[], 2, true, 1, 2],
			[0, 0, 0, null, null, 0]
		]
	],
	// without a window every column is drawn, whatever run is asked
	whole: [
		[
			[WIDE, 0, false, 2, 4],
			[0, 0, 6, null, null, 6]
		],
		[
			[WIDE, 2, false, 1, 2],
			[2, 2, 6, null, null, 6]
		],
		[
			[WIDE, 6, false, 0, 0],
			[6, 6, 6, null, null, 6]
		],
		[
			[[], 0, false, 0, 0],
			[0, 0, 0, null, null, 0]
		]
	]
};

const BARE = { hasFiller: false, hasOverlay: false, hasActions: false };
/** The columns that may follow the data, and how many cells they add. */
const TRAILING: readonly (readonly [typeof BARE, number])[] = [
	[BARE, 0],
	[{ ...BARE, hasFiller: true }, 1],
	[{ ...BARE, hasOverlay: true }, 1],
	[{ ...BARE, hasActions: true }, 1],
	[{ hasFiller: true, hasOverlay: true, hasActions: false }, 2],
	[{ hasFiller: true, hasOverlay: true, hasActions: true }, 3]
];

let table: Table = 'scrolled';

export function look(next: Table) {
	table = next;
}

const inputOf = (
	[widths, pinCount, active, start, end]: Ask,
	trailing: typeof BARE
): ColumnWindowInput => ({
	widths,
	pinCount,
	active,
	start,
	end,
	...trailing
});

const is = (layout: ColumnWindowLayout, [pinned, from, to, left, right, cells]: Drawn): boolean =>
	layout.pinnedCount === pinned &&
	layout.unpinnedStart === from &&
	layout.unpinnedEnd === to &&
	layout.hasLeftSpacer === (left !== null) &&
	layout.leftSpacerPx === (left ?? 0) &&
	layout.hasRightSpacer === (right !== null) &&
	layout.rightSpacerPx === (right ?? 0) &&
	layout.colSpan === cells;

/** The pinned columns and the asked run are drawn, and the rest is the exact width left out on its side. */
export const theAskedColumnsAreDrawn = () =>
	CASES[table].every(([ask, drawn]) => is(computeColumnWindow(inputOf(ask, BARE)), drawn));

/** Each column that follows the data adds its one cell to a full row and moves nothing else. */
export const trailingColumnsAddTheirCells = () =>
	CASES[table].every(([ask, [pinned, from, to, left, right, cells]]) =>
		TRAILING.every(([trailing, more]) =>
			is(computeColumnWindow(inputOf(ask, trailing)), [pinned, from, to, left, right, cells + more])
		)
	);
