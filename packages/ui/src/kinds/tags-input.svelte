<script lang="ts">
	// `text many`: each entry a chip; Enter or a comma adds, Backspace on an empty box removes the last,
	// ArrowLeft/Right navigates chips, double-click/Enter (or tap on coarse pointers) edits a chip in place.
	import Icon from '../primitives/icon/iconify.svelte';
	import { create_token_input } from '../behaviors/index.js';
	import { cn, coarsePointer, ui_text } from '../primitives/utils.js';
	import { CONTROL } from './classes.js';

	let {
		value,
		on_change,
		id,
		disabled = false,
		invalid = false
	}: {
		value: readonly string[];
		on_change(next: readonly string[]): void;
		id?: string;
		disabled?: boolean;
		invalid?: boolean;
	} = $props();
	const t = ui_text();
	const tokens = create_token_input({
		value: () => value,
		on_change: (next) => on_change(next),
		disabled: () => disabled
	});
</script>

<div
	data-tags-input
	class={cn(
		CONTROL,
		'flex h-auto min-h-8 pointer-coarse:min-h-9 flex-wrap items-center gap-1 py-1'
	)}
	aria-invalid={invalid ? 'true' : undefined}
>
	{#each tokens.values as item, i (item)}
		{#if tokens.editing_index === i}
			<input
				class="w-24 rounded-sm bg-muted px-1.5 py-0.5 text-xs outline-none ring-1 ring-ring [--hit-target:0px]"
				enterkeyhint="done"
				{@attach (el) => el.focus()}
				value={tokens.editing_text}
				oninput={(e) => (tokens.editing_text = e.currentTarget.value)}
				onkeydown={(e) => {
					if (e.key === 'Enter') {
						e.preventDefault();
						tokens.commit_edit();
					} else if (e.key === 'Escape') {
						e.preventDefault();
						tokens.cancel_edit();
					}
				}}
				onblur={() => tokens.commit_edit()}
			/>
		{:else}
			<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
			<span
				class="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
				{@attach tokens.chip(i)}
				{...tokens.chip_attrs(i)}
				onclick={(e) => {
					if (!coarsePointer.current || disabled) return;
					if (e.target instanceof Element && e.target.closest('button') !== null) return;
					tokens.start_edit(i);
				}}
			>
				{item}
				{#if !disabled}
					<button
						type="button"
						tabindex="-1"
						class="hit-expand [--hit-target:0px] inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
						aria-label={`${t('remove')} ${item}`}
						onclick={() => tokens.remove_at(i)}><Icon icon="lucide:x" class="size-3" /></button
					>
				{/if}
			</span>
		{/if}
	{/each}
	<input
		{id}
		class="min-w-24 flex-1 bg-transparent text-sm outline-none [--hit-target:0px]"
		{@attach tokens.input}
		{...tokens.input_attrs()}
	/>
	{#if !disabled && coarsePointer.current && tokens.input_text.trim() !== ''}
		<button
			type="button"
			class="hit-expand [--hit-target:0px] inline-flex size-6 shrink-0 items-center justify-center rounded-sm bg-accent text-accent-foreground"
			aria-label={t('add')}
			data-tags-add
			onpointerdown={(e) => e.preventDefault()}
			onclick={() => tokens.commit_input()}
		>
			<Icon icon="lucide:plus" class="size-3.5" />
		</button>
	{/if}
</div>
