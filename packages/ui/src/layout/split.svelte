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
		/**
		 * Active pane index (`0` for `start`, `1` for `end`) when `collapse="switch"` collapses the panes.
		 * Bindable (`bind:active`); defaults to `0`.
		 */
		active?: 0 | 1;
		/** Called when the user switches panes in `collapse="switch"` mode. */
		on_active_change?: (pane: 0 | 1) => void;
		/**
		 * Optional dot indicators on the `start` and `end` switch tabs (e.g. when the inactive pane
		 * holds an active selection or unread update).
		 */
		switch_badges?: readonly [boolean, boolean];
	}
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { cn, ui_text } from '../primitives/utils.js';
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
		active = $bindable<0 | 1>(0),
		on_active_change,
		switch_badges,
		class: className,
		...restProps
	}: SplitProps = $props();

	const t = ui_text();
	let previousActive = untrack(() => active);
	let slideDirection = $state<'forward' | 'back' | null>(null);
	$effect(() => {
		if (active !== previousActive) {
			slideDirection = active > previousActive ? 'forward' : 'back';
			previousActive = active;
		}
	});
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
		<div
			class="split__switch"
			id={uid}
			data-badge-start={switch_badges?.[0] ? 'true' : undefined}
			data-badge-end={switch_badges?.[1] ? 'true' : undefined}
		>
			<TabStrip
				label={switch_labels ? switch_labels.join(t('listSeparator')) : t('calendarView')}
				value={String(active)}
				items={(switch_labels ?? ['First', 'Second']).map((title, index) => ({
					name: String(index),
					title
				}))}
				on_value_change={(next) => {
					const pane: 0 | 1 = next === '1' ? 1 : 0;
					active = pane;
					on_active_change?.(pane);
				}}
			/>
		</div>
	{/if}
	<div
		class:split__pane_inactive={collapse === 'switch' && active !== 0}
		class="split__pane"
		data-folded-into={foldedInto(0)}
		data-split-enter={collapse === 'switch' && active === 0 && slideDirection
			? slideDirection
			: undefined}
	>
		{@render start()}
	</div>
	<div
		class:split__pane_inactive={collapse === 'switch' && active !== 1}
		class="split__pane"
		data-folded-into={foldedInto(1)}
		data-split-enter={collapse === 'switch' && active === 1 && slideDirection
			? slideDirection
			: undefined}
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
	/* Dot indicator for `switch_badges`: uses `::after` on default/chips tabs and `::before`
	   with `order: 1` on underline tabs (whose `::after` draws the active bottom rule). */
	.split__switch[data-badge-start='true']
		:global(
			[data-tabs-variant]:not([data-tabs-variant='underline']) > [role='tab']:nth-of-type(1)
		)::after,
	.split__switch[data-badge-end='true']
		:global(
			[data-tabs-variant]:not([data-tabs-variant='underline']) > [role='tab']:nth-of-type(2)
		)::after,
	.split__switch[data-badge-start='true']
		:global([data-tabs-variant='underline'] > [role='tab']:nth-of-type(1))::before,
	.split__switch[data-badge-end='true']
		:global([data-tabs-variant='underline'] > [role='tab']:nth-of-type(2))::before {
		content: '';
		display: inline-block;
		order: 1;
		width: 0.375rem;
		height: 0.375rem;
		flex-shrink: 0;
		border-radius: 9999px;
		background: var(--brand);
	}
	@keyframes split-pane-from-end {
		from {
			opacity: 0.45;
			transform: translateX(0.75rem);
		}
		to {
			opacity: 1;
			transform: translateX(0);
		}
	}
	@keyframes split-pane-from-start {
		from {
			opacity: 0.45;
			transform: translateX(-0.75rem);
		}
		to {
			opacity: 1;
			transform: translateX(0);
		}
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
	@media (prefers-reduced-motion: no-preference) {
		@container (max-width: 39.999rem) {
			.split[data-collapse-at='narrow'][data-collapse='switch']
				> .split__pane[data-split-enter='forward']:not(.split__pane_inactive) {
				animation: split-pane-from-end var(--motion-base) var(--ease-spring-snappy);
			}
			.split[data-collapse-at='narrow'][data-collapse='switch']
				> .split__pane[data-split-enter='back']:not(.split__pane_inactive) {
				animation: split-pane-from-start var(--motion-base) var(--ease-spring-snappy);
			}
		}
		@container (max-width: 29.999rem) {
			.split[data-collapse-at='compact'][data-collapse='switch']
				> .split__pane[data-split-enter='forward']:not(.split__pane_inactive) {
				animation: split-pane-from-end var(--motion-base) var(--ease-spring-snappy);
			}
			.split[data-collapse-at='compact'][data-collapse='switch']
				> .split__pane[data-split-enter='back']:not(.split__pane_inactive) {
				animation: split-pane-from-start var(--motion-base) var(--ease-spring-snappy);
			}
		}
	}
</style>
