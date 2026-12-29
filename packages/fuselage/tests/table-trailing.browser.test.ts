/// <reference types="@vitest/browser-playwright" />
import { required } from './support/required.ts';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Layer, ManagedRuntime } from 'effect';
import { mount, tick, unmount } from 'svelte';
import Harness from '../../ui/tests/embedded-table-harness.svelte';
import { mount_edge } from '@norbital-ai/ui/effect';
import Overflowing from './support/table-overflow.svelte';
import '../../ui/src/base.css';

test('row trailing controls stay on the visible right edge during horizontal scroll and remain keyboard reachable', async () => {
	const target = document.createElement('div');
	target.style.width = '300px';
	document.body.replaceChildren(target);
	const view = mount(Harness, { target, props: { changed: () => {} } });
	try {
		await tick();
		const table = required(target.querySelector('table'));
		table.style.minWidth = '900px';
		const scroll = required(target.querySelector<HTMLElement>('[data-table-wide]'));
		const action = required(target.querySelector<HTMLButtonElement>('[data-row-trailing] button'));
		const edge = () =>
			Math.abs(action.getBoundingClientRect().right - scroll.getBoundingClientRect().right);
		await expect.poll(edge).toBeLessThan(2);
		scroll.scrollLeft = 260;
		await expect.poll(edge).toBeLessThan(2);
		action.focus();
		await expect.poll(() => getComputedStyle(required(action.parentElement)).opacity).toBe('1');
		expect(document.activeElement).toBe(action);
		await userEvent.keyboard('{Enter}');
		await expect.poll(() => target.querySelectorAll('tbody tr').length).toBe(1);
	} finally {
		await unmount(view);
		target.remove();
		document.body.replaceChildren();
		localStorage.clear();
	}
});

test('a row keeps its actions and its checkbox side by side while the table overflows sideways', async () => {
	await page.viewport(900, 600);
	const closeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Overflowing, { target });
	try {
		await expect.poll(() => target.querySelector('tbody [data-row-menu]')).not.toBeNull();
		const scroll = required(target.querySelector<HTMLElement>('[data-table-wide]'));
		const menu = required(target.querySelector<HTMLElement>('tbody [data-row-menu]'));
		const select = required(target.querySelector<HTMLElement>('tbody [data-row-select]'));
		const beside = () => {
			const [left, right] = [select.getBoundingClientRect(), menu.getBoundingClientRect()];
			const under = document.elementFromPoint(
				right.left + right.width / 2,
				right.top + right.height / 2
			);
			return {
				overflows: scroll.scrollWidth > scroll.clientWidth,
				apart: left.right <= right.left,
				inView: right.right <= scroll.getBoundingClientRect().right + 1,
				onTop: menu.contains(under)
			};
		};
		const seen = { overflows: true, apart: true, inView: true, onTop: true };
		await expect.poll(beside).toEqual(seen);
		scroll.scrollLeft = scroll.scrollWidth;
		await expect.poll(beside).toEqual(seen);
		const heads = [...target.querySelectorAll('thead th')]
			.slice(-2)
			.map((th) => th.getBoundingClientRect());
		expect(required(heads[0]).right).toBeLessThanOrEqual(required(heads[1]).left + 1);
	} finally {
		await unmount(view);
		await closeEdge();
		target.remove();
		document.body.replaceChildren();
		localStorage.clear();
	}
});
