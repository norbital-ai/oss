// Direct-import formal verification of `column-window.kernel.ts`.
// Proves across all reachable pin/window/spacer/trailing-column combinations:
// 1. Pinned leading columns `0 .. pinCount - 1` are always preserved.
// 2. Exact pixel conservation: pinnedWidth + leftSpacerPx + renderedUnpinnedWidth + rightSpacerPx === totalColumnsWidth.
// 3. Spacer presence matches omitted unpinned ranges (`hasLeftSpacer <=> unpinnedStart > pinCount`, `hasRightSpacer <=> unpinnedEnd < totalCols`).
// 4. `colSpan` equals the exact number of `<col>`/`<th>`/`<td>` slots rendered.
// 5. Inactive mode (`active === false`) is an exact zero-spacer pass-through of all columns.
import { computeColumnWindow } from './column-window.kernel.ts';

type PinCount = 0 | 1 | 2;
type SliceMode = 'all' | 'left' | 'middle' | 'right' | 'empty' | 'oob';

let pinCount: PinCount = 0;
let active = false;
let sliceMode: SliceMode = 'all';
let hasFiller = true;
let hasOverlay = false;
let hasActions = false;

export function setWindow(nextPin: PinCount, nextActive: boolean, nextSlice: SliceMode) {
	pinCount = nextPin;
	active = nextActive;
	sliceMode = nextSlice;
}

export function setTrailing(filler: boolean, overlay: boolean, actions: boolean) {
	hasFiller = filler;
	hasOverlay = overlay;
	hasActions = actions;
}

export function columnWindowInvariantsHold() {
	const widths = [120, 140, 100, 160, 110, 130, 150, 90] as const;
	const totalCols = widths.length;
	const unpinned = totalCols - pinCount;
	const bounds =
		sliceMode === 'all'
			? { start: 0, end: unpinned }
			: sliceMode === 'left'
				? { start: 0, end: 2 }
				: sliceMode === 'middle'
					? { start: 2, end: Math.max(2, unpinned - 2) }
					: sliceMode === 'right'
						? { start: Math.max(0, unpinned - 2), end: unpinned }
						: sliceMode === 'empty'
							? { start: 3, end: 3 }
							: { start: -2, end: unpinned + 5 };

	const layout = computeColumnWindow({
		widths,
		pinCount,
		active,
		start: bounds.start,
		end: bounds.end,
		hasFiller,
		hasOverlay,
		hasActions
	});

	if (layout.pinnedCount !== pinCount) return false;
	if (layout.unpinnedStart < pinCount || layout.unpinnedStart > layout.unpinnedEnd) return false;
	if (layout.unpinnedEnd > totalCols) return false;

	// Exact pixel conservation across pinned + left spacer + rendered unpinned + right spacer.
	let totalWidth = 0;
	for (const w of widths) totalWidth += w;
	let pinnedWidth = 0;
	for (let i = 0; i < layout.pinnedCount; i++) pinnedWidth += widths[i] ?? 0;
	let renderedUnpinnedWidth = 0;
	for (let i = layout.unpinnedStart; i < layout.unpinnedEnd; i++) {
		renderedUnpinnedWidth += widths[i] ?? 0;
	}
	if (
		pinnedWidth + layout.leftSpacerPx + renderedUnpinnedWidth + layout.rightSpacerPx !==
		totalWidth
	) {
		return false;
	}

	// Spacer indicators match omitted unpinned slices strictly.
	if (layout.hasLeftSpacer !== (layout.unpinnedStart > pinCount)) return false;
	if (layout.hasRightSpacer !== (layout.unpinnedEnd < totalCols)) return false;
	if (!layout.hasLeftSpacer && layout.leftSpacerPx !== 0) return false;
	if (!layout.hasRightSpacer && layout.rightSpacerPx !== 0) return false;

	// Exact colSpan parity with `<colgroup>`, `<thead>`, and `<tbody>` rows.
	const expectedCols =
		layout.pinnedCount +
		(layout.hasLeftSpacer ? 1 : 0) +
		(layout.unpinnedEnd - layout.unpinnedStart) +
		(layout.hasRightSpacer ? 1 : 0) +
		(hasFiller ? 1 : 0) +
		(hasOverlay ? 1 : 0) +
		(hasActions ? 1 : 0);
	if (layout.colSpan !== expectedCols) return false;

	// Inactive mode must be a lossless zero-spacer pass-through.
	if (!active) {
		if (
			layout.unpinnedStart !== pinCount ||
			layout.unpinnedEnd !== totalCols ||
			layout.hasLeftSpacer ||
			layout.hasRightSpacer ||
			layout.leftSpacerPx !== 0 ||
			layout.rightSpacerPx !== 0
		) {
			return false;
		}
	}

	return true;
}
