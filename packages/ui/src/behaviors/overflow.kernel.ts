// Pure zero-runtime-dep horizontal overflow compaction math shared by TabStrip, ScopeBar and ViewToolbar.
// Every decision is deterministic, integer-safe, and verified directly by `overflow.verify.tla.ts`.

/**
 * Computes the maximal leading prefix of `itemWidths` that fits within `room` pixels on a single
 * horizontal row without wrapping.
 *
 * - If every item fits together (no overflow trigger needed), returns `itemWidths.length`.
 * - Otherwise reserves `triggerWidth` for the overflow trigger and returns the largest `k`
 *   (`0 <= k < itemWidths.length`) whose `k` items plus `triggerWidth` and inter-item `gap`s fit within `room`.
 */
export function computeVisibleCount(
	room: number,
	itemWidths: readonly number[],
	triggerWidth: number,
	gap: number
): number {
	const n = itemWidths.length;
	if (n === 0) return 0;
	const safeRoom = Math.max(0, room);
	const safeGap = Math.max(0, gap);
	const safeTrigger = Math.max(0, triggerWidth);

	let total = 0;
	for (let i = 0; i < n; i++) {
		total += Math.max(0, itemWidths[i] ?? 0);
	}
	if (n > 1) total += safeGap * (n - 1);
	if (total <= safeRoom) return n;

	let used = safeTrigger;
	let count = 0;
	for (let i = 0; i < n - 1; i++) {
		const w = Math.max(0, itemWidths[i] ?? 0);
		if (used + safeGap + w > safeRoom) break;
		used += safeGap + w;
		count++;
	}
	return count;
}

/**
 * Counts how many items currently folded into the overflow menu (`index >= visibleCount`) carry an active
 * / non-default state so the overflow trigger can surface a crisp active badge.
 */
export function countHiddenActive<T>(
	items: readonly T[],
	visibleCount: number,
	isActive: (item: T) => boolean
): number {
	const start = Math.max(0, Math.min(items.length, visibleCount));
	let count = 0;
	for (let i = start; i < items.length; i++) {
		const item = items[i];
		if (item !== undefined && isActive(item)) count++;
	}
	return count;
}

/**
 * Hysteresis-stabilized decision for collapsing an opaque single-slot toolbar trailing snippet into an
 * overflow popover without oscillating at the boundary width.
 */
export function computeTrailingCollapse(input: {
	readonly room: number;
	readonly neededWidth: number;
	readonly currentlyCollapsed: boolean;
	readonly hysteresis?: number;
}): boolean {
	const room = Math.max(0, input.room);
	const needed = Math.max(0, input.neededWidth);
	const margin = Math.max(0, input.hysteresis ?? 8);
	if (needed === 0) return false;
	if (input.currentlyCollapsed) {
		return needed + margin > room;
	}
	return needed > room + 1;
}
