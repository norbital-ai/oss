<!--
@component
A tab strip without bodies, at the one tab size `Tabs` uses: links (`href`, the page's own navigation) or buttons that
switch a view the caller renders. Its type follows the enclosing `Tabs` level, or `level`.
-->
<script lang="ts" module>
	import type { TabLevel } from './level.js';
	type TabStripBaseItem = {
		name: string;
		title: string;
		icon?: string;
		/** A semantic status color, when the icon represents state. */
		icon_class?: string;
		count?: number;
	};
	export type TabStripLinkItem = TabStripBaseItem & { href: string };
	export type TabStripButtonItem = TabStripBaseItem & { href?: never };
	/** One strip item: a link with `href`, or a button without. */
	export type TabStripItem = TabStripLinkItem | TabStripButtonItem;
	type TabStripCommonProps = {
		/** The active item's `name`. */
		value: string | undefined;
		/** The strip's accessible name. */
		label: string;
		/** The type's level (1 default, 2 underline, 3 chips); omitted, one below the enclosing `Tabs`. */
		level?: TabLevel;
		/** Classes on the list. */
		class?: string;
	};
	export type TabStripProps = TabStripCommonProps &
		(
			| {
					/** Link items, in order; those that do not fit move to a More menu. */
					items: readonly TabStripLinkItem[];
					on_value_change?: never;
			  }
			| {
					/** Button items, in order; those that do not fit move to a More menu. */
					items: readonly TabStripButtonItem[];
					/** Called with the button item the user selects. */
					on_value_change?: (value: string) => void;
			  }
		);
</script>

<script lang="ts">
	import { getContext } from 'svelte';
	import * as Popover from '../popover/index.js';
	import Icon from '../icon/icon-wrapper.svelte';
	import { cn, ui_text } from '../utils.js';
	import { TAB_LEVEL, tabLevel, tabVariant } from './level.js';
	import { TAB_ICON, TAB_LIST, TAB_TRIGGER, TAB_TYPE } from './style.js';
	import {
		bind_active_indicator,
		create_overflow,
		create_roving_focus
	} from '../../behaviors/index.js';
	import OverflowTrigger from './overflow-trigger.svelte';

	let { items, value, on_value_change, label, level, class: className }: TabStripProps = $props();
	const parent = getContext<{ level: TabLevel } | undefined>(TAB_LEVEL);
	const t = ui_text();
	const variant = $derived(tabVariant(level ?? tabLevel(parent?.level, undefined).level));
	const links = $derived(items.length > 0 && items.every((item) => item.href !== undefined));
	const trigger = $derived(cn(TAB_TRIGGER, TAB_TYPE[variant]));
	const strip = create_overflow<TabStripItem>({
		items: () => items,
		key: (item) => item.name,
		active: () => value
	});
	/** What the overflow's trigger says: the selected tab when it holds it, so the strip always names where you are. */
	const overflowLabel = $derived(
		(strip.active_in_hidden ? items.find((item) => item.name === value)?.title : undefined) ??
			t('moreTabs')
	);
	const roving = create_roving_focus({
		items: () => strip.visible.map((item) => item.name),
		active: () => value,
		on_active_change: (next) => {
			if (!links) on_value_change?.(next);
		},
		orientation: 'horizontal'
	});
	const listClass = $derived(
		cn(
			'relative flex w-full min-w-0 flex-nowrap items-center overflow-x-clip',
			TAB_LIST[variant],
			className
		)
	);
</script>

{#snippet content(item: TabStripItem)}
	{#if item.icon}<Icon name={item.icon} class={cn(TAB_ICON, item.icon_class)} />{/if}
	<span class="truncate">{item.title}</span>
	{#if item.count !== undefined}<span class="text-muted-foreground tabular-nums">{item.count}</span
		>{/if}
{/snippet}

<svelte:element
	this={links ? 'nav' : 'div'}
	{@attach strip.list}
	{@attach bind_active_indicator({
		active: () => value,
		selector: ':scope > [data-state="active"]',
		disabled: () => variant === 'chips' || strip.active_in_hidden
	})}
	role={links ? undefined : 'tablist'}
	aria-label={label}
	class={listClass}
	data-tabs-variant={variant}
	onkeydown={links ? undefined : roving.root_attrs().onkeydown}
>
	{#if variant !== 'chips'}
		<span
			aria-hidden="true"
			data-active-indicator
			class={cn(
				'pointer-events-none absolute top-0 left-0 z-0 opacity-0',
				variant === 'default' &&
					'rounded-inset bg-surface-active inset-ring-1 inset-ring-border-active shadow-active',
				variant === 'underline' &&
					"after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground after:content-['']"
			)}
		></span>
	{/if}
	{#each strip.visible as item (item.name)}
		{#if item.href !== undefined}
			<a
				href={item.href}
				aria-current={item.name === value ? 'page' : undefined}
				data-state={item.name === value ? 'active' : 'inactive'}
				class={trigger}>{@render content(item)}</a
			>
		{:else}
			{@const rov = roving.item_attrs(item.name)}
			<button
				type="button"
				role="tab"
				aria-selected={item.name === value}
				data-state={item.name === value ? 'active' : 'inactive'}
				tabindex={rov.tabindex}
				{@attach roving.item(item.name)}
				onfocus={rov.onfocus}
				class={trigger}
				onclick={() => on_value_change?.(item.name)}>{@render content(item)}</button
			>
		{/if}
	{/each}
	{#if strip.has_overflow}
		<Popover.Root bind:open={strip.more_open}>
			<OverflowTrigger active={strip.active_in_hidden} label={overflowLabel} class={trigger} />
			<Popover.Content align="end" class="flex w-56 max-w-[calc(100vw-1rem)] flex-col gap-0.5 p-1">
				{#each strip.hidden as item (item.name)}
					{#if item.href !== undefined}
						<a
							href={item.href}
							aria-current={item.name === value ? 'page' : undefined}
							class="flex h-7 items-center gap-1.5 rounded-sm px-2 text-left text-xs font-medium pointer-coarse:h-auto pointer-coarse:min-h-9 hover:bg-muted active:bg-accent/70 aria-[current=page]:bg-muted"
							onclick={() => (strip.more_open = false)}>{@render content(item)}</a
						>
					{:else}
						<button
							type="button"
							aria-current={item.name === value ? 'page' : undefined}
							class="flex h-7 items-center gap-1.5 rounded-sm px-2 text-left text-xs font-medium pointer-coarse:h-auto pointer-coarse:min-h-9 hover:bg-muted active:bg-accent/70 aria-[current=page]:bg-muted"
							onclick={() => {
								on_value_change?.(item.name);
								strip.more_open = false;
							}}>{@render content(item)}</button
						>
					{/if}
				{/each}
			</Popover.Content>
		</Popover.Root>
	{/if}
	<div
		{@attach strip.measure}
		aria-hidden="true"
		class="pointer-events-none invisible absolute top-0 left-0 flex w-max"
	>
		{#each items as item (item.name)}<span class={trigger}>{@render content(item)}</span>{/each}
		<span class={trigger}
			><Icon name="lucide:ellipsis" class={TAB_ICON} /><span class="max-w-[10rem] truncate"
				>{overflowLabel}</span
			></span
		>
	</div>
</svelte:element>
