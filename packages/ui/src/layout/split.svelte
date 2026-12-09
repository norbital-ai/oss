<!--
@component
Two panes side by side at a ratio (`rail`, `sidebar`, `third`, `half`, `wide`) that stack, or switch with a tab pair, below a width.
The Split measures its own width, so one in a narrow cell collapses even on a wide screen.
@example
<Split ratio="sidebar" collapse="switch" switch_labels={['List', 'Detail']} size="fill">
	{#snippet start()}<List />{/snippet}
	{#snippet end()}<Detail />{/snippet}
</Split>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { LayoutAttributes, LayoutElement, LayoutGap, LayoutSize } from './layout.shared.js';

	/** How a `Split` divides its width between `start` and `end`. */
	type SplitRatio = 'rail' | 'sidebar' | 'third' | 'half' | 'wide';
	/** What a `Split` does when narrow: `stack` the panes, `switch` between them, or `none`. */
	type SplitCollapse = 'stack' | 'switch' | 'none';
	/** The props of `Split`. */
	interface SplitProps extends LayoutAttributes {
		/** The element rendered; `div` by default. */
		as?: LayoutElement;
		/** Width of `start` against `end`: `rail` 10–14rem, `sidebar` 14–20rem, `third` 1:2, `half` (default), `wide` 2:1. */
		ratio?: SplitRatio;
		/** Below `collapse_at`: `stack` the panes (default), `switch` between them with a tab pair, or `none`. */
		collapse?: SplitCollapse;
		/** The Split's own width to collapse below: `narrow` 40rem (default) or `compact` 30rem. */
		collapse_at?: 'compact' | 'narrow';
		/** Space between the panes (default `md`). */
		gap?: LayoutGap;
		/** `content` (default): its own height; `fill`: the space left in its parent, handed to both panes (down to `min_height`). */
		size?: LayoutSize;
		/** A `fill` split's floor (a CSS length; default 0). */
		min_height?: string;
		/** The first pane (left, or top when stacked). */
		start: Snippet;
		/** The second pane. */
		end: Snippet;
		/** Tab labels for `start` and `end` when `collapse="switch"`; "First" and "Second" by default. */
		switch_labels?: readonly [string, string];
	}
</script>

<script lang="ts">
	import { cn } from '../primitives/utils.js';
	import TabStrip from '../primitives/tabs/tab-strip.svelte';
	import { GAP_CLASSES, SIZE_CLASSES } from './layout.shared.js';

	let {
		as = 'div',
		ref = $bindable(null),
		ratio = 'half',
		collapse = 'stack',
		collapse_at = 'narrow',
		gap = 'md',
		size = 'content',
		min_height,
		start,
		end,
		switch_labels,
		class: className,
		...restProps
	}: SplitProps = $props();

	let active = $state<0 | 1>(0);
	const uid = $props.id();
	/** The switch that a folded pane's walkthrough landmarks are found at (`data-folded-into`). */
	const foldedInto = (pane: 0 | 1) => (collapse === 'switch' && active !== pane ? uid : undefined);
	const ratioClasses: Record<SplitRatio, string> = {
		rail: 'split--rail',
		sidebar: 'split--sidebar',
		third: 'split--third',
		half: 'split--half',
		wide: 'split--wide'
	};
</script>

<svelte:element
	this={as}
	bind:this={ref}
	class={cn(
		'split min-w-0',
		GAP_CLASSES[gap],
		ratioClasses[ratio],
		SIZE_CLASSES[size],
		// The caller's class last: floors, layers and colours it names win; layout itself is props.
		className
	)}
	style:min-height={size === 'fill' ? min_height : undefined}
	data-layout="split"
	data-size={size}
	data-collapse={collapse}
	data-collapse-at={collapse_at}
	{...restProps}
>
	{#if collapse === 'switch'}
		<div class="split__switch" id={uid}>
			<TabStrip
				label={switch_labels?.join(' or ') ?? 'Views'}
				value={String(active)}
				items={(switch_labels ?? ['First', 'Second']).map((title, index) => ({
					name: String(index),
					title
				}))}
				on_value_change={(next) => (active = next === '1' ? 1 : 0)}
			/>
		</div>
	{/if}
	<div
		class:split__pane_inactive={collapse === 'switch' && active !== 0}
		class="split__pane"
		data-folded-into={foldedInto(0)}
	>
		{@render start()}
	</div>
	<div
		class:split__pane_inactive={collapse === 'switch' && active !== 1}
		class="split__pane"
		data-folded-into={foldedInto(1)}
	>
		{@render end()}
	</div>
</svelte:element>

<style>
	.split {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	}
	.split--rail {
		grid-template-columns: minmax(10rem, 14rem) minmax(0, 1fr);
	}
	.split--sidebar {
		grid-template-columns: minmax(14rem, 20rem) minmax(0, 1fr);
	}
	.split--third {
		grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
	}
	.split--wide {
		grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
	}
	.split__pane {
		min-width: 0;
		/*
			A grid item defaults to `min-height: auto`, so a pane refuses to shrink
			below its content and grows straight past a bounded `.split`. Anything
			the ancestor then clips is unreachable — no scrollbar appears, because
			the pane never overflowed anything itself. The horizontal counterpart
			above has always been here; this is the same fix for the other axis.
		*/
		min-height: 0;
	}
	.split__switch {
		display: none;
		grid-column: 1 / -1;
	}
	/*
		A Split measures itself: it is its own inline-size container, and the collapse rules move its
		panes (the container's children) rather than its template. Measuring an ancestor meant a Split
		in a narrow grid cell inside a wide Bound never collapsed.
	*/
	.split {
		container-type: inline-size;
	}
	.split[data-size='fill']:not([data-collapse='switch']) {
		grid-template-rows: minmax(0, 1fr);
	}
	.split[data-size='fill'] > .split__pane {
		display: flex;
		flex-direction: column;
	}
	.split[data-collapse='switch'] {
		grid-template-rows: auto minmax(0, 1fr);
	}
	.split[data-collapse='switch'] > .split__pane {
		grid-row: 1 / -1;
	}
	@container (max-width: 39.999rem) {
		.split[data-collapse-at='narrow'][data-collapse='stack'][data-size='fill'] {
			height: auto;
			flex: none;
			grid-template-rows: auto;
		}
		.split[data-collapse-at='narrow']:not([data-collapse='none']) > .split__pane {
			grid-column: 1 / -1;
		}
		.split[data-collapse-at='narrow'][data-collapse='switch'] > .split__pane {
			grid-row: 2;
		}
		.split[data-collapse-at='narrow'][data-collapse='switch'] > .split__switch {
			display: flex;
		}
		.split[data-collapse-at='narrow'][data-collapse='switch'] > .split__pane_inactive {
			display: none;
		}
	}
	@container (max-width: 29.999rem) {
		.split[data-collapse-at='compact'][data-collapse='stack'][data-size='fill'] {
			height: auto;
			flex: none;
			grid-template-rows: auto;
		}
		.split[data-collapse-at='compact']:not([data-collapse='none']) > .split__pane {
			grid-column: 1 / -1;
		}
		.split[data-collapse-at='compact'][data-collapse='switch'] > .split__pane {
			grid-row: 2;
		}
		.split[data-collapse-at='compact'][data-collapse='switch'] > .split__switch {
			display: flex;
		}
		.split[data-collapse-at='compact'][data-collapse='switch'] > .split__pane_inactive {
			display: none;
		}
	}
</style>
