/// <reference types="@vitest/browser-playwright" />
// An instant range picks its times on wheels: each centres its value, a scroll commits where it settles, and a key
// steps it. Only a real layout scrolls, so this is a browser file.
import { afterEach, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import type { UiContext, Value } from '@norbital-ai/ui';
import Harness from './support/time-range-harness.svelte';
import { required } from './support/required.ts';
import './support/shell.css';

const Range = Schema.decodeUnknownSync(Schema.Struct({ start: Schema.String, end: Schema.String }));

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
	await dispose?.();
	dispose = undefined;
});

const wheel = (end: 'start' | 'end', part: 'hour' | 'minute') =>
	required(
		document.querySelector<HTMLElement>(`[data-period-end="${end}"] [data-wheel="${part}"]`)
	);
/** How far the picked option sits from its wheel's middle, in pixels. */
const offCenter = (scroller: HTMLElement) => {
	const option = required(scroller.querySelector<HTMLElement>('[data-selected]'));
	const box = scroller.getBoundingClientRect(),
		picked = option.getBoundingClientRect();
	return Math.abs(box.top + box.height / 2 - (picked.top + picked.height / 2));
};

it('the wheels centre the value, commit where a scroll settles, and follow a key', async () => {
	await page.viewport(1200, 900);
	const changes: Value[] = [];
	// 09:00 to 17:00 in the browser's own zone, which the picker edits in
	const start = new Date(2026, 11, 1, 9, 0).toISOString(),
		end = new Date(2026, 11, 1, 17, 0).toISOString();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const app = mount(Harness, {
		target,
		props: {
			ctx: { ui: { kinds: { locale: 'en' } } } satisfies UiContext,
			initial: { start, end },
			changes
		}
	});
	dispose = async () => {
		await unmount(app);
		target.remove();
	};
	flushSync();
	await tick();
	await userEvent.click(page.getByRole('button', { name: 'Pick times', exact: true }));
	await expect.poll(() => document.querySelector('[data-wheel]')).not.toBeNull();
	await expect.poll(() => offCenter(wheel('start', 'hour'))).toBeLessThan(2);
	expect(offCenter(wheel('end', 'hour'))).toBeLessThan(2);
	await expect.poll(() => document.activeElement === wheel('start', 'hour')).toBe(true);

	// the end's hours scrolled to 06 settle there: before the start, so the next morning
	const hours = wheel('end', 'hour');
	const six = required(hours.querySelector<HTMLElement>('[data-value="6"]'));
	hours.scrollTo({ top: six.offsetTop + six.offsetHeight / 2 - hours.clientHeight / 2 });
	await expect.poll(() => changes.length).toBe(1);
	const overnight = Range(changes[0]);
	const ended = new Date(overnight.end);
	expect([ended.getDate(), ended.getHours(), ended.getMinutes()]).toEqual([2, 6, 0]);
	expect(overnight.start).toBe(start);

	// a key steps the start's hour, and its wheel follows to the middle
	await userEvent.keyboard('{ArrowUp}');
	await expect.poll(() => changes.length).toBe(2);
	expect(new Date(Range(changes[1]).start).getHours()).toBe(10);
	await expect.poll(() => offCenter(wheel('start', 'hour'))).toBeLessThan(2);
	expect(wheel('start', 'hour').getAttribute('aria-valuenow')).toBe('10');
	expect(changes).toHaveLength(2);
});
