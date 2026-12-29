/// <reference types="@vitest/browser-playwright" />
import { required } from './support/required.ts';
import { expect, test } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import Cells from '../../ui/tests/hostile-cells-harness.svelte';
import '../../ui/src/base.css';
import { HOSTILE, misrendered } from './support/hostile.ts';

for (const width of [240, 480, 900, 1600])
	test(`a table's rows keep one line whatever their cells hold (${width}px)`, async () => {
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(Cells, { target, props: { values: HOSTILE, width } });
		try {
			await tick();
			await expect.poll(() => target.querySelectorAll('tbody tr').length).toBeGreaterThan(0);
			const tall = [...target.querySelectorAll<HTMLElement>('tbody td')]
				.filter((cell) => cell.getBoundingClientRect().height > 44)
				.map(
					(cell) =>
						`${Math.round(cell.getBoundingClientRect().height)}px: ${cell.textContent?.slice(0, 24)}`
				);
			expect(tall).toEqual([]);
			// a long value truncates in its column: it never makes one a page wide, and the table never outgrows its place
			const table = target.querySelector('table');
			expect(table?.getBoundingClientRect().width ?? 0).toBeLessThanOrEqual(
				Math.max(width, 4 * 360) + 4
			);
			expect(misrendered(required(target.querySelector<HTMLElement>(':scope > div')))).toEqual([]);
		} finally {
			await unmount(view);
			target.remove();
			document.body.replaceChildren();
			localStorage.clear();
		}
	});
