// A typed segment commits when it is done, never per key: "0" of "03" is no write.
import './dom.ts';
import { flushSync, mount, unmount } from 'svelte';
import { expect, it } from 'vitest';
import DateInput from '../src/kinds/date-input.svelte';
import PeriodInput from '../src/kinds/period-input.svelte';
import TimeRangeInput from '../src/kinds/time-range-input.svelte';
import { bare_ctx } from './bare-ctx.ts';

it('typing a day or month commits once, when the segment is done', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (string | null)[] = [];
	const view = mount(DateInput, {
		target,
		props: {
			ctx: bare_ctx(),
			value: '2026-09-27',
			on_change: (v: string | null) => changes.push(v)
		}
	});
	flushSync();
	const segment = (name: string) => {
		const found = target.querySelector<HTMLElement>(`[data-segment="${name}"]`);
		if (found === null) throw new Error(`no ${name} segment`);
		return found;
	};
	const key = (k: string) => {
		document.activeElement?.dispatchEvent(
			new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
		);
		flushSync();
	};
	segment('day').focus();
	key('0');
	expect(changes).toEqual([]);
	key('3');
	expect(changes).toEqual(['2026-09-03']);
	segment('month').focus();
	key('0');
	expect(changes).toEqual(['2026-09-03']);
	key('7');
	expect(changes).toEqual(['2026-09-03', '2026-07-03']);
	await unmount(view);
});

it("an appointment's times are edited in the workspace's zone, as every list shows them", async () => {
	const at = { start: '2026-09-24T06:15:00.000Z', end: '2026-09-24T07:15:00.000Z' };
	for (const [zone, hours] of [
		['Asia/Singapore', ['14', '15']],
		['Pacific/Auckland', ['18', '19']]
	] as const) {
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(PeriodInput, {
			target,
			props: {
				ctx: bare_ctx({ locale: 'en-US', zone }),
				value: at,
				of: 'instant',
				on_change: () => {}
			}
		});
		flushSync();
		expect(
			[...target.querySelectorAll('[data-segment="hour"]')].map((segment) =>
				segment.textContent.trim()
			),
			zone
		).toEqual(hours);
		await unmount(view);
	}
});

it('a period control is called by what it is of and by the period picked', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const props = (value: { from: string; to: string } | null) => ({
		ctx: bare_ctx({ locale: 'en-US' }),
		value,
		of: 'date' as const,
		placeholder: 'All dates',
		'aria-label': 'Written between',
		on_change: () => {}
	});
	for (const [value, name] of [
		[null, 'Written between: All dates'],
		[{ from: '2026-12-01', to: '2026-12-19' }, /^Written between: .*Dec.*2026/]
	] as const) {
		const view = mount(TimeRangeInput, { target, props: props(value) });
		flushSync();
		expect(target.querySelector('button')?.getAttribute('aria-label')).toMatch(name);
		await unmount(view);
	}
});

it('clicking an outside-month date on the calendar selects it unless disabled', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (string | null)[] = [];
	const view = mount(DateInput, {
		target,
		props: {
			ctx: bare_ctx({ locale: 'en-US' }),
			value: '2026-12-31',
			on_change: (v: string | null) => changes.push(v)
		}
	});
	flushSync();
	target.querySelector<HTMLElement>('[data-segment="trigger"]')?.click();
	flushSync();
	const jan1 = document.querySelector<HTMLElement>(
		'[data-value="2027-01-01"][data-outside-month]'
	);
	expect(jan1).not.toBeNull();
	expect(jan1?.className).not.toContain('data-[outside-month]:pointer-events-none');
	jan1?.click();
	flushSync();
	expect(changes).toEqual(['2027-01-01']);
	await unmount(view);

	// Respects max bound even on outside-month cells
	const boundedChanges: (string | null)[] = [];
	const bounded = mount(DateInput, {
		target,
		props: {
			ctx: bare_ctx({ locale: 'en-US' }),
			value: '2026-12-31',
			max: '2026-12-31',
			on_change: (v: string | null) => boundedChanges.push(v)
		}
	});
	flushSync();
	target.querySelector<HTMLElement>('[data-segment="trigger"]')?.click();
	flushSync();
	const blockedJan1 = document.querySelector<HTMLElement>(
		'[data-value="2027-01-01"][data-outside-month]'
	);
	expect(blockedJan1?.hasAttribute('data-disabled')).toBe(true);
	blockedJan1?.click();
	flushSync();
	expect(boundedChanges).toEqual([]);
	await unmount(bounded);
	target.remove();
});
