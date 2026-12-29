/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { page } from 'vitest/browser';
import { flushSync, mount, unmount } from 'svelte';
import Harness from '../../ui/tests/section-problems-harness.svelte';
import { reactive } from './support/reactive.svelte.ts';
import { positions, settled } from './support/positions.ts';
import { required } from './support/required.ts';
import './support/shell.css';

const PLACED =
	'[data-section], [data-section] h3 span, [data-field-control], [data-field-control] span';

it.each([390, 700, 1200])(
	'a section at %i px says what is wrong on its heading and moves nothing',
	async (width) => {
		const previous = { width: innerWidth, height: innerHeight };
		await page.viewport(width, 800);
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const props = reactive<{ problems: readonly string[] }>({ problems: [] });
		const view = mount(Harness, { target, props });
		try {
			await settled();
			// read, a row's labels stand level however many lines a value takes, and nothing touches its section's heading
			const label = (name: string) =>
				required(document.getElementById(`value-${name}-label`)).getBoundingClientRect();
			expect(label('Name').top).toBe(label('Stage').top);
			expect(label('Name').height).toBe(label('Stage').height);
			const line = (name: string) => {
				const range = document.createRange();
				range.selectNodeContents(
					required(document.querySelector(`[aria-labelledby=value-${name}-label] [data-readonly]`))
				);
				return required(range.getClientRects()[0]).top;
			};
			expect(line('Name')).toBe(line('Stage'));
			const heading = required(
				target.querySelector('[data-section=customer] h3')
			).getBoundingClientRect();
			expect(label('Name').top - heading.bottom).toBeGreaterThanOrEqual(8);

			const before = positions(target, PLACED);
			props.problems = ['The website could not be read.', 'No product to compare with.'];
			flushSync();
			await settled();
			expect(positions(target, PLACED)).toEqual(before);
			await expect
				.element(page.getByRole('alert'))
				.toHaveTextContent('The website could not be read. No product to compare with.');
			const mark = page.getByRole('button', { name: 'Problems: 2' });
			await mark.click();
			await expect
				.poll(() =>
					[...document.querySelectorAll('[data-form-problem-list] li')].map((item) =>
						item.textContent?.trim()
					)
				)
				.toEqual(['The website could not be read.', 'No product to compare with.']);
			expect(positions(target, PLACED)).toEqual(before);
		} finally {
			await unmount(view);
			target.remove();
			await page.viewport(previous.width, previous.height);
		}
	}
);
