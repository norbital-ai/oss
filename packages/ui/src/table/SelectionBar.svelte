<!--
@component
A view's selection line: the page's checkbox (a card list has no header), then the selected count, "select every
matching row" and clear; with nothing selected, the range.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import { Button } from '../primitives/button/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { msg } from '../text/messages.js';

	let {
		ctx,
		count,
		all,
		matching = null,
		busy = false,
		range,
		selecting = false,
		on_page,
		on_matching,
		on_clear,
		on_toggle_mode,
		actions
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The rows selected. */
		count: number;
		/** Every row of the page is selected. */
		all: boolean;
		/** The rows the view matches, when known: past the selection, they may all be selected. */
		matching?: number | null;
		/** Selecting every matching row is under way. */
		busy?: boolean;
		/** The rows shown ("1–25 of 80"), said while none are selected. */
		range: string;
		/** Mobile selection mode is active (even before the first row is tapped). */
		selecting?: boolean;
		/** The page's checkbox: select or clear every row of the page. */
		on_page: (selected: boolean) => void;
		/** Select every matching row. */
		on_matching: () => void;
		/** Clear the selection. */
		on_clear: () => void;
		/** Enter or exit mobile selection mode. */
		on_toggle_mode?: (active: boolean) => void;
		/** Contextual bulk actions rendered beside the selected count in the footer. */
		actions?: Snippet;
	} = $props();
	const text = $derived(words_of(ctx));
</script>

<div class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-1" data-selection>
	{#if count > 0}
		<span class="text-foreground font-medium tabular-nums" data-selected-count
			>{msg(text, 'table.selected', { n: count })}</span
		>
		{#if actions}{@render actions()}{/if}
		<label
			class="hover:text-foreground inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 transition-colors md:hidden"
		>
			<input
				type="checkbox"
				class="sr-only"
				checked={all}
				aria-label={msg(text, 'table.selectPage')}
				onchange={(e) => on_page(e.currentTarget.checked)}
				data-select-page
			/>
			<span>{all ? msg(text, 'view.clearAll') : msg(text, 'table.selectAll')}</span>
		</label>
		{#if all && matching !== null && matching > count}
			<Button
				variant="link"
				class="h-auto px-0 text-xs"
				disabled={busy}
				onclick={on_matching}
				data-select-matching
			>
				{msg(text, 'table.selectMatching', { n: matching })}</Button
			>
		{/if}
		<Button variant="link" class="h-auto px-0 text-xs" onclick={on_clear} data-select-clear
			>{msg(text, 'table.clearSelection')}</Button
		>
	{:else if selecting}
		<span class="text-foreground font-medium">{msg(text, 'table.select')}</span>
		<label
			class="hover:text-foreground inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 transition-colors md:hidden"
		>
			<input
				type="checkbox"
				class="sr-only"
				checked={all}
				aria-label={msg(text, 'table.selectPage')}
				onchange={(e) => on_page(e.currentTarget.checked)}
				data-select-page
			/>
			<span>{msg(text, 'table.selectAll')}</span>
		</label>
		<Button
			variant="link"
			class="h-auto px-0 text-xs"
			onclick={() => on_toggle_mode?.(false)}
			data-select-done>{msg(text, 'view.done')}</Button
		>
	{:else}
		<span class="tabular-nums" data-range>{range}</span>
		<label
			class="hover:text-foreground inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 transition-colors md:hidden"
		>
			<input
				type="checkbox"
				class="sr-only"
				checked={all}
				aria-label={msg(text, 'table.selectPage')}
				onchange={(e) => on_page(e.currentTarget.checked)}
				data-select-page
			/>
			<Glyph name="circleCheck" class="size-3.5" />
			<span>{msg(text, 'table.select')}</span>
		</label>
	{/if}
</div>
