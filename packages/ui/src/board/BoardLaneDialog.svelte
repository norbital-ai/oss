<script lang="ts" generics="C extends ModelKey">
	import type { UiContext } from '../client/contract.js';
	// One lane expanded in the board's dialog: the same cards and pages as a responsive grid, with a search and filter of
	// its own ANDed under the lane's condition (which already carries the board's scope), so it only ever narrows.
	import { onDestroy, untrack } from 'svelte';
	import { Debounced, watch } from '../behaviors/index.js';
	import type { ModelKey, RowOf } from '../model/types.js';
	import type { Json } from '../client/contract.js';
	import { fuselage_of } from '../client/context.js';
	import * as Dialog from '../primitives/dialog/index.js';
	import { and } from '../filter/scope.js';
	import { orderOf, sortable } from '../filter/order.js';
	import { canMutateHistory } from '../utilities/url.js';
	import { viewState } from '../filter/view-state.svelte.js';
	import ViewPopover from '../filter/ViewPopover.svelte';
	import ToolbarSearch from '../model/toolbar/ToolbarSearch.svelte';
	import { msg } from '../text/messages.js';
	import type { BoardProps } from './Board.svelte';
	import type { LocalDraft } from '../form/local-drafts.kernel.js';
	import BoardLane from './BoardLane.svelte';

	let {
		ctx,
		of,
		card,
		label,
		dot,
		count,
		where,
		order_by,
		search = '',
		page_size,
		view_key,
		selectable,
		selected,
		on_select,
		on_change,
		on_open,
		drafts = []
	}: Pick<BoardProps<C>, 'ctx' | 'of' | 'card'> & {
		label: string;
		/** The lane dot's tone class, or null. */
		dot: string | null;
		count: number | null;
		/** The lane's condition under the board's scope: never widened here. */
		where: Json | undefined;
		order_by: Json | undefined;
		/** The board's search, the box's starting text. */
		search?: string;
		page_size: number;
		/** The board's URL key; the lane's filter lives under `<key>.lane` while the dialog is open. */
		view_key: string;
		selectable: boolean;
		selected: ReadonlySet<RowOf<C>['id']>;
		on_select: (id: RowOf<C>['id'], on: boolean) => void;
		on_change: () => void;
		on_open: (id: string) => void;
		/** Local create drafts flushed to the top of this lane. */
		drafts?: readonly LocalDraft[];
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const catalog = $derived(kinds.catalog ?? {});
	const key = untrack(() => `${view_key}.lane`);
	const view = viewState(() => ctx, {
		key: () => key,
		model: () => of,
		catalog: () => catalog,
		initial_filter: () => undefined
	});
	// each opening starts clean: the lane's filter leaves the URL with the dialog
	onDestroy(() => {
		if (!canMutateHistory()) return;
		const url = new URL(location.href);
		url.searchParams.delete(`${key}.where`);
		url.searchParams.delete(`${key}.order`);
		history.replaceState(history.state, '', url);
	});
	let q = $state(untrack(() => search));
	let edited = $state(false);
	// The inherited search stays verbatim until this dialog's first edit.
	watch(
		() => q,
		() => {
			edited = true;
		},
		{ lazy: true }
	);
	const debouncedSearch = new Debounced(() => ({ text: q, edited }), 300);
	onDestroy(debouncedSearch.cancel);
	const searched = $derived(
		debouncedSearch.current.edited
			? debouncedSearch.current.text.trim()
			: debouncedSearch.current.text
	);
	const scope = $derived(and(where, view.where));
	const order = $derived(view.order.length > 0 ? orderOf(view.order) : order_by);
</script>

<div class="flex min-h-0 flex-1 flex-col bg-surface-lane">
	<Dialog.Header
		class="flex-row items-center justify-between gap-3 border-b px-4 py-2 pr-12 pointer-coarse:pr-14"
	>
		<Dialog.Title class="flex min-w-0 flex-1 items-center gap-1.5">
			{#if dot}<span class={['size-2 shrink-0 rounded-full', dot]} aria-hidden="true"></span>{/if}
			<span class="truncate">{label}</span>
			{#if count !== null && searched === '' && view.where === undefined}<span
					class="text-muted-foreground text-sm tabular-nums">{count}</span
				>{/if}
		</Dialog.Title>
		<div class="flex shrink-0 items-center gap-1" data-lane-toolbar>
			{#if (catalog[of]?.search?.length ?? 0) > 0}<ToolbarSearch
					bind:value={q}
					label={msg(fuselage, 'table.search')}
				/>{/if}
			<ViewPopover
				{ctx}
				{view}
				{catalog}
				model={of}
				author={where}
				sortable={sortable(catalog[of], true, catalog)}
			/>
		</div>
	</Dialog.Header>
	<div class="min-h-0 flex-1 overflow-y-auto p-4 [overflow-anchor:none]" data-lane-scroll>
		<div
			role="list"
			class="grid grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))] content-start gap-3"
			data-lane-grid
		>
			<BoardLane
				{ctx}
				{of}
				{card}
				lane={label}
				where={scope}
				order_by={order}
				search={searched || undefined}
				{page_size}
				{selectable}
				{selected}
				{on_select}
				{on_change}
				{on_open}
				{drafts}
				grid
			/>
		</div>
	</div>
</div>
