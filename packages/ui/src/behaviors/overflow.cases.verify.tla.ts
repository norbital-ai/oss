// Direct-import formal verification of `overflow.kernel.ts`: what stays on the row at each width, case by case.
// The tables are written from the rule: everything shows when it fits with its gaps; otherwise the longest leading run
// that fits beside the menu's trigger does. Each width that just fits stands beside the one that just does not.
import {
	computeTrailingCollapse,
	computeVisibleCount,
	countHiddenActive
} from './overflow.kernel.ts';

type Strip = 'plain' | 'sizeless' | 'outside';
type Widths = readonly number[];
type Count = readonly [room: number, widths: Widths, trigger: number, gap: number, shown: number];

/** The room, the items' widths, the trigger's width, the gap, and how many items are shown. */
const COUNTS: Readonly<Record<Strip, readonly Count[]>> = {
	plain: [
		[100, [], 36, 8, 0],
		// one item needs no gap, and nothing fits beside the trigger when it does not fit alone
		[100, [100], 36, 8, 1],
		[99, [100], 36, 8, 0],
		// two items and the one gap between them: 128; the trigger, a gap and the first: 104
		[128, [60, 60], 36, 8, 2],
		[127, [60, 60], 36, 8, 1],
		[104, [60, 60], 36, 8, 1],
		[103, [60, 60], 36, 8, 0],
		// three items and two gaps: 266; the trigger and the first two: 232; the first alone: 124
		[1000, [80, 100, 70], 36, 8, 3],
		[266, [80, 100, 70], 36, 8, 3],
		[265, [80, 100, 70], 36, 8, 2],
		[232, [80, 100, 70], 36, 8, 2],
		[231, [80, 100, 70], 36, 8, 1],
		[124, [80, 100, 70], 36, 8, 1],
		[123, [80, 100, 70], 36, 8, 0],
		[0, [80, 100, 70], 36, 8, 0],
		// what follows an item that does not fit stays with it in the menu, however narrow
		[100, [200, 10, 10], 36, 8, 0],
		[110, [30, 200, 10], 36, 8, 1]
	],
	sizeless: [
		// no gap
		[100, [50, 50], 36, 0, 2],
		[99, [50, 50], 36, 0, 1],
		[86, [50, 50], 36, 0, 1],
		[85, [50, 50], 36, 0, 0],
		// a trigger not measured yet
		[68, [60, 60], 0, 8, 1],
		[67, [60, 60], 0, 8, 0],
		// an item not measured yet takes its gap and no more
		[58, [0, 50], 36, 8, 2],
		[57, [0, 50], 36, 8, 1],
		[44, [0, 100], 36, 8, 1],
		[43, [0, 100], 36, 8, 0],
		// a room under one pixel is not rounded up
		[0.5, [0.8], 36, 8, 0],
		[0.5, [0.5], 36, 8, 1]
	],
	// no width is less than none
	outside: [
		[-10, [40], 36, 8, 0],
		[-10, [0], 36, 8, 1],
		[99, [50, 50], 36, -8, 1],
		[67, [60, 60], -5, 8, 0],
		[60, [-20, 60], 36, 0, 2],
		[59, [-20, 60], 36, 0, 1]
	]
};

/** Which items are active, how many are shown, and how many active ones are in the menu. */
const HIDDEN: readonly (readonly [active: readonly boolean[], shown: number, hidden: number])[] = [
	[[], 0, 0],
	[[false, false, false], 0, 0],
	[[true, true, true], 0, 3],
	[[true, true, true], 1, 2],
	[[true, false, true], 1, 1],
	[[true, false, true], 2, 1],
	[[true, true, false], 2, 0],
	[[true, true, true], 3, 0],
	// before the first measure every item is shown
	[[true, true], Infinity, 0],
	[[true, true], 5, 0],
	[[true, true], -1, 2]
];

/** The room, the width needed, whether it is in the menu now, the margin if one is given, and whether it is then. */
const TRAILING: readonly (readonly [
	room: number,
	needed: number,
	collapsed: boolean,
	margin: number | undefined,
	then: boolean
])[] = [
	// on the row: it goes once it is more than the one pixel of rounding too wide
	[200, 100, false, undefined, false],
	[100, 100, false, undefined, false],
	[100, 101, false, undefined, false],
	[100, 102, false, undefined, true],
	[0, 100, false, undefined, true],
	[0.5, 1.8, false, undefined, true],
	// in the menu: it comes back once there is room for it and the margin, 8 pixels unless given
	[99, 100, true, undefined, true],
	[100, 100, true, undefined, true],
	[107, 100, true, undefined, true],
	[108, 100, true, undefined, false],
	[200, 100, true, undefined, false],
	[119, 100, true, 20, true],
	[120, 100, true, 20, false],
	[99, 100, true, 0, true],
	[100, 100, true, 0, false],
	[100.5, 100, true, 0.5, false],
	[99, 100, true, -8, true],
	[100, 100, true, -8, false],
	// nothing there takes no room, so it is never in the menu
	[100, 0, false, undefined, false],
	[100, 0, true, undefined, false],
	[4, 0, true, undefined, false],
	[0, 0, true, undefined, false],
	[0, -5, true, undefined, false],
	// a width under one pixel is still a width
	[0, 0.5, true, 0, true],
	[0, 1, true, undefined, true]
];

let strip: Strip = 'plain';
let row = 0;

/** One row of a table a state: the one the walk is at, from the start again once a shorter table ends. */
const holds = <Row>(table: readonly Row[], answers: (row: Row) => boolean): boolean => {
	const at = table[row % table.length];
	return at !== undefined && answers(at);
};

export function look(next: Strip) {
	strip = next;
}

export function next() {
	if (row < Math.max(HIDDEN.length, TRAILING.length) - 1) row += 1;
}

/** The longest leading run that fits is shown, no item more and none less. */
export const theRowIsFilledAndNoMore = () =>
	COUNTS[strip].every(
		([room, widths, trigger, gap, shown]) =>
			computeVisibleCount(room, widths, trigger, gap) === shown
	);

/** The menu's badge counts the active items inside it and none on the row. */
export const theMenuCountsItsActiveItems = () =>
	holds(
		HIDDEN,
		([active, shown, hidden]) => countHiddenActive(active, shown, (flag) => flag) === hidden
	);

/** A toolbar's own part goes into the menu when it does not fit and comes back with room to spare. */
export const theTrailingPartGoesAndComesBack = () =>
	holds(
		TRAILING,
		([room, neededWidth, currentlyCollapsed, hysteresis, then]) =>
			computeTrailingCollapse(
				hysteresis === undefined
					? { room, neededWidth, currentlyCollapsed }
					: { room, neededWidth, currentlyCollapsed, hysteresis }
			) === then
	);
