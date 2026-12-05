/// <reference types="@vitest/browser-playwright" />
import { required } from './support/required.ts';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { flushSync, mount, tick, unmount } from 'svelte';
import Harness from './support/table-columns-harness.svelte';
import '../../ui/src/base.css';

type ColumnRow = {
	readonly id: string;
	readonly code: string;
	readonly name: string;
	readonly note: string;
};

function makeRows(count: number): ColumnRow[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `row-${i}`,
		code: i < 50 ? `C${i}` : `LONG-PRODUCT-CODE-SERIES-${i}-EXTENDED`,
		name:
			i < 50
				? `Item ${i}`
				: `Very long product specification name #${i} that would expand auto-layout columns during virtual scroll`,
		note: i < 50 ? `N${i}` : `Extended warehouse delivery and settlement instructions for batch ${i}`
	}));
}

function columnWidths(target: HTMLElement): Record<string, number> {
	const result: Record<string, number> = {};
	for (const th of target.querySelectorAll<HTMLElement>('thead th[data-column]')) {
		const field = th.dataset.column;
		if (field) result[field] = Math.round(th.getBoundingClientRect().width);
	}
	return result;
}

function columnOrder(target: HTMLElement): string[] {
	return [...target.querySelectorAll<HTMLElement>('thead th[data-column]')].map(
		(th) => th.dataset.column ?? ''
	);
}

test('scrolling virtualized rows never changes column widths', async () => {
	await page.viewport(1100, 780);
	localStorage.clear();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const rows = makeRows(120);
	const view = mount(Harness, { target, props: { rows, key: 'scroll-stability' } });
	try {
		await expect
			.poll(() => target.querySelector('table')?.classList.contains('table-fixed'))
			.toBe(true);
		const initial = columnWidths(target);
		expect(initial.code).toBeGreaterThanOrEqual(64);
		expect(initial.name).toBeGreaterThanOrEqual(64);
		expect(initial.note).toBeGreaterThanOrEqual(64);

		const scroll = required(target.querySelector<HTMLElement>('[data-table-wide]'));
		expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

		// Scroll deep into the long-string rows so virtual_list unmounts top rows and mounts bottom rows.
		scroll.scrollTop = scroll.scrollHeight;
		scroll.dispatchEvent(new Event('scroll'));
		await tick();
		await expect
			.poll(() => target.textContent?.includes('LONG-PRODUCT-CODE-SERIES-119-EXTENDED'))
			.toBe(true);
		expect(columnWidths(target)).toEqual(initial);

		// Scroll back to the top: column widths remain untouched.
		scroll.scrollTop = 0;
		scroll.dispatchEvent(new Event('scroll'));
		await tick();
		await expect.poll(() => target.textContent?.includes('Item 0')).toBe(true);
		expect(columnWidths(target)).toEqual(initial);
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
	}
});

test('columns resize narrower and wider cleanly, reorder via drag-and-drop, and persist across remount', async () => {
	await page.viewport(1100, 780);
	localStorage.clear();
	const storageKey = 'ui.table.persist-cols';
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const rows = makeRows(10);
	let view = mount(Harness, { target, props: { rows, key: 'persist-cols' } });
	try {
		await expect
			.poll(() => target.querySelector('table')?.classList.contains('table-fixed'))
			.toBe(true);
		const before = columnWidths(target);
		expect(columnOrder(target)).toEqual(['code', 'name', 'note']);

		// Resize `code` narrower by 80px using pointer drag on its resize handle.
		const codeTh = required(target.querySelector<HTMLElement>('thead th[data-column="code"]'));
		const resizeHandle = required(codeTh.querySelector<HTMLElement>('[data-column-resize]'));
		const handleRect = resizeHandle.getBoundingClientRect();
		const startX = Math.round(handleRect.left + handleRect.width / 2);
		const startY = Math.round(handleRect.top + handleRect.height / 2);
		const targetNarrow = Math.max(64, required(before.code) - 80);

		resizeHandle.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				cancelable: true,
				button: 0,
				clientX: startX,
				clientY: startY,
				pointerId: 1
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointermove', {
				bubbles: true,
				clientX: startX - 80,
				clientY: startY,
				pointerId: 1
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointerup', {
				bubbles: true,
				clientX: startX - 80,
				clientY: startY,
				pointerId: 1
			})
		);
		flushSync();
		await tick();

		const afterNarrow = columnWidths(target);
		expect(afterNarrow.code).toBe(targetNarrow);
		// Sibling columns keep their widths instead of stretching to fill the gap.
		expect(afterNarrow.name).toBe(before.name);
		expect(afterNarrow.note).toBe(before.note);

		// Resize `code` wider by 110px: grows cleanly without squishing siblings.
		const wideRect = resizeHandle.getBoundingClientRect();
		const wideStartX = Math.round(wideRect.left + wideRect.width / 2);
		const wideStartY = Math.round(wideRect.top + wideRect.height / 2);
		const targetWide = targetNarrow + 110;
		resizeHandle.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				cancelable: true,
				button: 0,
				clientX: wideStartX,
				clientY: wideStartY,
				pointerId: 2
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointermove', {
				bubbles: true,
				clientX: wideStartX + 110,
				clientY: wideStartY,
				pointerId: 2
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointerup', {
				bubbles: true,
				clientX: wideStartX + 110,
				clientY: wideStartY,
				pointerId: 2
			})
		);
		flushSync();
		await tick();

		const afterWide = columnWidths(target);
		expect(afterWide.code).toBe(targetWide);
		expect(afterWide.name).toBe(before.name);
		expect(afterWide.note).toBe(before.note);

		// Pointer-drag `note` left across `name` and `code`: swaps live mid-drag with straight-cut overlay & dashed slot.
		const noteTh = required(target.querySelector<HTMLElement>('thead th[data-column="note"]'));
		const noteRect = noteTh.getBoundingClientRect();
		const codeRect = codeTh.getBoundingClientRect();
		const dragStartX = Math.round(noteRect.left + noteRect.width / 2);
		const dragStartY = Math.round(noteRect.top + noteRect.height / 2);
		const dragTargetX = Math.round(codeRect.left + 8);

		// First test Escape cancel: swaps live mid-drag, then reverts cleanly with zero persistence.
		noteTh.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				cancelable: true,
				button: 0,
				clientX: dragStartX,
				clientY: dragStartY,
				pointerId: 3
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointermove', {
				bubbles: true,
				clientX: dragTargetX,
				clientY: dragStartY,
				pointerId: 3
			})
		);
		await expect.poll(() => columnOrder(target)).toEqual(['note', 'code', 'name']);
		const overlay = required(document.querySelector<HTMLElement>('[data-column-drag-overlay="note"]'));
		expect(getComputedStyle(overlay).borderRadius).toBe('0px');
		expect(target.querySelector('thead th[data-column="note"][data-column-slot]')).not.toBeNull();
		expect(target.querySelector('tbody td[data-column-cell="note"][data-column-slot]')).not.toBeNull();

		document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		flushSync();
		await tick();
		expect(columnOrder(target)).toEqual(['code', 'name', 'note']);
		await expect.poll(() => document.querySelector('[data-column-drag-overlay]')).toBeNull();

		// Now commit pointer drag of `note` before `code`.
		const noteTh2 = required(target.querySelector<HTMLElement>('thead th[data-column="note"]'));
		const noteRect2 = noteTh2.getBoundingClientRect();
		const dragStartX2 = Math.round(noteRect2.left + noteRect2.width / 2);
		const dragStartY2 = Math.round(noteRect2.top + noteRect2.height / 2);
		noteTh2.dispatchEvent(
			new PointerEvent('pointerdown', {
				bubbles: true,
				cancelable: true,
				button: 0,
				clientX: dragStartX2,
				clientY: dragStartY2,
				pointerId: 4
			})
		);
		window.dispatchEvent(
			new PointerEvent('pointermove', {
				bubbles: true,
				clientX: dragTargetX,
				clientY: dragStartY2,
				pointerId: 4
			})
		);
		await expect.poll(() => columnOrder(target)).toEqual(['note', 'code', 'name']);
		window.dispatchEvent(
			new PointerEvent('pointerup', {
				bubbles: true,
				clientX: dragTargetX,
				clientY: dragStartY2,
				pointerId: 4
			})
		);
		flushSync();
		await tick();
		await expect.poll(() => document.querySelector('[data-column-drag-overlay]')).toBeNull();
		expect(columnOrder(target)).toEqual(['note', 'code', 'name']);

		// Verify persisted payload in localStorage.
		const savedRaw = localStorage.getItem(storageKey);
		expect(savedRaw).not.toBeNull();
		const saved = JSON.parse(savedRaw ?? '{}');
		expect(saved.widths?.code).toBe(targetWide);
		expect(saved.order).toEqual(['note', 'code', 'name']);

		// Unmount and remount: persisted column width and order are restored immediately.
		await unmount(view);
		view = mount(Harness, { target, props: { rows, key: 'persist-cols' } });
		await expect
			.poll(() => target.querySelector('table')?.classList.contains('table-fixed'))
			.toBe(true);
		expect(columnOrder(target)).toEqual(['note', 'code', 'name']);
		expect(columnWidths(target).code).toBe(targetWide);
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
	}
});
