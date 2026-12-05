import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { browser } from './view-fixture.ts';
import { mount, flushSync, tick, unmount } from 'svelte';
import Harness from './embedded-table-harness.svelte';

it.live('embedded controlled rows reuse the model grid without a shell or runtime', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		const changes: { id: string; name: string; paid: boolean; terms: { days: number } }[][] = [];
		const app = mount(Harness, { target, props: { changed: (next) => changes.push(next) } });
		try {
			flushSync();
			await tick();
			assert.ok(target.querySelector('[data-view="table"][data-embedded="true"]'));
			assert.equal(target.querySelectorAll('thead th[data-column]').length, 3);
			assert.equal(target.querySelectorAll('[data-column-resize]').length, 3);
			assert.equal(target.querySelectorAll('[data-table-footer],[data-row-actions]').length, 0);
			assert.equal(target.querySelectorAll('tbody tr.paid-row').length, 1);
			// cells only acquire a native tooltip on hover when truncated; custom and structured cells never get one
			assert.deepEqual([...target.querySelectorAll('tbody [title]')], []);
			for (const cell of target.querySelectorAll<HTMLElement>('tbody td > div')) {
				Object.defineProperty(cell, 'scrollWidth', { value: 240, configurable: true });
				Object.defineProperty(cell, 'clientWidth', { value: 80, configurable: true });
				cell.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
			}
			assert.deepEqual(
				[...target.querySelectorAll('tbody [title]')].map((cell) => cell.getAttribute('title')),
				['Annual leave', 'Care leave']
			);
			const name = target.querySelector<HTMLElement>('th[data-column="name"]');
			assert.ok(name);
			name.dispatchEvent(
				new PointerEvent('pointerdown', {
					bubbles: true,
					cancelable: true,
					button: 0,
					clientX: 40,
					clientY: 16,
					pointerId: 1
				})
			);
			window.dispatchEvent(
				new PointerEvent('pointermove', {
					bubbles: true,
					clientX: 160,
					clientY: 16,
					pointerId: 1
				})
			);
			window.dispatchEvent(
				new PointerEvent('pointerup', {
					bubbles: true,
					clientX: 160,
					clientY: 16,
					pointerId: 1
				})
			);
			flushSync();
			await tick();
			assert.deepEqual(
				[...target.querySelectorAll<HTMLElement>('thead th[data-column]')].map(
					(column) => column.dataset.column
				),
				['paid', 'name', 'terms']
			);
			const row = target.querySelector('tbody tr');
			assert.equal(
				row?.lastElementChild?.querySelector('[data-row-trailing] button')?.textContent,
				'Remove Annual leave'
			);

			const action = target.querySelector<HTMLButtonElement>('[data-row-trailing] button');
			assert.ok(action);
			action.click();
			flushSync();
			await tick();
			assert.deepEqual(changes, [
				[{ id: 'b', name: 'Care leave', paid: false, terms: { days: 2 } }]
			]);
			assert.equal(target.querySelectorAll('tbody tr').length, 1);
		} finally {
			await unmount(app);
			target.remove();
			localStorage.clear();
		}
	})
);
