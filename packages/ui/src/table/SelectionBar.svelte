<!--
@component
A view's selection line: the page's checkbox (a card list has no header), then the selected count, "select every
matching row" and clear; with nothing selected, the range.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { AgentSelection, UiContext } from '../client/contract.js';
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
		ask,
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
		/** Selected record context to hand off to the workspace assistant when `ctx.ui.ask_agent` is available. */
		ask?: AgentSelection;
		/** Contextual bulk actions rendered beside the selected count in the footer. */
		actions?: Snippet;
	} = $props();
	const text = $derived(words_of(ctx));
</script>

<!-- a size container has no width of its own: in a footer's row it takes the room beside the pager, at least 12rem -->
<div class="@container flex min-w-0 flex-1 basis-48 flex-wrap items-center gap-x-2.5 gap-y-1 px-1" data-selection>
	{#if count > 0}
		<span class="text-foreground font-medium tabular-nums" data-selected-count
			>{msg(text, 'table.selected', { n: count })}</span
		>
		{#if actions}{@render actions()}{/if}
		{#if ask !== undefined && ctx.ui.ask_agent !== undefined}
			{@const askAgent = ctx.ui.ask_agent}
			<Button
				variant="ghost"
				class="text-muted-foreground hover:text-foreground h-6 gap-1 px-2 text-xs"
				onclick={() => askAgent(ask)}
				data-ask-norbius
			>
				<Glyph name="sparkles" class="size-3.5 shrink-0" />
				{msg(text, 'view.askNorbius')}
			</Button>
		{/if}
		{#if !all}
			<Button
				variant="link"
				class="h-auto px-0 text-xs"
				onclick={() => on_page(true)}
				aria-label={msg(text, 'table.selectPage')}
				data-select-page
			>
				{msg(text, 'table.selectAll')}
			</Button>
		{/if}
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
		<Button
			variant="link"
			class="h-auto px-0 text-xs"
			onclick={() => on_page(true)}
			aria-label={msg(text, 'table.selectPage')}
			data-select-page
		>
			{msg(text, 'table.selectAll')}
		</Button>
		<Button
			variant="link"
			class="h-auto px-0 text-xs"
			onclick={() => on_toggle_mode?.(false)}
			data-select-done>{msg(text, 'view.done')}</Button
		>
	{:else}
		<span class="whitespace-nowrap tabular-nums" data-range>{range}</span>
		{#if on_toggle_mode}
			<Button
				variant="link"
				class="text-muted-foreground hover:text-foreground ml-auto h-auto gap-1 px-0 text-xs @md:hidden"
				onclick={() => on_toggle_mode(true)}
				data-select-mode
			>
				<Glyph name="circleCheck" class="size-3.5" />
				{msg(text, 'table.select')}
			</Button>
		{/if}
		<Button
			variant="link"
			class={on_toggle_mode ? 'text-muted-foreground hover:text-foreground hidden h-auto px-0 text-xs @md:inline-flex' : 'text-muted-foreground hover:text-foreground h-auto px-0 text-xs'}
			onclick={() => on_page(true)}
			aria-label={msg(text, 'table.selectPage')}
			data-select-page
		>
			{msg(text, 'table.selectAll')}
		</Button>
	{/if}
</div>
