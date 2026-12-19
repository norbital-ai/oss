<!--
@component
A row as a phone card: its title, then up to three fields (all of them when it opens nothing). The whole card opens the
record; it is not a `<button>`, so a row's own controls inside keep their tap.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { badges_inline } from '../primitives/badge/badge.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';

	let {
		opens,
		selected = false,
		title,
		fields,
		value,
		on_press,
		on_open
	}: {
		/** Whether the card opens a record. */
		opens: boolean;
		/** Whether this card is currently selected. */
		selected?: boolean;
		/** The card's title line. */
		title?: Snippet;
		/** The fields after the title, in order, each with its label. */
		fields: readonly { readonly field: string; readonly label: string; readonly card_label?: string | undefined }[];
		/** A field's value. */
		value: Snippet<[string]>;
		/** A press anywhere on the card (a link or control inside handles its own). */
		on_press: (event: MouseEvent) => void;
		/** Enter or Space on the focused card. */
		on_open: () => void;
	} = $props();
	// its fields read as one line, so a tag among them is text in its colour
	badges_inline();
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_static_element_interactions -->
<div
	role={opens ? 'button' : undefined}
	tabindex={opens ? 0 : undefined}
	class={["flex min-w-0 flex-1 flex-col justify-center gap-1 text-left", opens && "cursor-pointer"]}
	data-row-card
	onclick={on_press}
	onkeydown={(e) => {
		if (opens && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
			e.preventDefault();
			on_open();
		}
	}}
>
	{#if title}<span class="line-clamp-2 text-sm leading-snug font-medium wrap-anywhere">{@render title()}</span>{/if}
	{#if fields.length > 0 || selected}
		<div class="flex min-w-0 items-center justify-between gap-2 text-xs leading-4.5">
			<div
				class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-1.5 [&_[data-enum-list]]:flex-nowrap [&_[data-enum-value]]:h-auto [&_[data-enum-value]]:border-0 [&_[data-enum-value]]:bg-transparent [&_[data-enum-value]]:p-0 [&_[data-enum-value]]:font-normal"
			>
				{#each opens ? fields.slice(0, 3) : fields as c, idx (c.field)}
					{#if idx > 0}<span class="text-content-tertiary select-none" aria-hidden="true">·</span>{/if}
					<span class="inline-flex max-w-full min-w-0 items-baseline gap-1 whitespace-nowrap"
						><span class="sr-only">{c.label}</span>
						{#if c.card_label}<span class="shrink-0 font-medium" aria-hidden="true">{c.card_label}</span>{/if}
						<span class="min-w-0 truncate"
							>{@render value(c.field)}</span
						></span
					>
				{/each}
			</div>
			{#if selected}<Glyph name="check" class="text-brand size-3.5 shrink-0" />{/if}
		</div>
	{/if}
</div>
