<!--
@component
A tab strip with the selected tab's body; `keep_alive` tabs stay mounted while hidden.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import { TAB_LEVEL, tabLevel, tabVariant, type TabLevel } from './level.js';
	import { RAIL_LIST, RAIL_TYPE, TAB_ICON, TAB_LIST, TAB_TRIGGER, TAB_TYPE } from './style.js';

	let nextTabsId = 0;

	/** One tab: a `keep_alive` tab stays mounted while hidden, so a form inside keeps its state. */
	export type TabItem = {
		name: string;
		title: string;
		/** Given the tab itself, so tabs made from a list can share one body. */
		body: Snippet<[TabItem]>;
		icon?: string;
		/** A count after the title (the rows the tab holds). `null` or `undefined` hides it. */
		count?: number | null;
		/** `danger`: what the tab holds needs attention, so its icon, title and count are red, selected or not. */
		tone?: 'danger';
		keep_alive?: true;
		disabled?: boolean;
	};
	/** The props of `Tabs`: the tabs, the bindable selected `value`, and trailing content. */
	export type TabsProps = {
		/** The tabs, in order. */
		tabs: readonly TabItem[];
		/** The selected tab's `name`; bindable. Omitted, the first enabled tab. */
		value?: string;
		/** Called with the tab the user selects. */
		on_value_change?: (value: string) => void;
		/** Classes on the root (the strip and body grid). */
		class?: string;
		/** Rendered at the list's end (a toolbar, a trailing action). */
		trailing?: Snippet;
		/** Rendered before the list (a scope picker the tabs read): the tabs then sit flush right, wrapping below on narrow. */
		leading?: Snippet;
		/**
		 * The hierarchy level: 1 `default` (top), 2 `underline`, 3 `chips`. Omitted, it is one below the enclosing
		 * `Tabs` (1 at the top); an explicit level out of that order warns in the console.
		 */
		level?: TabLevel;
		/**
		 * `vertical`: a rail on the left of the body, in its level's type (a horizontal scroller on a narrow container).
		 * Omitted, horizontal: the body keeps the full width.
		 */
		orientation?: 'horizontal' | 'vertical';
		/** The strip's walkthrough landmark, as the page declares it. */
		landmark?: string;
	};

	// the vertical rail: a column of full-width rows on a wide container (`@2xl`), a scrolling strip on a narrow one
	const RAIL =
		'@2xl:flex-col @2xl:items-stretch @2xl:max-h-full @2xl:overflow-x-clip @2xl:overflow-y-auto';
</script>

<script lang="ts">
	import * as Popover from '../popover/index.js';
	import { getContext, setContext, untrack } from 'svelte';
	import Icon from '../icon/icon-wrapper.svelte';
	import { use_landmarks } from '../landmarks.js';
	import { cn, ui_text } from '../utils.js';
	import { inset_reader } from '../../layout/inset.svelte.js';
	import { INSET_X_CLASS } from '../../layout/layout.shared.js';
	import {
		bind_active_indicator,
		create_overflow,
		create_roving_focus,
		watch
	} from '../../behaviors/index.js';
	import OverflowTrigger from './overflow-trigger.svelte';
	import TabPanel from './tab-panel.svelte';

	let {
		tabs,
		value = $bindable(),
		on_value_change,
		class: className,
		trailing,
		leading,
		level: explicit,
		orientation,
		landmark
	}: TabsProps = $props();
	const uid = `nb-tabs-${++nextTabsId}`;
	const parent = getContext<{ level: TabLevel; shown: readonly string[] } | undefined>(TAB_LEVEL);
	const t = ui_text();
	const landmarks = use_landmarks();
	const hasInset = inset_reader();
	const placed = $derived(tabLevel(parent?.level, explicit));
	const variant = $derived(tabVariant(placed.level));
	const vertical = $derived(orientation === 'vertical');
	// `shown`: every tab name and title of the strips around a body, so a record view inside one does not repeat them
	setContext(TAB_LEVEL, {
		get level() {
			return placed.level;
		},
		get shown() {
			return [...(parent?.shown ?? []), ...tabs.flatMap((t) => [t.name, t.title])];
		}
	});
	untrack(() => placed.warning && console.warn(`[ui] ${placed.warning}`));
	const first = $derived(tabs.find((t) => !t.disabled)?.name);
	const present = $derived(value !== undefined && tabs.some((t) => t.name === value));
	const active = $derived(present ? value : first);
	const select = (next: string) => {
		value = next;
		on_value_change?.(next);
	};
	// a horizontal strip never scrolls: the triggers that fit stay in it, the rest go under More (marked active when one is)
	const strip = create_overflow({
		items: () => tabs,
		key: (tab) => tab.name,
		active: () => active
	});
	/** What the overflow's trigger says: the selected tab when it holds it, so the strip always names where you are. */
	const overflowLabel = $derived(
		(strip.active_in_hidden ? tabs.find((tab) => tab.name === active)?.title : undefined) ??
			t('moreTabs')
	);
	const roving = create_roving_focus({
		items: () => strip.visible.map((tab) => tab.name),
		active: () => active,
		orientation: () => (vertical ? 'vertical' : 'horizontal'),
		disabled: (name) => tabs.find((tab) => tab.name === name)?.disabled === true,
		on_active_change: select
	});
	const triggerClass = $derived(
		cn(TAB_TRIGGER, TAB_TYPE[variant], vertical && ['@2xl:justify-start', RAIL_TYPE[variant]])
	);
	// a tab is mounted once visited and, unless keep_alive, dropped when left
	let visited = $state<Record<string, true>>({});
	let lastIndex: number | undefined;
	let direction = $state<-1 | 0 | 1>(0);
	watch.pre(
		() => active,
		(current) => {
			if (current !== undefined && !visited[current]) visited[current] = true;
			const nextIndex = current === undefined ? -1 : tabs.findIndex((tab) => tab.name === current);
			if (lastIndex !== undefined && nextIndex >= 0 && nextIndex !== lastIndex)
				direction = nextIndex > lastIndex ? 1 : -1;
			else direction = 0;
			if (nextIndex >= 0) lastIndex = nextIndex;
		}
	);
	// a tab that goes while it is open leaves the first one selected: coming back, it does not take the view again.
	// One not here yet (its rows are still read) keeps its selection.
	watch(
		() => value !== undefined && visited[value] === true && !present,
		(gone) => {
			if (gone && first !== undefined) select(first);
		}
	);
</script>

{#snippet label(tab: TabsProps['tabs'][number])}
	{@const danger = tab.tone === 'danger'}
	{#if tab.icon}<Icon name={tab.icon} class={cn(TAB_ICON, danger && 'text-destructive')} />{/if}
	<span class={cn('truncate', danger && 'text-destructive')}>{tab.title}</span>
	{#if tab.count != null}<span
			class={cn('tabular-nums', danger ? 'text-destructive' : 'text-muted-foreground')}
			data-tab-count={tab.count}>{tab.count}</span
		>{/if}
{/snippet}

<!-- a vertical strip is a rail beside the body in a wide container, and a compact horizontal scroller in a narrow one -->
<div class={vertical ? '@container h-full min-h-0 min-w-0' : 'contents'}>
	<div
		class={cn(
			// one column of the container's width: a strip measured against its own contents would shrink as tabs move to More
			'grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-2 md:gap-2.5',
			vertical &&
				'@2xl:grid-cols-[minmax(10rem,12.5rem)_minmax(0,1fr)] @2xl:grid-rows-[minmax(0,1fr)] @2xl:gap-5',
			className
		)}
		data-tabs-orientation={vertical ? 'vertical' : 'horizontal'}
	>
		<div
			class={cn(
				'flex w-full min-w-0 items-center gap-2',
				(leading || trailing) && 'flex-wrap',
				leading && 'items-end',
				vertical && '@2xl:flex-col @2xl:items-stretch',
				!hasInset() && [INSET_X_CLASS, vertical && '@2xl:pe-0']
			)}
		>
			{#if leading}<div class="min-w-0 flex-1 basis-64">{@render leading()}</div>{/if}
			<div
				role="tablist"
				aria-orientation={vertical ? 'vertical' : 'horizontal'}
				{@attach strip.list}
				{@attach bind_active_indicator({
					active: () => active,
					selector: ':scope > [data-state="active"]',
					disabled: () => variant === 'chips' || strip.active_in_hidden
				})}
				{@attach landmarks?.anchor(landmark)}
				{...roving.root_attrs()}
				data-tabs-variant={variant}
				class={cn(
					'relative flex min-w-0 flex-nowrap items-center',
					leading ? 'ml-auto min-w-0 flex-1' : 'flex-1',
					trailing && 'min-w-[min(100%,10rem)] @2xl:min-w-0',
					TAB_LIST[variant],
					'overflow-x-clip',
					vertical && [RAIL, RAIL_LIST[variant]]
				)}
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
								(vertical
									? "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground after:content-[''] @2xl:rounded-s-control @2xl:bg-surface-hover @2xl:after:inset-x-auto @2xl:after:inset-y-1 @2xl:after:end-0 @2xl:after:bottom-auto @2xl:after:h-auto @2xl:after:w-0.5"
									: "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground after:content-['']")
						)}
					></span>
				{/if}
				{#each strip.visible as tab (tab.name)}
					{@const isActive = tab.name === active}
					{@const rov = roving.item_attrs(tab.name)}
					<button
						type="button"
						role="tab"
						id={`${uid}-tab-${tab.name}`}
						aria-selected={isActive}
						aria-controls={`${uid}-panel-${tab.name}`}
						data-state={isActive ? 'active' : 'inactive'}
						disabled={tab.disabled}
						tabindex={rov.tabindex}
						{@attach roving.item(tab.name)}
						onfocus={rov.onfocus}
						onclick={() => !tab.disabled && select(tab.name)}
						class={triggerClass}
					>
						{@render label(tab)}
					</button>
				{/each}
				{#if strip.has_overflow}
					<Popover.Root bind:open={strip.more_open}>
						<OverflowTrigger
							active={strip.active_in_hidden}
							label={overflowLabel}
							class={triggerClass}
						/>
						<Popover.Content
							align="end"
							class="flex w-56 max-w-[calc(100vw-1rem)] flex-col gap-0.5 p-1"
						>
							{#each strip.hidden as tab (tab.name)}
								<button
									type="button"
									disabled={tab.disabled}
									aria-current={tab.name === active ? 'page' : undefined}
									class="flex h-7 items-center gap-1.5 rounded-sm px-2 text-left text-xs font-medium pointer-coarse:h-auto pointer-coarse:min-h-9 hover:bg-muted active:bg-accent/70 disabled:opacity-50 aria-[current=page]:bg-muted"
									onclick={() => {
										select(tab.name);
										strip.more_open = false;
									}}>{@render label(tab)}</button
								>
							{/each}
						</Popover.Content>
					</Popover.Root>
				{/if}
				<!-- every trigger at its natural width, and More's, measured off-screen: what fits is computed from them -->
				<div
					{@attach strip.measure}
					aria-hidden="true"
					class="pointer-events-none invisible absolute top-0 left-0 flex w-max"
				>
					{#each tabs as tab (tab.name)}<span class={triggerClass}>{@render label(tab)}</span
						>{/each}
					<span class={triggerClass}
						><Icon name="lucide:ellipsis" class={TAB_ICON} /><span class="max-w-[10rem] truncate"
							>{overflowLabel}</span
						></span
					>
				</div>
			</div>
			{#if trailing}<div class="flex max-w-full min-w-0 shrink items-center gap-2">
					{@render trailing()}
				</div>{/if}
		</div>
		<!-- one box for every body: active panel enters with a crisp 100ms directional micro-slide -->
		<div
			class="relative isolate grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] overflow-x-clip"
			data-tab-panels
		>
			{#each tabs as tab (tab.name)}
				{@const isActive = tab.name === active}
				{#if isActive || tab.keep_alive}
					<TabPanel
						id={`${uid}-panel-${tab.name}`}
						labelled_by={`${uid}-tab-${tab.name}`}
						active={isActive}
						label={tab.title}
						{vertical}
						{direction}
					>
						{#if isActive || visited[tab.name]}{@render tab.body(tab)}{/if}
					</TabPanel>
				{/if}
			{/each}
		</div>
	</div>
</div>
