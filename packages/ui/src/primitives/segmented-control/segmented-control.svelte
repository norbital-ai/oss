<!--
@component
One choice of a few, all in sight: how the view beside it shows or narrows its rows (list or board, one kind or all of
them), or a field's value. It sets a value and moves nowhere: where each choice is a place with a body of its own, use
`Tabs` (or `TabStrip`). More choices than fit on a line: `Combobox`. Any number at once: a `multiple` `Combobox`.
On phones, three or more labelled options fold into a single picker with the counts intact; at any width, so do options
that do not fit their place.
Attributes and attachments (a walkthrough landmark's anchor) go to the strip.
@example
<SegmentedControl
	label={ctx.t('tasks.view')}
	options={[
		{ value: 'list', label: ctx.t('tasks.list'), icon: 'lucide:list' },
		{ value: 'board', label: ctx.t('tasks.board'), icon: 'lucide:columns-3' }
	]}
	value={view}
	on_change={(next) => (view = next)}
	icon_only
/>
-->
<script lang="ts" module>
	import type { HTMLAttributes } from 'svelte/elements';

	/** One choice: `icon` leads its `label`, and `count` (the rows it leaves, when known) follows it. */
	export type SegmentedOption<T extends string = string> = {
		readonly value: T;
		readonly label: string;
		readonly icon?: string;
		readonly count?: number;
	};
	export type SegmentedControlProps<T extends string = string> = Omit<
		HTMLAttributes<HTMLDivElement>,
		'children'
	> & {
		/** What is chosen, in words: the group's accessible name. */
		label: string;
		/** The choices, in order. */
		options: readonly SegmentedOption<T>[];
		/** The chosen value; `undefined` when none of them is. */
		value: T | undefined;
		/** Called with the choice picked, never with the one already chosen. */
		on_change(next: T): void;
		/** Shows each choice as its icon, its label in a tooltip. */
		icon_only?: boolean;
		/** Muted and inert. An enclosing form's mode does not reach it: pass the field's own. */
		disabled?: boolean;
	};
</script>

<script lang="ts" generics="T extends string">
	import { untrack } from 'svelte';
	import { bind_active_indicator, create_radio_group } from '../../behaviors/index.js';
	import Button from '../button/button.svelte';
	import Icon from '../icon/icon-wrapper.svelte';
	import { claimFieldControl, cn, narrowViewport } from '../utils.js';
	import Combobox from '../combobox/combobox.svelte';
	import { TAB_ICON } from '../tabs/style.js';

	let {
		label,
		options,
		value,
		on_change,
		icon_only = false,
		disabled = false,
		class: className,
		id = claimFieldControl(),
		...rest
	}: SegmentedControlProps<T> = $props();

	const group = create_radio_group({
		items: () => options.map((option) => option.value),
		value: () => value,
		on_change: (next) => {
			const picked = options.find((option) => option.value === next);
			if (picked !== undefined) on_change(picked.value);
		},
		disabled: () => disabled
	});
	let hostEl = $state<HTMLElement | null>(null);
	let measuredCollapse = $state<boolean | null>(null);
	let neededWidth = 0;

	const collapsed = $derived(
		!icon_only &&
			(measuredCollapse !== null ? measuredCollapse : narrowViewport.current && options.length > 2)
	);

	// Container-driven auto-collapse: measure the real rendered buttons against the available room
	// (respecting any caller-applied `[&_button]` overrides) so controls that would overflow or clip
	// collapse cleanly into a Combobox without reactive feedback loops.
	$effect(() => {
		if (icon_only) {
			measuredCollapse = false;
			return;
		}
		void options;
		const host = hostEl;
		if (host === null || typeof ResizeObserver === 'undefined') return;

		let parent = host.parentElement;
		while (parent !== null && getComputedStyle(parent).display === 'contents') {
			parent = parent.parentElement;
		}

		const HYSTERESIS = 12;
		const measureAvailable = () => {
			const hostWidth = host.clientWidth;
			let parentRoom = 0;
			let parentWraps = false;
			if (parent !== null) {
				const ps = getComputedStyle(parent);
				parentRoom =
					parent.clientWidth -
					(parseFloat(ps.paddingLeft) || 0) -
					(parseFloat(ps.paddingRight) || 0);
				parentWraps = ps.flexWrap === 'wrap' || ps.flexWrap === 'wrap-reverse';
			}
			return { hostWidth, parentRoom, parentWraps };
		};

		const check = () => {
			const isCollapsed = untrack(() => collapsed);
			const currentMeasured = untrack(() => measuredCollapse);
			const { hostWidth, parentRoom, parentWraps } = measureAvailable();
			if (hostWidth <= 0 && parentRoom <= 0) return;

			if (!isCollapsed) {
				// Compute exact unclipped width needed by the real buttons (detecting both container
				// overflow and truncated button labels when flex shrinks the control).
				let clippedPx = 0;
				for (const labelSpan of host.querySelectorAll<HTMLElement>('[data-segment-label]')) {
					const overflow = labelSpan.scrollWidth - labelSpan.clientWidth;
					if (overflow > 1) clippedPx += overflow;
				}
				const required = Math.max(host.scrollWidth, hostWidth + clippedPx);
				if (required > 0) neededWidth = required;
				const overflows =
					host.scrollWidth > hostWidth + 2 ||
					clippedPx > 1 ||
					(parentRoom > 0 && required > parentRoom + 2);
				const next = overflows || (narrowViewport.current && options.length > 2);
				if (next !== currentMeasured) measuredCollapse = next;
			} else {
				// Only un-collapse when we know the natural width and have enough room with hysteresis.
				if (narrowViewport.current && options.length > 2) return;
				if (neededWidth <= 0) return;
				const room =
					parentWraps && parentRoom > 0 ? Math.max(hostWidth, parentRoom) : Math.max(hostWidth, 0);
				if (room >= neededWidth + HYSTERESIS) {
					if (currentMeasured !== false) measuredCollapse = false;
				}
			}
		};

		let frame = 0;
		const schedule = () => {
			if (frame !== 0) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				check();
			});
		};
		schedule();
		const observer = new ResizeObserver(schedule);
		observer.observe(host);
		if (parent !== null) observer.observe(parent);
		return () => {
			if (frame !== 0) cancelAnimationFrame(frame);
			observer.disconnect();
		};
	});

	const optionButtonClass = $derived(
		cn(
			'relative z-10 h-7 rounded-inset pointer-coarse:h-auto pointer-coarse:min-h-9 pointer-coarse:rounded-control pointer-coarse:px-2 pointer-coarse:text-xs transition-[color,background-color] duration-[var(--motion-fast)] ease-out active:scale-100 text-muted-foreground hover:bg-surface-hover hover:text-foreground active:bg-surface-active/80 aria-checked:bg-surface-active aria-checked:text-foreground aria-checked:inset-ring-1 aria-checked:inset-ring-border-active aria-checked:shadow-active',
			icon_only && 'min-w-7 px-1.5'
		)
	);
</script>

{#if collapsed}
	<div
		bind:this={hostEl}
		{...rest}
		{id}
		class={cn('relative min-w-0 max-w-full flex-auto overflow-x-clip', className)}
		data-segmented-control
	>
		<Combobox
			aria-label={[label, options.find((option) => option.value === value)?.label]
				.filter(Boolean)
				.join(', ')}
			class="text-sm"
			placeholder={label}
			{disabled}
			readonly={false}
			searchable={false}
			options={options.map((option) => ({
				...option,
				...(option.count === undefined ? {} : { suffix: String(option.count) })
			}))}
			value={value ?? null}
			on_change={(next) => {
				if (next !== null && next !== value) on_change(next);
			}}
		/>
	</div>
{:else}
	<!-- as tall as the fields and buttons beside it, and in their box -->
	<div
		bind:this={hostEl}
		{...rest}
		{id}
		{...group.root_attrs()}
		{@attach bind_active_indicator({
			active: () => value,
			selector: ':scope > [aria-checked="true"]',
			disabled: () => collapsed
		})}
		aria-label={label}
		class={cn(
			'relative inline-flex max-w-full min-w-0 flex-nowrap items-center gap-0.5 overflow-x-clip rounded-control bg-surface-track p-0.5',
			className
		)}
		data-segmented-control
	>
		<span
			aria-hidden="true"
			data-active-indicator
			class="pointer-events-none absolute top-0 left-0 z-0 rounded-inset bg-surface-active opacity-0 inset-ring-1 inset-ring-border-active shadow-active pointer-coarse:rounded-control"
		></span>
		{#each options as option (option.value)}
			<Button
				{...group.item_attrs(option.value)}
				{@attach group.item(option.value)}
				variant="ghost"
				{disabled}
				hint={icon_only ? option.label : undefined}
				aria-label={icon_only ? option.label : undefined}
				class={optionButtonClass}
			>
				{#if option.icon !== undefined}<Icon name={option.icon} class={TAB_ICON} />{/if}
				{#if !icon_only}<span data-segment-label class="truncate">{option.label}</span>{/if}
				{#if option.count !== undefined}<span class="text-muted-foreground tabular-nums">
						{option.count}
					</span>{/if}
			</Button>
		{/each}
	</div>
{/if}
