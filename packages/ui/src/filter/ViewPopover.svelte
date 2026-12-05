<script lang="ts">
	import type { Attachment } from 'svelte/attachments';
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import type { ModelExposure } from '../kinds/context.js';
	import ToolbarFilter from '../model/toolbar/ToolbarFilter.svelte';
	import { msg } from '../text/messages.js';
	import { complete } from './node.js';
	import FilterPanel from './FilterPanel.svelte';
	import type { ViewState } from './view-state.svelte.js';
	import type { Json } from '../client/contract.js';

	let {
		ctx,
		view,
		catalog,
		model,
		author,
		sortable,
		groupable,
		groupBy = null,
		onGroupBy,
		trigger_attrs,
		trigger_attach
	}: {
		ctx: UiContext;
		view: ViewState;
		catalog: { readonly [model: string]: ModelExposure };
		model: string;
		author?: Json;
		sortable: readonly string[];
		/** Columns eligible for section grouping inside the popover. */
		groupable?: readonly { readonly field: string; readonly label: string }[];
		/** Active grouping field, or `null` when ungrouped. */
		groupBy?: string | null;
		/** Called when the viewer changes or clears the grouping field. */
		onGroupBy?: (field: string | null) => void;
		/** Extra attributes forwarded to the trigger button (e.g. roving toolbar `item_attrs`). */
		trigger_attrs?: {
			readonly tabindex?: number | undefined;
			readonly onfocus?: (() => void) | undefined;
			readonly [key: `data-${string}`]: string | undefined;
		};
		/** Optional attachment applied to the trigger button (e.g. roving toolbar `item`). */
		trigger_attach?: Attachment<HTMLElement>;
	} = $props();
	const fuselage = $derived(words_of(ctx));
	let open = $state(false);
	const count = $derived(view.rows.filter(complete).length + view.order.length + (groupBy ? 1 : 0));
</script>

<ToolbarFilter
	bind:open
	{count}
	label={msg(fuselage, 'view.filterSort')}
	panel_class="w-[min(46rem,calc(100vw-2rem))]"
	{trigger_attrs}
	{trigger_attach}
>
	<FilterPanel
		{ctx}
		{view}
		{catalog}
		{model}
		{author}
		{sortable}
		{groupable}
		{groupBy}
		{onGroupBy}
		active={open}
	/>
</ToolbarFilter>
