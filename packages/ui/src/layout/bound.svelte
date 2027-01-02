<!--
@component
A region with a height contract (`content`, `fill`, `viewport`), optional padding, inset and clipping: the box a scrollport or a view fills.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { LayoutAttributes, LayoutElement, LayoutPad, LayoutSize } from './layout.shared.js';

	/**
	 * A `Bound`'s height contract: a layout `size` (`content`, `fill`), or `viewport` — the space below the page chrome.
	 */
	type BoundSize = LayoutSize | 'viewport';
	/** The props of `Bound`. */
	interface BoundProps extends LayoutAttributes {
		/** The element rendered; `div` by default. */
		as?: LayoutElement;
		/**
		 * `content` (default): its own height — a clip or inset boundary; `fill`: the space left in
		 * its parent, down to `min_height`; `viewport`: `min(42rem, 100dvh − 14rem)` with a
		 * `min(28rem, 100dvh − 14rem)` floor, so a view in a page that scrolls claims the space
		 * below a ~14rem chrome band without double-scrolling on short phones or open keyboards.
		 */
		size?: BoundSize;
		/** A `fill` bound's floor (a CSS length; default 0). */
		min_height?: string;
		/** An explicit height (a CSS length, e.g. `20rem`) for a bounded view inside a scroll; implies `flex-none`. */
		height?: string;
		/** Padding on every side (default `none`); ignored when `inset` pads. */
		pad?: LayoutPad;
		/** Pad with the app inset, unless an enclosing region already owns it. */
		inset?: boolean;
		/** Clip content that overflows the box. */
		clip?: boolean;
		/** The bounded content. */
		children: Snippet;
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { cn } from '../primitives/utils.js';
	import { INSET_CLASS, PAD_CLASSES, SIZE_CLASSES } from './layout.shared.js';
	import { own_inset } from './inset.svelte.js';

	let {
		as = 'div',
		ref = $bindable(null),
		size = 'content',
		min_height,
		height,
		pad = 'none',
		inset = false,
		clip = false,
		class: className,
		children,
		...restProps
	}: BoundProps = $props();
	// Read at init, like every context: an inset is a layout fact, not a toggled state.
	const padsInset = untrack(() => inset) ? own_inset() : false;
	const sizeClasses: Record<BoundSize, string> = {
		...SIZE_CLASSES,
		viewport: 'h-[min(42rem,calc(100dvh-14rem))] min-h-[min(28rem,calc(100dvh-14rem))] flex-none'
	};
</script>

<svelte:element
	this={as}
	bind:this={ref}
	class={cn(
		'min-w-0 [container-type:inline-size]',
		height !== undefined ? 'flex-none' : sizeClasses[size],
		padsInset ? INSET_CLASS : PAD_CLASSES[pad],
		clip && 'overflow-clip',
		// The caller's class last: floors, layers and colours it names win; layout itself is props.
		className
	)}
	style:height
	style:min-height={size === 'fill' && height === undefined ? min_height : undefined}
	data-layout="bound"
	data-bound-clip={clip || undefined}
	data-bound-inset={padsInset || undefined}
	{...restProps}
>
	{@render children()}
</svelte:element>
