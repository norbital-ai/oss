// Pure zero-dependency list-reordering index move, bounds, permutation conservation, and horizontal hysteresis swap kernel
// (`./reorder.svelte.ts` and `reorder.verify.tla.ts`).

/** Which edge of a hovered drop target receives the dragged item (`'start'` or `'end'`). */
export type ReorderDropEdge = 'start' | 'end';

/** Layout geometry of one horizontal reorder item in viewport pixels. */
export type HorizontalItemBox = {
	/** Item key corresponding to an entry in the ordered item list. */
	readonly key: string;
	/** Viewport left coordinate of the item in CSS pixels. */
	readonly left: number;
	/** Width of the item in CSS pixels. */
	readonly width: number;
};

/** Returns a new array with the item at `from` moved to `to`, leaving out-of-bounds or no-op moves unchanged. */
export function move_item<T>(list: readonly T[], from: number, to: number): T[] {
	if (
		from === to ||
		!Number.isInteger(from) ||
		!Number.isInteger(to) ||
		from < 0 ||
		to < 0 ||
		from >= list.length ||
		to >= list.length
	) {
		return [...list];
	}
	const next = [...list];
	const [moved] = next.splice(from, 1);
	if (moved !== undefined) next.splice(to, 0, moved);
	return next;
}

/** Clamps `from + delta` into `[0, length - 1]`, or returns `-1` when the list is empty or `from` is out of bounds. */
export function clampMoveTarget(length: number, from: number, delta: number): number {
	if (
		!Number.isInteger(length) ||
		length <= 0 ||
		!Number.isInteger(from) ||
		from < 0 ||
		from >= length
	) {
		return -1;
	}
	return Math.max(0, Math.min(length - 1, from + delta));
}

/** Validates bounds, distinct positions, and `canDrop` before returning the moved permutation, or `null` if rejected. */
export function validateMoveCommit(
	items: readonly string[],
	fromIndex: number,
	toIndex: number,
	canDrop: (from: string, to: string) => boolean
): readonly string[] | null {
	if (
		!Number.isInteger(fromIndex) ||
		!Number.isInteger(toIndex) ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= items.length ||
		toIndex >= items.length ||
		fromIndex === toIndex
	) {
		return null;
	}
	const movedKey = items[fromIndex];
	const targetKey = items[toIndex];
	if (movedKey === undefined || targetKey === undefined || !canDrop(movedKey, targetKey)) {
		return null;
	}
	return move_item(items, fromIndex, toIndex);
}

/** Resolves the visual drop indicator edge (`'start'` when moving earlier, `'end'` when moving later, or `null`). */
export function resolveDropEdge(
	items: readonly string[],
	dragging: string | null,
	over: string | null,
	canDrop: (from: string, to: string) => boolean
): ReorderDropEdge | null {
	if (dragging === null || over === null || !canDrop(dragging, over)) return null;
	const from = items.indexOf(dragging);
	const to = items.indexOf(over);
	if (from < 0 || to < 0 || from === to) return null;
	return from > to ? 'start' : 'end';
}

/**
 * Pure post-swap-stable horizontal swap step: swaps `draggingKey` right when its leading right edge
 * passes a neighbor's midpoint + `hysteresis`, or left when its leading left edge passes a neighbor's
 * midpoint - `hysteresis`. Guarantees a `2 * hysteresis` anti-oscillation margin for all column widths.
 */
export function resolve_horizontal_swap(
	items: readonly string[],
	boxes: readonly HorizontalItemBox[],
	draggingKey: string,
	floatLeft: number,
	draggedWidth: number,
	canDrop: (from: string, to: string) => boolean,
	hysteresis = 6
): { readonly next: readonly string[]; readonly changed: boolean } {
	let curIdx = items.indexOf(draggingKey);
	if (curIdx < 0 || boxes.length !== items.length) {
		return { next: items, changed: false };
	}

	const next = [...items];
	const working = boxes.map((b) => ({ key: b.key, left: b.left, width: b.width }));
	const floatRight = floatLeft + draggedWidth;
	let changed = false;

	for (let guard = 0; guard < next.length; guard++) {
		const right = working[curIdx + 1];
		const cur = working[curIdx];
		if (
			cur !== undefined &&
			right !== undefined &&
			canDrop(draggingKey, right.key) &&
			floatRight > right.left + right.width / 2 + hysteresis
		) {
			next[curIdx] = right.key;
			next[curIdx + 1] = draggingKey;
			const curLeft = cur.left;
			working[curIdx] = { key: right.key, left: curLeft, width: right.width };
			working[curIdx + 1] = { key: draggingKey, left: curLeft + right.width, width: cur.width };
			curIdx++;
			changed = true;
			continue;
		}

		const left = working[curIdx - 1];
		if (
			cur !== undefined &&
			left !== undefined &&
			canDrop(draggingKey, left.key) &&
			floatLeft < left.left + left.width / 2 - hysteresis
		) {
			next[curIdx] = left.key;
			next[curIdx - 1] = draggingKey;
			const leftLeft = left.left;
			working[curIdx - 1] = { key: draggingKey, left: leftLeft, width: cur.width };
			working[curIdx] = { key: left.key, left: leftLeft + cur.width, width: left.width };
			curIdx--;
			changed = true;
			continue;
		}

		break;
	}

	return { next: changed ? next : items, changed };
}

/** Exact element-wise order equality between two key arrays. */
export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}
