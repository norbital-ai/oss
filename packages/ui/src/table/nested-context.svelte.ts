import { getContext, setContext, untrack } from 'svelte';

const NESTED_TABLE_KEY = Symbol('norbital.ui.nested_table');

type ScrollGroup = {
	readonly scrollers: Set<HTMLElement>;
	activeLeader: HTMLElement | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
	scrollLeft: number;
};

/**
 * Coordinates sibling `<NestedTable>` instances rendered under one parent `<Table>`:
 * - Monotonic high-water-mark column widths keyed by column key (collapsing/unmounting a row never
 *   snaps sibling columns narrower; resets cleanly only when the parent page's row set changes).
 * - Strict single-leader horizontal `scrollLeft` synchronization per column schema signature so
 *   sibling tables glide together without async momentum tug-of-war.
 */
export type NestedTableCoordinator = {
	/** Reactive map of high-water-mark pixel widths keyed by column key. */
	readonly widths: Readonly<Record<string, number>>;
	/** Monotonic counter incremented when widths reset so mounted tables re-measure cleanly. */
	readonly epoch: number;
	/** Report measured natural column widths; updates only when a column grows by >= 1px. */
	readonly report_widths: (measured: Readonly<Record<string, number>>) => void;
	/**
	 * Reads `el`'s natural column widths (`read`, null when it has none to give) where the browser has just laid it out,
	 * never in a mount: every sibling laid out in one frame is read before any reports, so all lock at once. Observing
	 * again asks for a fresh read.
	 */
	readonly measure: (
		el: Element,
		read: () => Readonly<Record<string, number>> | null
	) => () => void;
	/** Clear high-water-mark widths when the owning table's page rows change. */
	readonly reset_widths: () => void;
	/** Register a scrollport for a schema signature and restore its shared `scrollLeft`. */
	readonly register_scroller: (signature: string, el: HTMLElement) => () => void;
	/** Claim horizontal scroll leadership before a user gesture (`wheel` / `pointerdown` / `touchstart`). */
	readonly claim_leader: (signature: string, el: HTMLElement) => void;
	/**
	 * Handle a scroll event on a registered scroller; only the active leader broadcasts to siblings.
	 * Returns `true` when this element acted as the active leader (false for follower/restore echoes).
	 */
	readonly on_scroll: (signature: string, el: HTMLElement) => boolean;
	/** Drive `scrollLeft` directly from a mouse scrub thumb drag. */
	readonly scrub_to: (signature: string, el: HTMLElement, nextScrollLeft: number) => void;
	/** Dispose timers when the owning table unmounts. */
	readonly destroy: () => void;
};

export function create_nested_table_coordinator(): NestedTableCoordinator {
	let widths = $state.raw<Readonly<Record<string, number>>>({});
	let epoch = $state(0);
	const groups = new Map<string, ScrollGroup>();
	const programmaticSync = new WeakMap<HTMLElement, number>();

	const groupOf = (signature: string): ScrollGroup => {
		let group = groups.get(signature);
		if (group === undefined) {
			group = {
				scrollers: new Set(),
				activeLeader: null,
				idleTimer: null,
				scrollLeft: 0
			};
			groups.set(signature, group);
		}
		return group;
	};

	const clearIdle = (group: ScrollGroup) => {
		if (group.idleTimer !== null) {
			clearTimeout(group.idleTimer);
			group.idleTimer = null;
		}
	};

	const claim_leader = (signature: string, el: HTMLElement) => {
		const group = groupOf(signature);
		programmaticSync.delete(el);
		group.activeLeader = el;
		clearIdle(group);
		group.idleTimer = setTimeout(() => {
			if (group.activeLeader === el) group.activeLeader = null;
			group.idleTimer = null;
		}, 400);
	};

	const broadcast = (group: ScrollGroup, leader: HTMLElement, x: number) => {
		group.scrollLeft = x;
		for (const other of group.scrollers) {
			if (other === leader) continue;
			if (Math.abs(other.scrollLeft - x) >= 0.5) {
				programmaticSync.set(other, x);
				other.scrollLeft = x;
			}
		}
	};

	const report_widths = (measured: Readonly<Record<string, number>>) => {
		const current = untrack(() => widths);
		let next: Record<string, number> | null = null;
		for (const [key, rawWidth] of Object.entries(measured)) {
			const width = Math.ceil(rawWidth);
			if (width <= 0) continue;
			const existing = current[key] ?? 0;
			if (width > existing) {
				next ??= { ...current };
				next[key] = width;
			}
		}
		if (next !== null) widths = next;
	};
	const readers = new Map<Element, () => Readonly<Record<string, number>> | null>();
	let sizes: ResizeObserver | null = null;

	return {
		get widths() {
			return widths;
		},
		get epoch() {
			return epoch;
		},
		report_widths,
		measure(el, read) {
			if (typeof ResizeObserver === 'undefined') return () => {};
			sizes ??= new ResizeObserver((entries) => {
				const merged: Record<string, number> = {};
				for (const entry of entries)
					for (const [key, width] of Object.entries(readers.get(entry.target)?.() ?? {}))
						merged[key] = Math.max(merged[key] ?? 0, width);
				report_widths(merged);
			});
			readers.set(el, read);
			sizes.observe(el);
			return () => {
				sizes?.unobserve(el);
				if (readers.get(el) === read) readers.delete(el);
			};
		},
		reset_widths() {
			if (Object.keys(untrack(() => widths)).length > 0) {
				widths = {};
			}
			epoch += 1;
			for (const group of groups.values()) {
				clearIdle(group);
				group.activeLeader = null;
				group.scrollLeft = 0;
				for (const el of group.scrollers) {
					if (el.scrollLeft !== 0) {
						programmaticSync.set(el, 0);
						el.scrollLeft = 0;
					}
				}
			}
		},
		register_scroller(signature, el) {
			const group = groupOf(signature);
			group.scrollers.add(el);
			if (group.scrollLeft > 0 && Math.abs(el.scrollLeft - group.scrollLeft) >= 0.5) {
				programmaticSync.set(el, group.scrollLeft);
				el.scrollLeft = group.scrollLeft;
			}
			return () => {
				group.scrollers.delete(el);
				programmaticSync.delete(el);
				if (group.activeLeader === el) {
					group.activeLeader = null;
					clearIdle(group);
				}
				if (group.scrollers.size === 0) {
					clearIdle(group);
					groups.delete(signature);
				}
			};
		},
		claim_leader,
		on_scroll(signature, el) {
			const group = groups.get(signature);
			if (group === undefined) return false;
			if (group.activeLeader !== null && group.activeLeader !== el) {
				programmaticSync.delete(el);
				return false;
			}
			if (group.activeLeader === null) {
				const expected = programmaticSync.get(el);
				if (expected !== undefined) {
					programmaticSync.delete(el);
					if (Math.abs(el.scrollLeft - expected) < 2 || el.scrollLeft <= expected) {
						return false;
					}
				}
				group.activeLeader = el;
			}
			claim_leader(signature, el);
			broadcast(group, el, el.scrollLeft);
			return true;
		},
		scrub_to(signature, el, nextScrollLeft) {
			const group = groupOf(signature);
			claim_leader(signature, el);
			el.scrollLeft = nextScrollLeft;
			broadcast(group, el, el.scrollLeft);
		},
		destroy() {
			sizes?.disconnect();
			readers.clear();
			for (const group of groups.values()) {
				clearIdle(group);
				group.scrollers.clear();
				group.activeLeader = null;
			}
			groups.clear();
		}
	};
}

export function provide_nested_table_coordinator(coordinator: NestedTableCoordinator): void {
	setContext(NESTED_TABLE_KEY, coordinator);
}

export function optional_nested_table_coordinator(): NestedTableCoordinator | undefined {
	return getContext<NestedTableCoordinator | undefined>(NESTED_TABLE_KEY);
}
