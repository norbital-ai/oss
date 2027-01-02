<!--
@component
An auto-fitting grid of cards at a minimum cell width (`compact`, `card`, `panel`), or explicit column `tracks`.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { LayoutAttributes, LayoutElement, LayoutGap } from './layout.shared.js';

	/** The smallest cell width an auto-fit `Grid` keeps before wrapping. */
	type GridMinimum = 'compact' | 'card' | 'panel';
	/** The props of `Grid`. */
	interface GridProps extends LayoutAttributes {
		/** The element rendered; `div` by default. */
		as?: LayoutElement;
		/** Space between cells (default `md`). */
		gap?: LayoutGap;
		/** Space between rows when it differs from `gap` (a definition list: wide columns, tight rows). */
		row_gap?: LayoutGap;
		/** Block-axis placement of every cell. */
		align?: 'start' | 'center' | 'end' | 'stretch';
		/** Smallest cell width before wrapping: `compact` 12rem, `card` 18rem (default), `panel` 26rem. */
		minimum?: GridMinimum;
		/**
		 * Explicit column tracks. When set, this is the grid template (via `style`, not a Tailwind
		 * class) and `minimum` is ignored. Use `minimum` for intrinsic auto-fit cards; use `tracks`
		 * when the columns are a known, uneven measure — a log table, a definition list.
		 */
		tracks?: string;
		/** The cells; wrap one in `Column span="all"` to take a whole row. */
		children: Snippet;
	}
</script>

<script lang="ts">
	import { cn } from '../primitives/utils.js';
	import { setContext } from 'svelte';
	import {
		ALIGN_CLASSES,
		COLUMN_PARENT_CONTEXT,
		GAP_CLASSES,
		ROW_GAP_CLASSES
	} from './layout.shared.js';

	let {
		as = 'div',
		ref = $bindable(null),
		gap = 'md',
		row_gap,
		align = 'stretch',
		minimum = 'card',
		tracks,
		class: className,
		children,
		...restProps
	}: GridProps = $props();

	const minimumClasses: Record<GridMinimum, string> = {
		// Model fields and standalone controls share the same sizing. Only model fields have a data-field name.
		compact:
			'[grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))] has-[>[data-field-control]]:[grid-template-columns:repeat(auto-fit,minmax(min(100%,clamp(9rem,calc(50%_-_0.5rem),12rem)),1fr))]',
		card: '[grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))] has-[>[data-field-control]]:[grid-template-columns:repeat(auto-fit,minmax(min(100%,clamp(9rem,calc(50%_-_0.5rem),18rem)),1fr))]',
		panel:
			'[grid-template-columns:repeat(auto-fit,minmax(min(100%,26rem),1fr))] has-[>[data-field-control]]:[grid-template-columns:repeat(auto-fit,minmax(min(100%,clamp(9rem,calc(50%_-_0.5rem),26rem)),1fr))]'
	};
	const { style: styleProp, ...attributes } = $derived(restProps);
	setContext(COLUMN_PARENT_CONTEXT, { kind: 'grid' });
</script>

<svelte:element
	this={as}
	bind:this={ref}
	class={cn(
		'grid-layout grid min-h-0 min-w-0',
		as === 'dl' && 'shrink-0',
		GAP_CLASSES[gap],
		row_gap && ROW_GAP_CLASSES[row_gap],
		ALIGN_CLASSES[align],
		tracks ? null : minimumClasses[minimum],
		// The caller's class last: floors, layers and colours it names win; layout itself is props.
		className
	)}
	style={tracks
		? `grid-template-columns: ${tracks};${styleProp ? ` ${styleProp}` : ''}`
		: styleProp}
	data-layout="grid"
	data-grid-minimum={tracks ? undefined : minimum}
	{...attributes}
>
	{@render children()}
</svelte:element>

<style>
	/* Zero-specificity floor so grid items (including explicit `tracks`) shrink rather than
	   forcing horizontal overflow, while explicit `min-w-*` on a child still wins. */
	:where(.grid-layout) > :global(*) {
		min-width: 0;
	}
</style>
