import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { browser } from './view-fixture.ts';
import { mount, flushSync, tick, unmount } from 'svelte';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '../src/effect/index.ts';
import Harness from './row-detail-table-harness.svelte';
import NestedHarness, { type OrderItem } from './nested-table-harness.svelte';

it.live('renders row_detail immediately beneath matching rows and skips filtered rows', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, { target });
		try {
			flushSync();
			await tick();
			const bodyRows = [...target.querySelectorAll('tbody > tr')];
			assert.equal(bodyRows.length, 5);
			assert.equal(bodyRows[1]?.getAttribute('data-row-detail'), 'o1');
			assert.equal(bodyRows[1]?.textContent?.includes('Line A'), true);
			assert.equal(bodyRows[1]?.textContent?.includes('Line B'), true);
			assert.equal(bodyRows[2]?.getAttribute('data-row-detail'), null);
			assert.equal(bodyRows[4]?.getAttribute('data-row-detail'), 'o3');
			assert.equal(bodyRows[4]?.textContent?.includes('Line C'), true);
		} finally {
			await unmount(app);
			target.remove();
			localStorage.clear();
		}
	})
);

it.live(
	'collapsible_detail toggles individual and all nested rows without triggering row open or leaking clicks',
	() =>
		browser(async () => {
			const target = document.body.appendChild(document.createElement('div'));
			const opened: string[] = [];
			const lineClicks: string[] = [];
			const productClicks: string[] = [];
			const rows: OrderItem[] = [
				{
					id: 'o1',
					number: 'ORD-1001',
					party: 'Northwind Materials',
					lines: [
						{ id: 'l1', product: 'Polymer Grade A', qty: '1,990', unit: 'MT', price: 'USD 20' },
						{ id: 'l2', product: 'Polymer Grade B', qty: '5', unit: 'MT', price: 'USD 25,000' }
					]
				},
				{ id: 'o2', number: 'ORD-1002', party: 'Empty Co', lines: [] },
				{
					id: 'o3',
					number: 'ORD-1003',
					party: 'Harbor Logistics',
					lines: [
						{ id: 'l3', product: 'Resin Compound C', qty: '10', unit: 'MT', price: 'USD 12,000' }
					]
				}
			];
			const app = mount(NestedHarness, {
				target,
				props: {
					rows,
					on_open: (row) => opened.push(row.id),
					on_line_click: (line, orderId) => lineClicks.push(`${orderId}:${line.id}`),
					on_product_click: (line) => productClicks.push(line.id)
				}
			});
			try {
				flushSync();
				await tick();

				// Only rows with lines render detail rows and toggle buttons.
				assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 2);
				assert.notEqual(target.querySelector('button[data-row-detail-toggle="o1"]'), null);
				assert.equal(target.querySelector('button[data-row-detail-toggle="o2"]'), null);
				assert.notEqual(target.querySelector('button[data-row-detail-toggle="o3"]'), null);

				// Clicking a nested cell button calls its handler without firing on_row_click or parent on_open.
				const productBtn = target.querySelector<HTMLButtonElement>('[data-product-btn="l1"]');
				if (productBtn === null) assert.fail('Expected nested product button');
				productBtn.click();
				flushSync();
				assert.deepEqual(productClicks, ['l1']);
				assert.deepEqual(lineClicks, []);
				assert.deepEqual(opened, []);

				// Clicking a non-interactive cell on a nested row calls on_row_click without firing parent on_open.
				const qtyCell = target.querySelector<HTMLElement>(
					'[data-row-detail="o1"] td[data-nested-cell="qty"]'
				);
				if (qtyCell === null) assert.fail('Expected nested qty cell');
				qtyCell.click();
				flushSync();
				assert.deepEqual(lineClicks, ['o1:l1']);
				assert.deepEqual(opened, []);

				// Selecting parent row o1 propagates data-parent-selected onto its detail band.
				const checkboxes = target.querySelectorAll<HTMLInputElement>(
					'tbody > tr:not([data-row-detail]) input[type="checkbox"]'
				);
				assert.equal(checkboxes.length, 3);
				const firstCheck = checkboxes[0];
				if (firstCheck === undefined) assert.fail('Expected first row checkbox');
				firstCheck.click();
				flushSync();
				await tick();
				assert.equal(
					target.querySelector('tr[data-row-detail="o1"]')?.hasAttribute('data-parent-selected'),
					true
				);
				assert.equal(
					target.querySelector('tr[data-row-detail="o3"]')?.hasAttribute('data-parent-selected'),
					false
				);

				// Collapsing o1 hides only o1's detail band and does not open the row.
				const toggleO1 = target.querySelector<HTMLButtonElement>(
					'button[data-row-detail-toggle="o1"]'
				);
				if (toggleO1 === null) assert.fail('Expected o1 detail toggle');
				assert.equal(toggleO1.getAttribute('aria-expanded'), 'true');
				toggleO1.click();
				flushSync();
				await tick();
				assert.equal(toggleO1.getAttribute('aria-expanded'), 'false');
				assert.equal(target.querySelector('tr[data-row-detail="o1"]'), null);
				assert.notEqual(target.querySelector('tr[data-row-detail="o3"]'), null);
				assert.deepEqual(opened, []);

				// Header toggle collapses all remaining details, then expands all.
				const toggleAll = target.querySelector<HTMLButtonElement>(
					'button[data-row-detail-toggle="all"]'
				);
				if (toggleAll === null) assert.fail('Expected header detail toggle');
				assert.equal(toggleAll.getAttribute('aria-expanded'), 'true');
				toggleAll.click();
				flushSync();
				await tick();
				assert.equal(toggleAll.getAttribute('aria-expanded'), 'false');
				assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 0);

				toggleAll.click();
				flushSync();
				await tick();
				assert.equal(toggleAll.getAttribute('aria-expanded'), 'true');
				assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 2);
				assert.deepEqual(opened, []);
			} finally {
				await unmount(app);
				target.remove();
				localStorage.clear();
			}
		})
);

it.live('the toolbar opens and closes every row detail at once', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		const rows: OrderItem[] = [
			{
				id: 'o1',
				number: 'ORD-1001',
				party: 'Northwind Materials',
				lines: [{ id: 'l1', product: 'Polymer Grade A', qty: '5', unit: 'MT', price: 'USD 20' }]
			}
		];
		const close = mount_edge(ManagedRuntime.make(Layer.empty));
		const app = mount(NestedHarness, { target, props: { rows, embedded: false } });
		try {
			flushSync();
			await tick();
			const details = target.querySelector<HTMLButtonElement>('button[data-view-details]');
			if (details === null) assert.fail('Expected the toolbar to open and close every detail');
			assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 1);
			details.click();
			flushSync();
			await tick();
			assert.equal(target.querySelectorAll('tr[data-row-detail]').length, 0);
			assert.equal(details.getAttribute('data-view-details'), 'closed');
		} finally {
			await unmount(app);
			await close();
			target.remove();
			localStorage.clear();
		}
	})
);
