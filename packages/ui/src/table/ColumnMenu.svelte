<!--
@component
A column heading's menu: pin or unpin, hide, move left or right, reset its width, and show a hidden column again.
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { words_of } from '../client/context.js';
	import { create_menu, portal, type MenuItem } from '../behaviors/index.js';
	import Glyph, { type GlyphName } from '../primitives/icon/Glyph.svelte';
	import { msg } from '../text/messages.js';

	let {
		ctx,
		field,
		label,
		pinned,
		first,
		last,
		only,
		resized,
		trailing_offset = false,
		side = 'end',
		hidden,
		on_pin,
		on_hide,
		on_move,
		on_reset_width,
		on_show
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The column's field. */
		field: string;
		/** The column's heading. */
		label: string;
		/** The column is pinned to the left. */
		pinned: boolean;
		/** The first column: it cannot move left. */
		first: boolean;
		/** The last column: it cannot move right. */
		last: boolean;
		/** The only column shown: it cannot be hidden. */
		only: boolean;
		/** The viewer set its width. */
		resized: boolean;
		/** Leaves room on the right for the header's floating select-all checkbox. */
		trailing_offset?: boolean;
		/** Which edge of the header cell the trigger docks against (`'start'` for right-aligned columns, `'end'` otherwise). */
		side?: 'start' | 'end';
		/** The hidden columns, to show again. */
		hidden: readonly { readonly field: string; readonly label: string }[];
		/** Pin or unpin the column. */
		on_pin: () => void;
		/** Hide the column. */
		on_hide: () => void;
		/** Move the column one place left (`-1`) or right (`1`). */
		on_move: (by: -1 | 1) => void;
		/** Drop the viewer's width for the column. */
		on_reset_width: () => void;
		/** Show the hidden column `field` again. */
		on_show: (field: string) => void;
	} = $props();
	const text = $derived(words_of(ctx));

	type ColumnMenuItem = MenuItem & { readonly glyph: GlyphName };

	const primaryItems = $derived<readonly ColumnMenuItem[]>([
		{
			id: 'pin',
			label: msg(text, pinned ? 'table.unpin' : 'table.pin'),
			glyph: 'pin',
			on_select: () => on_pin()
		},
		{
			id: 'hide',
			label: msg(text, 'table.hideColumn'),
			glyph: 'eyeOff',
			disabled: only,
			on_select: () => on_hide()
		},
		{
			id: 'left',
			label: msg(text, 'table.moveLeft'),
			glyph: 'left',
			disabled: first,
			on_select: () => on_move(-1)
		},
		{
			id: 'right',
			label: msg(text, 'table.moveRight'),
			glyph: 'right',
			disabled: last,
			on_select: () => on_move(1)
		},
		...(resized
			? [
					{
						id: 'reset',
						label: msg(text, 'table.resetWidth'),
						glyph: 'sync' as const,
						on_select: () => on_reset_width()
					}
				]
			: [])
	]);
	const hiddenItems = $derived<readonly ColumnMenuItem[]>(
		hidden.map((h) => ({
			id: `show:${h.field}`,
			label: h.label,
			glyph: 'eye',
			on_select: () => on_show(h.field)
		}))
	);
	const menu = create_menu({
		items: () => [...primaryItems, ...hiddenItems],
		align: 'start',
		close_on_select: false
	});
</script>

{#snippet item(entry: ColumnMenuItem)}
	<button
		type="button"
		{...menu.item_attrs(entry.id)}
		{@attach menu.item(entry.id)}
		class="hover:bg-accent data-[highlighted]:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left disabled:opacity-40"
		disabled={entry.disabled}
	>
		<Glyph name={entry.glyph} class="text-muted-foreground size-3.5 shrink-0" /><span
			class="truncate">{entry.label}</span
		>
	</button>
{/snippet}

<button
	{...menu.trigger_attrs()}
	{@attach menu.trigger}
	class={[
		'hit-expand [--hit-target:0px] text-muted-foreground hover:text-foreground active:text-foreground absolute top-1/2 z-[2] grid h-6 -translate-y-1/2 place-items-center rounded-sm from-surface-table-header via-surface-table-header/95 to-transparent opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
		side === 'start'
			? 'hit-expand-start left-1.5 bg-gradient-to-r pr-3 pl-1'
			: ['hit-expand-end bg-gradient-to-l pr-1 pl-3', trailing_offset ? 'right-7' : 'right-1.5']
	]}
	aria-label={msg(text, 'table.columnMenu', { column: label })}
	data-column-menu={field}><Glyph name="more" class="size-3.5" /></button
>
{#if menu.open}
	<div {@attach portal()} class="contents">
		<div
			{...menu.menu_attrs()}
			{@attach menu.content}
			aria-label={msg(text, 'table.columnMenu', { column: label })}
			data-positioned={menu.floating.positioned ? 'true' : undefined}
			class="bg-popover text-popover-foreground shadow-deep rounded-control z-50 flex max-h-[calc(100dvh-1rem)] w-52 origin-[var(--floating-origin-x,50%)_var(--floating-origin-y,50%)] flex-col gap-0.5 overflow-y-auto overscroll-contain border p-1.5 text-xs font-normal outline-hidden animation-duration-180 ease-spring motion-reduce:animate-none data-[side=bottom]:slide-in-from-top-[2px] data-[side=left]:slide-in-from-right-[2px] data-[side=right]:slide-in-from-left-[2px] data-[side=top]:slide-in-from-bottom-[2px] data-[positioned=true]:data-[state=open]:animate-in data-[positioned=true]:data-[state=open]:fade-in-0 data-[positioned=true]:data-[state=open]:zoom-in-95"
		>
			{#each primaryItems as entry (entry.id)}{@render item(entry)}{/each}
			{#if hiddenItems.length > 0}
				<p class="text-muted-foreground mt-1 border-t px-2 pt-2 pb-1 font-medium">
					{msg(text, 'table.hiddenColumns')}
				</p>
				{#each hiddenItems as entry (entry.id)}{@render item(entry)}{/each}
			{/if}
		</div>
	</div>
{/if}
