<!--
@component
Edits a date, instant, time of day or month as typed segments with a calendar or unit grid, snapped to `precision`.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { Result } from 'effect';
	import type { Precision } from './precision.js';
	/** A calendar date, an instant, a time of day or a month: typed segments, and a calendar or unit grid to pick from. */
	export type DateInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		value: string | null;
		on_change(next: string | null): void;
		/** `date` → `YYYY-MM-DD`; `instant` → ISO UTC; `time` → `HH:MM`; `month` → `YYYY-MM`. */
		of?: 'date' | 'instant' | 'time' | 'month';
		/**
		 * The unit picked and emitted, snapped to its start (a field's declared `precision`): `year`, `month` and `week`
		 * (from Monday) pick from a unit grid, `day` from the calendar, `hour` a day and an hour; `minute` (the default of
		 * an instant or a time) as typed. An instant is picked, and snaps, in the workspace's zone.
		 */
		precision?: Precision;
		/** The id on the first segment, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Shows the value as copyable text; an enclosing readonly form sets it. */
		readonly?: boolean;
		/** Muted and inert. */
		disabled?: boolean;
		/** Marks the control invalid. */
		invalid?: boolean;
		/** The earliest pickable value, in the stored format of `of`. */
		min?: string;
		/** The latest pickable value, in the stored format of `of`. */
		max?: string;
		/** When true, hides the Clear button in the picker popover. */
		required?: boolean;
	};
	import {
		now,
		parseAbsolute,
		parseDate,
		parseTime,
		Time,
		today,
		toCalendarDate,
		toZoned,
		type DateValue
	} from '@internationalized/date';
	/** A stored value as the picker's date value; an unreadable one is empty, never a throw. */
	export function dateValue(
		of: 'date' | 'instant',
		s: string | null | undefined,
		zone: string
	): DateValue | undefined {
		if (s === null || s === undefined || s === '') return undefined;
		return Result.getOrElse(
			Result.try(() => (of === 'date' ? parseDate(s.slice(0, 10)) : parseAbsolute(s, zone))),
			() => undefined
		);
	}
	/** The picker's value as stored: a date's `YYYY-MM-DD`, an instant's ISO UTC (an unzoned pick is read in `zone`). */
	export const dateText = (
		of: 'date' | 'instant',
		v: DateValue | undefined,
		zone: string
	): string | null =>
		v === undefined
			? null
			: of === 'date'
				? v.toString().slice(0, 10)
				: toZoned(v, zone).toAbsoluteString();
	export function timeValue(s: string | null | undefined): Time | undefined {
		if (s === null || s === undefined || s === '') return undefined;
		return Result.getOrElse(
			Result.try(() => parseTime(s)),
			() => undefined
		);
	}
	/** An instant's calendar day in `zone`, or a date's own (`YYYY-MM-DD`). */
	export function localDay(
		of: 'date' | 'instant',
		s: string | null | undefined,
		zone: string
	): string | null {
		const v = dateValue(of, s, zone);
		return v === undefined ? null : toCalendarDate(v).toString();
	}
	/** A day as the field stores it: a date as is, an instant as that day's midnight in `zone`. */
	export const fromDay = (of: 'date' | 'instant', d: string, zone: string): string =>
		of === 'date' ? d : toZoned(parseDate(d), zone).toAbsoluteString();
	/** An instant picked at `hour` precision loses its minutes; any other is as picked. */
	export const snapHour = (v: DateValue, p: Precision | undefined): DateValue =>
		p === 'hour' && 'hour' in v ? v.set({ minute: 0, second: 0, millisecond: 0 }) : v;
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import Icon from '../primitives/icon/iconify.svelte';
	import { create_calendar, create_date_field, create_time_field } from '../behaviors/index.js';
	import * as Popover from '../primitives/popover/index.js';
	import {
		claimFieldControl,
		cn,
		narrowViewport,
		ui_text,
		use_controls
	} from '../primitives/utils.js';
	import CalendarGrid from './calendar-grid.svelte';
	import { SEGMENT, SEGMENTS } from './classes.js';
	import { zoneOf } from './context.js';
	import { datePrecision, snapTime, unitStart } from './precision.js';
	import Show from './show.svelte';
	import TimeWheel from './time-wheel.svelte';
	import UnitPicker from './unit-picker.svelte';
	import { fieldPopoverAlignment, pickerFrame } from './popover-alignment.svelte.js';

	let {
		ctx,
		value,
		on_change,
		of = 'date',
		precision,
		id = claimFieldControl(),
		readonly,
		disabled: ownDisabled,
		invalid = false,
		min,
		max,
		required = false
	}: DateInputProps = $props();
	const controls = use_controls();
	const disabled = $derived(ownDisabled ?? controls.disabled);
	const locale = $derived(ctx.ui.kinds.locale);
	const zone = $derived(zoneOf(ctx));
	const t = ui_text();
	let fieldAnchor = $state<HTMLElement | null>(null);
	let calendarContent = $state<HTMLElement | null>(null);
	let calendarOpen = $state(false);
	let restHour = $state(untrack(() => now(zoneOf(ctx)).hour));
	let instantPane = $state<'day' | 'time'>('day');
	// inside an input group the calendar hangs from the group's frame, as the field's own would be nested in it
	const calendarFrame = $derived(pickerFrame(fieldAnchor));
	const calendarAlignment = fieldPopoverAlignment(
		() => calendarFrame,
		() => calendarContent,
		() => (narrowViewport.current ? 0 : 8)
	);
	const kind = $derived(of === 'instant' ? 'instant' : 'date');
	const displayKind = $derived<import('./kind.js').Kind>(
		of === 'month'
			? { kind: 'date', precision: 'month' }
			: of === 'date'
				? { kind: 'date', precision: datePrecision(precision) }
				: of === 'time'
					? { kind: 'time', precision: precision === 'hour' ? 'hour' : 'minute' }
					: { kind: 'instant', precision }
	);
	/** A year, month or week of a date or an instant: picked from a unit grid. */
	const unit = $derived(
		(of === 'date' || of === 'instant') &&
			(precision === 'year' || precision === 'month' || precision === 'week')
			? precision
			: null
	);
	/** A date, or an instant at a day's precision or coarser: the calendar edits a day. */
	const byDay = $derived(of === 'date' || unit !== null || precision === 'day');
	const shown = (s: string | null | undefined) =>
		byDay ? dateValue('date', localDay(kind, s, zone), zone) : dateValue('instant', s, zone);
	const unitValue = $derived.by(() => {
		const d = localDay(kind, value, zone);
		return unit === null || d === null ? null : unitStart(d, unit);
	});

	const emitDate = (v: DateValue | undefined) => {
		const next =
			v === undefined
				? null
				: byDay
					? fromDay(kind, v.toString().slice(0, 10), zone)
					: dateText('instant', snapHour(v, precision), zone);
		if (next !== value) on_change(next);
	};

	const clampInstant = (candidate: DateValue): DateValue => {
		const lo = shown(min);
		const hi = shown(max);
		if (lo !== undefined && candidate.compare(lo) < 0) return lo;
		if (hi !== undefined && candidate.compare(hi) > 0) return hi;
		return candidate;
	};

	const instantTime = $derived.by(() => {
		if (of !== 'instant' || byDay) return undefined;
		const cur = shown(value);
		return cur !== undefined && 'hour' in cur ? new Time(cur.hour, cur.minute) : undefined;
	});

	const emitInstantTime = (next: Time) => {
		const base = shown(value) ?? toZoned(today(zone), zone);
		const updated = base.set({
			hour: next.hour,
			minute: precision === 'hour' ? 0 : next.minute,
			second: 0,
			millisecond: 0
		});
		emitDate(clampInstant(updated));
	};

	const timeField = create_time_field({
		value: () => timeValue(value),
		granularity: () => (precision === 'hour' ? 'hour' : 'minute'),
		disabled: () => disabled,
		on_change: (next) => {
			calendarOpen = false;
			const formatted =
				next === undefined
					? null
					: snapTime(next.toString(), precision === 'hour' ? 'hour' : undefined);
			if (formatted !== value) on_change(formatted);
		}
	});

	const dateField = create_date_field({
		value: () => shown(value),
		granularity: () => (byDay ? 'day' : precision === 'hour' ? 'hour' : 'minute'),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		min: () => shown(min),
		max: () => shown(max),
		on_change: (next) => {
			calendarOpen = false;
			emitDate(next);
		}
	});

	let placeholder = $state<DateValue | undefined>();
	const calendar = create_calendar({
		mode: 'single',
		value: () => shown(value),
		placeholder: () => placeholder,
		on_placeholder_change: (next) => (placeholder = next),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		min: () => shown(min),
		max: () => shown(max),
		on_select: (picked) => {
			emitDate(picked);
			if (byDay) calendarOpen = false;
		}
	});
</script>

{#if readonly ?? controls.readonly}
	<Show {ctx} readonly kind={displayKind} {value} {id} />
{:else if of === 'month'}
	<UnitPicker
		{ctx}
		unit="month"
		value={value === null ? null : `${value.slice(0, 7)}-01`}
		on_change={(d) => on_change(d === null ? null : d.slice(0, 7))}
		{id}
		{disabled}
		{invalid}
		{required}
		min={min === undefined ? undefined : `${min.slice(0, 7)}-01`}
		max={max === undefined ? undefined : `${max.slice(0, 7)}-01`}
	/>
{:else if of === 'time'}
	<Popover.Root
		bind:open={calendarOpen}
		on_open_change={(open) => {
			if (open) restHour = now(zone).hour;
		}}
	>
		<div
			bind:this={fieldAnchor}
			{id}
			role="group"
			class={cn(SEGMENTS, 'w-auto pr-1')}
			data-invalid={invalid ? 'true' : undefined}
			data-date-input="time"
			data-precision={precision}
		>
			{#each timeField.segments as seg, i (i)}
				<span
					{@attach timeField.segment_ref(seg.part)}
					{...timeField.segment_attrs(seg)}
					aria-invalid={seg.part !== 'literal' && invalid ? 'true' : undefined}
					class={SEGMENT}
				>
					{seg.value}
				</span>
			{/each}
			<Popover.Trigger
				{disabled}
				data-segment="trigger"
				class="hit-expand hit-expand-end [--hit-target:0px] ml-auto grid size-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label={t('pickTimes')}
			>
				<Icon icon="lucide:clock" class="size-3.5" />
			</Popover.Trigger>
		</div>
		<Popover.Content
			bind:ref={calendarContent}
			custom_anchor={calendarFrame}
			align={calendarAlignment.current}
			side_offset={4}
			collision_padding={narrowViewport.current ? 0 : 8}
			class="w-auto max-w-[calc(100vw-1rem)] p-3"
			on_open_auto_focus={() =>
				requestAnimationFrame(() =>
					calendarContent
						?.querySelector<HTMLElement>('[data-wheel]')
						?.focus({ preventScroll: true })
				)}
		>
			<div class="grid justify-items-center gap-2">
				<TimeWheel
					aria-label={t('pickTimes')}
					value={timeValue(value)}
					rest={new Time(restHour)}
					precision={precision === 'hour' ? 'hour' : 'minute'}
					{disabled}
					on_change={(next) => {
						const formatted = snapTime(next.toString(), precision === 'hour' ? 'hour' : undefined);
						if (formatted !== value) on_change(formatted);
					}}
				/>
			</div>
			{#if !required && !disabled && value !== null}
				<div class="mt-2 flex justify-end border-t border-border pt-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-date-clear
						onclick={() => {
							on_change(null);
							calendarOpen = false;
						}}>{t('clear')}</button
					>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
{:else if unit !== null}
	<UnitPicker
		{ctx}
		{unit}
		value={unitValue}
		on_change={(d) => on_change(d === null ? null : fromDay(kind, d, zone))}
		{id}
		{disabled}
		{invalid}
		{required}
		min={localDay(kind, min, zone) ?? undefined}
		max={localDay(kind, max, zone) ?? undefined}
	/>
{:else}
	<Popover.Root
		bind:open={calendarOpen}
		on_open_change={(open) => {
			if (open) {
				restHour = now(zone).hour;
				instantPane = 'day';
			}
		}}
	>
		<div
			bind:this={fieldAnchor}
			{id}
			role="group"
			class={cn(SEGMENTS, 'pr-1')}
			data-invalid={invalid ? 'true' : undefined}
			data-date-input={of}
			data-precision={precision}
		>
			{#each dateField.segments as seg, i (i)}
				<span
					{@attach dateField.segment_ref(seg.part)}
					{...dateField.segment_attrs(seg)}
					aria-invalid={seg.part !== 'literal' && invalid ? 'true' : undefined}
					class={SEGMENT}
				>
					{seg.value}
				</span>
			{/each}
			<Popover.Trigger
				{disabled}
				data-segment="trigger"
				class="hit-expand hit-expand-end [--hit-target:0px] ml-auto grid size-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label={t('openCalendar')}
			>
				<Icon icon="lucide:calendar" class="size-3.5" />
			</Popover.Trigger>
		</div>
		<Popover.Content
			bind:ref={calendarContent}
			custom_anchor={calendarFrame}
			align={calendarAlignment.current}
			side_offset={4}
			collision_padding={narrowViewport.current ? 0 : 8}
			min_width="anchor"
			class="p-3 max-sm:p-0"
		>
			{#if !byDay}
				{#if narrowViewport.current}
					<div
						class="flex items-center gap-1 border-b border-border p-2"
						role="tablist"
						data-instant-tabs
					>
						<button
							type="button"
							role="tab"
							aria-selected={instantPane === 'day'}
							class={cn(
								'flex-1 rounded-control px-2.5 py-1 text-xs font-medium transition-colors',
								instantPane === 'day'
									? 'bg-accent text-accent-foreground'
									: 'text-muted-foreground hover:bg-muted'
							)}
							onclick={() => (instantPane = 'day')}>{t('day')}</button
						>
						<button
							type="button"
							role="tab"
							aria-selected={instantPane === 'time'}
							class={cn(
								'flex-1 rounded-control px-2.5 py-1 text-xs font-medium tabular-nums transition-colors',
								instantPane === 'time'
									? 'bg-accent text-accent-foreground'
									: 'text-muted-foreground hover:bg-muted'
							)}
							onclick={() => (instantPane = 'time')}
							>{instantTime !== undefined
								? snapTime(instantTime.toString(), precision === 'hour' ? 'hour' : undefined)
								: t('pickTimes')}</button
						>
					</div>
					{#if instantPane === 'day'}
						<CalendarGrid {calendar} {locale} />
					{:else}
						<div class="grid justify-items-center p-3">
							<TimeWheel
								aria-label={t('pickTimes')}
								value={instantTime}
								rest={new Time(restHour)}
								precision={precision === 'hour' ? 'hour' : 'minute'}
								{disabled}
								on_change={emitInstantTime}
							/>
						</div>
					{/if}
				{:else}
					<div class="flex items-start gap-3">
						<CalendarGrid {calendar} {locale} />
						<div class="grid justify-items-center gap-2 border-l border-border pl-3">
							<span class="text-xs text-muted-foreground">{t('pickTimes')}</span>
							<TimeWheel
								aria-label={t('pickTimes')}
								value={instantTime}
								rest={new Time(restHour)}
								precision={precision === 'hour' ? 'hour' : 'minute'}
								{disabled}
								on_change={emitInstantTime}
							/>
						</div>
					</div>
				{/if}
			{:else}
				<CalendarGrid {calendar} {locale} />
			{/if}
			{#if !required && !disabled && value !== null}
				<div class="mt-2 flex justify-end border-t border-border pt-2 max-sm:px-2 max-sm:pb-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-date-clear
						onclick={() => {
							on_change(null);
							calendarOpen = false;
						}}>{t('clear')}</button
					>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
{/if}
