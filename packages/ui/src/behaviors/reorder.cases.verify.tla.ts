// Direct-import formal verification of `reorder.kernel.ts`: where an item goes on each move, case by case.
// The tables are written from the rule: an allowed move puts the item at its new place and shifts the rest, a drag
// passes a neighbour once it is past the neighbour's middle and the margin, and anything else changes nothing. Moves
// that must happen, the first and the last place included, stand beside those that must not.
import {
	clampMoveTarget,
	move_item,
	resolve_horizontal_swap,
	resolveDropEdge,
	sameOrder,
	validateMoveCommit,
	type HorizontalItemBox,
	type ReorderDropEdge
} from './reorder.kernel.ts';

type Move = 'by_index' | 'by_key' | 'by_drag' | 'compare';
type Order = readonly string[];

const LIST: Order = ['a', 'b', 'c', 'd'];

/** From where, to where, and the order after. */
const MOVES: readonly (readonly [from: number, to: number, after: Order])[] = [
	[0, 1, ['b', 'a', 'c', 'd']],
	[0, 3, ['b', 'c', 'd', 'a']],
	[1, 0, ['b', 'a', 'c', 'd']],
	[1, 2, ['a', 'c', 'b', 'd']],
	[2, 0, ['c', 'a', 'b', 'd']],
	[3, 0, ['d', 'a', 'b', 'c']],
	[3, 2, ['a', 'b', 'd', 'c']]
];
/** Moves to the same place, from or to outside the list, or between two places. */
const NO_MOVES: readonly (readonly [from: number, to: number])[] = [
	[0, 0],
	[2, 2],
	[-1, 0],
	[-1, 2],
	[0, -1],
	[2, -1],
	[4, 0],
	[5, 0],
	[0, 4],
	[0, 5],
	[0.5, 2],
	[2, 0.5],
	[NaN, 1],
	[1, NaN]
];

/** The list's length, the item's place (-1: not in the list), the steps, and the place it goes to (-1: nowhere). */
const TARGETS: readonly (readonly [length: number, from: number, steps: number, to: number])[] = [
	[4, 0, 1, 1],
	[4, 1, -1, 0],
	[4, 2, 0, 2],
	[4, 0, 3, 3],
	[4, 3, -3, 0],
	// past either end it stops there
	[4, 0, -1, 0],
	[4, 3, 1, 3],
	[4, 1, -9, 0],
	[4, 1, 9, 3],
	[1, 0, 1, 0],
	[4, -1, 1, -1],
	[4, -1, 3, -1],
	[4, 4, -1, -1],
	[4, 5, -1, -1],
	[4, 0.5, 1, -1],
	[0, 0, 1, -1],
	[0, -1, 1, -1],
	[-1, 0, 1, -1],
	[2.5, 0, 1, -1]
];

/** What is dragged, what it is over, and the edge that shows where it would land. */
const EDGES: readonly (readonly [
	dragging: string | null,
	over: string | null,
	edge: ReorderDropEdge | null
])[] = [
	['a', 'b', 'end'],
	['a', 'd', 'end'],
	['b', 'a', 'start'],
	['d', 'a', 'start'],
	['d', 'c', 'start'],
	['b', 'b', null],
	[null, 'a', null],
	['a', null, null],
	[null, null, null],
	// an item that has left the list meanwhile
	['gone', 'a', null],
	['a', 'gone', null],
	['gone', 'lost', null]
];

/** Three items side by side: `a` 0 to 40, `b` 40 to 120, `c` 120 to 180. Their middles are at 20, 80 and 150. */
const ROW: readonly HorizontalItemBox[] = [
	{ key: 'a', left: 0, width: 40 },
	{ key: 'b', left: 40, width: 80 },
	{ key: 'c', left: 120, width: 60 }
];
const KEYS: Order = ['a', 'b', 'c'];

/** What is dragged, where its left edge is, its width, the margin if one is given (else 6), and the order after. */
const DRAGS: readonly (readonly [
	key: string,
	left: number,
	width: number,
	margin: number | undefined,
	after: Order
])[] = [
	// its right edge passes a middle at 86, then at 156
	['a', 0, 40, 6, ['a', 'b', 'c']],
	['a', 46, 40, 6, ['a', 'b', 'c']],
	['a', 47, 40, 6, ['b', 'a', 'c']],
	['a', 116, 40, 6, ['b', 'a', 'c']],
	['a', 117, 40, 6, ['b', 'c', 'a']],
	['a', 900, 40, 6, ['b', 'c', 'a']],
	['b', 76, 80, 6, ['a', 'b', 'c']],
	['b', 77, 80, 6, ['a', 'c', 'b']],
	// its left edge passes a middle at 74, then at 14
	['c', 120, 60, 6, ['a', 'b', 'c']],
	['c', 74, 60, 6, ['a', 'b', 'c']],
	['c', 73, 60, 6, ['a', 'c', 'b']],
	['c', 14, 60, 6, ['a', 'c', 'b']],
	['c', 13, 60, 6, ['c', 'a', 'b']],
	['c', -900, 60, 6, ['c', 'a', 'b']],
	['b', 14, 80, 6, ['a', 'b', 'c']],
	['b', 13, 80, 6, ['b', 'a', 'c']],
	// the margin
	['a', 46, 40, undefined, ['a', 'b', 'c']],
	['a', 47, 40, undefined, ['b', 'a', 'c']],
	['c', 74, 60, undefined, ['a', 'b', 'c']],
	['c', 73, 60, undefined, ['a', 'c', 'b']],
	['a', 40, 40, 0, ['a', 'b', 'c']],
	['a', 41, 40, 0, ['b', 'a', 'c']],
	['c', 80, 60, 0, ['a', 'b', 'c']],
	['c', 79, 60, 0, ['a', 'c', 'b']],
	// an item that has left the list
	['gone', 47, 40, 6, ['a', 'b', 'c']],
	['gone', -900, 40, 6, ['a', 'b', 'c']]
];

/** Two orders, and whether they are one. */
const PAIRS: readonly (readonly [a: Order, b: Order, one: boolean])[] = [
	[[], [], true],
	[['a'], ['a'], true],
	[['a', 'b', 'c'], ['a', 'b', 'c'], true],
	[['a', 'b', 'c'], ['b', 'a', 'c'], false],
	[['a', 'b', 'c'], ['a', 'c', 'b'], false],
	// one place is enough, the first or the last
	[['a', 'b'], ['x', 'b'], false],
	[['a', 'b'], ['a', 'x'], false],
	[['a', 'b'], ['a', 'b', 'c'], false],
	[['a', 'b', 'c'], ['a', 'b'], false],
	[[], ['a'], false],
	[['a'], [], false]
];

let move: Move = 'by_index';

export function look(next: Move) {
	move = next;
}

const always = (): boolean => true;
const never = (): boolean => false;
/** Each pair written as the moved item and the one whose place it takes. */
const only =
	(...allowed: readonly string[]) =>
	(from: string, to: string): boolean =>
		allowed.includes(`${from} ${to}`);
/** Read here, because one of the kernel's own functions compares orders. */
const reads = (order: Order | null, want: Order): boolean =>
	order !== null && order.join() === want.join();

/** An item moved by its place lands there and the rest keep their order, in a list of its own. */
export const anItemLandsWhereItIsMoved = () =>
	move !== 'by_index' ||
	(MOVES.every(
		([from, to, after]) =>
			reads(move_item(LIST, from, to), after) &&
			reads(validateMoveCommit(LIST, from, to, always), after)
	) &&
		reads(LIST, ['a', 'b', 'c', 'd']));

/** A move that is none leaves a copy as it was, and there is nothing to commit. */
export const aMoveThatIsNoneChangesNothing = () =>
	move !== 'by_index' ||
	(NO_MOVES.every(([from, to]) => {
		const copy = move_item(LIST, from, to);
		return (
			copy !== LIST && reads(copy, LIST) && validateMoveCommit(LIST, from, to, always) === null
		);
	}) &&
		move_item([], 0, 1).length === 0 &&
		validateMoveCommit([], 0, 1, always) === null);

/** Only a move its owner allows is committed, and it is asked with the moved item first. */
export const aMoveIsCommittedOnlyWhenAllowed = () =>
	move !== 'by_index' ||
	(validateMoveCommit(LIST, 0, 2, never) === null &&
		reads(validateMoveCommit(LIST, 0, 2, only('a c')), ['b', 'c', 'a', 'd']) &&
		validateMoveCommit(LIST, 2, 0, only('a c')) === null &&
		validateMoveCommit(LIST, 0, 1, only('a c')) === null);

/** A key moves an item by its steps, no further than the ends, and one that is not there nowhere. */
export const keysStopAtTheEnds = () =>
	move !== 'by_key' ||
	TARGETS.every(([length, from, steps, to]) => clampMoveTarget(length, from, steps) === to);

/** An item dragged up would land before the one it is over, one dragged down after it. */
export const theEdgeShowsWhereItLands = () =>
	move !== 'by_drag' ||
	(EDGES.every(
		([dragging, over, edge]) => resolveDropEdge(LIST, dragging, over, always) === edge
	) &&
		resolveDropEdge(LIST, 'a', 'b', never) === null &&
		resolveDropEdge(LIST, 'a', 'b', only('a b')) === 'end' &&
		resolveDropEdge(LIST, 'b', 'a', only('a b')) === null);

/** A dragged item passes each neighbour whose middle it is past by more than the margin, and says whether it did. */
export const aDragPassesEachMiddle = () =>
	move !== 'by_drag' ||
	DRAGS.every(([key, left, width, margin, after]) => {
		const swap =
			margin === undefined
				? resolve_horizontal_swap(KEYS, ROW, key, left, width, always)
				: resolve_horizontal_swap(KEYS, ROW, key, left, width, always, margin);
		return reads(swap.next, after) && swap.changed === !reads(KEYS, after);
	});

/** A drag stops at a neighbour it may not pass, and swaps nothing where the items are not all measured. */
export const aDragStopsWhereItMust = () => {
	if (move !== 'by_drag') return true;
	const right = (canDrop: (from: string, to: string) => boolean) =>
		resolve_horizontal_swap(KEYS, ROW, 'a', 900, 40, canDrop, 6);
	const left = (canDrop: (from: string, to: string) => boolean) =>
		resolve_horizontal_swap(KEYS, ROW, 'c', -900, 60, canDrop, 6);
	const stays = (swap: ReturnType<typeof right>, after: Order, changed: boolean) =>
		reads(swap.next, after) && swap.changed === changed;
	return (
		stays(right(never), KEYS, false) &&
		stays(right(only('a b')), ['b', 'a', 'c'], true) &&
		stays(right(only('a c', 'b a')), KEYS, false) &&
		stays(left(never), KEYS, false) &&
		stays(left(only('c b')), ['a', 'c', 'b'], true) &&
		stays(left(only('c a', 'b c')), KEYS, false) &&
		[ROW.slice(0, 2), [...ROW, { key: 'd', left: 180, width: 40 }], []].every((boxes) =>
			stays(resolve_horizontal_swap(KEYS, boxes, 'a', 900, 40, always, 6), KEYS, false)
		)
	);
};

/** Two orders are one only when every place holds the same item. */
export const ordersAreComparedPlaceByPlace = () =>
	move !== 'compare' || PAIRS.every(([a, b, one]) => sameOrder(a, b) === one);
