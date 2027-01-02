<!--
@component
A view's selection line: the page's tick box, then the selected count, clear, the bulk actions and "select every matching
row"; with nothing selected, the range.
-->
<script lang="ts" module>
	/** The tick box of a selection, of a card and of the page alike. */
	export const SELECT_BOX =
		'accent-brand border-border-control bg-card m-0 size-4.5 shrink-0 cursor-pointer rounded-[3.5px]';
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { AgentSelection, UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import { Button } from '../primitives/button/index.js';
	import { scrollAffordance } from '../layout/scroll-affordance.svelte.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { msg } from '../text/messages.js';

	let {
		ctx,
		count,
		all,
		matching = null,
		busy = false,
		range,
		on_page,
		on_matching,
		on_clear,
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
		/** The page's checkbox: select or clear every row of the page. Left out where a header holds that box. */
		on_page?: (selected: boolean) => void;
		/** Select every matching row. */
		on_matching: () => void;
		/** Clear the selection. */
		on_clear: () => void;
		/** Selected record context to hand off to the workspace assistant when `ctx.ui.ask_agent` is available. */
		ask?: AgentSelection;
		/** Contextual bulk actions rendered beside the selected count in the footer. */
		actions?: Snippet;
	} = $props();
	const text = $derived(words_of(ctx));
</script>

<!-- one row of one height whatever is selected, so choosing a record never moves the records: actions that do not fit
     scroll beside the count -->
<div
	class={[
		'flex min-h-8 min-w-0 flex-1 basis-0 items-center gap-x-1.5 pointer-coarse:min-h-10',
		!on_page && 'pl-1'
	]}
	data-selection
>
	{#if on_page}
		<label
			class="flex h-8 w-10 shrink-0 cursor-pointer items-center justify-center pointer-coarse:min-h-10 pointer-coarse:min-w-11"
		>
			<input
				type="checkbox"
				class={SELECT_BOX}
				aria-label={msg(text, 'table.selectPage')}
				checked={count > 0 && all}
				indeterminate={count > 0 && !all}
				onchange={(e) => on_page(e.currentTarget.checked)}
				data-select-page
			/>
		</label>
	{/if}
	{#if count > 0}
		<span
			class="text-foreground shrink-0 font-medium whitespace-nowrap tabular-nums"
			data-selected-count>{msg(text, 'table.selected', { n: count })}</span
		>
		<Button
			size="icon"
			variant="ghost"
			class="size-7 shrink-0 pointer-coarse:size-9"
			hint={msg(text, 'table.clearSelection')}
			aria-label={msg(text, 'table.clearSelection')}
			onclick={on_clear}
			data-select-clear><Glyph name="x" class="size-3.5" /></Button
		>
		<div
			class="@container/acts flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]"
			{@attach scrollAffordance()}
			data-selection-actions
		>
			{#if actions}{@render actions()}{/if}
			{#if ask !== undefined && ctx.ui.ask_agent !== undefined}
				{@const askAgent = ctx.ui.ask_agent}
				<Button
					variant="outline"
					class="h-7 shrink-0 gap-1 px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
					aria-label={msg(text, 'view.askNorbius')}
					onclick={() => askAgent(ask)}
					data-ask-norbius
				>
					<Glyph name="sparkles" class="size-3.5 shrink-0" />
					<span class="hidden @[27rem]/acts:inline">{msg(text, 'view.askNorbius')}</span>
				</Button>
			{/if}
			{#if all && matching !== null && matching > count}
				<Button
					variant="outline"
					class="h-7 shrink-0 px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
					disabled={busy}
					onclick={on_matching}
					data-select-matching>{msg(text, 'table.selectMatching', { n: matching })}</Button
				>
			{/if}
		</div>
	{:else}
		<span class="truncate tabular-nums" data-range>{range}</span>
	{/if}
</div>
