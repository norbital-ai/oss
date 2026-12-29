// A calendar and the date inputs read the workspace's clock, whatever zone their viewer's browser is in.
import './dom.ts';
import { resetLocalTimeZone } from '@internationalized/date';
import { Layer, ManagedRuntime } from 'effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount_edge } from '../src/effect/index.ts';
import EventCalendar, {
	type EventCalendarProps
} from '../src/event-calendar/event-calendar.svelte';
import type { KindsHost } from '../src/kinds/context.ts';
import DateInput, { type DateInputProps } from '../src/kinds/date-input.svelte';
import type { Value } from '../src/kinds/kind.ts';
import PeriodInput from '../src/kinds/period-input.svelte';
import { bare_ctx } from './bare-ctx.ts';
import { committed, single_act } from './act-envelope.ts';
import { element } from './elements.ts';
import { viewFixture, type ReadOptions } from './view-fixture.ts';

const workspace = { locale: 'en-US', zone: 'Asia/Singapore' };
const ctx = bare_ctx(workspace);
const closing: (() => Promise<void>)[] = [];
beforeEach(() => {
	vi.stubEnv('TZ', 'America/Los_Angeles');
	// happy-dom lays nothing out: a calendar narrower than a desk's is a phone's
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1024);
	resetLocalTimeZone();
	// without the browser's own zone every case here passes by itself
	expect(new Date(2026, 6, 1).toISOString()).toBe('2026-07-01T07:00:00.000Z');
});
afterEach(async () => {
	for (const close of closing.splice(0).reverse()) await close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetLocalTimeZone();
});
/** 07:30 on 1 July in Singapore, 16:30 on 30 June in Los Angeles. */
const onJuly1 = () => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-30T23:30:00Z') });
const settle = async () => {
	for (let i = 0; i < 4; i++) {
		flushSync();
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	flushSync();
};
function calendar(props: EventCalendarProps) {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(EventCalendar, { target, props });
	closing.push(() => unmount(view));
	flushSync();
	return target;
}
/** The days of the month view that hold the event. */
const daysOf = (target: HTMLElement, id: string) =>
	[...target.querySelectorAll(`[data-event="${id}"]`)].map((pill) =>
		pill.closest('[data-day]')?.getAttribute('data-day')
	);
// 09:00–10:00 on Wednesday 1 July in Singapore, the evening of 30 June in Los Angeles
const standup = {
	id: 'standup',
	title: 'Stand-up',
	start: new Date('2026-07-01T01:00:00Z'),
	end: new Date('2026-07-01T02:00:00Z')
};
// 22:00 on 30 June to 02:00 on 1 July in Singapore, one morning in Los Angeles
const night = {
	id: 'night',
	title: 'Night shift',
	start: new Date('2026-06-30T14:00:00Z'),
	end: new Date('2026-06-30T18:00:00Z')
};
// a day has no zone: the `Date`s that read 1 July
const holiday = () => ({
	id: 'holiday',
	title: 'Holiday',
	start: new Date(2026, 6, 1),
	end: new Date(2026, 6, 2),
	all_day: true
});
/** The day grid of 1 July, its hours 56 px apart. */
const day = (target: HTMLElement) => {
	const grid = element<HTMLElement>(target, '[data-calendar-grid]');
	vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 700, 24 * 56));
	return grid;
};
const pointer = (type: string, hour: number) =>
	new PointerEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: hour * 56 });
const drag = (from: Element, start: number, end: number) => {
	from.dispatchEvent(pointer('pointerdown', start));
	window.dispatchEvent(pointer('pointermove', end));
	window.dispatchEvent(pointer('pointerup', end));
};

it('a timed event stands on the workspace day and hour', () => {
	const target = calendar({ ctx, events: [standup], view: 'day', date: new Date(2026, 6, 1) });
	expect(target.textContent).toContain('Wednesday, July 1');
	const box = element<HTMLElement>(target, '[data-event="standup"]');
	expect([box.style.top, box.style.height]).toEqual(['504px', '56px']);
	expect(box.textContent).toContain('09:00 – 10:00');
});

it("the browser's own clock change moves nothing", () => {
	// Los Angeles skips 02:00–03:00 on 8 March
	const at = (hour: string) => new Date(`2026-03-08T${hour}:00:00+08:00`);
	const events = ['02', '09'].map((hour) => ({
		id: hour,
		title: hour,
		start: at(hour),
		end: new Date(at(hour).getTime() + 3_600_000)
	}));
	const target = calendar({ ctx, events, view: 'day', date: new Date(2026, 2, 8) });
	expect(
		events.map(({ id }) => element<HTMLElement>(target, `[data-event="${id}"]`).style.top)
	).toEqual(['112px', '504px']);
});

it('the days, and the edges of what spans them, are the workspace days', async () => {
	const events = [standup, night, holiday()];
	const month = calendar({ ctx, events, view: 'month', date: new Date(2026, 6, 1) });
	expect(daysOf(month, 'standup')).toEqual(['1']);
	expect(daysOf(month, 'night')).toEqual(['30', '1']);
	expect(daysOf(month, 'holiday')).toEqual(['1']);

	const week = calendar({ ctx, events, view: 'week', date: new Date(2026, 6, 1) });
	expect(week.textContent).toContain('Jun 29 – Jul 5');
	// midnight falls inside the night shift, so it is a bar from Tuesday
	expect(element<HTMLElement>(week, '[data-event="night"]').style.left).toContain('1 * 100% / 7');
	expect(element<HTMLElement>(week, '[data-event="holiday"]').style.left).toContain('2 * 100% / 7');

	const timeline = calendar({
		ctx,
		events: [standup],
		view: 'timeline',
		date: new Date(2026, 6, 1)
	});
	// two days and nine hours into the week
	expect(
		Number.parseFloat(element<HTMLElement>(timeline, '[data-event="standup"]').style.left)
	).toBeCloseTo((57 / 168) * 100);
});

it('opens on the workspace today, with its hour, and Today returns there', () => {
	onJuly1();
	const on_date_change = vi.fn();
	const target = calendar({ ctx, events: [], view: 'day', on_date_change });
	expect(target.textContent).toContain('Wednesday, July 1');
	expect(element<HTMLElement>(target, '[data-calendar-grid] .h-px').style.top).toBe('420px');
	expect(element<HTMLElement>(target, '[data-calendar-scroll]').scrollTop).toBe(6 * 56);
	element(target, '[aria-label="Next"]').click();
	flushSync();
	expect(target.textContent).toContain('Thursday, July 2');
	expect(on_date_change).toHaveBeenLastCalledWith(new Date(2026, 6, 2));
	[...target.querySelectorAll('button')].find((button) => button.textContent === 'Today')?.click();
	flushSync();
	expect(target.textContent).toContain('Wednesday, July 1');
	expect(on_date_change).toHaveBeenLastCalledWith(new Date(2026, 6, 1));
});

it('creates, moves and resizes to the instants the workspace hours name', () => {
	const on_event_create = vi.fn(),
		on_event_move = vi.fn();
	const target = calendar({
		ctx,
		events: [standup],
		view: 'day',
		date: new Date(2026, 6, 1),
		on_event_create,
		on_event_move
	});
	const grid = day(target);
	drag(grid, 12, 13);
	expect(on_event_create).toHaveBeenCalledWith({
		start: new Date('2026-07-01T04:00:00Z'),
		end: new Date('2026-07-01T05:00:00Z')
	});
	const box = element<HTMLElement>(target, '[data-event="standup"]');
	drag(box, 9, 10);
	expect(on_event_move).toHaveBeenLastCalledWith(
		standup,
		new Date('2026-07-01T02:00:00Z'),
		new Date('2026-07-01T03:00:00Z')
	);
	drag(element(box, '.cursor-s-resize'), 10, 11);
	expect(on_event_move).toHaveBeenLastCalledWith(
		standup,
		standup.start,
		new Date('2026-07-01T03:00:00Z')
	);
});

it('a model calendar reads, edits and creates in the workspace zone', async () => {
	closing.push(mount_edge(ManagedRuntime.make(Layer.empty)));
	const catalog: NonNullable<KindsHost['catalog']> = {
		shifts: {
			label: ['title'],
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				starts_at: { kind: 'instant' },
				ends_at: { kind: 'instant' },
				whole_day: { kind: 'bool' }
			},
			create: { columns: ['title', 'starts_at', 'ends_at'] },
			update: { columns: ['title', 'starts_at', 'ends_at'] },
			grants: { create: 'allow', update: 'allow', delete: 'allow' }
		}
	};
	const reads: ReadOptions['where'][] = [];
	const acts: ReturnType<typeof single_act>[] = [];
	const row = (id: string, starts_at: string, ends_at: string, whole_day = false) => ({
		id,
		revision: 1,
		title: id,
		starts_at,
		ends_at,
		whole_day
	});
	const { fuselage } = await viewFixture({
		catalog,
		read: (_model, options) => {
			reads.push(options.where);
			return {
				rows: [
					row('timed', '2026-07-01T01:00:00.000Z', '2026-07-01T02:00:00.000Z'),
					// all of 1 July in Singapore
					row('whole', '2026-06-30T16:00:00.000Z', '2026-07-01T16:00:00.000Z', true)
				],
				next: null
			};
		},
		act: (body) => {
			acts.push(single_act(body));
			return committed(body);
		}
	});
	const target = calendar({
		ctx: { ui: { fuselage, kinds: { ...workspace, catalog } } },
		of: 'shifts',
		start: 'starts_at',
		end: 'ends_at',
		all_day: 'whole_day',
		view: 'month',
		views: ['day', 'month'],
		// 02:00 on 1 July in Singapore
		initial_date: '2026-06-30T18:00:00Z'
	});
	await settle();
	expect(target.textContent).toContain('July 2026');
	expect(reads.at(-1)).toEqual({
		starts_at: { lt: '2026-08-02T16:00:00.000Z' },
		ends_at: { gt: '2026-06-28T16:00:00.000Z' }
	});
	expect(daysOf(target, 'timed')).toEqual(['1']);
	expect(daysOf(target, 'whole')).toEqual(['1']);

	element(target, '[data-event="timed"]').click();
	await settle();
	expect([
		element<HTMLInputElement>(target, '[data-event-popover-start]').value,
		element<HTMLInputElement>(target, '[data-event-popover-end]').value
	]).toEqual(['2026-07-01T09:00', '2026-07-01T10:00']);
	element(target, '[data-event-popover-save]').click();
	await settle();
	expect(acts.at(-1)).toMatchObject({
		callable: 'shifts.update',
		input: [{ set: { starts_at: '2026-07-01T01:00:00.000Z', ends_at: '2026-07-01T02:00:00.000Z' } }]
	});

	element(target, '[data-day="1"] > button').click();
	await settle();
	drag(day(target), 12, 13);
	await settle();
	expect(element<HTMLInputElement>(target, '[data-event-popover-start]').value).toBe(
		'2026-07-01T12:00'
	);
	element(target, '[data-event-popover-save]').click();
	await settle();
	expect(acts.at(-1)).toMatchObject({
		callable: 'shifts.create',
		input: [{ starts_at: '2026-07-01T04:00:00.000Z', ends_at: '2026-07-01T05:00:00.000Z' }]
	});
});

it("a date picker's calendars mark the workspace today", async () => {
	onJuly1();
	const target = document.body.appendChild(document.createElement('div'));
	for (const of of ['date', 'month'] as const) {
		const view = mount(DateInput, { target, props: { ctx, value: null, of, on_change: () => {} } });
		flushSync();
		element(target, of === 'date' ? '[data-segment="trigger"]' : '[data-unit-picker]').click();
		await settle();
		const today = element<HTMLElement>(
			document,
			of === 'date' ? '[data-today]' : '[data-unit].font-semibold'
		);
		expect(today.dataset['value'] ?? today.dataset['unit']).toBe('2026-07-01');
		await unmount(view);
	}
});

/** A date input over a value it saves to, and the value. */
function date({ value = null, ...props }: Partial<DateInputProps>) {
	const saved = new SvelteMap([['value', value]]);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(DateInput, {
		target,
		props: {
			ctx,
			of: 'instant',
			...props,
			get value() {
				return saved.get('value') ?? null;
			},
			on_change: (next) => void saved.set('value', next)
		}
	});
	closing.push(() => unmount(view));
	flushSync();
	return { target, value: () => saved.get('value') };
}
function period(value: Value = null) {
	const saved = new SvelteMap([['value', value]]);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(PeriodInput, {
		target,
		props: {
			ctx,
			of: 'instant',
			get value() {
				return saved.get('value') ?? null;
			},
			on_change: (next) => void saved.set('value', next)
		}
	});
	closing.push(() => unmount(view));
	flushSync();
	return { target, value: () => saved.get('value') };
}
const segments = (target: HTMLElement, part: string) => [
	...target.querySelectorAll<HTMLElement>(`[data-segment="${part}"]`)
];
const press = (segment: HTMLElement | undefined, keys: readonly string[]) => {
	for (const key of keys) {
		segment?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
		flushSync();
	}
};
/** Types 1 July 2026 at `time` into the field (a period's `nth`). */
function type(target: HTMLElement, time: string, nth = 0) {
	const [hour = '', minute = ''] = time.split(':');
	for (const [part, text] of Object.entries({ month: '07', day: '01', year: '2026', hour, minute }))
		press(segments(target, part)[nth], [...text]);
}
const reads = (target: HTMLElement, nth = 0) =>
	['month', 'day', 'year', 'hour', 'minute'].map((part) =>
		segments(target, part)[nth]?.textContent.trim()
	);

it('an instant typed into an empty field, and typed again once cleared, is the workspace time', () => {
	const { target, value } = date({});
	type(target, '09:00');
	expect(value()).toBe('2026-07-01T01:00:00.000Z');
	expect(reads(target)).toEqual(['07', '01', '2026', '09', '00']);
	press(segments(target, 'minute')[0], ['Backspace']);
	expect(value()).toBeNull();
	type(target, '23:30');
	expect(value()).toBe('2026-07-01T15:30:00.000Z');
	press(segments(target, 'hour')[0], ['ArrowDown']);
	expect(value()).toBe('2026-07-01T14:30:00.000Z');
	expect(reads(target)).toEqual(['07', '01', '2026', '22', '30']);
});

it('a typed instant snaps to its precision and stops at its bounds in the workspace zone', () => {
	const hour = date({ precision: 'hour' });
	type(hour.target, '09');
	expect(hour.value()).toBe('2026-07-01T01:00:00.000Z');
	const day = date({ precision: 'day' });
	type(day.target, '');
	expect(day.value()).toBe('2026-06-30T16:00:00.000Z');
	const bounded = date({ min: '2026-07-01T02:00:00.000Z' });
	type(bounded.target, '09:00');
	expect(bounded.value()).toBe('2026-07-01T02:00:00.000Z');
});

it('an arrow in an empty field starts from the workspace today', () => {
	onJuly1();
	for (const [of, precision, stored] of [
		['date', undefined, '2026-07-01'],
		['instant', 'day', '2026-06-30T16:00:00.000Z'],
		['instant', 'minute', '2026-06-30T16:00:00.000Z']
	] as const) {
		const { target, value } = date({ of, ...(precision === undefined ? {} : { precision }) });
		press(segments(target, 'day')[0], ['ArrowUp']);
		expect(value()).toBe(stored);
	}
});

it('a day picked on the calendar is the workspace day, at the time already typed', async () => {
	onJuly1();
	const { target, value } = date({});
	const pick = async (day: string) => {
		element(target, '[data-segment="trigger"]').click();
		await settle();
		element(document, `[data-value="${day}"][role="button"]`).click();
		await settle();
	};
	await pick('2026-07-01');
	expect(value()).toBe('2026-06-30T16:00:00.000Z');
	press(segments(target, 'hour')[0], ['0', '9']);
	await pick('2026-07-02');
	expect(value()).toBe('2026-07-02T01:00:00.000Z');
});

it('each end of a period is typed in the workspace zone, in either order', () => {
	const first = period();
	type(first.target, '09:00', 0);
	expect(first.value()).toEqual({ start: '2026-07-01T01:00:00.000Z', end: null });
	type(first.target, '17:00', 1);
	expect(first.value()).toEqual({
		start: '2026-07-01T01:00:00.000Z',
		end: '2026-07-01T09:00:00.000Z'
	});
	press(segments(first.target, 'hour')[1], ['Backspace']);
	expect(first.value()).toEqual({ start: '2026-07-01T01:00:00.000Z', end: null });
	type(first.target, '18:00', 1);
	expect(first.value()).toEqual({
		start: '2026-07-01T01:00:00.000Z',
		end: '2026-07-01T10:00:00.000Z'
	});
	// the start, cleared and typed again, leaves the end as it was
	press(segments(first.target, 'hour')[0], ['Backspace']);
	expect(first.value()).toEqual({ start: null, end: '2026-07-01T10:00:00.000Z' });
	expect(reads(first.target, 1)).toEqual(['07', '01', '2026', '18', '00']);
	type(first.target, '08:00', 0);
	expect(first.value()).toEqual({
		start: '2026-07-01T00:00:00.000Z',
		end: '2026-07-01T10:00:00.000Z'
	});
	const last = period();
	type(last.target, '17:00', 1);
	expect(last.value()).toEqual({ start: null, end: '2026-07-01T09:00:00.000Z' });
	type(last.target, '09:00', 0);
	expect(last.value()).toEqual({
		start: '2026-07-01T01:00:00.000Z',
		end: '2026-07-01T09:00:00.000Z'
	});
});

it("a period's time wheels rest on the workspace hour and pick in its zone", async () => {
	onJuly1();
	const { target, value } = period();
	element(target, '[aria-label="Pick times"]').click();
	await settle();
	for (const [which, hour] of [
		['start', '9'],
		['end', '17']
	] as const) {
		element(
			document,
			`[data-period-end="${which}"] [data-wheel="hour"] [data-value="${hour}"]`
		).click();
		await settle();
	}
	expect(value()).toEqual({ start: '2026-07-01T01:00:00.000Z', end: '2026-07-01T09:00:00.000Z' });
});
