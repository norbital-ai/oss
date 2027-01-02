<!--
@component
Two times of day (`HH:MM`) in one field, typed or picked on scrolling wheels; an end at or before the start runs
overnight and is marked `+1`.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	/** Two times of day (`HH:MM`) in one field, typed by segment or picked on wheels; an end at or before the start is overnight, never refused. */
	type TimeRange = { start: string | null; end: string | null };
	/** The props of `TimeOfDayRangeInput`. */
	export type TimeOfDayRangeInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		precision?: 'hour' | 'minute';
		value: TimeRange;
		on_change(next: TimeRange): void;
		id?: string;
		/** Shows the value as copyable text; an enclosing readonly form sets it. */
		readonly?: boolean;
		disabled?: boolean;
		invalid?: boolean;
		/** When true, hides the Clear button in the picker popover. */
		required?: boolean;
		class?: string;
		'aria-label'?: string;
	};
</script>

<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import { getLocalTimeZone, now, Time } from '@internationalized/date';
	import { create_time_field } from '../behaviors/index.js';
	import CopyText from '../primitives/copy-text/copy-text.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { claimFieldControl, cn, ui_text, use_controls } from '../primitives/utils.js';
	import { SEGMENT, SEGMENTS } from './classes.js';
	import { timeValue } from './date-input.svelte';
	import TimeWheel from './time-wheel.svelte';

	let {
		ctx: _ctx,
		value,
		on_change,
		precision = 'minute',
		id = claimFieldControl(),
		readonly,
		disabled: ownDisabled,
		invalid = false,
		required = false,
		class: className,
		'aria-label': ariaLabel
	}: TimeOfDayRangeInputProps = $props();
	const controls = use_controls();
	const t = ui_text();
	const disabled = $derived(ownDisabled ?? controls.disabled);
	const hhmm = (t: Time | undefined) =>
		t === undefined
			? null
			: precision === 'hour'
				? t.toString().slice(0, 2) + ':00'
				: t.toString().slice(0, 5);

	const startField = create_time_field({
		value: () => timeValue(value.start),
		granularity: () => precision,
		disabled: () => disabled,
		on_change: (start) => on_change({ start: hhmm(start), end: value.end })
	});

	const endField = create_time_field({
		value: () => timeValue(value.end),
		granularity: () => precision,
		disabled: () => disabled,
		on_change: (end) => on_change({ start: value.start, end: hhmm(end) })
	});

	let fieldAnchor = $state<HTMLElement | null>(null);
	let wheels = $state<HTMLElement | null>(null);
	let open = $state(false);
	/** An empty start rests on the hour the wheels opened in, an empty end an hour after the start. */
	let restHour = $state(now(getLocalTimeZone()).hour);
	const start = $derived(timeValue(value.start));
	const end = $derived(timeValue(value.end));
	const hasValue = $derived(value.start !== null || value.end !== null);
	const restStart = $derived(new Time(restHour));
	const restEnd = $derived((start ?? restStart).add({ hours: 1 }));
	const overnight = $derived(
		value.start !== null && value.end !== null && value.end <= value.start
	);
</script>

{#if readonly ?? controls.readonly}
	{@const text =
		value.start === null && value.end === null ? '' : `${value.start ?? '…'} – ${value.end ?? '…'}`}
	<CopyText tap_to_copy {id} {text} class="tabular-nums"
		>{#if text === ''}<span class="text-muted-foreground">{t('none')}</span
			>{:else}{text}{/if}</CopyText
	>
{:else}
	<Popover.Root
		bind:open
		on_open_change={(next) => {
			if (next) restHour = now(getLocalTimeZone()).hour;
		}}
	>
		<div
			bind:this={fieldAnchor}
			{id}
			class={cn(
				SEGMENTS,
				'w-auto flex-nowrap items-center justify-between gap-1 pr-1',
				invalid && 'border-destructive',
				className
			)}
			role="group"
			aria-label={ariaLabel}
			data-time-range
		>
			<div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5">
				<span class="inline-flex items-center">
					{#each startField.segments as seg, i (i)}
						<span
							{@attach startField.segment_ref(seg.part)}
							{...startField.segment_attrs(seg)}
							class={SEGMENT}>{seg.value}</span
						>
					{/each}
				</span>
				<span class="px-1 text-muted-foreground" aria-hidden="true">→</span>
				<span class="inline-flex items-center">
					{#each endField.segments as seg, i (i)}
						<span
							{@attach endField.segment_ref(seg.part)}
							{...endField.segment_attrs(seg)}
							class={SEGMENT}>{seg.value}</span
						>
					{/each}
				</span>
				{#if overnight}
					<span class="pl-0.5 text-meta tabular-nums" data-overnight=""
						>+1<span class="sr-only"> {t('nextDay')}</span></span
					>
				{/if}
			</div>
			<Popover.Trigger
				{disabled}
				class="hit-expand hit-expand-end [--hit-target:0px] grid size-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label={t('pickTimes')}
			>
				<Icon icon="lucide:clock" class="size-3.5" />
			</Popover.Trigger>
		</div>
		<Popover.Content
			custom_anchor={fieldAnchor}
			align="start"
			side_offset={4}
			class="w-auto max-w-[calc(100vw-1rem)] p-3"
			on_open_auto_focus={() =>
				requestAnimationFrame(() =>
					wheels?.querySelector<HTMLElement>('[data-wheel]')?.focus({ preventScroll: true })
				)}
		>
			<div bind:this={wheels} class="flex flex-wrap justify-center gap-4" data-time-range-wheels>
				<div class="grid justify-items-center gap-2">
					<span class="text-xs text-muted-foreground">{t('from')}</span>
					<TimeWheel
						aria-label={t('from')}
						value={start}
						rest={restStart}
						{precision}
						{disabled}
						on_change={(next) => on_change({ start: hhmm(next), end: value.end })}
					/>
				</div>
				<div class="grid justify-items-center gap-2">
					<span class="text-xs text-muted-foreground">{t('to')}</span>
					<TimeWheel
						aria-label={t('to')}
						value={end}
						rest={restEnd}
						{precision}
						{disabled}
						on_change={(next) => on_change({ start: value.start, end: hhmm(next) })}
					/>
				</div>
			</div>
			{#if !required && !disabled && hasValue}
				<div class="mt-2 flex justify-end border-t border-border pt-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-time-range-clear
						onclick={() => {
							on_change({ start: null, end: null });
							open = false;
						}}>{t('clear')}</button
					>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
{/if}
