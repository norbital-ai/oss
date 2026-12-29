/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { Chart, type UiContext } from '@norbital-ai/ui';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import { scriptedFuselage } from '../../ui/tests/scripted-fuselage.ts';
import './support/shell.css';

it('draws a guide line on its own day, and the run from edge to edge of its plot', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const fixture = await scriptedFuselage({ catalog: {}, answer: async () => [] });
	const ctx: UiContext = { ui: { fuselage: fixture.fuselage, kinds: { catalog: {} } } };
	const target = document.createElement('div');
	target.style.width = '600px';
	document.body.replaceChildren(target);
	const view = mount(Chart, {
		target,
		props: {
			ctx,
			of: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'].map((day) => ({
				day,
				stock: 30
			})),
			x: 'day',
			y: ['stock'],
			kind: 'line',
			reference_lines: [{ axis: 'x', value: '2026-12-23', label: 'Today' }]
		}
	});
	try {
		const labels = () =>
			[...target.querySelectorAll('.lc-axis-tick-label')].map((label) => label.textContent?.trim());
		await expect.poll(labels).toContain('Dec 23');
		const centre = (box: DOMRect) => box.left + box.width / 2;
		const tick = [...target.querySelectorAll('.lc-axis-tick-label')].find(
			(label) => label.textContent?.trim() === 'Dec 23'
		);
		const rule = target.querySelector('.lc-rule-x-line');
		const run = target.querySelector('path.lc-path');
		const plot = target.querySelector('.lc-grid-y-line');
		if (!tick || !rule || !run || !plot) throw new Error('The chart is not drawn.');
		const apart = (a: Element, b: Element) =>
			Math.abs(centre(a.getBoundingClientRect()) - centre(b.getBoundingClientRect()));
		expect(apart(rule, tick)).toBeLessThan(1.5);
		expect(rule.getAttribute('stroke-dasharray')).toBe('4 4');
		const [line, room] = [run.getBoundingClientRect(), plot.getBoundingClientRect()];
		expect(Math.abs(line.left - room.left)).toBeLessThan(1.5);
		expect(Math.abs(line.right - room.right)).toBeLessThan(1.5);
		// what the values take beside the plot is what "30" needs, not a fixed gutter
		expect(room.left - target.getBoundingClientRect().left).toBeLessThan(32);
	} finally {
		await unmount(view);
		await fixture.dispose();
		await dispose();
		target.remove();
	}
});
