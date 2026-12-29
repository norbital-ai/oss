import './dom.ts';
import { flushSync, mount, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import EventCalendar from '../src/event-calendar/event-calendar.svelte';
import { bare_ctx } from './bare-ctx.ts';

const at = new Date(2026, 10, 6, 9);
const events = [
	{ id: 'a', title: 'Present', start: at, end: new Date(2026, 10, 6, 17) },
	{ id: 'b', title: 'Public holiday', start: new Date(2026, 10, 9), end: new Date(2026, 10, 10) }
];
// happy-dom lays nothing out: a narrow calendar is told its width
const narrow = () => {
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
};

it('a narrow month lists the chosen day in full under its dots', () => {
	narrow();
	const on_event_click = vi.fn();
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(EventCalendar, {
		target,
		props: { ctx: bare_ctx(), events, view: 'month', date: at, on_event_click }
	});
	flushSync();
	expect(target.querySelector('[data-calendar-compact]')).not.toBeNull();
	const agenda = target.querySelector('[data-calendar-agenda]');
	expect(agenda?.textContent).toContain('Present');
	expect(agenda?.textContent).not.toContain('Public holiday');
	target.querySelector<HTMLButtonElement>('[data-calendar-compact] [data-day="9"]')?.click();
	flushSync();
	expect(target.querySelector('[data-calendar-agenda]')?.textContent).toContain('Public holiday');
	target.querySelector<HTMLButtonElement>('[data-calendar-agenda] [data-event="b"]')?.click();
	expect(on_event_click).toHaveBeenCalledWith(events[1]);
	unmount(view);
	target.remove();
	vi.restoreAllMocks();
});

it('a narrow week is a strip of days over one day', () => {
	narrow();
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(EventCalendar, {
		target,
		props: { ctx: bare_ctx(), events, view: 'week', date: at }
	});
	flushSync();
	const days = target.querySelectorAll<HTMLButtonElement>('[data-calendar-strip] button');
	expect(days).toHaveLength(7);
	expect(target.querySelector('[data-event="a"]')).not.toBeNull();
	days[1]?.click();
	flushSync();
	expect(target.querySelector('[data-event="a"]')).toBeNull();
	unmount(view);
	target.remove();
	vi.restoreAllMocks();
});

it('virtualizes long compact day agendas above threshold', () => {
	narrow();
	const many = Array.from({ length: 80 }, (_, i) => ({
		id: `ev-${i}`,
		title: `Job ${i}`,
		start: new Date(2026, 10, 6, 9),
		end: new Date(2026, 10, 6, 10)
	}));
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(EventCalendar, {
		target,
		props: { ctx: bare_ctx(), events: many, view: 'month', date: at }
	});
	flushSync();
	const rendered = target.querySelectorAll('[data-calendar-agenda] [data-event]');
	expect(rendered.length).toBeGreaterThan(0);
	expect(rendered.length).toBeLessThan(many.length);
	unmount(view);
	target.remove();
	vi.restoreAllMocks();
});
