import { SvelteSet } from 'svelte/reactivity';
import { narrowViewport } from '../primitives/utils.js';

/**
 * One full-width lane per snap point on phones. Attach to the horizontal scrollport
 * with data-lane-reel. Its direct children are the lane shells, in key order.
 * The browser owns momentum, direction locking and vertical scrolling.
 */
export function create_lane_pager(
	keys: () => readonly string[],
	initial?: () => string | undefined
) {
	let chosen = $state<string>();
	const order = $derived(keys());
	const paged = $derived(narrowViewport.current && order.length > 0);
	const active = $derived(
		paged
			? chosen !== undefined && order.includes(chosen)
				? chosen
				: (initial?.() ?? order[0])
			: undefined
	);
	const index = $derived(active === undefined ? -1 : order.indexOf(active));
	const visited = new SvelteSet<string>();

	function attach(port: HTMLElement) {
		$effect(() => {
			if (index < 0 || active === undefined) return;
			visited.add(active);
			const lane = port.children.item(index);
			if (!lane) return;
			// Target only this scrollport. scrollIntoView could scroll the surrounding sheet too.
			const delta = lane.getBoundingClientRect().left - port.getBoundingClientRect().left;
			if (Math.abs(delta) > 1) port.scrollLeft += delta;
		});

		const sync = (settled = false) => {
			if (!paged || order.length < 2) return;
			// Include the inter-lane gap. RTL scrollLeft is negative.
			const step = (port.scrollWidth - port.clientWidth) / (order.length - 1);
			if (step <= 0) return;
			const offset = Math.abs(port.scrollLeft);
			const nearest = Math.round(offset / step);
			// Only commit a landed lane. Never steer a drag or fling in progress.
			if (order[nearest] !== undefined && (settled || Math.abs(offset - step * nearest) <= 1))
				chosen = order[nearest];
		};
		const onScroll = () => sync(false);
		const onScrollEnd = () => sync(true);
		const supportsScrollEnd = typeof window !== 'undefined' && 'onscrollend' in window;
		port.addEventListener('scroll', onScroll, { passive: true });
		if (supportsScrollEnd) port.addEventListener('scrollend', onScrollEnd, { passive: true });
		return () => {
			port.removeEventListener('scroll', onScroll);
			if (supportsScrollEnd) port.removeEventListener('scrollend', onScrollEnd);
		};
	}

	return {
		attach,
		// Four readable lanes fit alongside the sidebar at a 1004px content width.
		// Smaller desktop panes scroll locally. Phones use the full-width snap reel.
		grid(columns: number | undefined) {
			return paged || columns === undefined
				? undefined
				: `repeat(${columns}, minmax(min(100%, 14rem), 1fr))`;
		},
		get paged() {
			return paged;
		},
		get active() {
			return active;
		},
		choose(key: string) {
			if (order.includes(key)) chosen = key;
		},
		// Warm adjacent lanes and preserve the vertical positions of lanes already opened.
		render(key: string, position: number) {
			return !paged || Math.abs(position - index) <= 1 || visited.has(key);
		}
	};
}
