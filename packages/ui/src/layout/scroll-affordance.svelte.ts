/**
 * The overflow state a scrollport publishes for `base.css` to style it.
 *
 * `data-overflow` lists the edges that have content past them, so the edge fade appears
 * only where there is genuinely more to reach. Scrollbar visibility is CSS hover state;
 * it deliberately is not persisted after keyboard or programmatic scrolling.
 *
 * The edge list is an attribute rather than reactive state because the styling lives entirely in
 * CSS: nothing in Svelte reads them back, so a re-render per scroll frame would buy
 * nothing. The write is guarded on change for the same reason — a scroll event fires per
 * frame and only the first one in a run actually alters the attribute.
 */
type Edge = 'block-start' | 'block-end' | 'inline-start' | 'inline-end';

function overflowEdges(node: HTMLElement): string {
	const edges: Edge[] = [];
	// `scrollLeft` is negative in RTL and `scrollTop` is negative in `flex-direction: column-reverse`
	// (such as Firefox/Gecko chat scrollports), so measure distance from both ends regardless of sign.
	const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
	const rawTop = node.scrollTop;
	const reversed = rawTop < 0 || getComputedStyle(node).flexDirection === 'column-reverse';
	const top = reversed ? Math.max(0, maxTop + rawTop) : rawTop;
	const bottom = reversed ? Math.max(0, -rawTop) : Math.max(0, maxTop - rawTop);
	const left = Math.abs(node.scrollLeft);
	const right = node.scrollWidth - node.clientWidth - left;

	// A sub-pixel remainder is what a fractional layout leaves behind at a true end; a
	// fade drawn for it would never switch off.
	if (top > 1) edges.push('block-start');
	if (bottom > 1) edges.push('block-end');
	if (left > 1) edges.push('inline-start');
	if (right > 1) edges.push('inline-end');
	return edges.join(' ');
}

/** Reads every port first, then writes: a write between two reads lays the whole page out again, once per port. */
const publish = (ports: Iterable<HTMLElement>) => {
	const read = [...ports].map((port) => [port, overflowEdges(port)] as const);
	for (const [port, edges] of read)
		if (port.getAttribute('data-overflow') !== edges) port.setAttribute('data-overflow', edges);
};

/** A scroll reads its port on the next animation frame, with every other port due in it. */
const due = new Set<HTMLElement>();
let frame = 0;
const schedule = (node: HTMLElement) => {
	due.add(node);
	if (frame !== 0) return;
	frame = requestAnimationFrame(() => {
		frame = 0;
		const ports = [...due];
		due.clear();
		publish(ports);
	});
};

/**
 * Sizes are read where the browser has just laid them out: one observer for every port and its direct children
 * delivers them together, after layout and before paint, so a mount or a resize never lays the page out again to
 * read them. A port's first box (and a port observed afresh) arrives the same way.
 */
const ports = new Set<HTMLElement>();
const observed = new Map<Element, number>();
let sizes: ResizeObserver | undefined;
const observer = () =>
	(sizes ??= new ResizeObserver((entries) => {
		const changed = new Set<HTMLElement>();
		for (const { target } of entries) {
			if (target instanceof HTMLElement && ports.has(target)) changed.add(target);
			const parent = target.parentElement;
			if (parent !== null && ports.has(parent)) changed.add(parent);
		}
		publish(changed);
	}));
const observe = (el: Element) => {
	const count = observed.get(el) ?? 0;
	observed.set(el, count + 1);
	if (count === 0) observer().observe(el);
};
const unobserve = (el: Element) => {
	const count = observed.get(el) ?? 0;
	if (count > 1) observed.set(el, count - 1);
	else {
		observed.delete(el);
		sizes?.unobserve(el);
	}
};

/**
 * Publish scroll position as attributes on a scrollport.
 *
 * ```svelte
 * <div class="overflow-y-auto" {@attach scrollAffordance()}>…</div>
 * ```
 *
 * `<Scroll>` applies it already; reach for it directly only on a scrollport that cannot
 * be one, such as a component's internal rail.
 *
 * The edges also decide `overscroll-behavior`: `base.css` contains chaining only on an edge
 * with content past it, because Chrome stops the chain at every contain'ed scroll container,
 * scrollable or not, and an inert region would otherwise trap the wheel meant for its ancestor.
 *
 * `fade: false` keeps the edges but stamps `data-fade="false"` so the mask stays off for a
 * region whose content must stay opaque to its own edge. Its scrollbar still follows the
 * global hover-only rule.
 */
export function scrollAffordance(options?: { fade?: boolean }) {
	const fade = options?.fade ?? true;

	return (node: HTMLElement) => {
		if (!fade) node.setAttribute('data-fade', 'false');
		const sync = () => schedule(node);

		// Content arriving or the pane resizing changes what overflows without any scroll event at all — a filtered
		// list that drops below the fold is the common case. The port and its direct children are observed (which
		// catches nested height changes); a child added or removed observes the port afresh, so it is read once laid out.
		ports.add(node);
		observe(node);
		const children = new Set<Element>(node.children);
		for (const child of children) observe(child);

		const mutations = new MutationObserver((records) => {
			for (const record of records) {
				for (const removed of record.removedNodes)
					if (removed instanceof Element && children.delete(removed)) unobserve(removed);
				for (const added of record.addedNodes)
					if (added instanceof Element && added.parentElement === node && !children.has(added)) {
						children.add(added);
						observe(added);
					}
			}
			sizes?.unobserve(node);
			sizes?.observe(node);
		});
		mutations.observe(node, { childList: true });

		node.addEventListener('scroll', sync, { passive: true });

		return () => {
			due.delete(node);
			ports.delete(node);
			unobserve(node);
			for (const child of children) unobserve(child);
			mutations.disconnect();
			node.removeEventListener('scroll', sync);
		};
	};
}
