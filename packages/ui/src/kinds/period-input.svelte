<!--
@component
Edits a date period (inclusive) or an instant period (closed-open), both ends picked in `precision`. An instant period
picked by the hour or minute opens on its times: a wheel for each end, with a day stepper (and the calendar behind its
day) to move the end across days.
-->
<script lang="ts" module>
	import type { CalendarDate, Time, ZonedDateTime } from '@internationalized/date';
	import type { UiContext } from '../client/contract.js';
	import type { Value } from './kind.js';
	import type { Precision } from './precision.js';

	/** An instant period's ends while their times are picked, in the workspace's zone. */
	export type PeriodEnds = {
		readonly start: ZonedDateTime | undefined;
		readonly end: ZonedDateTime | undefined;
	};
	/** One end of a period. */
	export type PeriodEnd = 'start' | 'end';
	const ENDS: readonly PeriodEnd[] = ['start', 'end'];

	const atTime = (day: ZonedDateTime, hour: number, minute: number) =>
		day.set({ hour, minute, second: 0, millisecond: 0 });

	/** The end, or else its time of day next after the start: an end at or before the start runs into the next day. */
	export function follow(
		start: ZonedDateTime | undefined,
		end: ZonedDateTime | undefined
	): ZonedDateTime | undefined {
		if (start === undefined || end === undefined || end.compare(start) > 0) return end;
		const same = atTime(start, end.hour, end.minute);
		return same.compare(start) > 0 ? same : same.add({ days: 1 });
	}

	/** Where an end stands, or rests while empty: the start on this hour of `now`'s day, the end an hour after the start. */
	export function resting(ends: PeriodEnds, which: PeriodEnd, now: ZonedDateTime): ZonedDateTime {
		const hour = atTime(now, now.hour, 0);
		return which === 'start'
			? (ends.start ?? ends.end?.subtract({ hours: 1 }) ?? hour)
			: (ends.end ?? (ends.start ?? hour).add({ hours: 1 }));
	}

	/** A time picked for one end, on that end's day: the other end stays, unless the end would no longer follow the start. */
	export function withTime(
		ends: PeriodEnds,
		which: PeriodEnd,
		time: Time,
		now: ZonedDateTime
	): PeriodEnds {
		const at = atTime(resting(ends, which, now), time.hour, time.minute);
		return which === 'start'
			? { start: at, end: follow(at, ends.end) }
			: { start: ends.start, end: follow(ends.start, at) };
	}

	/** One end moved by whole days: the start carries the end (the period keeps its length); the end moves alone, never to or before the start. */
	export function withDays(
		ends: PeriodEnds,
		which: PeriodEnd,
		days: number,
		now: ZonedDateTime
	): PeriodEnds {
		const at = resting(ends, which, now).add({ days });
		return which === 'start'
			? { start: at, end: ends.end?.add({ days }) }
			: { start: ends.start, end: follow(ends.start, at) };
	}

	/** One end moved to a day picked on the calendar, as stepping there would (a date's `compare` counts the days between). */
	export const withDay = (
		ends: PeriodEnds,
		which: PeriodEnd,
		day: CalendarDate,
		now: ZonedDateTime
	): PeriodEnds => withDays(ends, which, day.compare(resting(ends, which, now)), now);

	/** A date period `{ from, to | null }` (inclusive) or an instant period `{ start, end | null }` (closed-open). */
	export type PeriodInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		value: Value;
		on_change(next: Value): void;
		of: 'date' | 'instant';
		/**
		 * The unit both ends are picked in (a field's declared `precision`), snapped: a date period runs from the first day
		 * of its first unit to the last day of its last; an instant period from the start of its first unit to the start of
		 * the unit after its last (closed-open). `year`, `month`, `week` pick from unit grids; `day` and `hour` from the calendar.
		 */
		precision?: Precision;
		/** A range summary trigger; use input for directly editable date/time segments. */
		variant?: 'picker' | 'input';
		/** What the trigger says while no period is picked. */
		placeholder?: string | undefined;
		/** The id on the trigger, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Shows the value as copyable text; an enclosing readonly form sets it. */
		readonly?: boolean;
		/** Muted and inert. */
		disabled?: boolean;
		/** Marks the control invalid. */
		invalid?: boolean;
		/** When true, hides the Clear button in the picker popover. */
		required?: boolean;
		/** What the period is of; the control is called by it and by the period picked. */
		'aria-label'?: string | undefined;
	};
</script>

<script lang="ts">
	import { Result } from 'effect';
	import Icon from '../primitives/icon/iconify.svelte';
	import {
		now,
		parseAbsolute,
		toCalendarDate,
		toTime,
		ZonedDateTime as Zoned,
		type DateValue
	} from '@internationalized/date';
	import { create_calendar, create_date_field, type CalendarRange } from '../behaviors/index.js';
	import {
		claimFieldControl,
		cn,
		narrowViewport,
		ui_text,
		use_controls
	} from '../primitives/utils.js';
	import CalendarGrid from './calendar-grid.svelte';
	import { CONTROL, SEGMENT, SEGMENTS } from './classes.js';
	import { zoneOf } from './context.js';
	import { dateText, dateValue, fromDay, localDay, snapHour } from './date-input.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { format, value_object } from './kind.js';
	import { datePrecision, unitEnd, unitNext, unitStart, type DatePrecision } from './precision.js';
	import Show from './show.svelte';
	import TimeWheel from './time-wheel.svelte';
	import UnitPicker from './unit-picker.svelte';
	import { fieldPopoverAlignment, pickerFrame } from './popover-alignment.svelte.js';

	let {
		ctx,
		value,
		on_change,
		of,
		precision,
		variant,
		placeholder: unpicked,
		id = claimFieldControl(),
		readonly,
		disabled: ownDisabled,
		invalid = false,
		required = false,
		'aria-label': label
	}: PeriodInputProps = $props();
	const controls = use_controls();
	const disabled = $derived(ownDisabled ?? controls.disabled);
	const t = ui_text();
	let fieldAnchor = $state<HTMLElement | null>(null);
	let calendarContent = $state<HTMLElement | null>(null);
	let calendarOpen = $state(false);
	// inside an input group the calendar hangs from the group's frame
	const calendarFrame = $derived(pickerFrame(fieldAnchor));
	const calendarAlignment = fieldPopoverAlignment(
		() => calendarFrame,
		() => calendarContent,
		() => (narrowViewport.current ? 0 : 8)
	);
	const locale = $derived(ctx.ui.kinds.locale);
	const zone = $derived(zoneOf(ctx));
	const [a, b] = $derived(of === 'date' ? ['from', 'to'] : ['start', 'end']);
	const v = $derived.by(() => {
		const x = value;
		return value_object(x) ? x : {};
	});
	const str = (x: Value | undefined) => (typeof x === 'string' ? x : null);
	const unit = $derived(
		precision === 'year' || precision === 'month' || precision === 'week' ? precision : null
	);
	/** Picked by day (a date period, or an instant period at a day or coarser): the ends are edited as days. */
	const days: DatePrecision | null = $derived(
		of === 'date' ? (unit ?? 'day') : (unit ?? (precision === 'day' ? 'day' : null))
	);
	/** The last day an end covers: a date's `to` itself; an instant's exclusive `end` is the day before it. */
	const lastDay = (s: string | null) => {
		if (s === null) return null;
		if (of === 'date') return s.slice(0, 10);
		return Result.getOrElse(
			Result.try(() =>
				localDay(
					'instant',
					parseAbsolute(s, zone).subtract({ milliseconds: 1 }).toAbsoluteString(),
					zone
				)
			),
			() => null
		);
	};
	const firstDay = $derived(days === null ? null : localDay(of, str(v[a]), zone));
	const endDay = $derived(days === null ? null : lastDay(str(v[b])));
	/** A period from the first unit's start to the last unit's end, as the kind stores its ends. */
	function emit(from: string | null, to: string | null) {
		const p = days;
		if (p === null) return;
		const lo = from === null ? null : fromDay(of, unitStart(from, p), zone);
		const hi =
			to === null ? null : of === 'date' ? unitEnd(to, p) : fromDay(of, unitNext(to, p), zone);
		on_change(lo === null && hi === null ? null : { [a]: lo, [b]: hi });
	}
	const startValue = $derived(
		days !== null ? dateValue('date', firstDay, zone) : dateValue(of, str(v[a]), zone)
	);
	const endValue = $derived(
		days !== null ? dateValue('date', endDay, zone) : dateValue(of, str(v[b]), zone)
	);
	const range = $derived<CalendarRange>(
		startValue === undefined
			? { start: undefined, end: undefined }
			: { start: startValue, end: endValue }
	);
	const displayKind = $derived<import('./kind.js').Kind>(
		of === 'date'
			? { kind: 'period', of: 'date', precision: datePrecision(precision) }
			: { kind: 'period', of: 'instant', precision }
	);
	const picker = $derived(variant === 'picker' || (variant === undefined && days !== null));
	const hasValue = $derived(str(v[a]) !== null || str(v[b]) !== null);
	const summary = $derived(
		str(v[a]) === null && str(v[b]) === null
			? (unpicked ?? t('select'))
			: format(displayKind, value, { locale, zone })
	);
	type UnitRangePick =
		| { readonly _tag: 'start'; readonly from: string | null }
		| { readonly _tag: 'end'; readonly from: string };
	let unitOpen = $state(false);
	let unitPick = $state<UnitRangePick>({ _tag: 'start', from: null });
	let placeholder = $state<DateValue | undefined>();

	/** Both ends as typed or picked at a time, stored as the kind stores them. */
	function emitTimes(next: { start: DateValue | undefined; end: DateValue | undefined }) {
		const from = dateText(of, next.start && snapHour(next.start, precision), zone),
			to = dateText(of, next.end && snapHour(next.end, precision), zone);
		on_change(from === null && to === null ? null : { [a]: from, [b]: to });
	}

	function change(next: { start: DateValue | undefined; end: DateValue | undefined }) {
		if (picker && next.start !== undefined && next.end === undefined) return;
		if (days !== null) {
			emit(next.start?.toString().slice(0, 10) ?? null, next.end?.toString().slice(0, 10) ?? null);
			return;
		}
		emitTimes(next);
	}

	const startField = create_date_field({
		value: () => startValue,
		granularity: () => (days !== null ? 'day' : precision === 'hour' ? 'hour' : 'minute'),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		on_change: (start) => change({ start, end: endValue })
	});

	const endField = create_date_field({
		value: () => endValue,
		granularity: () => (days !== null ? 'day' : precision === 'hour' ? 'hour' : 'minute'),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		on_change: (end) => change({ start: startValue, end })
	});

	const zoned = (s: string | null) => {
		const at = dateValue('instant', s, zone);
		return at instanceof Zoned ? at : undefined;
	};
	/** The ends the time wheels edit, each on its own (an end with no start still shows). */
	const ends = $derived<PeriodEnds>({ start: zoned(str(v[a])), end: zoned(str(v[b])) });
	/** The moment the times opened: where empty ends rest. */
	let openedAt = $derived(now(zone));
	/** The end whose day the calendar is picking, if any. */
	let dayPick = $state<PeriodEnd | null>(null);
	let dayPlaceholder = $state<DateValue | undefined>();
	const dayCalendar = create_calendar({
		mode: 'single',
		value: () => (dayPick === null ? undefined : toCalendarDate(resting(ends, dayPick, openedAt))),
		placeholder: () => dayPlaceholder,
		on_placeholder_change: (next) => (dayPlaceholder = next),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		min: () =>
			dayPick === 'end' && ends.start !== undefined ? toCalendarDate(ends.start) : undefined,
		on_select: (picked) => {
			if (dayPick === null) return;
			emitTimes(withDay(ends, dayPick, toCalendarDate(picked), openedAt));
			dayPick = null;
		}
	});
	const dayText = (at: ZonedDateTime) =>
		new Intl.DateTimeFormat(locale, {
			weekday: 'short',
			day: 'numeric',
			month: 'short',
			...(at.year === openedAt.year ? {} : { year: 'numeric' }),
			timeZone: at.timeZone
		}).format(at.toDate());
	const STEP =
		'grid size-7 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50';

	const calendar = create_calendar({
		mode: 'range',
		range: () => range,
		placeholder: () => placeholder,
		on_placeholder_change: (next) => (placeholder = next),
		number_of_months: () => (picker && !narrowViewport.current ? 2 : 1),
		locale: () => locale,
		zone: () => zone,
		disabled: () => disabled,
		on_range_change: (next) => {
			change(next);
			if (next.start !== undefined && next.end !== undefined) calendarOpen = false;
		}
	});
</script>

{#if readonly ?? controls.readonly}
	<Show {ctx} readonly kind={displayKind} {value} {id} />
{:else if unit !== null}
	<Popover.Root
		bind:open={unitOpen}
		on_open_change={(open) => {
			if (open) {
				unitPick = { _tag: 'start', from: firstDay };
			}
		}}
	>
		<Popover.Trigger
			{id}
			{disabled}
			aria-label={label && `${label}: ${summary}`}
			aria-invalid={invalid ? 'true' : undefined}
			class={cn(CONTROL, 'flex w-full min-w-0 items-center gap-2 text-left font-normal')}
			data-period-input={of}
			data-precision={unit}
			><Icon icon="lucide:calendar-range" class="size-4 shrink-0" /><span class="truncate"
				>{summary}</span
			></Popover.Trigger
		>
		<Popover.Content align="start" class="w-auto max-w-[calc(100vw-1rem)] p-3">
			{@const startLabel =
				unitPick.from !== null
					? format({ kind: 'date', precision: unit }, unitStart(unitPick.from, unit), { locale })
					: '—'}
			{@const endLabel =
				unitPick._tag === 'start' && endDay !== null
					? format({ kind: 'date', precision: unit }, unitStart(endDay, unit), { locale })
					: '…'}
			<div
				class="mb-2 flex items-center justify-between gap-2 border-b border-border pb-2 text-xs"
				data-period-range-status={unitPick._tag}
			>
				<span
					class={cn(
						'rounded-sm px-1.5 py-0.5 tabular-nums',
						unitPick._tag === 'start'
							? 'bg-accent text-foreground font-medium'
							: 'text-muted-foreground'
					)}>{startLabel}</span
				>
				<span class="text-muted-foreground" aria-hidden="true">→</span>
				<span
					class={cn(
						'rounded-sm px-1.5 py-0.5 tabular-nums',
						unitPick._tag === 'end'
							? 'bg-accent text-foreground font-medium'
							: 'text-muted-foreground'
					)}>{endLabel}</span
				>
			</div>
			<UnitPicker
				{ctx}
				{unit}
				mode={{
					kind: 'inline_range',
					picking_end: unitPick._tag === 'end',
					end: unitPick._tag === 'end' || endDay === null ? null : unitStart(endDay, unit)
				}}
				value={unitPick.from === null ? null : unitStart(unitPick.from, unit)}
				on_change={(d) => {
					if (d === null) return;
					if (unitPick._tag === 'start') {
						unitPick = { _tag: 'end', from: d };
					} else {
						const from = unitPick.from;
						emit(d < from ? d : from, d < from ? from : d);
						unitOpen = false;
					}
				}}
				{disabled}
				{invalid}
			/>
			{#if !required && !disabled && hasValue}
				<div class="mt-2 flex justify-end border-t border-border pt-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-period-clear
						onclick={() => {
							on_change(null);
							unitOpen = false;
						}}>{t('clear')}</button
					>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
{:else}
	<Popover.Root
		bind:open={calendarOpen}
		on_open_change={(open) => {
			dayPick = null;
			dayPlaceholder = undefined;
			if (open) {
				calendar.reset_pending();
				openedAt = now(zone);
			}
		}}
	>
		{#if picker}
			<Popover.Trigger
				bind:ref={fieldAnchor}
				{id}
				{disabled}
				class={cn(CONTROL, 'flex w-full min-w-0 items-center gap-2 text-left font-normal')}
				aria-label={label && `${label}: ${summary}`}
				aria-invalid={invalid ? 'true' : undefined}
				data-period-input={of}
				data-precision={precision}
			>
				<Icon icon="lucide:calendar-range" class="size-4 shrink-0 text-muted-foreground" /><span
					class="truncate">{summary}</span
				>
			</Popover.Trigger>
		{:else}
			<div
				bind:this={fieldAnchor}
				role={label ? 'group' : undefined}
				aria-label={label}
				class={cn(SEGMENTS, 'pr-1 max-md:h-auto max-md:flex-wrap')}
				aria-invalid={invalid ? 'true' : undefined}
				data-period-input={of}
				data-precision={precision}
			>
				<span {id} class="inline-flex items-center">
					{#each startField.segments as seg, i (i)}
						<span
							{@attach startField.segment_ref(seg.part)}
							{...startField.segment_attrs(seg)}
							class={SEGMENT}>{seg.value}</span
						>
					{/each}
				</span>
				<span class="px-2 text-muted-foreground" aria-hidden="true">–</span>
				<span class="inline-flex items-center">
					{#each endField.segments as seg, i (i)}
						<span
							{@attach endField.segment_ref(seg.part)}
							{...endField.segment_attrs(seg)}
							class={SEGMENT}>{seg.value}</span
						>
					{/each}
				</span>
				<Popover.Trigger
					{disabled}
					class="hit-expand hit-expand-end [--hit-target:0px] ml-auto grid size-6 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
					aria-label={t(days === null ? 'pickTimes' : 'openCalendar')}
				>
					<Icon icon={days === null ? 'lucide:clock' : 'lucide:calendar-range'} class="size-4" />
				</Popover.Trigger>
			</div>
		{/if}
		<Popover.Content
			bind:ref={calendarContent}
			custom_anchor={calendarFrame}
			side_offset={4}
			collision_padding={narrowViewport.current ? 0 : 8}
			align={calendarAlignment.current}
			class="w-auto max-w-[calc(100vw-1rem)] p-3 max-sm:max-w-[100vw] max-sm:p-0"
			on_open_auto_focus={() => {
				if (days === null)
					requestAnimationFrame(() =>
						calendarContent
							?.querySelector<HTMLElement>('[data-wheel]')
							?.focus({ preventScroll: true })
					);
			}}
		>
			{#if days === null}
				{#if dayPick !== null}
					<div class="min-w-0 max-sm:p-1" data-period-day-calendar={dayPick}>
						<div
							class="mb-2 flex items-center gap-2 border-b border-border pb-2 max-sm:px-2 max-sm:pt-1"
						>
							<button
								type="button"
								class="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
								data-period-day-back
								onclick={() => (dayPick = null)}
							>
								<Icon icon="lucide:arrow-left" class="size-3.5" />
								<span>{t('back')}</span>
							</button>
							<span class="text-xs font-medium text-foreground"
								>{t(dayPick === 'start' ? 'from' : 'to')}</span
							>
						</div>
						<CalendarGrid calendar={dayCalendar} {locale} />
					</div>
				{:else}
					<div class="flex flex-wrap justify-center gap-4 max-sm:p-3" data-period-times>
						{#each ENDS as which (which)}
							{@const at = ends[which]}
							{@const rest = resting(ends, which, openedAt)}
							{@const back = withDays(ends, which, -1, openedAt)[which]}
							<div class="grid justify-items-center gap-2" data-period-end={which}>
								<span class="text-xs text-muted-foreground"
									>{t(which === 'start' ? 'from' : 'to')}</span
								>
								<div class="flex items-center gap-0.5">
									<button
										type="button"
										class={STEP}
										aria-label={t('previousDay')}
										disabled={disabled || back === undefined || back.compare(rest) === 0}
										data-day-step="-1"
										onclick={() => emitTimes(withDays(ends, which, -1, openedAt))}
									>
										<Icon icon="lucide:chevron-left" class="size-3.5" />
									</button>
									<button
										type="button"
										{disabled}
										class={cn(
											'h-7 min-w-24 rounded-control px-2 text-xs font-medium tabular-nums hover:bg-accent',
											at === undefined && 'text-muted-foreground'
										)}
										title={t('openCalendar')}
										data-period-day={which}
										onclick={() => {
											dayPick = which;
											dayPlaceholder = undefined;
										}}>{dayText(rest)}</button
									>
									<button
										type="button"
										class={STEP}
										aria-label={t('nextDay')}
										{disabled}
										data-day-step="1"
										onclick={() => emitTimes(withDays(ends, which, 1, openedAt))}
									>
										<Icon icon="lucide:chevron-right" class="size-3.5" />
									</button>
								</div>
								<TimeWheel
									aria-label={t(which === 'start' ? 'from' : 'to')}
									value={at === undefined ? undefined : toTime(at)}
									rest={toTime(rest)}
									precision={precision === 'hour' ? 'hour' : 'minute'}
									{disabled}
									on_change={(time) => emitTimes(withTime(ends, which, time, openedAt))}
								/>
							</div>
						{/each}
					</div>
				{/if}
			{:else}
				<CalendarGrid {calendar} {locale} range />
			{/if}
			{#if dayPick === null && !required && !disabled && hasValue}
				<div class="mt-2 flex justify-end border-t border-border pt-2 max-sm:px-3 max-sm:pb-2">
					<button
						type="button"
						class="rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
						data-period-clear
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
{#if !(readonly ?? controls.readonly) && str(v[b]) === null && str(v[a]) !== null}<p
		class="text-meta"
	>
		{t('openEnded')}
	</p>{/if}
