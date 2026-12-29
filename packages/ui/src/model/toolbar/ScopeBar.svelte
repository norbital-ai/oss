<!--
@component
Single-row auto-compacting scope bar for view toolbars (`toolbar.trailing`) and report headers.
Measures each control in place without duplicating DOM IDs; when horizontal room tightens on
narrow desktop panes or phones, overflowing controls fold cleanly right-to-left into a More (`⋯`)
popover trigger that surfaces an active-count indicator whenever non-default filters are hidden.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** One scope control rendered inline when space allows, or inside the More popover when tight. */
	export type ScopeBarItem = {
		/** Stable key for width caching across collapse/expand cycles. */
		readonly key: string;
		/** Optional short field label rendered only inside the overflow popover for folded controls. */
		readonly label?: string;
		/** Whether this control currently holds a non-default / active filter state. */
		readonly active?: boolean;
		/** The control's markup (e.g., an `InputGroup`, `PeriodPicker`, or filter toggle `Button`). */
		readonly snippet: Snippet;
	};

	/** Props for `ScopeBar`. */
	export type ScopeBarProps = {
		/** Accessible group label (e.g. "Filters" / "Scope"). */
		readonly label: string;
		/** Ordered controls; rightmost items fold into the overflow popover first as space narrows. */
		readonly items: readonly ScopeBarItem[];
		/** Alignment inside the single row (`end` for right-aligned toolbar trailing slots, `start` otherwise). */
		readonly align?: 'start' | 'end';
		/** Optional accessible label override for the overflow trigger button. */
		readonly overflow_label?: string;
		/** Optional extra classes on the strip container. */
		readonly class?: string;
	};
</script>

<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button } from '../../primitives/button/index.js';
	import * as Popover from '../../primitives/popover/index.js';
	import Glyph from '../../primitives/icon/Glyph.svelte';
	import { cn, ui_text } from '../../primitives/utils.js';
	import { create_scope_overflow } from '../../behaviors/overflow.svelte.js';
	import { use_toolbar_scope } from './scope-context.js';

	let { label, items, align = 'end', overflow_label, class: className }: ScopeBarProps = $props();

	const t = ui_text();
	const host = use_toolbar_scope();
	if (host !== undefined) {
		const unregister = host.register();
		onDestroy(unregister);
	}

	const overflow = create_scope_overflow<ScopeBarItem>({
		items: () => items,
		key: (item) => item.key,
		active: (item) => item.active === true,
		trigger_width: 40
	});

	const triggerLabel = $derived(overflow_label ?? t('moreFilters'));
	const activeCount = $derived(overflow.hidden_active_count);
</script>

<div
	role="group"
	aria-label={label}
	{@attach overflow.container}
	data-scope-bar
	data-scope-overflow={overflow.has_overflow ? 'true' : undefined}
	class={cn(
		'flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-clip',
		align === 'end' ? 'justify-end' : 'justify-start',
		className
	)}
>
	{#each overflow.visible as item (item.key)}
		<div
			class="flex shrink-0 items-center"
			data-scope-item={item.key}
			{@attach overflow.item(item.key)}
		>
			{@render item.snippet()}
		</div>
	{/each}
	{#if overflow.has_overflow}
		<Popover.Root bind:open={overflow.more_open}>
			<Popover.Trigger>
				{#snippet child({ props })}
					<Button
						{...props}
						{@attach overflow.trigger}
						type="button"
						variant={activeCount > 0 ? 'secondary' : 'outline'}
						size={activeCount > 0 ? 'default' : 'icon'}
						class={cn('shrink-0', activeCount > 0 && 'gap-1 px-2 text-brand border-brand/40')}
						aria-label={activeCount > 0 ? `${triggerLabel} (${activeCount})` : triggerLabel}
						title={triggerLabel}
						data-scope-more
						data-active-count={activeCount > 0 ? activeCount : undefined}
					>
						<Glyph name="more" class="size-4 shrink-0" />
						{#if activeCount > 0}
							<span class="text-xs font-semibold tabular-nums">{activeCount}</span>
						{/if}
					</Button>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content
				align="end"
				class="flex max-h-[min(70dvh,32rem)] w-[min(22rem,calc(100vw-1rem))] flex-col gap-2.5 overflow-y-auto p-3"
				data-scope-popover
			>
				{#each overflow.hidden as item (item.key)}
					<div
						class="flex min-w-0 flex-col gap-1 [&>*]:w-full! [&>*]:max-w-full"
						data-scope-hidden-item={item.key}
					>
						{#if item.label}
							<span class="text-xs font-medium text-muted-foreground">{item.label}</span>
						{/if}
						{@render item.snippet()}
					</div>
				{/each}
			</Popover.Content>
		</Popover.Root>
	{/if}
</div>
