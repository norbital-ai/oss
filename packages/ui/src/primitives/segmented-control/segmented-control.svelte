<!--
@component
One choice of a few, all in sight: how the view beside it shows or narrows its rows (list or board, one kind or all of
them), or a field's value. It sets a value and moves nowhere: where each choice is a place with a body of its own, use
`Tabs` (or `TabStrip`). More choices than fit on a line: `Combobox`. Any number at once: a `multiple` `Combobox`.
On phones, three or more labelled options fold into a single picker with the counts intact.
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
	import { create_radio_group } from '../../behaviors/index.js';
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
</script>

{#if narrowViewport.current && !icon_only && options.length > 2}
	<div {...rest} {id} class={cn('min-w-0 max-w-full flex-auto', className)} data-segmented-control>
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
		{...rest}
		{id}
		{...group.root_attrs()}
		aria-label={label}
		class={cn(
			'inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-control bg-surface-track p-0.5',
			className
		)}
		data-segmented-control
	>
		{#each options as option (option.value)}
			<Button
				{...group.item_attrs(option.value)}
				{@attach group.item(option.value)}
				variant="ghost"
				{disabled}
				hint={icon_only ? option.label : undefined}
				aria-label={icon_only ? option.label : undefined}
				class={cn(
					'h-7 rounded-inset pointer-coarse:rounded-control pointer-coarse:px-2 pointer-coarse:text-xs transition-none active:scale-100 text-muted-foreground hover:bg-surface-hover hover:text-foreground aria-checked:bg-surface-active aria-checked:text-foreground aria-checked:inset-ring-1 aria-checked:inset-ring-border-active aria-checked:shadow-active',
					icon_only && 'min-w-7 px-1.5'
				)}
			>
				{#if option.icon !== undefined}<Icon name={option.icon} class={TAB_ICON} />{/if}
				{#if !icon_only}<span class="truncate">{option.label}</span>{/if}
				{#if option.count !== undefined}<span class="text-muted-foreground tabular-nums">
						{option.count}
					</span>{/if}
			</Button>
		{/each}
	</div>
{/if}
