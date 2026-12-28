// Responsive horizontal overflow splitting: keeps what fits in the strip and routes the rest
// to a `More` menu. Vertical flex columns never clip. Used directly by `Tabs` and `TabStrip` and
// exported for custom toolbars, chip strips and action bars.
import type { Attachment } from 'svelte/attachments';

/** Measure natural trigger widths so both page links and body tabs use the same overflow menu. */
function observeTabOverflow(
	list: HTMLElement,
	measure: HTMLElement,
	onFit: (count: number) => void
): () => void {
	let last: number | undefined;
	const emit = (count: number) => {
		if (count === last) return;
		last = count;
		onFit(count);
	};
	const layout = () => {
		const style = getComputedStyle(list);
		if (style.flexDirection === 'column') {
			emit(Infinity);
			return;
		}
		const items = [...measure.children].filter((e): e is HTMLElement => e instanceof HTMLElement);
		const more = items.pop()?.offsetWidth ?? 0;
		const gap = parseFloat(style.columnGap) || 0;
		const room =
			list.clientWidth -
			(parseFloat(style.paddingLeft) || 0) -
			(parseFloat(style.paddingRight) || 0);
		const widths = items.map((e) => e.offsetWidth);
		// not laid out yet (a hidden panel, a first paint): keep what is shown and wait for the observer
		if (room <= 0 || widths.length === 0 || widths.every((width) => width === 0)) return;
		if (
			widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1) <=
			room
		) {
			emit(widths.length);
			return;
		}
		let used = more,
			count = 0;
		for (const width of widths) {
			if (used + gap + width > room) break;
			used += gap + width;
			count++;
		}
		emit(count);
	};
	layout();
	let frame = 0;
	const schedule = () => {
		if (frame !== 0) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			layout();
		});
	};
	const observer = new ResizeObserver(schedule);
	observer.observe(list);
	observer.observe(measure);
	return () => {
		if (frame !== 0) cancelAnimationFrame(frame);
		observer.disconnect();
	};
}

/** Options for `create_overflow`. */
export type OverflowOptions<T> = {
	/** All items in display order. */
	items: () => readonly T[];
	/** Key extractor for checking whether the active item is currently inside the overflow menu. */
	key?: (item: T) => string;
	/** Currently active key (optional). */
	active?: () => string | undefined;
};

/** Return value of `create_overflow`. */
export type Overflow<T> = ReturnType<typeof create_overflow<T>>;

/**
 * Headless ResizeObserver-backed overflow behavior. Attach `list` to the visible strip and
 * `measure` to an off-screen mirror containing every item plus the trailing overflow trigger;
 * read `visible`, `hidden` and `active_in_hidden` reactively.
 */
export function create_overflow<T>(options: OverflowOptions<T>) {
	let listEl: HTMLElement | null = null;
	let measureEl: HTMLElement | null = null;
	let stop: (() => void) | null = null;
	let fit = $state(Infinity);
	let more_open = $state(false);

	function reconnect(): void {
		stop?.();
		stop = null;
		if (listEl !== null && measureEl !== null) {
			stop = observeTabOverflow(listEl, measureEl, (count) => {
				fit = count;
			});
		}
	}

	const visible = $derived.by(() => {
		const all = options.items();
		return fit >= all.length ? all : all.slice(0, fit);
	});
	const empty: readonly T[] = [];
	const hidden = $derived.by(() => {
		const all = options.items();
		return fit >= all.length ? empty : all.slice(fit);
	});
	const active_in_hidden = $derived.by(() => {
		const activeKey = options.active?.();
		const keyOf = options.key;
		if (activeKey === undefined || keyOf === undefined) return false;
		return hidden.some((item) => keyOf(item) === activeKey);
	});

	const list: Attachment<HTMLElement> = (el) => {
		listEl = el;
		reconnect();
		return () => {
			if (listEl === el) {
				listEl = null;
				reconnect();
			}
		};
	};

	const measure: Attachment<HTMLElement> = (el) => {
		measureEl = el;
		reconnect();
		return () => {
			if (measureEl === el) {
				measureEl = null;
				reconnect();
			}
		};
	};

	return {
		get fit() {
			return fit;
		},
		get visible() {
			return visible;
		},
		get hidden() {
			return hidden;
		},
		get has_overflow() {
			return hidden.length > 0;
		},
		get active_in_hidden() {
			return active_in_hidden;
		},
		get more_open() {
			return more_open;
		},
		set more_open(value: boolean) {
			more_open = value;
		},
		list,
		measure
	};
}
