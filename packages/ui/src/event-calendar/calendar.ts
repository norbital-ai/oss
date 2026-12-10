// The event calendar's date arithmetic. Its grid is days and wall times in the workspace's zone; an event's instants are
// placed on it once (`place`), and a drag's wall times leave it as instants.
import {
	CalendarDateTime,
	endOfMonth,
	fromDate,
	getDayOfWeek,
	isSameDay,
	startOfMonth,
	startOfWeek,
	toCalendarDate,
	toCalendarDateTime,
	type CalendarDate,
	type DateValue
} from '@internationalized/date';
/** An `EventCalendar` view: one day, a week, a month, or a horizontal resource timeline (Gantt). */
export type CalendarView = 'day' | 'week' | 'month' | 'timeline';
/** One horizontal swimlane resource in `EventCalendar`'s `'timeline'` view. */
export type CalendarResource = {
	readonly id: string;
	readonly label: string;
	readonly sublabel?: string;
};
/** One calendar event: id, start and end, title, all-day flag, accent colour, optional resource, and whether it may be moved. */
export type CalendarEvent = {
	/** The caller's key, handed back in callbacks. */
	id: string | number;
	/** An instant, drawn in the workspace's zone; an `all_day` event's is the day the `Date` reads (`new Date(2026, 6, 1)`). */
	start: Date;
	/** An event starting and ending on one day is a timed box; otherwise it is a bar. */
	end: Date;
	title: string;
	/** Optional swimlane resource id when using `'timeline'` view. */
	resource?: string;
	/** A bar in the all-day band whatever its times. */
	all_day?: boolean;
	/** A CSS colour for the event's accent; the brand colour by default. */
	color?: string;
	/** `false` locks a timed event against moving and resizing; `locked_reason` is its tooltip. */
	editable?: boolean;
	locked_reason?: string;
};
/** Where an event is drawn: a timed `box`, an all-day or multi-day `bar`, or a month cell's `pill`. */
export type EventRenderContext = { view: CalendarView; mode: 'box' | 'bar' | 'pill' };
/** The time range a drag on empty grid selected, for creating an event. */
export type CreateSlot = { start: Date; end: Date };

/** An event on the grid: the wall times of its edges, and the last day it is on (the day before, when it ends at midnight). */
export type PlacedEvent = {
	readonly event: CalendarEvent;
	readonly start: CalendarDateTime;
	readonly end: CalendarDateTime;
	readonly last: CalendarDate;
};

/** What a `Date` reads by itself: a day, which has no zone. */
export const localTime = (d: Date) =>
	new CalendarDateTime(
		d.getFullYear(),
		d.getMonth() + 1,
		d.getDate(),
		d.getHours(),
		d.getMinutes()
	);
/** The `Date` that reads `d`. */
export function localDate(d: DateValue): Date {
	const at = toCalendarDateTime(d);
	return new Date(at.year, at.month - 1, at.day, at.hour, at.minute);
}
/** What the clock in `zone` reads at an instant. */
export const zoneTime = (d: Date, zone: string) => toCalendarDateTime(fromDate(d, zone));
/** An event's edges on the workspace's clock. */
export function place(event: CalendarEvent, zone: string): PlacedEvent {
	const at = (d: Date) => (event.all_day === true ? localTime(d) : zoneTime(d, zone));
	const start = at(event.start),
		end = at(event.end);
	const last = end.subtract({ milliseconds: 1 });
	return { event, start, end, last: toCalendarDate(last.compare(start) < 0 ? start : last) };
}
export const isWeekend = (d: CalendarDate) => getDayOfWeek(d, 'en', 'mon') > 4;
/** The Monday of `d`'s week. */
const monday = (d: CalendarDate) => startOfWeek(d, 'en', 'mon');
/** A timed box when the event starts and ends on one day; otherwise a bar across the all-day band. */
export const isTimed = (p: PlacedEvent) => p.event.all_day !== true && isSameDay(p.start, p.end);
/** The first day shown by `view` around `date`. */
export const viewStart = (view: CalendarView, date: CalendarDate) =>
	view === 'day' ? date : monday(date);
/** `date` moved one view back or forward. */
export function step(view: CalendarView, date: CalendarDate, by: -1 | 1): CalendarDate {
	if (view !== 'month') return date.add({ days: by * (view === 'day' ? 1 : 7) });
	return startOfMonth(date).add({ months: by });
}
/** Whole weeks, Monday first, covering `date`'s month. */
export function monthGrid(date: CalendarDate): CalendarDate[] {
	const last = endOfMonth(date);
	const days: CalendarDate[] = [];
	for (
		let d = monday(startOfMonth(date));
		d.compare(last) <= 0 || days.length % 7 !== 0;
		d = d.add({ days: 1 })
	)
		days.push(d);
	return days;
}
/** Events overlapping `day` (any part of it). */
export const onDay = (events: readonly PlacedEvent[], day: CalendarDate) =>
	events.filter((p) => day.compare(p.start) >= 0 && day.compare(p.last) <= 0);
/**
 * Side-by-side lanes for overlapping timed events: each event's lane, and the lane count of the cluster it overlaps
 * with, so a cluster shares its column's width and a lone event takes all of it.
 */
type Lane = { lane: number; of: number };
export function lanes(events: readonly CalendarEvent[]): Map<CalendarEvent['id'], Lane> {
	const sorted = [...events].sort(
		(a, b) => a.start.getTime() - b.start.getTime() || b.end.getTime() - a.end.getTime()
	);
	const out = new Map<CalendarEvent['id'], Lane>();
	let cluster: Lane[] = [],
		ends: number[] = [],
		clusterEnd = -Infinity;
	const close = () => {
		for (const placement of cluster) placement.of = ends.length;
		cluster = [];
		ends = [];
	};
	for (const e of sorted) {
		if (e.start.getTime() >= clusterEnd) close();
		let lane = ends.findIndex((end) => end <= e.start.getTime());
		if (lane === -1) lane = ends.length;
		ends[lane] = e.end.getTime();
		clusterEnd = Math.max(clusterEnd, e.end.getTime());
		const placement = { lane, of: 0 };
		out.set(e.id, placement);
		cluster.push(placement);
	}
	close();
	return out;
}
/** `HH:MM`, 24-hour. */
export const clock = (t: CalendarDateTime) => t.toString().slice(11, 16);
/** Visible half-open `[start, end)` range for `view` around `date`. */
export function viewRange(
	view: CalendarView,
	date: CalendarDate
): { readonly start: CalendarDate; readonly end: CalendarDate } {
	if (view === 'month') {
		const start = monday(startOfMonth(date));
		return { start, end: start.add({ days: monthGrid(date).length }) };
	}
	const start = viewStart(view, date);
	return { start, end: start.add({ days: view === 'day' ? 1 : 7 }) };
}
