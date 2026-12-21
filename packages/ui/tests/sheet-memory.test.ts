import './dom.ts';
import { flushSync, mount, tick, unmount } from 'svelte';
import { expect, it } from 'vitest';
import Harness from './sheet-memory-harness.svelte';

const opened = async (memory: string) => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Harness, { target, props: { memory } });
	await tick();
	const panel = document.querySelector<HTMLElement>('[role="dialog"]');
	if (panel === null) throw new Error('the sheet did not open');
	return {
		full: () => panel.hasAttribute('data-fullscreen'),
		toggle: () => {
			document.querySelector<HTMLButtonElement>('[data-sheet-fullscreen]')?.click();
			flushSync();
		},
		close: async () => {
			await unmount(view);
			target.remove();
		}
	};
};

it('a sheet reopens full screen as its name was last left, and another name keeps its own', async () => {
	localStorage.clear();
	const quote = await opened('record:quotes');
	expect(quote.full()).toBe(false);
	quote.toggle();
	expect(quote.full()).toBe(true);
	await quote.close();
	// another model's sheet is not full screen because quotes was
	const order = await opened('record:orders');
	expect(order.full()).toBe(false);
	await order.close();
	// the same model, opened again
	const again = await opened('record:quotes');
	expect(again.full()).toBe(true);
	again.toggle();
	await again.close();
	const once = await opened('record:quotes');
	expect(once.full()).toBe(false);
	await once.close();
});

it('changing memory on one persistent sheet switches cleanly to each representation’s persisted width and fullscreen without clobbering either', async () => {
	localStorage.clear();
	localStorage.setItem('ui.sheet.record:orders', JSON.stringify({ width: 900, full: false }));
	localStorage.setItem('ui.sheet.record:products', JSON.stringify({ width: 540, full: true }));
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Harness, { target, props: { memory: 'record:orders' } });
	try {
		await tick();
		const panel = document.querySelector<HTMLElement>('[role="dialog"]');
		expect(panel).not.toBeNull();
		expect(panel?.style.getPropertyValue('--sheet-w')).toBe('900px');
		expect(panel?.hasAttribute('data-fullscreen')).toBe(false);

		view.setMemory('record:products');
		flushSync();
		await tick();
		const samePanel = document.querySelector<HTMLElement>('[role="dialog"]');
		expect(samePanel).toBe(panel);
		expect(samePanel?.hasAttribute('data-fullscreen')).toBe(true);
		// switching never clobbered orders' preference
		expect(JSON.parse(localStorage.getItem('ui.sheet.record:orders') ?? '{}')).toEqual({
			width: 900,
			full: false
		});

		view.setMemory('record:orders');
		flushSync();
		await tick();
		expect(document.querySelector<HTMLElement>('[role="dialog"]')).toBe(panel);
		expect(panel?.hasAttribute('data-fullscreen')).toBe(false);
		expect(panel?.style.getPropertyValue('--sheet-w')).toBe('900px');
		expect(JSON.parse(localStorage.getItem('ui.sheet.record:products') ?? '{}')).toEqual({
			width: 540,
			full: true
		});
	} finally {
		await unmount(view);
		target.remove();
	}
});
