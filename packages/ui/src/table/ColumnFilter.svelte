<!--
@component
Inline column-header filter trigger (`▼`) for `Table`. Keeps the startup import graph lean by lazy-loading
`ColumnFilterPanel` on first hover, focus, or click, matching `ViewPopover`.
-->
<script lang="ts" module>
	import type ColumnFilterPanel from '../filter/ColumnFilterPanel.svelte';

	type Panel = typeof ColumnFilterPanel;
	let loaded: Panel | undefined;
	let loading: Promise<Panel> | undefined;
	function load_panel(): Promise<Panel> {
		loading ??= import('../filter/ColumnFilterPanel.svelte').then(
			(module) => (loaded = module.default),
			(cause: unknown) => {
				loading = undefined;
				throw cause;
			}
		);
		return loading;
	}
	const panel = (): Panel | Promise<Panel> => loaded ?? load_panel();
	const preload = () => {
		if (loaded === undefined)
			load_panel().catch((cause: unknown) =>
				console.warn('[ui/table] The column filter panel could not load ahead of opening:', cause)
			);
	};
</script>

<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import type { ModelExposure } from '../kinds/context.js';
	import * as Popover from '../primitives/popover/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { words_of } from '../client/context.js';
	import { msg } from '../text/messages.js';
	import { complete, type Node } from '../filter/node.js';
	import type { ViewState } from '../filter/view-state.svelte.js';

	let {
		ctx,
		view,
		catalog,
		model,
		field,
		label,
		align = 'start',
		sortable = false,
		sort_dir = null,
		on_sort
	}: {
		ctx: UiContext;
		view: ViewState;
		catalog: { readonly [c: string]: ModelExposure };
		model: string;
		field: string;
		label: string;
		align?: 'start' | 'end';
		sortable?: boolean;
		sort_dir?: 'asc' | 'desc' | null;
		on_sort?: (dir: 'asc' | 'desc' | null) => void;
	} = $props();

	const text = $derived(words_of(ctx));
	let open = $state(false);
	const targetsColumn = (node: Node): boolean =>
		node.t === 'cond'
			? node.path === field ||
				node.path.startsWith(`${field}.`) ||
				node.path.startsWith(`${field}:`)
			: node.t === 'many'
				? node.rel === field || node.rel.startsWith(`${field}.`)
				: false;
	const active = $derived(view.rows.some((row) => complete(row) && targetsColumn(row)));
</script>

<Popover.Root bind:open>
	<Popover.Trigger>
		{#snippet child({ props })}
			<button
				{...props}
				type="button"
				class={[
					'hit-expand inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
					active
						? 'bg-brand/15 text-brand hover:bg-brand/20'
						: 'text-muted-foreground/65 hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground'
				]}
				aria-label={msg(text, 'table.filterColumn', { column: label })}
				title={msg(text, 'table.filterColumn', { column: label })}
				data-column-filter={field}
				data-active={active ? 'true' : undefined}
				onpointerenter={preload}
				onfocus={preload}
				onclick={(e) => {
					e.stopPropagation();
					if (typeof props.onclick === 'function') props.onclick(e);
				}}
			>
				<Glyph name="chevronDown" class="size-3" />
			</button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content
		{align}
		class="w-[min(28rem,calc(100vw-2rem))] p-2.5"
		aria-label={msg(text, 'table.filterColumn', { column: label })}
		data-column-filter-popover={field}
		onclick={(e) => e.stopPropagation()}
	>
		{#await panel()}
			<div class="h-8 w-full" aria-busy="true" data-panel-loading></div>
		{:then Panel}
			<Panel
				{ctx}
				{view}
				{catalog}
				{model}
				{field}
				{label}
				{sortable}
				{sort_dir}
				active={open}
				{on_sort}
			/>
		{:catch error}
			<p role="alert" class="text-xs text-destructive">
				{error instanceof Error ? error.message : String(error)}
			</p>
		{/await}
	</Popover.Content>
</Popover.Root>
