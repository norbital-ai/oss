/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { flushSync, mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import Harness from '../../ui/tests/field-error-harness.svelte';
import { required } from './support/required.ts';
import { positions, settled } from './support/positions.ts';
import './support/shell.css';

it.each([393, 1200])(
	'a field that turns out wrong keeps its box and its neighbours where they are at %i px',
	async (width) => {
		const previous = { width: innerWidth, height: innerHeight };
		await page.viewport(width, 850);
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Harness, { target });
		try {
			await settled();
			const SHOWN = 'input, label, h3 .truncate, #after, [data-field-control]';
			const before = positions(target, SHOWN);
			required(target.querySelector<HTMLButtonElement>('[data-refuse]')).click();
			flushSync();
			await settled();
			expect(target.querySelectorAll('[data-invalid]')).toHaveLength(4);
			expect(positions(target, SHOWN)).toEqual(before);
			// every wrong field still says why, where it can be seen
			for (const button of target.querySelectorAll('[data-field-description]')) {
				expect(button.getAttribute('aria-label')).toBe(
					'Choose the payment terms the customer agreed to'
				);
				expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(width);
			}
			expect(target.querySelectorAll('[data-field-description]')).toHaveLength(4);
		} finally {
			await unmount(view);
			target.remove();
			await page.viewport(previous.width, previous.height);
		}
	}
);
