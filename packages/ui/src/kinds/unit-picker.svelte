<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	// One year, month or week: a trigger that reads like a field and a popover of one page of units (12 years, a year's
	// months, a month's week rows), paged from its header — the day calendar's shape at a coarser precision. The value is
	// the unit's first day (`YYYY-MM-DD`, weeks from Monday).
	import Icon from '../primitives/icon/iconify.svelte';
	import { today } from '@internationalized/date';
	import { create_grid_focus } from '../behaviors/index.js';
	import * as Popover from '../primitives/popover/index.js';
	import { cn, ui_text } from '../primitives/utils.js';
	import { CONTROL } from './classes.js';
	import { zoneOf } from './context.js';
	import { fieldPopoverAlignment, pickerFrame } from './popover-alignment.svelte.js';
	import { pageAnchor, pageStep, unitEnd, unitPage, unitStart, type Unit } from './precision.js';

	type UnitPickerMode =
		| { readonly kind: 'popover' }
		| {
				readonly kind: 'inline_range';
				readonly end: string | null;
				readonly picking_end: boolean;
		  };

	let {
		ctx,
		unit,
		value,
		on_change,
		id,
		disabled = false,
		invalid = false,
		min,
		max,
		required = false,
		mode = { kind: 'popover' }
	}: {
		ctx: UiContext;
		unit: Unit;
		value: string | null;
		on_change(next: string | null): void;
		id?: string;
		disabled?: boolean;
		invalid?: boolean;
		/** Bounds as dates: a unit wholly outside them is disabled. */ min?: string;
		max?: string;
		/** When true, hides the Clear button in the picker popover. */
		required?: boolean;
		/** Standalone popover trigger, or inline range grid inside an existing popover. */
		mode?: UnitPickerMode;
	} = $props();
	const locale = $derived(ctx.ui.kinds.locale);
	const t = ui_text();
	// the panel hangs from the frame people see (the input group, else the trigger): never narrower than it, and
	// flush with whichever of its edges leaves the panel on screen
	let trigger = $state<HTMLElement | null>(null);
	let panel = $state<HTMLElement | null>(null);
	const frame = $derived(pickerFrame(trigger));
	const alignment = fieldPopoverAlignment(
		() => frame,
		() => panel,
		() => 8
	);
	const now = $derived(today(zoneOf(ctx)).toString());
	let open = $state(false);
	let hovered = $state<string | null>(null);
	const inline = $derived(mode.kind === 'inline_range');
	const rangeEnd = $derived(mode.kind === 'inline_range' ? mode.end : null);
	const pickingEnd = $derived(mode.kind === 'inline_range' && mode.picking_end);
	const shownEnd = $derived(pickingEnd ? hovered : rangeEnd);
	const range = $derived(
		value === null
			? null
			: {
					from: !shownEnd || value < shownEnd ? value : shownEnd,
					to: !shownEnd || value > shownEnd ? value : shownEnd
				}
	);
	const included = (d: string) => inline && range !== null && d >= range.from && d <= range.to;
	// the page shown follows the value's owning page (for weeks, its Thursday's month) and is moved by the arrows until the value moves again
	let anchor = $derived(pageAnchor(value ?? now, unit));
	const cells = $derived(unitPage(anchor, unit));
	const utc = (d: string) => new Date(`${d}T00:00:00Z`);
	const fmt = (o: Intl.DateTimeFormatOptions) =>
		new Intl.DateTimeFormat(locale, { ...o, timeZone: 'UTC' });
	function name(d: string, long: boolean): string {
		if (unit === 'year') return d.slice(0, 4);
		if (unit === 'month')
			return fmt(long ? { month: 'long', year: 'numeric' } : { month: 'short' }).format(utc(d));
		return fmt(
			long
				? { day: 'numeric', month: 'short', year: 'numeric' }
				: { day: 'numeric', month: 'short' }
		).formatRange(utc(d), utc(unitEnd(d, 'week')));
	}
	const heading = $derived.by(() => {
		if (unit !== 'year')
			return unit === 'month'
				? anchor.slice(0, 4)
				: fmt({ month: 'long', year: 'numeric' }).format(utc(anchor));
		const first = cells[0],
			last = cells.at(-1);
		if (first === undefined || last === undefined)
			throw new Error('The year picker page has no cells.');
		return `${first.slice(0, 4)} – ${last.slice(0, 4)}`;
	});
	const off = (d: string) =>
		(min !== undefined && unitEnd(d, unit) < min) || (max !== undefined && d > max);
	const current = $derived(unitStart(now, unit));
	const colCount = $derived(unit === 'week' ? 1 : 4);
	const rowCount = $derived(Math.max(1, Math.ceil(cells.length / colCount)));
	const gridFocus = create_grid_focus({
		rows: () => rowCount,
		cols: () => colCount,
		disabled: (pos) => {
			const idx = pos.row * colCount + pos.col;
			const d = cells[idx];
			return d === undefined || disabled || off(d);
		}
	});
</script>

{#snippet grid()}
	<div class="flex items-center justify-between gap-2">
		<button
			type="button"
			class="grid size-8 place-items-center rounded-sm border border-input text-muted-foreground hover:bg-accent hover:text-foreground"
			aria-label={t('previous')}
			onclick={() => (anchor = pageStep(anchor, unit, -1))}
			><Icon icon="lucide:chevron-left" class="size-4" /></button
		>
		<span class="text-sm font-medium tabular-nums">{heading}</span>
		<button
			type="button"
			class="grid size-8 place-items-center rounded-sm border border-input text-muted-foreground hover:bg-accent hover:text-foreground"
			aria-label={t('next')}
			onclick={() => (anchor = pageStep(anchor, unit, 1))}
			><Icon icon="lucide:chevron-right" class="size-4" /></button
		>
	</div>
	<div
		class={cn(
			'mt-2 grid gap-y-1',
			!inline && 'gap-x-1',
			unit === 'week' ? 'grid-cols-1' : 'grid-cols-4'
		)}
		{...gridFocus.grid_attrs()}
		onpointerleave={() => (hovered = null)}
	>
		{#each cells as d, i (d)}
			{@const pos = { row: Math.floor(i / colCount), col: i % colCount }}
			{@const cellAttrs = gridFocus.cell_attrs(pos)}
			<button
				type="button"
				role="gridcell"
				aria-rowindex={cellAttrs['aria-rowindex']}
				aria-colindex={cellAttrs['aria-colindex']}
				tabindex={cellAttrs.tabindex}
				aria-selected={pickingEnd ? d === value : included(d) || d === value}
				data-unit={d}
				disabled={disabled || off(d)}
				{@attach gridFocus.cell(pos)}
				class={cn(
					'h-8 min-w-0 rounded-md px-2 text-xs hover:bg-accent disabled:pointer-events-none disabled:opacity-40 pointer-coarse:h-10',
					unit === 'week' && 'text-left tabular-nums',
					included(d) && 'rounded-none bg-accent',
					included(d) && d === range?.from && 'rounded-l-md',
					included(d) && d === range?.to && 'rounded-r-md',
					(d === value || (!pickingEnd && d === rangeEnd)) &&
						'bg-primary text-primary-foreground hover:bg-primary',
					d === current && d !== value && d !== rangeEnd && 'font-semibold text-primary'
				)}
				onpointerenter={() => (hovered = d)}
				onfocus={() => {
					cellAttrs.onfocus();
					hovered = d;
				}}
				onclick={() => {
					hovered = null;
					on_change(d);
					if (!inline) open = false;
				}}>{name(d, false)}</button
			>
		{/each}
	</div>
{/snippet}

{#if inline}
	{@render grid()}
{:else}
	<Popover.Root bind:open>
		<Popover.Trigger
			bind:ref={trigger}
			{id}
			{disabled}
			aria-invalid={invalid ? 'true' : undefined}
			data-unit-picker={unit}
			data-value={value ?? ''}
			class={cn(
				CONTROL,
				'flex items-center gap-2 text-left font-normal',
				value === null && 'text-muted-foreground'
			)}
		>
			<Icon icon="lucide:calendar" class="size-4 shrink-0 text-muted-foreground" />
			<span class="truncate">{value === null ? t('select') : name(value, true)}</span>
		</Popover.Trigger>
		<Popover.Content
			bind:ref={panel}
			custom_anchor={frame}
			align={alignment.current}
			min_width="anchor"
			class="max-w-[calc(100vw-1rem)] p-3"
		>
			{@render grid()}
			{#if !required && !disabled && value !== null}
				<div class="mt-2 flex justify-end border-t border-border pt-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-unit-clear
						onclick={() => {
							on_change(null);
							open = false;
						}}>{t('clear')}</button
					>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
{/if}
