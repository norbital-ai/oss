<!--
@component
The one scroll owner of a region: scrolls on `axis`, fades edges with content beyond them, and optionally snaps children. `name` identifies it (a page restores its position).
A vertical scroll owner is `size="fill"` (the space left in its parent, scrolling inside) or `content` capped by `max`
(a popover list); a `content` Scroll without a cap is its content's height and scrolls only on `x`.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type {
		LayoutAttributes,
		LayoutElement,
		LayoutGap,
		LayoutSize,
		ScrollAxis
	} from './layout.shared.js';

	type ScrollLayout = 'block' | 'inline' | 'stack';
	/** The props of `Scroll`. */
	interface ScrollProps extends LayoutAttributes {
		/** The element rendered; `div` by default. */
		as?: LayoutElement;
		/** The scrolling axis: `y` (default), `x` (a reel; the other axis clips) or `both`. */
		axis?: ScrollAxis;
		/** The region's accessible name; also identifies it so a page restores its scroll position. */
		name: string;
		/** Pad with the app inset: the scrollport owns it, taking it over from a provisional panel above. */
		inset?: boolean;
		/**
		 * Fade the edges that have content beyond them. On by default: it is what tells a
		 * reader there is more below now that the scroll bar hides at rest. Turn it off for a
		 * region whose own content must stay at full opacity to its edge — a media surface, a
		 * chart, anything where a soft edge would read as a rendering fault.
		 */
		fade?: boolean;
		/** Arrange direct children without introducing a second wrapper or scroll owner. */
		layout?: ScrollLayout;
		/** Space between children (default `none`); ignored for `layout="block"`. */
		gap?: LayoutGap;
		/** Cross-axis placement of children; `center` for `inline`, `stretch` otherwise. */
		align?: 'start' | 'center' | 'end' | 'baseline' | 'stretch';
		/** Main-axis placement of children (default `start`); ignored for `layout="block"`. */
		justify?: 'start' | 'center' | 'end' | 'between';
		/** `content` (default): its own height, up to `max`; `fill`: the space left in its parent, scrolling inside, down to `min_height`. */
		size?: LayoutSize;
		/** A `fill` scroll's floor (a CSS length; default 0). */
		min_height?: string;
		/**
		 * Snap children to the start edge. Horizontal inline reels (`axis="x" layout="inline"`) snap
		 * `'mandatory'` on phones when omitted; pass `'proximity'` for softer snapping or `false`
		 * for continuous scrolling.
		 */
		snap?: boolean | 'mandatory' | 'proximity';
		/**
		 * A `content` scroll's cap: it grows with its content up to it, then scrolls — a popover list,
		 * a disclosure body. Capped by the viewport too.
		 */
		max?: 'compact' | 'standard' | 'tall';
		ref?: HTMLElement | null;
		/** The scrolled content. */
		children: Snippet;
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { cn } from '../primitives/utils.js';
	import { getContext, setContext } from 'svelte';
	import {
		ALIGN_CLASSES,
		JUSTIFY_CLASSES,
		GAP_CLASSES,
		INSET_CLASS,
		SCROLL_AXIS_CLASSES,
		SIZE_CLASSES,
		SCROLL_PORT_CONTEXT,
		type ScrollPort
	} from './layout.shared.js';
	import { scrollAffordance } from './scroll-affordance.svelte.js';
	import { own_inset } from './inset.svelte.js';

	let {
		as = 'div',
		axis = 'y',
		name,
		inset = false,
		fade = true,
		layout = 'block',
		gap = 'none',
		align,
		justify = 'start',
		size = 'content',
		min_height,
		snap,
		max,
		ref = $bindable(null),
		tabindex,
		class: className,
		children,
		...restProps
	}: ScrollProps = $props();
	const layoutClasses: Record<ScrollLayout, string | undefined> = {
		block: undefined,
		// `flex-nowrap` and `[&>*]:shrink-0` say the same thing on the two axes: a scroll container
		// scrolls, its children do not compress to fit. Without it on the stack axis, a column whose
		// content overruns shrank every child — and a child carrying `min-h-0`, which a `fill`
		// primitive sets, has no floor, so the agent transcript collapsed every message to zero height
		// and the replies painted over one another.
		inline: 'flex flex-row flex-nowrap',
		stack: 'flex flex-col [&>*]:shrink-0'
	};
	const padsInset = untrack(() => inset) ? own_inset() : false;
	const parentPort = getContext<ScrollPort | undefined>(SCROLL_PORT_CONTEXT);
	setContext<ScrollPort>(SCROLL_PORT_CONTEXT, {
		get element() {
			return axis === 'x' ? (parentPort?.element ?? null) : ref;
		}
	});
	// Capped by the viewport too: a popover body on a short phone still fits the screen.
	const MAX_CLASSES = {
		compact: 'max-h-[min(18rem,calc(100dvh-6rem))]',
		standard: 'max-h-[min(28rem,calc(100dvh-6rem))]',
		tall: 'max-h-[min(40rem,calc(100dvh-6rem))]'
	} as const;
	const resolvedAlign = $derived(align ?? (layout === 'inline' ? 'center' : 'stretch'));
	// Only make the scrollport keyboard-focusable when content actually overflows (`data-overflow`
	// published by `scrollAffordance`), so non-scrolling regions are never dead tab stops.
	let overflows = $state(false);
	const trackOverflow = (node: HTMLElement) => {
		const update = () => {
			overflows = (node.getAttribute('data-overflow') ?? '') !== '';
		};
		update();
		const mo = typeof MutationObserver === 'function' ? new MutationObserver(update) : null;
		mo?.observe(node, { attributes: true, attributeFilter: ['data-overflow'] });
		return () => mo?.disconnect();
	};
	const snapClass = $derived.by(() => {
		if (snap === false) return undefined;
		if (snap === undefined) {
			return axis === 'x' && layout === 'inline'
				? 'max-md:snap-x max-md:snap-mandatory max-md:[&>*]:snap-start max-md:[&>*]:snap-always'
				: undefined;
		}
		if (axis === 'x') {
			return snap === 'proximity'
				? 'snap-x snap-proximity [&>*]:snap-start'
				: 'snap-x snap-mandatory [&>*]:snap-start max-md:[&>*]:snap-always';
		}
		return snap === 'proximity'
			? 'snap-y snap-proximity [&>*]:snap-start'
			: 'snap-y snap-mandatory [&>*]:snap-start';
	});
</script>

<svelte:element
	this={as}
	bind:this={ref}
	role="region"
	aria-label={name}
	tabindex={tabindex ?? (overflows ? 0 : undefined)}
	class={cn(
		SIZE_CLASSES[size],
		size === 'content' && max && MAX_CLASSES[max],
		'min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
		SCROLL_AXIS_CLASSES[axis],
		layoutClasses[layout],
		layout !== 'block' && GAP_CLASSES[gap],
		layout !== 'block' && ALIGN_CLASSES[resolvedAlign],
		layout !== 'block' && JUSTIFY_CLASSES[justify],
		padsInset && INSET_CLASS,
		snapClass,
		// The caller's class last: floors, layers and colours it names win; layout itself is props.
		className
	)}
	style:min-height={size === 'fill' ? min_height : undefined}
	data-layout="scroll"
	data-scroll-axis={axis}
	data-scroll-size={size}
	data-scroll-inset={padsInset || undefined}
	{...restProps}
	{@attach scrollAffordance({ fade })}
	{@attach trackOverflow}
>
	{@render children()}
</svelte:element>
