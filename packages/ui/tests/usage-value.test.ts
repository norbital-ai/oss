import './dom.ts';
import { flushSync, mount, unmount } from 'svelte';
import { expect, it } from '@effect/vitest';
import UsageChart, { format_metric_value } from '../src/chart/UsageChart.svelte';
import { bare_ctx } from './bare-ctx.ts';

it('keeps sub-cent AI charges visible while distinguishing zero and missing usage', () => {
	expect(format_metric_value('micro-SGD', 1)).toBe('$0.000001');
	expect(format_metric_value('micro-SGD', 991)).toBe('$0.000991');
	expect(format_metric_value('micro-SGD', 10_000)).toBe('$0.01');
	expect(format_metric_value('micro-SGD', 0)).toBe('$0.00');
	expect(format_metric_value('micro-SGD', null)).toBe('Unavailable');
});

it('formats metric values in the viewer locale', () => {
	expect(format_metric_value('seconds', 1.5, 'de-DE')).toBe('1,5 s');
	expect(format_metric_value('bytes', 1536, 'de-DE')).toBe('1,5 KiB');
	expect(format_metric_value('seconds', 1.5, 'en-SG')).toBe('1.5 s');
});

it('renders hover readout as an overlay over the plot without mutating the legend', () => {
	const target = document.body.appendChild(document.createElement('div'));
	const t0 = Date.UTC(2026, 10, 24, 3, 0);
	const t1 = Date.UTC(2026, 10, 28, 15, 0);
	const t2 = Date.UTC(2026, 11, 1, 3, 0);
	const view = mount(UsageChart, {
		target,
		props: {
			ctx: bare_ctx({ locale: 'en-SG' }),
			title: 'Memory',
			unit: 'MiB',
			lines: [
				{
					label: 'Memory held',
					bound: false,
					points: [
						{ at: t0, value: 120 },
						{ at: t1, value: 49.8 },
						{ at: t2, value: 702.6 }
					]
				},
				{
					label: 'Memory capacity',
					bound: true,
					points: [
						{ at: t0, value: 7168 },
						{ at: t1, value: 7168 },
						{ at: t2, value: 7168 }
					]
				}
			]
		}
	});
	flushSync();
	const legend = target.querySelector('ul');
	expect(legend).not.toBeNull();
	const baselineLegend = legend?.innerHTML;
	const baselineItems = legend?.querySelectorAll('li').length;
	expect(target.querySelector('[data-usage-chart-readout]')).toBeNull();

	const plot = target.querySelector<HTMLElement>('[role="slider"]');
	expect(plot).not.toBeNull();
	if (plot === null) throw new Error('missing plot slider');
	plot.getBoundingClientRect = () => new DOMRect(0, 0, 400, 160);

	plot.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, bubbles: true }));
	flushSync();
	const readout = target.querySelector<HTMLElement>('[data-usage-chart-readout]');
	expect(readout).not.toBeNull();
	expect(readout?.className).toContain('absolute');
	expect(readout?.className).toContain('pointer-events-none');
	expect(readout?.textContent).toContain('49.8 MiB');
	expect(readout?.textContent).toContain('7 GiB');
	expect(legend?.innerHTML).toBe(baselineLegend);
	expect(legend?.querySelectorAll('li').length).toBe(baselineItems);

	plot.dispatchEvent(new PointerEvent('pointermove', { clientX: 380, bubbles: true }));
	flushSync();
	const rightReadout = target.querySelector<HTMLElement>('[data-usage-chart-readout]');
	expect(rightReadout?.textContent).toContain('702.6 MiB');
	expect(rightReadout?.style.right).toContain('10px');
	expect(rightReadout?.style.left).toBe('');
	expect(legend?.innerHTML).toBe(baselineLegend);

	plot.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
	flushSync();
	expect(target.querySelector('[data-usage-chart-readout]')).toBeNull();
	expect(legend?.innerHTML).toBe(baselineLegend);

	unmount(view);
	target.remove();
});
