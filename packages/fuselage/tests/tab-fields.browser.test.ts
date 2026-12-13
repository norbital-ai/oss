/// <reference types="@vitest/browser-playwright" />
import { expect, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { mount, unmount } from 'svelte';
import TabFields from '../../ui/tests/tab-fields-harness.svelte';
import { required } from './support/required.ts';
import './support/filter-editor.css';

for (const touch of [true, false])
	test(`compact custom fields and inset tabs keep their spacing on ${touch ? 'phone' : 'desktop'}`, async () => {
		const previous = { width: innerWidth, height: innerHeight };
		const browser = cdp();
		await page.viewport(touch ? 393 : 1100, 800);
		await browser.send('Emulation.setTouchEmulationEnabled', { enabled: touch });
		const target = document.createElement('div');
		document.body.append(target);
		const view = mount(TabFields, { target });
		try {
			const get = (selector: string) => required(target.querySelector<HTMLElement>(selector));
			const box = (selector: string) => get(selector).getBoundingClientRect();
			const grid = '[data-layout=grid]';
			target.style.width = touch ? '393px' : '409px';
			await expect.poll(() => target.querySelectorAll('[role=tab]').length).toBe(2);
			for (const inset of [false, true]) {
				if (inset) {
					get('[role=tab]').focus();
					await userEvent.keyboard('{ArrowRight}');
					await expect.poll(() => target.querySelector('[data-scroll-inset]')).not.toBeNull();
				}
				expect.soft(box(grid).top - box('[role=tablist]').bottom).toBe(touch ? 8 : 16);
				expect.soft(box(grid + ' > :first-child').top).toBe(box(grid + ' > :nth-child(2)').top);
				expect.soft(box(grid + ' > :last-child').width).toBe(box(grid).width);
				expect(get(grid).scrollWidth).toBeLessThanOrEqual(get(grid).clientWidth);
			}
			target.style.width = '280px';
			expect(box(grid + ' > :nth-child(2)').top).toBeGreaterThan(box(grid + ' > :first-child').top);
		} finally {
			await unmount(view);
			target.remove();
			await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });
			await page.viewport(previous.width, previous.height);
		}
	});
