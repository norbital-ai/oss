<!--
@component
A row's actions: one shows as its button; two or more fold into one menu, so a row's actions cell stays narrow.
@example
<RowMenu {ctx} actions={[{ label: 'Archive', run: () => archive(row) }]} />
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import { create_menu, portal } from '../behaviors/index.js';
	import { Button } from '../primitives/button/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { msg } from '../text/messages.js';

	let {
		ctx,
		actions
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** Each action's label and handler; a press never also opens the row. */
		actions: readonly { readonly label: string; readonly run: () => void }[];
	} = $props();
	const text = $derived(words_of(ctx));
	const menu = create_menu({
		items: () => actions.map((a, i) => ({ id: String(i), label: a.label, on_select: a.run })),
		align: 'end'
	});
</script>

{#if actions.length > 1}
	<button
		{...menu.trigger_attrs()}
		{@attach menu.trigger}
		class="text-muted-foreground hover:bg-accent hover:text-foreground grid size-8 place-items-center rounded-sm"
		aria-label={msg(text, 'table.rowActions')}
		data-row-menu><Glyph name="more" class="size-4" /></button
	>
	{#if menu.open}
		<div {@attach portal()} class="contents">
			<div
				{...menu.menu_attrs()}
				{@attach menu.content}
				aria-label={msg(text, 'table.rowActions')}
				data-positioned={menu.floating.positioned ? 'true' : undefined}
				class="bg-popover text-popover-foreground shadow-deep rounded-control z-50 flex max-h-[calc(100dvh-1rem)] w-auto max-w-64 min-w-40 origin-[var(--floating-origin-x,50%)_var(--floating-origin-y,50%)] flex-col gap-0.5 overflow-y-auto overscroll-contain border p-1.5 outline-hidden animation-duration-180 ease-spring motion-reduce:animate-none data-[side=bottom]:slide-in-from-top-[2px] data-[side=left]:slide-in-from-right-[2px] data-[side=right]:slide-in-from-left-[2px] data-[side=top]:slide-in-from-bottom-[2px] data-[positioned=true]:data-[state=open]:animate-in data-[positioned=true]:data-[state=open]:fade-in-0 data-[positioned=true]:data-[state=open]:zoom-in-95 [&>button]:justify-start"
			>
				{#each actions as a, i (i)}
					<Button
						variant="ghost"
						class="data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
						{...menu.item_attrs(String(i))}
						{@attach menu.item(String(i))}
						><span class="truncate">{a.label}</span></Button
					>
				{/each}
			</div>
		</div>
	{/if}
{:else}
	{#each actions as a, i (i)}
		<Button
			variant="ghost"
			class="max-w-48 max-md:max-w-28 max-md:relative max-md:px-2.5 max-md:text-xs max-md:before:absolute max-md:before:inset-x-0 max-md:before:inset-y-1.5 max-md:before:rounded-control max-md:before:border max-md:before:border-border-control"
			onclick={(e: MouseEvent) => {
				e.stopPropagation();
				a.run();
			}}><span class="truncate">{a.label}</span></Button
		>
	{/each}
{/if}
