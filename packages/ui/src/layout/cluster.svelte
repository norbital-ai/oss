<!--
@component
A wrapping row of items with a gap: tags, buttons, metadata. Children wrap to the next line when the row is full.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { LayoutAttributes, LayoutElement, LayoutGap, LayoutSize } from './layout.shared.js';

	/** The props of `Cluster`. */
	interface ClusterProps extends LayoutAttributes {
		/** The element rendered; `div` by default. */
		as?: LayoutElement;
		/** Space between items, across and between lines (default `sm`). */
		gap?: LayoutGap;
		/** Vertical placement of items within a line (default `center`). */
		align?: 'start' | 'center' | 'end' | 'baseline';
		/** Horizontal placement of items within a line (default `start`). */
		justify?: 'start' | 'center' | 'end' | 'between';
		/** `content` (default): its own size, never squeezed; `fill`: the space left in its parent, down to `min_height`. */
		size?: LayoutSize;
		/** A `fill` box's floor (a CSS length; default 0). */
		min_height?: string;
		/** A hairline between children — a segmented strip. Pair with `gap="none"`. */
		divided?: boolean;
		/** The items. */
		children: Snippet;
	}
</script>

<script lang="ts">
	import { cn } from '../primitives/utils.js';
	import { ALIGN_CLASSES, JUSTIFY_CLASSES, GAP_CLASSES, SIZE_CLASSES } from './layout.shared.js';

	let {
		as = 'div',
		ref = $bindable(null),
		gap = 'sm',
		align = 'center',
		justify = 'start',
		size = 'content',
		min_height,
		divided = false,
		class: className,
		children,
		...restProps
	}: ClusterProps = $props();

	/**
	 * Marks items that start a wrapped flex line so `divided` omits the leading hairline on
	 * wrapped rows instead of leaving a stray left border at the start of line 2+.
	 */
	const trackLineStarts = (node: HTMLElement) => {
		const update = () => {
			const items = Array.from(node.children).filter(
				(child): child is HTMLElement => child instanceof HTMLElement
			);
			const tops = items.map((el) => el.offsetTop);
			for (let i = 0; i < items.length; i++) {
				const el = items[i];
				if (el === undefined) continue;
				const startsLine = i === 0 || (tops[i] ?? 0) > (tops[i - 1] ?? 0);
				if (startsLine) {
					if (!el.hasAttribute('data-line-start')) el.setAttribute('data-line-start', '');
				} else if (el.hasAttribute('data-line-start')) {
					el.removeAttribute('data-line-start');
				}
			}
		};
		update();
		const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
		ro?.observe(node);
		const mo = typeof MutationObserver === 'function' ? new MutationObserver(update) : null;
		mo?.observe(node, { childList: true });
		return () => {
			ro?.disconnect();
			mo?.disconnect();
			for (const child of node.children) child.removeAttribute('data-line-start');
		};
	};
</script>

<svelte:element
	this={as}
	bind:this={ref}
	class={cn(
		'cluster flex min-w-0 max-w-full flex-row flex-wrap',
		GAP_CLASSES[gap],
		ALIGN_CLASSES[align],
		JUSTIFY_CLASSES[justify],
		SIZE_CLASSES[size],
		// The caller's class last: floors, layers and colours it names win; layout itself is props.
		className
	)}
	style:min-height={size === 'fill' ? min_height : undefined}
	data-layout="cluster"
	data-divided={divided || undefined}
	{...restProps}
	{@attach divided ? trackLineStarts : undefined}
>
	{@render children()}
</svelte:element>

<style>
	.cluster[data-divided] > :global(*:not(:first-child):not([data-line-start])) {
		border-inline-start: 1px solid var(--border);
	}
</style>
