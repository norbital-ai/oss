// Direct-import formal verification of production `commit-plan.kernel.ts`: how much one statement takes. Proves an act
// splits only past the rows or the bytes one statement takes, never at them; and that its chunks are its items in order,
// each chunk within both bounds (an item alone may exceed the bytes), none empty but the one of an act of no items, and
// each as full as the next item allows. Bounds: up to four items of one, two or four bytes, against three bytes and two
// or three rows.
import { chunkItemsByBounds, planSplitWriteOrder } from './commit-plan.kernel.ts';

type Size = 1 | 2 | 4;
type Item = { readonly model: 'orders'; readonly op: 'update'; readonly size: Size };
const MAX_BYTES = 3;
const ROWS = [2, 3] as const;

let items: readonly Item[] = [];

export function adds(size: Size) {
	if (items.length < 4) items = [...items, { model: 'orders', op: 'update', size }];
}

const bytesOf = (some: readonly Item[]): number => some.reduce((sum, { size }) => sum + size, 0);

export function anActSplitsOnlyPastOneStatement() {
	return ROWS.every((maxRows) => {
		const fits = items.length <= maxRows && bytesOf(items) <= MAX_BYTES;
		const ordered = planSplitWriteOrder({
			writes: items,
			modeKind: 'ordinary',
			hasNotices: false,
			totalBytes: bytesOf(items),
			maxRows,
			maxBytes: MAX_BYTES,
			edges: [],
			deleteCrossConflict: false
		});
		return fits
			? ordered === undefined
			: ordered?.length === items.length && ordered.every((item, at) => item === items[at]);
	});
}

export function chunksAreTheItemsInOrderEachAsFullAsItMay() {
	return ROWS.every((maxRows) => {
		const chunks = chunkItemsByBounds(items, ({ size }) => size, maxRows, MAX_BYTES);
		const flat = chunks.flat();
		return (
			flat.length === items.length &&
			flat.every((item, at) => item === items[at]) &&
			(items.length === 0
				? chunks.length === 1
				: chunks.every((chunk, at) => {
						const next = chunks[at + 1]?.[0];
						return (
							chunk.length > 0 &&
							chunk.length <= maxRows &&
							(chunk.length === 1 || bytesOf(chunk) <= MAX_BYTES) &&
							// the next item did not fit
							(next === undefined ||
								chunk.length === maxRows ||
								bytesOf(chunk) + next.size > MAX_BYTES)
						);
					}))
		);
	});
}
