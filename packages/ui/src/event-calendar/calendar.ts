// The event calendar's date arithmetic, in the viewer's local time (a calendar grid is what the wall clock shows).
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

const DAY = 86_400_000;
export const addDays = (d: Date, n: number) => {
	const x = new Date(d);
	x.setDate(x.getDate() + n);
	return x;
};
export const sameDay = (a: Date, b: Date) =>
	a.getFullYear() === b.getFullYear() &&
	a.getMonth() === b.getMonth() &&
	a.getDate() === b.getDate();
export const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
/** Monday 00:00 of `d`'s week. */
function startOfWeek(d: Date): Date {
	const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
	return addDays(x, -((x.getDay() + 6) % 7));
}
/** A timed box when the event starts and ends on one day; otherwise a bar across the all-day band. */
export const isTimed = (e: CalendarEvent) =>
	e.all_day !== true && sameDay(e.start, e.end) && e.end.getTime() - e.start.getTime() < DAY;
/** The first day shown by `view` around `date`. */
export const viewStart = (view: CalendarView, date: Date) =>
	view === 'day'
		? new Date(date.getFullYear(), date.getMonth(), date.getDate())
		: startOfWeek(date);
/** `date` moved one view back or forward. */
export function step(view: CalendarView, date: Date, by: -1 | 1): Date {
	if (view !== 'month') return addDays(date, by * (view === 'day' ? 1 : 7));
	return new Date(date.getFullYear(), date.getMonth() + by, 1);
}
/** Whole weeks, Monday first, covering `date`'s month. */
export function monthGrid(date: Date): Date[] {
	const first = startOfWeek(new Date(date.getFullYear(), date.getMonth(), 1));
	const last = new Date(date.getFullYear(), date.getMonth() + 1, 0);
	const days: Date[] = [];
	for (let d = first; d <= last || days.length % 7 !== 0; d = addDays(d, 1)) days.push(d);
	return days;
}
/** Events overlapping `day` (any part of it). */
export const onDay = (events: readonly CalendarEvent[], day: Date) => {
	const from = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
	return events.filter(
		(e) => (e.start.getTime() < from + DAY && e.end.getTime() > from) || sameDay(e.start, day)
	);
};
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
export const clock = (d: Date) =>
	`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
/** Visible half-open `[start, end)` range for `view` around `date`. */
export function viewRange(view: CalendarView, date: Date): { readonly start: Date; readonly end: Date } {
	if (view === 'month') {
		const cells = monthGrid(date);
		const first = cells[0] ?? new Date(date.getFullYear(), date.getMonth(), 1);
		const last = cells.at(-1) ?? new Date(date.getFullYear(), date.getMonth() + 1, 0);
		return { start: first, end: addDays(last, 1) };
	}
	const start = viewStart(view, date);
	return { start, end: addDays(start, view === 'day' ? 1 : 7) };
}
/** Formats a `Date` as local `YYYY-MM-DD`. */
export const formatLocalDate = (d: Date): string =>
	`${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Formats a `Date` as local `YYYY-MM-DDTHH:MM` for `<input type="datetime-local">`. */
export const formatDateTimeInput = (d: Date): string =>
	`${formatLocalDate(d)}T${clock(d)}`;
/** Parses an ISO instant, local `YYYY-MM-DDTHH:MM`, or `YYYY-MM-DD` string into a local `Date`. */
export function parseCalendarDate(raw: string): Date | null {
	const trimmed = raw.trim();
	if (trimmed === '') return null;
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (dateOnly !== null) {
		return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
	}
	const localDt = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
	if (localDt !== null) {
		return new Date(
			Number(localDt[1]),
			Number(localDt[2]) - 1,
			Number(localDt[3]),
			Number(localDt[4]),
			Number(localDt[5]),
			Number(localDt[6] ?? '0')
		);
	}
	const parsed = new Date(trimmed);
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}
