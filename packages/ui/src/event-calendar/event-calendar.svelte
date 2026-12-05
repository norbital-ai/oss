<!--
@component
Events on a day, week or month grid: timed boxes, all-day bars, month pills; dragging creates, moves and resizes, and the caller writes the change. In a narrow container the month is a grid of days with a dot per event over the chosen day's events in full, and the week is a strip of days over the chosen day. Under touch a finger scrolls: a tap opens an event or creates in a slot.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import type { CalendarEvent, CalendarResource, CalendarView, CreateSlot, EventRenderContext } from './calendar.js';
	import type { ActionGrant } from '../kinds/context.js';

	/**
	 * Events on a day, week or month grid. Timed events are boxes placed by the clock (overlaps share the column in
	 * lanes); all-day and multi-day events are bars above the grid; a month cell shows three pills and "+N more".
	 * Unless `readonly`, dragging an empty slot creates, dragging a box moves it (across days in the week) and its
	 * lower edge resizes it; the calendar only reports: the caller writes and hands back new `events`. Narrow, it
	 * reflows by its own width; under touch a tap on a slot creates and a tap on a box opens it.
	 */
	export type EventCalendarProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The events shown; after a create or move, pass the updated list back. */
		events: readonly CalendarEvent[];
		/** The initial view. Default `'week'`; the viewer's switch fires `on_view_change`. */
		view?: CalendarView;
		/** The views the switcher offers (hidden when only one). Default day, week and month. */
		views?: readonly CalendarView[];
		/** The day shown first; navigation moves away from it until it changes. */
		date?: Date;
		/** The time grid's first hour. Default 0. */
		start_hour?: number;
		/** The time grid's end hour (exclusive). Default 24. */
		end_hour?: number;
		/** Pixels per hour on the time grid. */
		hour_height?: number;
		/** Drags snap to this many minutes. Default 15. */
		snap_minutes?: number;
		/** The narrowest a week column gets before the grid scrolls sideways. */
		col_width?: number;
		/** No creating, moving or resizing; clicks still open events. Default false. */
		readonly?: boolean;
		/** Optional policy write grant (`'denied'` / `'unsupported'` renders the calendar read-only with a toolbar lock indicator and blocks create/move). */
		grant?: ActionGrant;
		/** Horizontal swimlanes for the `'timeline'` (Gantt) view; inferred from event `resource` ids when omitted. */
		resources?: readonly CalendarResource[];
		/** The viewer switched views. */
		on_view_change?(view: CalendarView): void;
		/** The viewer navigated (previous, next, today, or a day picked in the narrow layouts). */
		on_date_change?(date: Date): void;
		/** An event was clicked or tapped. */
		on_event_click?(event: CalendarEvent): void;
		/** A drag (or tap, under touch) on empty grid selected this slot. */
		on_event_create?(slot: CreateSlot): void;
		/** An event was moved or resized to `start`–`end`; the calendar does not write it. */
		on_event_move?(event: CalendarEvent, start: Date, end: Date): void;
		/** An event's body in place of its title (and time, on a box). */
		event_content?: Snippet<[CalendarEvent, EventRenderContext]>;
		/** Connection or other calendar actions beside the displayed date. */
		actions?: Snippet;
	};
</script>

<script lang="ts">
	import Icon from '@iconify/svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { onMount } from 'svelte';
	import { bind_drag, create_radio_group, register_control, virtual_list, watch } from '../behaviors/index.js';
	import { Button } from '../primitives/button/index.js';
	import TabStrip from '../primitives/tabs/tab-strip.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import {
		addDays,
		clock,
		isTimed,
		isWeekend,
		lanes,
		monthGrid,
		onDay,
		sameDay,
		step,
		viewStart
	} from './calendar.js';

	let {
		ctx,
		events,
		view = 'week',
		views = ['day', 'week', 'month'],
		date,
		start_hour = 0,
		end_hour = 24,
		hour_height = 56,
		snap_minutes = 15,
		col_width = 110,
		readonly: rawReadonly = false,
		grant,
		resources,
		on_view_change,
		on_date_change,
		on_event_click,
		on_event_create,
		on_event_move,
		event_content,
		actions
	}: EventCalendarProps = $props();
	const readonly = $derived(rawReadonly || grant === 'denied' || grant === 'unsupported');
	const timelineResources = $derived.by((): readonly CalendarResource[] => {
		if (resources !== undefined && resources.length > 0) return resources;
		const seen = new Map<string, CalendarResource>();
		for (const e of events) {
			const id = e.resource ?? 'unassigned';
			if (!seen.has(id)) {
				seen.set(id, { id, label: e.resource ?? 'Unassigned' });
			}
		}
		return [...seen.values()];
	});
	const locale = $derived(ctx.ui.kinds.locale);
	const t = ui_text();
	let shown = $derived(view);
	let at = $derived(date ?? new Date());
	let now = $state(new Date());
	onMount(() => {
		const timer = setInterval(() => (now = new Date()), 60_000);
		return () => clearInterval(timer);
	});

	// the calendar reflows by its own width, not the screen's: a narrow pane is a phone to it
	let width = $state(Number.POSITIVE_INFINITY);
	const compact = $derived(width < 640);
	/** A finger scrolls the time grid: a drag there can neither create nor move. */
	const touch = new MediaQuery('pointer: coarse');
	const week_start = $derived(viewStart('week', at));
	const week = $derived(Array.from({ length: 7 }, (_, i) => addDays(week_start, i)));
	/** The narrow week: a strip of the week's days over one day's grid. */
	const strip = $derived(compact && shown === 'week');
	const first = $derived(viewStart(strip ? 'day' : shown, at));
	const days = $derived(shown === 'day' || strip ? [first] : week);
	const agendaEvents = $derived(onDay(events, at));
	const agendaWin = virtual_list({
		count: () => agendaEvents.length,
		key: (i) => String(agendaEvents[i]?.id ?? i),
		estimate: 48,
		gap: 0,
		threshold: 30,
		overscan: 6
	});
	const n = $derived(days.length);
	const height = $derived((end_hour - start_hour) * hour_height);
	let scroller = $state<HTMLElement | null>(null);
	const daySpanKey = $derived(`${days[0]?.getTime() ?? 0}:${days.length}`);
	watch(
		[() => scroller, () => shown, () => daySpanKey, () => start_hour, () => hour_height],
		([element, view, _span, start, scale]) => {
			if (element === null || view === 'month') return;
			const current = new Date();
			const hour = days.some((day) => sameDay(day, current))
				? Math.max(0, current.getHours() - 1)
				: 8;
			element.scrollTop = Math.max(0, (hour - start) * scale);
		}
	);
	const title = $derived.by(() => {
		const year = at.getFullYear() !== now.getFullYear() ? 'numeric' : undefined;
		if (shown === 'month') return at.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
		if (shown === 'day')
			return at.toLocaleDateString(locale, {
				weekday: 'long',
				month: 'long',
				day: 'numeric',
				year
			});
		return `${week_start.toLocaleDateString(locale, { month: 'short', day: 'numeric' })} – ${addDays(week_start, 6).toLocaleDateString(locale, { month: 'short', day: 'numeric', year })}`;
	});
	const go = (d: Date) => {
		at = d;
		on_date_change?.(d);
	};
	const pick = (v: CalendarView) => {
		shown = v;
		on_view_change?.(v);
	};

	// ── time grid ──
	const px = (d: Date, day: Date) =>
		(((d.getTime() - new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()) /
			60_000 -
			start_hour * 60) *
			hour_height) /
		60;
	const columns = $derived(days.map((day) => {
		const timed = events.filter((event) => isTimed(event) && sameDay(event.start, day));
		return { day, events: timed, lanes: lanes(timed) };
	}));
	/** All-day and multi-day bars over the shown days, stacked in rows. */
	const bars = $derived.by(() => {
		const last = addDays(first, n);
		const rows: number[] = [];
		return events
			.filter((e) => !isTimed(e) && e.start < last && e.end > first)
			.sort((a, b) => a.start.getTime() - b.start.getTime())
			.map((e) => {
				const from = Math.max(
					0,
					days.findIndex((d) => sameDay(d, e.start) || d > e.start)
				);
				const to = n - 1 - [...days].reverse().findIndex((d) => d < e.end || sameDay(d, e.end));
				let row = rows.findIndex((free) => free <= from);
				if (row === -1) row = rows.length;
				rows[row] = to + 1;
				return { e, from, span: Math.max(1, to - from + 1), row };
			});
	});
	const barRows = $derived(Math.min(6, Math.max(0, ...bars.map((b) => b.row + 1))));

	type DragAction = { mode: 'create' } | { mode: 'move' | 'resize'; event: CalendarEvent };
	type Drag = DragAction & {
		col: number;
		y0: number;
		y: number;
		top: number;
		h: number;
	};
	let drag = $state<Drag | null>(null);
	let grid = $state<HTMLElement | null>(null);
	let suppressClick = false;
	const snap = (y: number) =>
		Math.round(y / ((hour_height * snap_minutes) / 60)) * ((hour_height * snap_minutes) / 60);
	const toDate = (day: Date, y: number) => {
		const d = new Date(day);
		d.setHours(0, start_hour * 60 + Math.round((snap(y) / hour_height) * 60), 0, 0);
		return d;
	};
	const point = (e: MouseEvent, element: HTMLElement) => {
		const r = element.getBoundingClientRect();
		return {
			col: Math.min(n - 1, Math.max(0, Math.floor((e.clientX - r.left) / (r.width / n)))),
			y: Math.min(height, Math.max(0, e.clientY - r.top))
		};
	};
	function dragGesture(action: DragAction) {
		const event = action.mode === 'create' ? undefined : action.event;
		return bind_drag({
			threshold: 4,
			stop_propagation: true,
			disabled: () => touch.current || readonly || event?.editable === false,
			on_start: (down) => {
				const element = grid;
				if (element === null) return false;
				const p = point(down, element);
				const col = event === undefined ? p.col : days.findIndex((day) => sameDay(day, event.start));
				const day = days[col];
				if (day === undefined) return false;
				const top = event === undefined ? snap(p.y) : px(event.start, day);
				drag = {
					...action,
					col,
					y0: p.y,
					y: p.y,
					top,
					h: event === undefined ? 0 : px(event.end, day) - top
				};
				return true;
			},
			on_move: ({ event: m }) => {
				const element = grid;
				if (drag === null || element === null) return;
				const q = point(m, element);
				drag = {
					...drag,
					y: q.y,
					col: drag.mode === 'move' && n > 1 ? q.col : drag.col
				};
			},
			on_end: (_endEvent, canceled) => {
				const d = drag;
				drag = null;
				if (d === null) return;
				suppressClick = true;
				queueMicrotask(() => {
					suppressClick = false;
				});
				if (canceled) return;
				const day = days[d.col];
				if (day === undefined) return;
				const r = rect(d);
				const start = toDate(day, r.top),
					end = toDate(day, r.top + r.h);
				if (end <= start) return;
				if (d.mode === 'create') on_event_create?.({ start, end });
				else on_event_move?.(d.event, start, end);
			}
		});
	}
	$effect(() =>
		register_control({
			id: 'event-calendar',
			kind: 'calendar',
			label: title,
			state: () => ({
				view: shown,
				date: at.toISOString(),
				event_count: events.length
			}),
			items: () => events.map((e) => ({ value: String(e.id), label: e.title })),
			actions: {
				set_view: (v) => {
					const match = views.find((candidate) => candidate === v);
					if (match !== undefined) pick(match);
				},
				previous: () => go(step(shown, at, -1)),
				next: () => go(step(shown, at, 1)),
				today: () => go(new Date()),
				open_event: (id) => {
					const match = events.find((e) => String(e.id) === String(id));
					if (match !== undefined) on_event_click?.(match);
				}
			}
		})
	);
	/** Under touch a tap on an empty slot creates an hour there. */
	function tapSlot(e: MouseEvent & { currentTarget: EventTarget & HTMLElement }) {
		const element = grid;
		if (!touch.current || readonly || e.target !== e.currentTarget || element === null) return;
		const { col, y } = point(e, element);
		const day = days[col];
		if (day === undefined) return;
		on_event_create?.({ start: toDate(day, y), end: toDate(day, y + hour_height) });
	}
	/** The drop preview: where the box would land. */
	function rect(d: Drag): { top: number; h: number } {
		const dy = d.y - d.y0;
		if (d.mode === 'create')
			return {
				top: snap(Math.min(d.y0, d.y)),
				h: Math.max(snap(Math.abs(dy)), (hour_height * snap_minutes) / 60)
			};
		if (d.mode === 'move') return { top: snap(d.top + dy), h: d.h };
		return { top: d.top, h: Math.max((hour_height * snap_minutes) / 60, snap(d.h + dy)) };
	}
	const preview = $derived(
		drag !== null && !readonly && (drag.mode === 'create' || drag.event.editable !== false) ? rect(drag) : null
	);

	// ── month ──
	const cells = $derived(monthGrid(at));
	const dayStamp = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
	// Single-pass index of events onto the visible month cells (avoids 42× O(E) scans per render).
	const monthEvents = $derived.by(() => {
		const byDay = new Map<string, CalendarEvent[]>();
		if (shown !== 'month' || cells.length === 0) return byDay;
		const firstCell = cells[0];
		const lastCell = cells.at(-1);
		if (firstCell === undefined || lastCell === undefined) return byDay;
		const rangeStart = new Date(
			firstCell.getFullYear(),
			firstCell.getMonth(),
			firstCell.getDate()
		).getTime();
		const rangeEnd =
			new Date(lastCell.getFullYear(), lastCell.getMonth(), lastCell.getDate()).getTime() +
			86_400_000;
		for (const event of events) {
			const startMs = event.start.getTime();
			const endMs = event.end.getTime();
			if (endMs <= rangeStart && startMs < rangeStart) continue;
			if (startMs >= rangeEnd) continue;
			const cursor = new Date(
				Math.max(
					rangeStart,
					new Date(event.start.getFullYear(), event.start.getMonth(), event.start.getDate()).getTime()
				)
			);
			const stopMs = Math.min(rangeEnd, Math.max(endMs, startMs + 1));
			while (cursor.getTime() < stopMs) {
				const k = dayStamp(cursor);
				const bucket = byDay.get(k);
				if (bucket !== undefined) bucket.push(event);
				else byDay.set(k, [event]);
				cursor.setDate(cursor.getDate() + 1);
			}
		}
		return byDay;
	});
	const MAX_PILLS = 3;
	const weekdays = $derived(
		Array.from({ length: 7 }, (_, i) =>
			addDays(new Date(2024, 0, 1), i).toLocaleDateString(locale, { weekday: 'short' })
		)
	);
	const compactMonthRadio = create_radio_group({
		items: () => cells.map((d) => String(d.getTime())),
		value: () => {
			const match = cells.find((d) => sameDay(d, at));
			return match !== undefined ? String(match.getTime()) : undefined;
		},
		on_change: (key) => {
			const match = cells.find((d) => String(d.getTime()) === key);
			if (match !== undefined) go(match);
		},
		orientation: 'both'
	});
	const weekStripRadio = create_radio_group({
		items: () => week.map((d) => String(d.getTime())),
		value: () => {
			const match = week.find((d) => sameDay(d, at));
			return match !== undefined ? String(match.getTime()) : undefined;
		},
		on_change: (key) => {
			const match = week.find((d) => String(d.getTime()) === key);
			if (match !== undefined) go(match);
		},
		orientation: 'horizontal'
	});
</script>

{#snippet body(e: CalendarEvent, mode: EventRenderContext['mode'])}
	{#if event_content}{@render event_content(e, { view: shown, mode })}
	{:else}
		<span class="block truncate text-micro font-semibold leading-tight text-foreground"
			>{e.title}</span
		>
		{#if mode === 'box'}<span
				class="block truncate font-mono text-tiny tabular-nums text-muted-foreground"
				>{clock(e.start)} – {clock(e.end)}</span
			>{/if}
	{/if}
{/snippet}

<div
	class="flex h-full min-h-0 flex-col overflow-hidden rounded-md border bg-card"
	data-event-calendar={shown}
	bind:clientWidth={width}
>
	<header
		class={cn(
			'flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-4',
			views.length > 1 ? 'pt-2.5' : 'py-2.5'
		)}
	>
		<div class={cn('flex min-w-0 flex-wrap items-center gap-1', views.length > 1 && 'pb-2.5')}>
			<Button
				variant="ghost"
				size="icon"
				aria-label={t('previous')}
				onclick={() => go(step(shown, at, -1))}
				><Icon icon="lucide:chevron-left" class="size-4" /></Button
			>
			<Button variant="ghost" class="px-2.5 text-xs" onclick={() => go(new Date())}
				>{t('today')}</Button
			>
			<Button
				variant="ghost"
				size="icon"
				aria-label={t('next')}
				onclick={() => go(step(shown, at, 1))}
				><Icon icon="lucide:chevron-right" class="size-4" /></Button
			>
			<span class="ml-2 text-sm font-semibold select-none">{title}</span>
			{#if readonly}
				<span
					data-calendar-readonly
					class="border-border bg-muted/60 text-muted-foreground ml-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
				>
					<Icon icon="lucide:lock" class="size-3" />
					Read-only
				</span>
			{/if}
			{#if actions}<div class="ml-2">{@render actions()}</div>{/if}
		</div>
		{#if views.length > 1}
			<TabStrip
				class="w-auto max-w-full self-end border-b-0"
				label="View"
				value={shown}
				items={views.map((v) => ({ name: v, title: v === 'timeline' ? 'Timeline' : t(v) }))}
				on_value_change={(v) => {
					const next = views.find((x) => x === v);
					if (next !== undefined) pick(next);
				}}
			/>
		{/if}
	</header>

	{#if shown === 'timeline'}
		{@const weekStartMs = week[0]?.getTime() ?? 0}
		{@const weekSpanMs = 7 * 86_400_000}
		<div class="min-h-0 flex-1 overflow-auto" data-calendar-timeline>
			<div class="min-w-[680px]">
				<div class="bg-surface-table-header border-border sticky top-0 z-20 grid grid-cols-[11rem_1fr] border-b text-xs font-medium text-muted-foreground">
					<div class="border-border border-r px-3 py-2">Resource</div>
					<div class="grid grid-cols-7">
						{#each week as d (d.getTime())}
							<div
								class={cn(
									'border-border border-l px-2 py-1.5 text-center',
									sameDay(d, now) && 'bg-brand/10 text-brand-text'
								)}
							>
								<div>{d.toLocaleDateString(locale, { weekday: 'short' })}</div>
								<div class="text-[11px] font-normal opacity-80">{d.getDate()}</div>
							</div>
						{/each}
					</div>
				</div>
				{#each timelineResources as res (res.id)}
					{@const rowEvents = events.filter(
						(e) =>
							(e.resource ?? 'unassigned') === res.id &&
							e.end.getTime() > weekStartMs &&
							e.start.getTime() < weekStartMs + weekSpanMs
					)}
					<div class="border-border grid grid-cols-[11rem_1fr] border-b last:border-b-0" data-timeline-row={res.id}>
						<div class="border-border flex flex-col justify-center border-r px-3 py-2">
							<span class="truncate text-xs font-medium">{res.label}</span>
							{#if res.sublabel}
								<span class="text-muted-foreground truncate text-[11px]">{res.sublabel}</span>
							{/if}
						</div>
						<div class="relative min-h-12">
							<div class="pointer-events-none absolute inset-0 grid grid-cols-7">
								{#each week as d (d.getTime())}
									<div
										class={cn(
											'border-border border-l',
											isWeekend(d) && 'bg-surface-weekend',
											sameDay(d, now) && !isWeekend(d) && 'bg-brand/10'
										)}
									></div>
								{/each}
							</div>
							<div class="relative flex flex-col gap-1 py-1.5">
								{#each rowEvents as e (e.id)}
									{@const leftPct = Math.max(0, ((e.start.getTime() - weekStartMs) / weekSpanMs) * 100)}
									{@const rightPct = Math.min(100, ((e.end.getTime() - weekStartMs) / weekSpanMs) * 100)}
									{@const widthPct = Math.max(4, rightPct - leftPct)}
									{@const editable = !readonly && e.editable !== false}
									<div class="relative h-6">
										<button
											type="button"
											data-event={e.id}
											data-event-locked={!editable || undefined}
											title={editable ? e.title : (e.locked_reason ?? 'Locked')}
											onclick={() => on_event_click?.(e)}
											class={cn(
												'absolute top-0 flex h-6 items-center gap-1 overflow-hidden rounded border px-2 text-left text-xs transition-colors',
												editable
													? 'bg-card border-border hover:border-brand/60 cursor-pointer'
													: 'border-muted-foreground/35 bg-muted/25 text-muted-foreground cursor-default border-dashed'
											)}
											style:left="{leftPct}%"
											style:width="{widthPct}%"
											style:border-left="3px solid {e.color ?? 'var(--color-brand)'}"
										>
											<span class="truncate font-medium">{e.title}</span>
											{#if !editable}
												<Icon icon="lucide:lock" class="ml-auto size-2.5 shrink-0 opacity-70" />
											{/if}
										</button>
									</div>
								{/each}
							</div>
						</div>
					</div>
				{/each}
			</div>
		</div>
	{:else if shown === 'month' && compact}
		<div class="min-h-0 flex-1 overflow-auto overscroll-contain [overflow-anchor:none]" data-calendar-compact>
			<div
				class="grid grid-cols-7 px-2 pt-1 text-center"
				{...compactMonthRadio.root_attrs()}
				aria-label={title}
			>
				{#each weekdays as w (w)}<span class="py-1 text-overline text-muted-foreground">{w}</span
					>{/each}
				{#each cells as d (d.getTime())}
					{@const list = monthEvents.get(dayStamp(d)) ?? []}
					{@const dayKey = String(d.getTime())}
					<button
						{...compactMonthRadio.item_attrs(dayKey)}
						{@attach compactMonthRadio.item(dayKey)}
						class={cn(
							'flex h-11 flex-col items-center justify-center gap-0.5 rounded-md text-xs font-semibold [--hit-target:0px]',
							d.getMonth() !== at.getMonth() && 'text-muted-foreground',
							sameDay(d, at) && 'bg-accent'
						)}
						aria-pressed={sameDay(d, at)}
						data-day={d.getDate()}
					>
						<span
							class={cn(
								'grid size-6 place-items-center rounded-full',
								sameDay(d, now) && 'bg-brand text-brand-foreground'
							)}>{d.getDate()}</span
						>
						<span class="flex h-1 gap-0.5" aria-hidden="true">
							{#each list.slice(0, 3) as e (e.id)}<span
									class="size-1 rounded-full"
									style:background={e.color ?? 'var(--color-brand)'}
								></span>{/each}
						</span>
					</button>
				{/each}
			</div>
			<ul class="mt-1 divide-y border-t" data-calendar-agenda>
				{#if agendaWin.on}
					<li aria-hidden="true" class="border-0" {@attach agendaWin.anchor} style:height="{agendaWin.before}px"></li>
				{/if}
				{#each agendaWin.slice(agendaEvents) as e (e.id)}
					<li {@attach agendaWin.measure(String(e.id))}>
						<button
							type="button"
							class="flex w-full min-w-0 items-stretch gap-2 px-4 py-2 text-left"
							data-event={e.id}
							onclick={() => on_event_click?.(e)}
						>
							<span
								class="w-0.75 shrink-0 rounded-full"
								style:background={e.color ?? 'var(--color-brand)'}
							></span>
							<span class="min-w-0 flex-1">{@render body(e, isTimed(e) ? 'box' : 'bar')}</span>
						</button>
					</li>
				{:else}
					<li class="px-4 py-3 text-xs text-muted-foreground">{t('noResults')}</li>
				{/each}
				{#if agendaWin.on && agendaWin.after > 0}
					<li aria-hidden="true" class="border-0" style:height="{agendaWin.after}px"></li>
				{/if}
			</ul>
		</div>
	{:else if shown === 'month'}
		<div class="mx-4 grid grid-cols-7 border-b text-center">
			{#each weekdays as w (w)}<span class="py-1.5 text-overline text-muted-foreground">{w}</span
				>{/each}
		</div>
		<div
			class="mx-4 mb-4 grid min-h-0 flex-1 grid-cols-7 gap-px overflow-auto bg-border p-px"
			style:grid-template-rows="repeat({cells.length / 7}, minmax(6rem, 1fr))"
		>
			{#each cells as d (d.getTime())}
				{@const list = monthEvents.get(dayStamp(d)) ?? []}
				<div
					class={cn(
						'flex min-w-0 flex-col gap-0.5 overflow-hidden bg-surface-active p-1',
						isWeekend(d) && 'bg-surface-weekend',
						d.getMonth() !== at.getMonth() && 'bg-surface-subtle text-muted-foreground'
					)}
					data-day={d.getDate()}
				>
					<button
						type="button"
						class={cn(
							'grid size-6.5 place-items-center self-start rounded-full text-xs font-semibold hover:bg-accent',
							sameDay(d, now) && 'bg-brand text-brand-foreground hover:bg-brand'
						)}
						onclick={() => {
							go(d);
							pick('day');
						}}>{d.getDate()}</button
					>
					{#each list.slice(0, MAX_PILLS) as e (e.id)}
						<button
							type="button"
							class="flex min-w-0 items-center gap-1 rounded-full bg-surface-event-chip px-1.5 py-0.5 text-left text-foreground hover:brightness-95"
							onclick={() => on_event_click?.(e)}
							data-event={e.id}
						>
							<span
								class="size-1.25 shrink-0 rounded-full"
								style:background={e.color ?? 'var(--color-brand)'}
							></span>
							<span class="min-w-0 flex-1">{@render body(e, 'pill')}</span>
						</button>
					{/each}
					{#if list.length > MAX_PILLS}<button
							type="button"
							class="rounded-sm px-1.5 text-left text-tiny font-medium text-muted-foreground hover:bg-accent"
							onclick={() => {
								go(d);
								pick('day');
							}}>{t('more').replace('{n}', String(list.length - MAX_PILLS))}</button
						>{/if}
				</div>
			{/each}
		</div>
	{:else}
		{#if strip}
			<div
				class="grid shrink-0 grid-cols-7 border-b px-2 py-1"
				data-calendar-strip
				{...weekStripRadio.root_attrs()}
				aria-label={title}
			>
				{#each week as d (d.getTime())}
					{@const dayKey = String(d.getTime())}
					<button
						{...weekStripRadio.item_attrs(dayKey)}
						{@attach weekStripRadio.item(dayKey)}
						class={cn(
							'flex flex-col items-center gap-0.5 rounded-md py-1 [--hit-target:0px]',
							sameDay(d, at) && 'bg-accent'
						)}
						aria-pressed={sameDay(d, at)}
					>
						<span class="text-tiny text-muted-foreground"
							>{d.toLocaleDateString(locale, { weekday: 'short' })}</span
						>
						<span
							class={cn(
								'grid size-6 place-items-center rounded-full text-xs font-semibold',
								sameDay(d, now) && 'bg-brand text-brand-foreground'
							)}>{d.getDate()}</span
						>
					</button>
				{/each}
			</div>
		{/if}
		<div
			bind:this={scroller}
			class={cn('min-h-0 flex-1 overflow-auto overscroll-contain [overflow-anchor:none]', !compact && 'mx-4 mb-4')}
			data-calendar-scroll
		>
			<div class="relative" style:min-width="calc(3.5rem + {n * col_width}px)">
				<!-- the day headings and the all-day band stay pinned above the scrolling grid -->
				<div class="sticky top-0 z-20 border-b bg-card">
					{#if !strip}<div class="flex">
							<div class="w-14 shrink-0"></div>
							{#each days as d (d.getTime())}
								<div
									class={cn(
										'flex flex-1 flex-col items-center py-1.5',
										isWeekend(d) && 'bg-surface-weekend'
									)}
								>
									<span
										class={cn(
											'text-xs font-medium',
											sameDay(d, now) ? 'text-brand-text' : 'text-muted-foreground'
										)}>{d.toLocaleDateString(locale, { weekday: 'short' })}</span
									>
									<span
										class={cn(
											'grid size-6.5 place-items-center rounded-full text-sm font-semibold',
											sameDay(d, now) && 'bg-brand text-brand-foreground'
										)}>{d.getDate()}</span
									>
								</div>
							{/each}
						</div>{/if}
					{#if barRows > 0}
						<div class="relative ml-14 border-t" style:height="{barRows * 22 + 4}px">
							{#each bars.filter((b) => b.row < barRows) as b (b.e.id)}
								{@const barEditable = !readonly && b.e.editable !== false}
								<button
									type="button"
									class={cn(
										'absolute flex h-5 items-center gap-1 rounded-full bg-surface-event-chip px-2 text-left text-foreground',
										!barEditable && 'border border-dashed border-muted-foreground/45 text-muted-foreground'
									)}
									data-event={b.e.id}
									data-event-locked={!barEditable || undefined}
									title={barEditable ? undefined : (b.e.locked_reason ?? 'Locked — cannot be edited')}
									style:left="calc({b.from} * 100% / {n} + 2px)"
									style:width="calc({b.span} * 100% / {n} - 4px)"
									style:top="{b.row * 22 + 2}px"
									onclick={() => on_event_click?.(b.e)}
								>
									<span
										class="size-1.25 shrink-0 rounded-full"
										style:background={b.e.color ?? 'var(--color-brand)'}
									></span>
									<span class="min-w-0 flex-1">{@render body(b.e, 'bar')}</span>
									{#if !barEditable}
										<Icon icon="lucide:lock" class="text-muted-foreground size-2.5 shrink-0" />
									{/if}
								</button>
							{/each}
						</div>
					{/if}
				</div>
				<div class="flex">
					<div
						class="sticky left-0 z-10 w-14 shrink-0 bg-card select-none"
						style:height="{height}px"
					>
						<!-- each label centred on its hour line; the first sits below the top edge -->
						{#each Array.from({ length: end_hour - start_hour }, (_, i) => i) as i (i)}
							<span
								class="absolute right-2 font-mono text-tiny leading-none text-muted-foreground tabular-nums {i >
								0
									? '-translate-y-1/2'
									: ''}"
								style:top="{i * hour_height + (i === 0 ? 2 : 0)}px"
								>{String(start_hour + i).padStart(2, '0')}:00</span
							>
						{/each}
					</div>
					<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
					<div
						bind:this={grid}
						{@attach dragGesture({ mode: 'create' })}
						data-calendar-grid
						class={cn(
							'relative flex-1 bg-surface-active select-none',
							!readonly && !touch.current && 'touch-none cursor-crosshair'
						)}
						style:height="{height}px"
						onclick={tapSlot}
					>
						{#each columns as column, col (column.day.getTime())}
							{@const d = column.day}
							<div
								class={cn(
									'pointer-events-none absolute inset-y-0 border-l border-border',
									isWeekend(d) && 'bg-surface-weekend',
									sameDay(d, now) && !isWeekend(d) && 'bg-brand/10'
								)}
								style:left="calc({col} * 100% / {n})"
								style:width="calc(100% / {n})"
								style:background-image="repeating-linear-gradient(to bottom, var(--color-border) 0
								1px, transparent 1px {hour_height}px)"
							></div>
							{#each column.events as e (e.id)}
								{@const l = column.lanes.get(e.id) ?? { lane: 0, of: 1 }}
								{@const top = px(e.start, d)}
								{@const editable = !readonly && e.editable !== false}
								<div
									class={cn(
										'absolute overflow-hidden rounded-md border bg-card text-left transition-colors hover:border-input',
										editable
											? 'cursor-grab active:cursor-grabbing'
											: 'border-muted-foreground/35 bg-muted/25 text-muted-foreground cursor-default border-dashed',
										drag !== null && drag.mode !== 'create' && drag.event.id === e.id && 'opacity-40'
									)}
									style:top="{top}px"
									style:height="{Math.max(12, px(e.end, d) - top)}px"
									style:left="calc(({col} + {l.lane / l.of}) * 100% / {n} + 2px)"
									style:width="calc(100% / {n * l.of} - 4px)"
									role="button"
									tabindex="0"
									title={editable ? undefined : (e.locked_reason ?? 'Locked — cannot be moved or resized')}
									data-event={e.id}
									data-event-locked={!editable || undefined}
									{@attach dragGesture({ mode: 'move', event: e })}
									onclick={() => {
										if (!suppressClick) on_event_click?.(e);
									}}
									onkeydown={(k) => {
										if (k.key === 'Enter' || k.key === ' ') {
											k.preventDefault();
											on_event_click?.(e);
										}
									}}
								>
									<div class="h-0.75" style:background={e.color ?? 'var(--color-brand)'}></div>
									<div class={cn('min-w-0 px-1.5 py-1', !editable && 'pr-5')}>{@render body(e, 'box')}</div>
									{#if !editable}
										<Icon
											icon="lucide:lock"
											class="text-muted-foreground pointer-events-none absolute top-1.5 right-1.5 size-3"
										/>
									{/if}
									{#if editable && !touch.current}
										<div
											class="absolute inset-x-0 bottom-0 h-2.5 cursor-s-resize hover:bg-brand/10"
											{@attach dragGesture({ mode: 'resize', event: e })}
										></div>
									{/if}
								</div>
							{/each}
							{#if sameDay(d, now)}
								{@const top = px(now, d)}
								{#if top >= 0 && top <= height}
									<div
										class="pointer-events-none absolute z-10 h-px bg-brand"
										style:top="{top}px"
										style:left="calc({col} * 100% / {n})"
										style:width="calc(100% / {n})"
									>
										<span class="absolute -top-1 -left-1 size-2 rounded-full bg-brand"></span>
									</div>
								{/if}
							{/if}
						{/each}
						{#if preview && drag}
							<div
								class="pointer-events-none absolute z-30 rounded-md border-2 border-dashed border-brand bg-brand/15 opacity-50"
								style:top="{preview.top}px"
								style:height="{preview.h}px"
								style:left="calc({drag.col} * 100% / {n} + 2px)"
								style:width="calc(100% / {n} - 4px)"
							></div>
						{/if}
					</div>
				</div>
			</div>
		</div>
	{/if}
</div>
