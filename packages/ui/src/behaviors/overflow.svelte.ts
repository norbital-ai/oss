// Responsive horizontal overflow splitting: keeps what fits in the strip and routes the rest
// to a `More` menu. Vertical flex columns never clip. Used directly by `Tabs`, `TabStrip`,
// `ScopeBar`, and `ViewToolbar`, and exported for custom toolbars, chip strips and action bars.
import type { Attachment } from 'svelte/attachments';
import { computeVisibleCount, countHiddenActive } from './overflow.kernel.js';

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
		emit(computeVisibleCount(room, widths, more, gap));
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

/** Options for `create_scope_overflow` (single-mount toolbar/scope compaction without duplicate DOM IDs). */
export type ScopeOverflowOptions<T> = {
	/** All scope items in display order. */
	items: () => readonly T[];
	/** Stable key per item for caching measured natural widths across collapse/expand cycles. */
	key: (item: T) => string;
	/** Whether an item currently holds a non-default / active filter value. */
	active?: (item: T) => boolean;
	/** Fallback overflow trigger width in pixels before the trigger is first measured. */
	trigger_width?: number;
};

/** Return value of `create_scope_overflow`. */
export type ScopeOverflow<T> = ReturnType<typeof create_scope_overflow<T>>;

/**
 * Single-mount ResizeObserver-backed overflow compaction for interactive toolbar/scope controls.
 * Unlike mirror-based tab overflow, each control mounts ONCE (preserving unique DOM IDs and
 * reactive state). Each visible item's natural width is observed and cached by key; shrinking the
 * container folds rightmost items into the overflow popover and widening restores them seamlessly.
 */
export function create_scope_overflow<T>(options: ScopeOverflowOptions<T>) {
	let containerEl: HTMLElement | null = null;
	let triggerEl: HTMLElement | null = null;
	let containerObserver: ResizeObserver | null = null;
	let itemObserver: ResizeObserver | null = null;
	let frame = 0;

	const itemEls = new Map<string, HTMLElement>();
	const widthCache = new Map<string, number>();
	let measuredTrigger = options.trigger_width ?? 36;

	let fit = $state(Infinity);
	let more_open = $state(false);

	const measureBox = (el: HTMLElement): number =>
		Math.ceil(Math.max(el.getBoundingClientRect().width, el.offsetWidth));

	const recompute = () => {
		if (containerEl === null) return;
		const style = getComputedStyle(containerEl);
		if (style.flexDirection === 'column') {
			fit = Infinity;
			return;
		}
		const room =
			containerEl.clientWidth -
			(parseFloat(style.paddingLeft) || 0) -
			(parseFloat(style.paddingRight) || 0);
		if (room <= 0) return;

		const gap = parseFloat(style.columnGap) || 0;
		if (triggerEl !== null) {
			const w = measureBox(triggerEl);
			if (w > 0) measuredTrigger = w;
		}

		const all = options.items();
		if (all.length === 0) {
			fit = 0;
			return;
		}

		const widths: number[] = [];
		let anyMeasured = false;
		for (const entry of all) {
			const k = options.key(entry);
			const el = itemEls.get(k);
			if (el !== undefined) {
				const w = measureBox(el);
				if (w > 0) widthCache.set(k, w);
			}
			const cached = widthCache.get(k);
			if (cached !== undefined && cached > 0) anyMeasured = true;
			widths.push(cached ?? 0);
		}
		if (!anyMeasured) return;

		const next = computeVisibleCount(room, widths, measuredTrigger, gap);
		if (next !== fit) fit = next;
	};

	const schedule = () => {
		if (frame !== 0) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			recompute();
		});
	};

	const ensureItemObserver = () => {
		if (itemObserver === null && typeof ResizeObserver !== 'undefined') {
			itemObserver = new ResizeObserver(schedule);
		}
		return itemObserver;
	};

	const container: Attachment<HTMLElement> = (el) => {
		containerEl = el;
		if (typeof ResizeObserver !== 'undefined') {
			containerObserver = new ResizeObserver(schedule);
			containerObserver.observe(el);
		}
		recompute();
		schedule();
		return () => {
			if (frame !== 0) {
				cancelAnimationFrame(frame);
				frame = 0;
			}
			containerObserver?.disconnect();
			containerObserver = null;
			itemObserver?.disconnect();
			itemObserver = null;
			if (containerEl === el) containerEl = null;
		};
	};

	const item =
		(key: string): Attachment<HTMLElement> =>
		(el) => {
			itemEls.set(key, el);
			const w = measureBox(el);
			if (w > 0) widthCache.set(key, w);
			ensureItemObserver()?.observe(el);
			schedule();
			return () => {
				itemObserver?.unobserve(el);
				if (itemEls.get(key) === el) itemEls.delete(key);
			};
		};

	const trigger: Attachment<HTMLElement> = (el) => {
		triggerEl = el;
		const w = measureBox(el);
		if (w > 0) measuredTrigger = w;
		ensureItemObserver()?.observe(el);
		schedule();
		return () => {
			itemObserver?.unobserve(el);
			if (triggerEl === el) triggerEl = null;
		};
	};

	const visible = $derived.by(() => {
		const all = options.items();
		return fit >= all.length ? all : all.slice(0, fit);
	});
	const empty: readonly T[] = [];
	const hidden = $derived.by(() => {
		const all = options.items();
		return fit >= all.length ? empty : all.slice(fit);
	});
	const hidden_active_count = $derived.by(() => {
		const all = options.items();
		const isActive = options.active;
		if (isActive === undefined) return 0;
		return countHiddenActive(all, fit >= all.length ? all.length : fit, isActive);
	});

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
		get hidden_active_count() {
			return hidden_active_count;
		},
		get more_open() {
			return more_open;
		},
		set more_open(value: boolean) {
			more_open = value;
		},
		container,
		item,
		trigger,
		remeasure: schedule
	};
}
