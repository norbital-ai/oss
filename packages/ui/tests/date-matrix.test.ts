import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { vi } from 'vitest';
import { active_shortcut_scopes } from '../src/behaviors/shortcuts.svelte.ts';
import { mount_edge } from '../src/effect/index.ts';
import { UI_ZH } from '../src/i18n-zh.ts';
import type { DateMatrixProps } from '../src/date-matrix/DateMatrix.svelte';
import { element } from './elements.ts';
import { browser } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: DateMatrix } = await import('../src/date-matrix/DateMatrix.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');

const mounted: (() => Promise<void>)[] = [];
const settle = async () => {
	for (let i = 0; i < 4; i++) {
		flushSync();
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	flushSync();
};
// a toast another file's test left outlives it in a shared worker
beforeEach(() => void toasts.splice(0));
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
	toasts.splice(0);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const show = Effect.fnUntraced(function* (
	props: DateMatrixProps,
	text: Partial<typeof UI_ZH> = {}
) {
	mounted.push(mount_edge(ManagedRuntime.make(Layer.empty)));
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(DateMatrix, {
		target,
		props,
		context: new Map([[Symbol.for('norbital.ui.text'), text]])
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	yield* browser(settle);
	return target;
});
const cellAt = (target: HTMLElement, row: number, col: number) =>
	element<HTMLTableCellElement>(target, `td[data-cell-row="${row}"][data-cell-col="${col}"]`);
const select = Effect.fnUntraced(function* (cell: HTMLElement) {
	cell.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
	window.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
	yield* browser(settle);
});
const press = Effect.fnUntraced(function* (cell: HTMLElement, key: string) {
	cell.dispatchEvent(
		new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true })
	);
	yield* browser(settle);
});
const paste = Effect.fnUntraced(function* (cell: HTMLElement, text: string) {
	const clipboardData = new DataTransfer();
	clipboardData.setData('text/plain', text);
	cell.dispatchEvent(
		new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
	);
	yield* browser(settle);
});

/** What a person can read here that is still English: the test's own data is digits and Chinese, a shortcut its keys. */
const english = (target: HTMLElement): readonly string[] =>
	[target, ...target.querySelectorAll('*')]
		.flatMap((node) => [
			...[...node.childNodes].flatMap((child) =>
				child.nodeType === Node.TEXT_NODE ? [child.textContent ?? ''] : []
			),
			...['title', 'aria-label', 'placeholder'].map((name) => node.getAttribute(name) ?? '')
		])
		.concat(
			toasts.map((toast) => toast.text),
			active_shortcut_scopes().flatMap(({ title, entries }) => [
				title,
				...entries.map(({ label }) => label)
			])
		)
		.filter((text) => /[a-z]{2,}/i.test(text.replace(/\bCtrl\b/g, '')));

const rows = [
	{ id: 'r1', label: '一号' },
	{ id: 'r2', label: '二号' }
];
const columns = [
	{ id: 'd1', label: '1', locked: true },
	{ id: 'd2', label: '2' },
	{ id: 'd3', label: '3' }
];

it.live('DateMatrix speaks the viewer’s language: edits, locks, toasts and shortcuts', () =>
	Effect.gen(function* () {
		let saves = 0;
		const target = yield* show(
			{
				rows,
				columns,
				numeric: true,
				value: () => '100',
				validate: (_row, _column, raw) => (/^\d+$/.test(raw) ? null : '请输入数字'),
				on_save: () => {
					saves += 1;
					return saves === 1
						? Effect.fail(Object.assign(new Error('another write'), { _tag: 'ActConflict' }))
						: Effect.never;
				}
			},
			UI_ZH
		);
		expect(target.textContent).toContain('2 行 × 3 个日期');
		expect(english(target)).toEqual([]);

		const cell = cellAt(target, 0, 1);
		yield* select(cell);
		yield* paste(cell, '250\tx');
		expect(target.textContent).toContain('1 项未保存');
		expect(target.textContent).toContain('1 个无效');
		expect(cellAt(target, 0, 2).title).toBe('无效值: 请输入数字');
		expect(english(target)).toEqual([]);

		yield* paste(cell, '250');
		yield* select(cell);
		yield* press(cell, 'a');
		yield* press(cell, 'c');
		expect(target.textContent).toContain('2 × 3 个单元格');
		expect(target.textContent).toContain('合计');
		expect(english(target)).toEqual([]);

		yield* select(cell);
		window.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
		cell.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'ArrowDown',
				shiftKey: true,
				bubbles: true,
				cancelable: true
			})
		);
		yield* browser(settle);
		yield* press(cell, 'd');
		expect(toasts.map((toast) => toast.text).join(' ')).toMatch(/已粘贴.*已复制.*已填充/s);
		element<HTMLButtonElement>(target, '[data-dirty-save]').click();
		yield* browser(settle);
		expect(toasts.map((toast) => toast.text)).toContain(UI_ZH.conflict);
		element<HTMLButtonElement>(target, '[data-dirty-save]').click();
		yield* browser(settle);
		expect(element(target, '[data-dirty-save]').textContent).toContain('保存中');
		expect(english(target)).toEqual([]);
	})
);

it.live('DateMatrix keeps what an edited cell held, struck through, beside what it will hold', () =>
	Effect.gen(function* () {
		const target = yield* show({
			rows,
			columns,
			numeric: true,
			value: (row, column) => (row === 'r1' && column === 'd2' ? '100' : ''),
			on_save: () => Effect.void
		});
		const values = (cell: HTMLElement) => [
			cell.querySelector('[data-before]')?.textContent?.trim(),
			cell.querySelector('[data-after]')?.textContent?.trim()
		];
		const cell = cellAt(target, 0, 1);
		expect(values(cell)).toEqual([undefined, undefined]);
		yield* select(cell);
		yield* paste(cell, '250\t7');
		expect(values(cell)).toEqual(['100', '250']);
		// a cell that held nothing has nothing to strike through
		expect(values(cellAt(target, 0, 2))).toEqual([undefined, '7']);
		// the phone's list tells the picked day's beside its input
		const day = [...target.querySelectorAll<HTMLButtonElement>('[data-matrix-mobile] button')].find(
			(button) => button.textContent?.trim() === '2'
		);
		day?.click();
		yield* browser(settle);
		expect(target.querySelector('[data-matrix-mobile] [data-before]')?.textContent).toBe('100');
	})
);

it.live('DateMatrix says in the viewer’s language why a cell is locked or read-only', () =>
	Effect.gen(function* () {
		const held = yield* show(
			{
				rows,
				columns,
				value: () => '5',
				grant: 'conditional',
				cell_locked: (_row, column) => (column === 'd3' ? '已结算' : null),
				on_save: () => {}
			},
			UI_ZH
		);
		expect(cellAt(held, 0, 0).title).toBe(UI_ZH.lockedPeriod);
		expect(cellAt(held, 0, 2).title).toBe('已结算');
		const cell = cellAt(held, 0, 1);
		yield* select(cell);
		yield* paste(cell, '6');
		expect(element(held, '[data-dirty-save]').textContent).toContain(UI_ZH.requestApproval);
		expect(english(held)).toEqual([]);

		const denied = yield* show({ rows, columns, value: () => '5', grant: 'denied' }, UI_ZH);
		expect(cellAt(denied, 0, 1).title).toBe(UI_ZH.no_grant);
		expect(element(denied, '[data-view-locked]').textContent).toContain(UI_ZH.readOnly);
		expect(english(denied)).toEqual([]);
	})
);

it.live('DateMatrix keeps the dates in view: its own grid scrolls, under a header that stays', () =>
	Effect.gen(function* () {
		const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
		/** What a box taking its size tells whoever watches it. */
		const sized = new Map<Element, () => void>();
		vi.stubGlobal(
			'ResizeObserver',
			class {
				readonly told: () => void;
				constructor(told: () => void) {
					this.told = told;
				}
				observe(box: Element) {
					sized.set(box, this.told);
				}
				disconnect() {}
			}
		);
		const target = yield* show({
			rows,
			columns: columns.map((column, i) => ({ ...column, today: i === 1 })),
			value: () => ''
		});
		const view = element<HTMLElement>(target, '[data-view="date-matrix"]');
		const header = element<HTMLElement>(target, 'thead');
		const [port, ...outer] = [...target.querySelectorAll<HTMLElement>('*')]
			.filter((node) => node.contains(header) && /\boverflow-(x-|y-)?auto\b/.test(node.className))
			.reverse();
		assert.ok(port !== undefined);
		expect(outer).toEqual([]);
		// both ways in one port, bounded by the view's place, else by the window: what scrolls has the header on top
		for (const name of ['overflow-auto', 'min-h-0', 'flex-1', 'max-h-[calc(100dvh-6rem)]'])
			expect(port.classList.contains(name), name).toBe(true);
		for (const name of ['sticky', 'top-0'])
			expect(header.classList.contains(name), name).toBe(true);
		for (const name of ['flex', 'h-full', 'flex-col', 'flex-1'])
			expect(view.classList.contains(name), name).toBe(true);

		// a phone lists one day: its strip stands outside what scrolls, and opens on today
		const phone = element<HTMLElement>(target, '[data-matrix-mobile]');
		const strip = element<HTMLElement>(phone, 'button[aria-pressed="true"]');
		expect(strip.textContent).toContain('2');
		// it is brought into view once its strip has a size: a page may show the matrix only when its rows come
		expect(reveal).not.toHaveBeenCalled();
		sized.get(strip)?.();
		expect(reveal.mock.contexts).toEqual([strip]);
		expect(element(phone, '[data-matrix-scroll]').contains(strip)).toBe(false);
	})
);

it.live('DateMatrix asks before a tab with unsaved edits closes', () =>
	Effect.gen(function* () {
		const target = yield* show({ rows, columns, value: () => '', on_save: () => {} });
		const held = () => {
			const leaving = new Event('beforeunload', { cancelable: true });
			window.dispatchEvent(leaving);
			return leaving.defaultPrevented;
		};
		expect(held()).toBe(false);
		const cell = cellAt(target, 0, 1);
		yield* select(cell);
		yield* paste(cell, '5');
		expect(held()).toBe(true);
		element<HTMLButtonElement>(target, '[data-dirty-save]').click();
		yield* browser(settle);
		expect(held()).toBe(false);
	})
);
