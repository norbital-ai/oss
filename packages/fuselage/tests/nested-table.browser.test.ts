/// <reference types="@vitest/browser-playwright" />
import { required } from './support/required.ts';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { flushSync, mount, tick, unmount } from 'svelte';
import Harness from './support/nested-table-harness.svelte';
import '../../ui/src/base.css';

type NestedLine = {
	readonly id: string;
	readonly product: string;
	readonly qty: string;
	readonly unit: string;
	readonly stock: string;
	readonly openQty: string;
	readonly price: string;
	readonly floor: string;
	readonly delta: string;
	readonly discount: string;
	readonly tax: string;
	readonly total: string;
	readonly packaging: string;
	readonly poNo: string;
};

type NestedOrder = {
	readonly id: string;
	readonly number: string;
	readonly party: string;
	readonly status: string;
	readonly open_lines: string;
	readonly total: string;
	readonly owner: string;
	readonly lines: readonly NestedLine[];
};

function makeLine(id: string, product: string, qty = '1,990'): NestedLine {
	return {
		id,
		product,
		qty,
		unit: 'MT',
		stock: `0 / ${qty} MT`,
		openQty: `${qty} MT`,
		price: 'USD 20',
		floor: 'Select warehouse to check floor',
		delta: '—',
		discount: '0.00',
		tax: '13.00',
		total: 'USD 39,800.00',
		packaging: '25kg Bag',
		poNo: `PO-2026-${id}`
	};
}

function makeOrders(): NestedOrder[] {
	return [
		{
			id: 'o1',
			number: 'ORD-2026-1001',
			party: 'Northwind Materials Ltd',
			status: 'Confirmed',
			open_lines: '1 / 1',
			total: 'USD 39,800.00',
			owner: 'Demo Sales',
			lines: [
				makeLine('l1', '(SKU-1001) Industrial Polymer Pellets High Grade', '1,990'),
				makeLine('l2', 'Short SKU', '12')
			]
		},
		{
			id: 'o2',
			number: 'ORD-2026-1002',
			party: 'Harbor Polymers Co',
			status: 'Confirmed',
			open_lines: '1 / 1',
			total: 'USD 125,000.00',
			owner: 'Demo Sales',
			lines: [makeLine('l3', 'SKU-2040', '5')]
		},
		{
			id: 'o3',
			number: 'ORD-2026-1003',
			party: 'Empty Order Co',
			status: 'Draft',
			open_lines: '0 / 0',
			total: 'USD 0.00',
			owner: 'Demo Sales',
			lines: []
		},
		{
			id: 'o4',
			number: 'ORD-2026-1004',
			party: 'Large Batch Trading Co',
			status: 'Confirmed',
			open_lines: '8 / 8',
			total: 'USD 420,000.00',
			owner: 'Demo Sales',
			lines: Array.from({ length: 8 }, (_, idx) =>
				makeLine(`b${idx + 1}`, `Batch Resin #${idx + 1}`, String((idx + 1) * 10))
			)
		}
	];
}

function rootColumnWidths(target: HTMLElement): Record<string, number> {
	const result: Record<string, number> = {};
	for (const th of target.querySelectorAll<HTMLElement>(
		'table:not([data-nested-table]) > thead > tr > th[data-column]'
	)) {
		const field = th.dataset.column;
		if (field) result[field] = Math.round(th.getBoundingClientRect().width);
	}
	return result;
}

function nestedColumnWidths(detailEl: HTMLElement): Record<string, number> {
	const result: Record<string, number> = {};
	for (const th of detailEl.querySelectorAll<HTMLElement>(
		'table[data-nested-table] > thead > tr > th[data-nested-col]'
	)) {
		const key = th.dataset.nestedCol;
		if (key) result[key] = Math.round(th.getBoundingClientRect().width);
	}
	return result;
}

test('flush nested table isolates CSS, never shifts root columns on expand/collapse, and aligns siblings monotonically', async () => {
	await page.viewport(1100, 820);
	localStorage.clear();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, { target, props: { rows: makeOrders(), key: 'nested-jitter' } });
	try {
		await expect
			.poll(() =>
				target.querySelector('table:not([data-nested-table])')?.classList.contains('table-fixed')
			)
			.toBe(true);
		await expect
			.poll(() => target.querySelectorAll('table[data-nested-table][data-nested-locked]').length)
			.toBe(3);

		// Flush geometry and outer-table CSS isolation.
		const detailTd = required(target.querySelector<HTMLElement>('tr[data-row-detail="o1"] > td'));
		const detailTdStyle = getComputedStyle(detailTd);
		expect(detailTdStyle.paddingTop).toBe('0px');
		expect(detailTdStyle.paddingBottom).toBe('0px');
		expect(detailTdStyle.paddingLeft).toBe('0px');
		expect(detailTdStyle.paddingRight).toBe('0px');

		const rail = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o1"] [data-nested-rail]')
		);
		const railStyle = getComputedStyle(rail);
		expect(railStyle.borderTopLeftRadius).toBe('0px');
		expect(railStyle.borderLeftWidth).toBe('1px');

		const nestedTh = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o1"] th[data-nested-col="product"]')
		);
		const nestedTd = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o1"] td[data-nested-cell="product"]')
		);
		expect(Math.round(nestedTh.getBoundingClientRect().height)).toBe(24);
		expect(Math.round(nestedTd.getBoundingClientRect().height)).toBe(30);

		// Header chevron aligns over the body chevron on the LHS rail.
		const headerToggle = required(
			target.querySelector<HTMLElement>('button[data-row-detail-toggle="all"]')
		);
		const rowToggle = required(
			target.querySelector<HTMLElement>('button[data-row-detail-toggle="o1"]')
		);
		expect(
			Math.abs(headerToggle.getBoundingClientRect().left - rowToggle.getBoundingClientRect().left)
		).toBeLessThanOrEqual(1);

		// Wide nested table must not inflate outer table columns past the viewport width.
		const scrollPort = required(target.querySelector<HTMLElement>('[data-table-wide]'));
		const outerTable = required(
			target.querySelector<HTMLElement>('table:not([data-nested-table])')
		);
		const nestedScroll = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o1"] [data-nested-scroll]')
		);
		expect(nestedScroll.scrollWidth).toBeGreaterThan(scrollPort.clientWidth + 200);
		expect(outerTable.getBoundingClientRect().width).toBeLessThanOrEqual(
			scrollPort.clientWidth + 8
		);

		// Sibling nested tables lock to the exact same column widths (high-water mark across siblings).
		const o1Detail = required(target.querySelector<HTMLElement>('tr[data-row-detail="o1"]'));
		const o2Detail = required(target.querySelector<HTMLElement>('tr[data-row-detail="o2"]'));
		const o1Widths = nestedColumnWidths(o1Detail);
		const o2Widths = nestedColumnWidths(o2Detail);
		expect(o1Widths).toEqual(o2Widths);

		// Zero root-column jitter when collapsing one row, collapsing all, and re-expanding all.
		const baselineRoot = rootColumnWidths(target);

		rowToggle.click();
		flushSync();
		await tick();
		expect(target.querySelector('tr[data-row-detail="o1"]')).toBeNull();
		expect(rootColumnWidths(target)).toEqual(baselineRoot);
		// Collapsing the widest sibling must NEVER shrink remaining sibling column widths.
		expect(nestedColumnWidths(o2Detail)).toEqual(o1Widths);

		headerToggle.click();
		flushSync();
		await tick();
		expect(target.querySelectorAll('tr[data-row-detail]').length).toBe(0);
		expect(rootColumnWidths(target)).toEqual(baselineRoot);

		headerToggle.click();
		flushSync();
		await tick();
		expect(target.querySelectorAll('tr[data-row-detail]').length).toBe(3);
		expect(rootColumnWidths(target)).toEqual(baselineRoot);
		expect(
			nestedColumnWidths(required(target.querySelector<HTMLElement>('tr[data-row-detail="o1"]')))
		).toEqual(o1Widths);
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
	}
});

test('single-leader horizontal scroll syncs without snap-back and gates vertical scroll at max_rows', async () => {
	await page.viewport(1100, 820);
	localStorage.clear();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, { target, props: { rows: makeOrders(), key: 'nested-scroll' } });
	try {
		await expect
			.poll(() => target.querySelectorAll('table[data-nested-table][data-nested-locked]').length)
			.toBe(3);

		const s1 = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o1"] [data-nested-scroll]')
		);
		const s2 = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o2"] [data-nested-scroll]')
		);
		const s4 = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o4"] [data-nested-scroll]')
		);

		// Horizontal overflow exists; short bands keep overflow-y hidden, long bands (> 6 rows) allow vertical scroll.
		expect(s1.scrollWidth).toBeGreaterThan(s1.clientWidth + 100);
		expect(getComputedStyle(s1).overflowY).toBe('hidden');
		expect(getComputedStyle(s2).overflowY).toBe('hidden');
		expect(getComputedStyle(s4).overflowY).toBe('auto');
		expect(s4.scrollHeight).toBeGreaterThan(s4.clientHeight);

		const nextFrames = () =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			);

		// Scroll o1 horizontally: o2 and o4 follow cleanly and o1 never snaps back.
		s1.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, bubbles: true }));
		s1.scrollLeft = 220;
		s1.dispatchEvent(new Event('scroll'));
		await nextFrames();
		expect(Math.round(s1.scrollLeft)).toBe(220);
		expect(Math.round(s2.scrollLeft)).toBe(220);
		expect(Math.round(s4.scrollLeft)).toBe(220);

		// Collapse o2, scroll o1 further, then re-expand o2: o2 restores shared scrollLeft without resetting o1.
		const toggleO2 = required(
			target.querySelector<HTMLButtonElement>('button[data-row-detail-toggle="o2"]')
		);
		toggleO2.click();
		flushSync();
		await tick();

		s1.dispatchEvent(new WheelEvent('wheel', { deltaX: 90, bubbles: true }));
		s1.scrollLeft = 310;
		s1.dispatchEvent(new Event('scroll'));
		await nextFrames();

		toggleO2.click();
		flushSync();
		await tick();
		await nextFrames();

		const s2Reopened = required(
			target.querySelector<HTMLElement>('tr[data-row-detail="o2"] [data-nested-scroll]')
		);
		expect(Math.round(s2Reopened.scrollLeft)).toBe(310);
		expect(Math.round(s1.scrollLeft)).toBe(310);

		// Selecting parent row o1 propagates data-parent-selected onto its detail band.
		const firstCheckbox = required(
			target.querySelector<HTMLInputElement>(
				'table:not([data-nested-table]) > tbody > tr:not([data-row-detail]) input[type="checkbox"]'
			)
		);
		firstCheckbox.click();
		flushSync();
		await tick();
		expect(
			target.querySelector('tr[data-row-detail="o1"]')?.hasAttribute('data-parent-selected')
		).toBe(true);
		expect(
			target.querySelector('tr[data-row-detail="o2"]')?.hasAttribute('data-parent-selected')
		).toBe(false);
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
	}
});

test('mobile card view renders flush detail bands with zero padding and working collapse toggle', async () => {
	await page.viewport(390, 780);
	localStorage.clear();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(Harness, {
		target,
		props: { rows: makeOrders().slice(0, 2), key: 'nested-mobile', width: 390, height: 700 }
	});
	try {
		await expect.poll(() => target.querySelectorAll('li[data-row-detail]').length).toBe(2);
		const detailLi = required(target.querySelector<HTMLElement>('li[data-row-detail="o1"]'));
		const style = getComputedStyle(detailLi);
		expect(style.paddingTop).toBe('0px');
		expect(style.paddingBottom).toBe('0px');
		expect(style.paddingLeft).toBe('0px');
		expect(style.paddingRight).toBe('0px');

		const toggleO1 = required(
			target.querySelector<HTMLButtonElement>('button[data-row-detail-toggle="o1"]')
		);
		toggleO1.click();
		flushSync();
		await tick();
		expect(target.querySelector('li[data-row-detail="o1"]')).toBeNull();
		expect(target.querySelectorAll('li[data-row-detail]').length).toBe(1);
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
	}
});
