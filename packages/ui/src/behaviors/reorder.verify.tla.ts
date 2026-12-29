// Direct-import formal verification of production `reorder.kernel.ts`.
// Proves exact permutation conservation across every move/swap, out-of-bounds clamping safety,
// pinned-item immovability (`canDrop`), post-swap hysteresis fixed-point stability (zero oscillation),
// and drop-edge orientation consistency.
import {
	clampMoveTarget,
	move_item,
	resolve_horizontal_swap,
	resolveDropEdge,
	sameOrder,
	validateMoveCommit,
	type HorizontalItemBox
} from './reorder.kernel.ts';

type Key = 'a' | 'b' | 'c';
type Idx = -1 | 0 | 1 | 2 | 3;
type Delta = -2 | -1 | 0 | 1 | 2;
type FloatX = 0 | 35 | 70 | 115 | 160;

const WIDTHS: Readonly<Record<Key, number>> = { a: 40, b: 80, c: 60 };
const ORIGIN: readonly Key[] = ['a', 'b', 'c'];

let order: readonly string[] = ORIGIN;
let pinnedA = false;
let oscillationDetected = false;
let pinnedMoved = false;
let boundsViolation = false;
let dropEdgeBroken = false;

const canDrop = (from: string, to: string): boolean =>
	from !== to && (!pinnedA || (from !== 'a' && to !== 'a'));

const layoutBoxes = (list: readonly string[]): readonly HorizontalItemBox[] => {
	let left = 0;
	return list.map((key) => {
		const width = key === 'a' ? WIDTHS.a : key === 'b' ? WIDTHS.b : WIDTHS.c;
		const box: HorizontalItemBox = { key, left, width };
		left += width;
		return box;
	});
};

export function togglePinA() {
	if (pinnedA) {
		pinnedA = false;
	} else if (order[0] === 'a') {
		pinnedA = true;
	}
}

export function commitIndexMove(from: Idx, to: Idx) {
	const prevA = order.indexOf('a');
	const next = validateMoveCommit(order, from, to, canDrop);
	if (next === null) {
		// Verify direct `move_item` on out-of-bounds indices is a lossless no-op
		if (from < 0 || to < 0 || from >= order.length || to >= order.length) {
			const noop = move_item(order, from, to);
			if (!sameOrder(noop, order)) boundsViolation = true;
		}
		return;
	}
	if (pinnedA && next.indexOf('a') !== prevA) pinnedMoved = true;
	order = next;
}

export function stepKeyboardMove(key: Key, delta: Delta) {
	if (pinnedA && key === 'a') return;
	const from = order.indexOf(key);
	const target = clampMoveTarget(order.length, from, delta);
	if (target < 0 || target >= order.length) {
		boundsViolation = true;
		return;
	}
	const prevA = order.indexOf('a');
	const next = validateMoveCommit(order, from, target, canDrop);
	if (next !== null) {
		if (pinnedA && next.indexOf('a') !== prevA) pinnedMoved = true;
		order = next;
	}
}

export function dragHorizontalSweep(draggingKey: Key, floatLeft: FloatX) {
	if (pinnedA && draggingKey === 'a') return;
	const prevA = order.indexOf('a');
	const boxes = layoutBoxes(order);
	const draggedWidth = draggingKey === 'a' ? WIDTHS.a : draggingKey === 'b' ? WIDTHS.b : WIDTHS.c;
	const first = resolve_horizontal_swap(
		order,
		boxes,
		draggingKey,
		floatLeft,
		draggedWidth,
		canDrop,
		6
	);
	if (pinnedA && first.next.indexOf('a') !== prevA) pinnedMoved = true;
	if (first.changed) {
		// Re-evaluating at the exact same pointer coordinate after layout settles must NEVER oscillate back
		const settledBoxes = layoutBoxes(first.next);
		const second = resolve_horizontal_swap(
			first.next,
			settledBoxes,
			draggingKey,
			floatLeft,
			draggedWidth,
			canDrop,
			6
		);
		if (second.changed && !sameOrder(second.next, first.next)) {
			oscillationDetected = true;
		}
		order = first.next;
	}
}

export function probeDropEdge(dragging: Key, over: Key) {
	const edge = resolveDropEdge(order, dragging, over, canDrop);
	const from = order.indexOf(dragging);
	const to = order.indexOf(over);
	if (!canDrop(dragging, over) || from === to) {
		if (edge !== null) dropEdgeBroken = true;
	} else {
		const expected = from > to ? 'start' : 'end';
		if (edge !== expected) dropEdgeBroken = true;
	}
}

export function permutationAlwaysConserved() {
	if (order.length !== 3) return false;
	const set = new Set(order);
	return set.size === 3 && set.has('a') && set.has('b') && set.has('c');
}

export function pinnedItemsNeverMoveAndNoOscillation() {
	return (
		!pinnedMoved &&
		!oscillationDetected &&
		!boundsViolation &&
		!dropEdgeBroken &&
		order.length === 3
	);
}
