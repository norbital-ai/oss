/// <reference types="@vitest/browser-playwright" />
// Pickers in one frame: the last fills it, each panel is as wide as it, and a press on a neighbour slides that one's
// panel into place. Only a real layout has widths and motion, so this is a browser file.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { flushSync, mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import Harness from './support/joined-pickers-harness.svelte';
import { required } from './support/required.ts';
import '../../ui/src/base.css';

let dispose: () => Promise<void>;
beforeEach(async () => {
	await page.viewport(1000, 800);
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, { target });
	dispose = async () => {
		await unmount(app);
		target.remove();
	};
	flushSync();
});
afterEach(async () => {
	await dispose();
	await page.viewport(1280, 720);
});

const at = (selector: string) => required(document.querySelector<HTMLElement>(selector));
const box = (selector: string) => at(selector).getBoundingClientRect();
const group = '[data-slot="input-group"]',
	panel = '[data-slot="popover-content"][data-state="open"]',
	leaving = '[data-slot="popover-content"][data-state="closed"]';
const step = () => page.getByRole('combobox', { name: 'Period' });
const calendar = () => page.getByRole('button', { name: 'Open calendar' });
const settled = async () => {
	await expect.poll(() => document.querySelector(leaving)).toBeNull();
	await expect.poll(() => at(panel).getAnimations({ subtree: true }).length).toBe(0);
};

it('the last picker fills the frame, and each panel and its day grid are as wide as it', async () => {
	expect(box('#on').right).toBeCloseTo(box(group).right - 1, 0);
	await userEvent.click(calendar());
	await settled();
	const frame = box(group),
		days = box(panel);
	expect(days.left).toBeCloseTo(frame.left, 0);
	expect(days.right).toBeCloseTo(frame.right, 0);
	// the grid ends where the month's own arrows do
	const grid = box(`${panel} [role="grid"]`),
		next = box(`${panel} [aria-label="Next"]`),
		saturday = box(`${panel} tbody tr td:last-child`);
	expect(grid.right).toBeCloseTo(next.right, 0);
	expect(saturday.right).toBeCloseTo(next.right, 0);
	await userEvent.click(step());
	await settled();
	expect(box(panel).left).toBeCloseTo(frame.left, 0);
	expect(box(panel).right).toBeCloseTo(frame.right, 0);
});

it('a press on a neighbour slides its panel in from that side, from the size of the one that leaves', async () => {
	await userEvent.click(step());
	await settled();
	const before = box(panel);
	await userEvent.hover(calendar());
	expect(at(panel).dataset['motion']).toBeUndefined();
	at('#on [data-slot="popover-trigger"]').click();
	flushSync();
	expect(at(panel).dataset['motion']).toBe('from-right');
	expect(at(leaving).dataset['motion']).toBe('to-left');
	// it stands where the other did and starts at its size
	expect(box(panel).top).toBeCloseTo(before.top, 0);
	expect(box(panel).height).toBeCloseTo(before.height, -1);
	expect(box(leaving).left).toBeCloseTo(before.left, 0);
	await settled();
	expect(box(panel).height).toBeGreaterThan(before.height + 50);
	expect(getComputedStyle(at(panel)).overflowY).toBe('auto');
	at('#step').click();
	flushSync();
	expect(at(panel).dataset['motion']).toBe('from-left');
	expect(at(leaving).dataset['motion']).toBe('to-right');
	await settled();
	expect(box(panel).height).toBeCloseTo(before.height, 0);
});

it('the size goes from one panel to the next without a step back', async () => {
	await userEvent.click(step());
	await settled();
	const heights = [box(panel).height];
	at('#on [data-slot="popover-trigger"]').click();
	flushSync();
	while (document.querySelector(leaving) !== null) {
		await new Promise((next) => requestAnimationFrame(next));
		heights.push(box(panel).height);
	}
	await settled();
	const last = box(panel).height;
	expect(heights).toEqual(heights.toSorted((a, b) => a - b));
	expect(heights.some((height) => height > required(heights[0]) + 5 && height < last - 5)).toBe(
		true
	);
});

it('on a phone each label and its pick take a row of the one frame', async () => {
	await page.viewport(375, 740);
	const labels = [...document.querySelectorAll<HTMLElement>(`${group} label`)].map((label) =>
		label.getBoundingClientRect()
	);
	expect(labels).toHaveLength(2);
	expect(required(labels[1]).top).toBeCloseTo(required(labels[0]).bottom, 0);
	expect(required(labels[1]).left).toBeCloseTo(required(labels[0]).left, 0);
	expect(box('#on').right).toBeCloseTo(box(group).right - 1, 0);
	expect(box('#step').right).toBeCloseTo(box(group).right - 1, 0);
	await userEvent.click(calendar());
	await settled();
	expect(box(panel).top).toBeGreaterThanOrEqual(box(group).bottom);
	expect(box(panel).right).toBeCloseTo(box(group).right, 0);
});
