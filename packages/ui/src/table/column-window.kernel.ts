// Pure zero-dep kernel for 2-axis HTML `<table>` horizontal column windowing:
// preserves pinned leading columns, computes exact left/right pixel spacers for off-screen
// unpinned columns, and maintains exact `<colgroup>`/`<thead>`/`<tbody>`/`colspan` parity.

export type ColumnWindowInput = {
	/** Pixel widths of every visible column in display order (pinned first, then unpinned). */
	readonly widths: readonly number[];
	/** Number of leading sticky pinned columns (`0 <= pinCount <= widths.length`). */
	readonly pinCount: number;
	/** Whether horizontal column virtualization is currently enabled (`cols.locked && !dragging && unpinned > threshold`). */
	readonly active: boolean;
	/** Start index into the unpinned column slice (`0 <= start <= unpinnedCount`). */
	readonly start: number;
	/** Exclusive end index into the unpinned column slice (`start <= end <= unpinnedCount`). */
	readonly end: number;
	/** Whether the trailing filler `<col>`/`<td>` is rendered (`cols.locked`). */
	readonly hasFiller: boolean;
	/** Whether the trailing selection/accent overlay column is rendered. */
	readonly hasOverlay: boolean;
	/** Whether the trailing row-actions column is rendered. */
	readonly hasActions: boolean;
};

export type ColumnWindowLayout = {
	/** Leading pinned column indices `[0 .. pinCount - 1]` (always mounted). */
	readonly pinnedCount: number;
	/** Inclusive index in `widths` where rendered unpinned columns begin. */
	readonly unpinnedStart: number;
	/** Exclusive index in `widths` where rendered unpinned columns end. */
	readonly unpinnedEnd: number;
	/** Total pixel width of omitted unpinned columns to the left of `unpinnedStart`. */
	readonly leftSpacerPx: number;
	/** Total pixel width of omitted unpinned columns to the right of `unpinnedEnd`. */
	readonly rightSpacerPx: number;
	/** Whether a leading unpinned horizontal spacer `<col>`/`<th>`/`<td>` is rendered. */
	readonly hasLeftSpacer: boolean;
	/** Whether a trailing unpinned horizontal spacer `<col>`/`<th>`/`<td>` is rendered. */
	readonly hasRightSpacer: boolean;
	/** Total cell count across the table (`colspan` for full-width rows such as row spacers, group headers, and detail bands). */
	readonly colSpan: number;
};

/** Computes exact pinned + windowed unpinned column bounds, pixel spacers, and `colSpan`. */
export function computeColumnWindow(input: ColumnWindowInput): ColumnWindowLayout {
	const totalCols = input.widths.length;
	const pinnedCount = Math.max(0, Math.min(totalCols, Math.trunc(input.pinCount)));
	const unpinnedCount = totalCols - pinnedCount;

	let relStart = 0;
	let relEnd = unpinnedCount;
	if (input.active && unpinnedCount > 0) {
		relStart = Math.max(0, Math.min(unpinnedCount, Math.trunc(input.start)));
		relEnd = Math.max(relStart, Math.min(unpinnedCount, Math.trunc(input.end)));
	}

	const unpinnedStart = pinnedCount + relStart;
	const unpinnedEnd = pinnedCount + relEnd;

	let leftSpacerPx = 0;
	for (let i = pinnedCount; i < unpinnedStart; i++) {
		leftSpacerPx += Math.max(0, input.widths[i] ?? 0);
	}
	let rightSpacerPx = 0;
	for (let i = unpinnedEnd; i < totalCols; i++) {
		rightSpacerPx += Math.max(0, input.widths[i] ?? 0);
	}

	const hasLeftSpacer = unpinnedStart > pinnedCount && leftSpacerPx > 0;
	const hasRightSpacer = unpinnedEnd < totalCols && rightSpacerPx > 0;
	const renderedDataCols = pinnedCount + (unpinnedEnd - unpinnedStart);
	const colSpan =
		renderedDataCols +
		(hasLeftSpacer ? 1 : 0) +
		(hasRightSpacer ? 1 : 0) +
		(input.hasFiller ? 1 : 0) +
		(input.hasOverlay ? 1 : 0) +
		(input.hasActions ? 1 : 0);

	return {
		pinnedCount,
		unpinnedStart,
		unpinnedEnd,
		leftSpacerPx,
		rightSpacerPx,
		hasLeftSpacer,
		hasRightSpacer,
		colSpan
	};
}
