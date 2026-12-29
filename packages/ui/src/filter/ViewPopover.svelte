<!--
@component
The view's filter-and-sort popover. Its trigger and count are the page's; the panel (its conditions, field picker
and value editors) loads with the first hover, focus or open of the trigger, never with the page's startup. Until it
arrives the popover shows its frame; a failed load is an error inside it, retried on reopening.
-->
<script lang="ts" module>
	import type FilterPanel from './FilterPanel.svelte';

	type Panel = typeof FilterPanel;
	let loaded: Panel | undefined;
	let loading: Promise<Panel> | undefined;
	/** Starts loading the panel once; a failed load retries next call. */
	function load_panel(): Promise<Panel> {
		loading ??= import('./FilterPanel.svelte').then(
			(module) => (loaded = module.default),
			(cause: unknown) => {
				loading = undefined;
				throw cause;
			}
		);
		return loading;
	}
	/** The panel itself once loaded (it renders at once), else its load. */
	const panel = (): Panel | Promise<Panel> => loaded ?? load_panel();
	const preload = () => {
		if (loaded === undefined)
			load_panel().catch((cause: unknown) =>
				console.warn('[ui/filter] The filter panel could not load ahead of opening:', cause)
			);
	};
</script>

<script lang="ts">
	import type { Attachment } from 'svelte/attachments';
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import type { ModelExposure } from '../kinds/context.js';
	import ToolbarFilter, { focus_first_input } from '../model/toolbar/ToolbarFilter.svelte';
	import { msg } from '../text/messages.js';
	import { complete } from './node.js';
	import type { ViewState } from './view-state.svelte.js';
	import type { FilterCapabilities } from './operators.js';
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
		capabilities,
		trigger_attrs,
		trigger_attach
	}: {
		/** UI context supplying translations, locale, timezone, and optional Fuselage read client. */
		ctx: UiContext;
		/** Reactive filter and sort state created by `viewState()`. */
		view: ViewState;
		/** Exposed model catalog used to resolve field kinds and relations. */
		catalog: { readonly [model: string]: ModelExposure };
		/** Name of the root model (or `$local` virtual model) being filtered. */
		model: string;
		/** Optional fixed author-declared filter displayed as read-only scope. */
		author?: Json;
		/** Field names eligible for sorting inside the popover. */
		sortable: readonly string[];
		/** Columns eligible for section grouping inside the popover. */
		groupable?: readonly { readonly field: string; readonly label: string }[];
		/** Active grouping field, or `null` when ungrouped. */
		groupBy?: string | null;
		/** Called when the viewer changes or clears the grouping field. */
		onGroupBy?: (field: string | null) => void;
		/** Optional backend capability restrictions (e.g. flat literal-only filters for logs/audit). */
		capabilities?: FilterCapabilities;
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
	/** The trigger starts loading the panel when a pointer reaches it or it takes focus, ahead of the click. */
	const trigger: Attachment<HTMLElement> = (button) => {
		button.addEventListener('pointerenter', preload);
		button.addEventListener('focus', preload);
		const detach = trigger_attach?.(button);
		return () => {
			button.removeEventListener('pointerenter', preload);
			button.removeEventListener('focus', preload);
			if (typeof detach === 'function') detach();
		};
	};
	/** A panel that arrives after its popover opened takes the focus the opening gave none. */
	const arrival: Attachment<HTMLElement> = (frame) => {
		const popover = frame.parentElement;
		return () =>
			queueMicrotask(() => {
				if (open) focus_first_input(popover);
			});
	};
</script>

<ToolbarFilter
	bind:open
	{count}
	label={msg(fuselage, 'view.filterSort')}
	panel_class="w-[min(46rem,calc(100vw-2rem))]"
	{trigger_attrs}
	trigger_attach={trigger}
>
	{#await panel()}
		<div
			class="h-8 w-full pointer-coarse:min-h-9"
			aria-busy="true"
			data-panel-loading
			{@attach arrival}
		></div>
	{:then Panel}
		<Panel
			{ctx}
			{view}
			{catalog}
			{model}
			{author}
			{sortable}
			{groupable}
			{groupBy}
			{onGroupBy}
			{capabilities}
			active={open}
		/>
	{:catch error}
		<p role="alert" class="text-xs text-destructive">
			{error instanceof Error ? error.message : String(error)}
		</p>
	{/await}
</ToolbarFilter>
