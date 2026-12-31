// Time ranges open on their times: wheels for the hour and minute, a day stepper per end, and an end at or before the
// start running into the next day.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, it as test, vi } from '@effect/vitest';
import {
	CalendarDate,
	parseZonedDateTime,
	resetLocalTimeZone,
	setLocalTimeZone,
	Time,
	type ZonedDateTime
} from '@internationalized/date';
import type { Component } from 'svelte';
import type { Value } from '@norbital-ai/store/kind';
import { element } from './elements.ts';
import { bare_ctx } from './bare-ctx.ts';
import { settle } from './settle.ts';
const { mount, unmount } = await import('svelte');
const { default: TimeRangeInput } = await import('../src/kinds/time-range-input.svelte');
const { follow, resting, withDay, withDays, withTime } =
	await import('../src/kinds/period-input.svelte');
const { wheelStep } = await import('../src/kinds/time-wheel.svelte');
const { reactive } = await import('./kinds-state.svelte.ts');

const at = (s: string, zone = 'Asia/Kuala_Lumpur') => parseZonedDateTime(`${s}[${zone}]`);
const text = (z: ZonedDateTime | undefined) => z?.toString().slice(0, 16);
const NOW = at('2026-12-01T14:37');

test('an end at or before the start runs into the next day; a later end stays', () => {
	const start = at('2026-12-01T22:00');
	assert.equal(text(follow(start, at('2026-12-01T06:00'))), '2026-12-02T06:00');
	assert.equal(text(follow(start, at('2026-12-01T22:00'))), '2026-12-02T22:00');
	assert.equal(text(follow(start, at('2026-11-20T23:30'))), '2026-12-01T23:30');
	assert.equal(text(follow(start, at('2026-12-01T23:00'))), '2026-12-01T23:00');
	assert.equal(text(follow(start, at('2026-12-03T05:00'))), '2026-12-03T05:00');
	assert.equal(follow(undefined, at('2026-12-01T06:00'))?.hour, 6);
});

test('a time picked keeps the end unless it no longer follows the start', () => {
	const ends = { start: at('2026-12-01T09:00'), end: at('2026-12-01T17:00') };
	const overnight = withTime(ends, 'end', new Time(6, 30), NOW);
	assert.deepEqual(
		[text(overnight.start), text(overnight.end)],
		['2026-12-01T09:00', '2026-12-02T06:30']
	);
	const earlier = withTime(ends, 'start', new Time(8, 15), NOW);
	assert.deepEqual(
		[text(earlier.start), text(earlier.end)],
		['2026-12-01T08:15', '2026-12-01T17:00']
	);
	const past = withTime(ends, 'start', new Time(18, 0), NOW);
	assert.deepEqual([text(past.start), text(past.end)], ['2026-12-01T18:00', '2026-12-02T17:00']);
	// a multi-day end keeps its day when the time moves past the start's
	const long = withTime(
		{ start: ends.start, end: at('2026-12-03T10:00') },
		'end',
		new Time(20, 0),
		NOW
	);
	assert.equal(text(long.end), '2026-12-03T20:00');
});

test('empty ends rest on this hour of today and an hour after the start', () => {
	const none = { start: undefined, end: undefined };
	assert.equal(text(resting(none, 'start', NOW)), '2026-12-01T14:00');
	assert.equal(text(resting(none, 'end', NOW)), '2026-12-01T15:00');
	assert.equal(
		text(resting({ start: at('2026-12-05T23:30'), end: undefined }, 'end', NOW)),
		'2026-12-06T00:30'
	);
	const first = withTime(none, 'end', new Time(7, 0), NOW);
	assert.deepEqual([first.start, text(first.end)], [undefined, '2026-12-01T07:00']);
	const started = withTime(none, 'start', new Time(22, 0), NOW);
	assert.deepEqual([text(started.start), started.end], ['2026-12-01T22:00', undefined]);
});

test('the start carries the end across days; the end moves alone and never before the start', () => {
	const ends = { start: at('2026-12-01T22:00'), end: at('2026-12-02T06:00') };
	const later = withDays(ends, 'start', 1, NOW);
	assert.deepEqual([text(later.start), text(later.end)], ['2026-12-02T22:00', '2026-12-03T06:00']);
	const earlier = withDays(ends, 'start', -1, NOW);
	assert.deepEqual(
		[text(earlier.start), text(earlier.end)],
		['2026-11-30T22:00', '2026-12-01T06:00']
	);
	assert.equal(text(withDays(ends, 'end', 1, NOW).end), '2026-12-03T06:00');
	// stepping the end back to the start's day would end before it began: it stays
	assert.equal(text(withDays(ends, 'end', -1, NOW).end), '2026-12-02T06:00');
	const picked = withDay(ends, 'start', new CalendarDate(2026, 12, 24), NOW);
	assert.deepEqual(
		[text(picked.start), text(picked.end)],
		['2026-12-24T22:00', '2026-12-25T06:00']
	);
	assert.equal(
		text(withDay(ends, 'end', new CalendarDate(2027, 1, 2), NOW).end),
		'2027-01-02T06:00'
	);
	assert.equal(
		text(withDay(ends, 'end', new CalendarDate(2026, 12, 1), NOW).end),
		'2026-12-02T06:00'
	);
});

test('a day stepped over a clock change keeps the wall time', () => {
	const ends = {
		start: at('2026-03-07T09:00', 'America/New_York'),
		end: at('2026-03-07T17:00', 'America/New_York')
	};
	const next = withDays(ends, 'start', 1, at('2026-03-07T08:00', 'America/New_York'));
	assert.deepEqual([text(next.start), text(next.end)], ['2026-03-08T09:00', '2026-03-08T17:00']);
	assert.equal(next.start?.offset, -4 * 3_600_000);
});

test('a wheel steps by key: up is later, page by a quarter or six hours, clamped at its ends', () => {
	const key = (k: string, shiftKey = false) => ({ key: k, shiftKey });
	assert.equal(wheelStep(key('ArrowUp'), 9, 23), 10);
	assert.equal(wheelStep(key('ArrowDown'), 9, 23), 8);
	assert.equal(wheelStep(key('ArrowDown'), 0, 23), 0);
	assert.equal(wheelStep(key('ArrowUp'), 23, 23), 23);
	assert.equal(wheelStep(key('PageUp'), 9, 23), 15);
	assert.equal(wheelStep(key('PageDown'), 10, 59), 0);
	assert.equal(wheelStep(key('PageUp'), 50, 59), 59);
	assert.equal(wheelStep(key('Home'), 30, 59), 0);
	assert.equal(wheelStep(key('End'), 30, 59), 59);
	assert.equal(wheelStep(key('ArrowLeft'), 30, 59), null);
	assert.equal(wheelStep(key('a'), 30, 59), null);
});

const mounted: (() => Promise<void>)[] = [];
// a picker names the year of a day outside the year it opens in: the day it opens on is fixed here
beforeEach(() => {
	setLocalTimeZone('Asia/Kuala_Lumpur');
	vi.setSystemTime(new Date('2026-12-15T04:00:00.000Z'));
});
afterEach(async () => {
	for (const dispose of mounted.splice(0)) await dispose();
	document.body.replaceChildren();
	resetLocalTimeZone();
	vi.useRealTimers();
});
async function show<Props extends Record<string, unknown>>(
	component: Component<Props>,
	props: Props
) {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(component, { target, props });
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return target;
}
const wheel = (end: 'start' | 'end', part: 'hour' | 'minute') =>
	element(document, `[data-period-end="${end}"] [data-wheel="${part}"]`);
const press = async (el: HTMLElement, key: string) => {
	el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
	await settle();
};

test('an instant range opens on its times: wheels and a day stepper for each end', async () => {
	const changes: Value[] = [];
	const props = reactive<{
		ctx: ReturnType<typeof bare_ctx>;
		of: 'instant';
		precision: 'minute';
		value: Value;
		on_change: (next: Value) => void;
	}>({
		ctx: bare_ctx({ locale: 'en-US' }),
		of: 'instant',
		precision: 'minute',
		value: { start: '2026-12-01T01:00:00.000Z', end: '2026-12-01T09:00:00.000Z' },
		on_change: (next: Value) => {
			changes.push(next);
			props.value = next;
		}
	});
	const target = await show(TimeRangeInput, props);
	element(target, '[aria-label="Pick times"]').click();
	await settle();
	assert.equal(element(document, '[data-period-day="start"]').textContent?.trim(), 'Tue, Dec 1');
	assert.equal(wheel('start', 'hour').getAttribute('aria-valuenow'), '9');
	assert.equal(wheel('end', 'hour').getAttribute('aria-valuenow'), '17');
	// 09:00 → 06:00 on the end's wheel ends the next morning
	element(wheel('end', 'hour'), '[data-value="6"]').click();
	await settle();
	assert.deepEqual(changes.at(-1), {
		start: '2026-12-01T01:00:00.000Z',
		end: '2026-12-01T22:00:00.000Z'
	});
	assert.equal(element(document, '[data-period-day="end"]').textContent?.trim(), 'Wed, Dec 2');
	await press(wheel('start', 'minute'), 'ArrowUp');
	assert.deepEqual(changes.at(-1), {
		start: '2026-12-01T01:01:00.000Z',
		end: '2026-12-01T22:00:00.000Z'
	});
	// the start's next day carries the end with it
	element(document, '[data-period-end="start"] [data-day-step="1"]').click();
	await settle();
	assert.deepEqual(changes.at(-1), {
		start: '2026-12-02T01:01:00.000Z',
		end: '2026-12-02T22:00:00.000Z'
	});
	// the end cannot step back to the start's day: 06:00 is before 09:01
	assert.equal(
		element<HTMLButtonElement>(document, '[data-period-end="end"] [data-day-step="-1"]').disabled,
		true
	);
	element(document, '[data-period-end="end"] [data-day-step="1"]').click();
	await settle();
	assert.deepEqual(changes.at(-1), {
		start: '2026-12-02T01:01:00.000Z',
		end: '2026-12-03T22:00:00.000Z'
	});
	assert.equal(
		element<HTMLButtonElement>(document, '[data-period-end="end"] [data-day-step="-1"]').disabled,
		false
	);
});

test('a day range keeps its calendar', async () => {
	const target = await show(TimeRangeInput, {
		ctx: bare_ctx(),
		of: 'instant',
		precision: 'day',
		value: { start: '2026-11-30T16:00:00.000Z', end: '2026-12-02T16:00:00.000Z' },
		on_change: () => {}
	});
	element(target, '[data-period-input]').click();
	await settle();
	assert.ok(document.querySelector('[role="grid"]'));
	assert.equal(document.querySelector('[data-wheel]'), null);
});

test('a clock range marks an overnight end and picks on its wheels', async () => {
	const changes: Value[] = [];
	const props = reactive<{
		ctx: ReturnType<typeof bare_ctx>;
		of: 'time';
		value: Value;
		on_change: (next: Value) => void;
	}>({
		ctx: bare_ctx(),
		of: 'time',
		value: { start: '22:00', end: '06:00' },
		on_change: (next: Value) => {
			changes.push(next);
			props.value = next;
		}
	});
	const target = await show(TimeRangeInput, props);
	assert.ok(target.querySelector('[data-overnight]'));
	element(target, '[aria-label="Pick times"]').click();
	await settle();
	const [from, to] = document.querySelectorAll<HTMLElement>(
		'[data-time-range-wheels] [data-time-wheel]'
	);
	assert.ok(from && to);
	await press(element(from, '[data-wheel="minute"]'), 'PageUp');
	assert.deepEqual(changes.at(-1), { start: '22:15', end: '06:00' });
	element(element(to, '[data-wheel="hour"]'), '[data-value="23"]').click();
	await settle();
	assert.deepEqual(changes.at(-1), { start: '22:15', end: '23:00' });
	assert.equal(target.querySelector('[data-overnight]'), null);
});
