import { committed } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { vi } from 'vitest';
import type { Json, UiContext } from '../src/client/contract.ts';
import type { KindsHost } from '../src/kinds/context.ts';
import { active_shortcut_scopes } from '../src/behaviors/shortcuts.svelte.ts';
import { mount_edge } from '../src/effect/index.ts';
import { UI_ZH, VIEW_ZH } from '../src/i18n-zh.ts';
import { fill } from '../src/text/messages.ts';
import type { DateMatrixChange, DateMatrixProps } from '../src/date-matrix/DateMatrix.svelte';
import { element } from './elements.ts';
import { browser, viewFixture } from './view-fixture.ts';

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
		let previous: readonly DateMatrixChange[] = [];
		let saves = 0;
		const target = yield* show(
			{
				rows,
				columns,
				numeric: true,
				value: () => '100',
				validate: (_row, _column, raw) => (/^\d+$/.test(raw) ? null : '请输入数字'),
				on_repeat_previous: () => previous,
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
		expect(cellAt(target, 0, 2).title).toBe('无效的值: 请输入数字');
		expect(english(target)).toEqual([]);

		yield* paste(cell, '250');
		yield* select(cell);
		yield* press(cell, 'a');
		yield* press(cell, 'c');
		expect(target.textContent).toContain('2 × 3 个单元格');
		expect(target.textContent).toContain('合计');
		expect(english(target)).toEqual([]);

		element<HTMLButtonElement>(target, '[data-matrix-repeat]').click();
		yield* browser(settle);
		previous = [{ row: 'r2', column: 'd2', value: '7' }];
		element<HTMLButtonElement>(target, '[data-matrix-repeat]').click();
		yield* browser(settle);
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
		expect(toasts.map((toast) => toast.text).join(' ')).toMatch(
			/已粘贴.*已复制.*上一期没有可沿用的值.*已沿用.*已填充/s
		);
		element<HTMLButtonElement>(target, '[data-dirty-save]').click();
		yield* browser(settle);
		expect(toasts.map((toast) => toast.text)).toContain(UI_ZH.conflict);
		element<HTMLButtonElement>(target, '[data-dirty-save]').click();
		yield* browser(settle);
		expect(element(target, '[data-dirty-save]').textContent).toContain('保存中');
		expect(english(target)).toEqual([]);
	})
);

it.live('DateMatrix says in the viewer’s language why a cell is locked, held or read-only', () =>
	Effect.gen(function* () {
		const catalog: NonNullable<KindsHost['catalog']> = {
			products: {
				label: ['name'],
				record_label: 'record.name',
				fields: { name: { kind: 'text' } }
			},
			pricing_floors: {
				label: ['floor_price'],
				fields: {
					product: { kind: 'text' },
					effective_on: { kind: 'date' },
					floor_price: { kind: 'int' },
					sealed: { kind: 'bool' }
				},
				create: { columns: ['product', 'effective_on', 'floor_price'] },
				update: { columns: ['floor_price'] },
				grants: { create: 'denied', update: 'conditional', delete: 'denied' },
				locks: [{ where: { sealed: { eq: true } } }]
			}
		};
		const floor = (id: string, effective_on: string, more: Record<string, Json> = {}) => ({
			id,
			revision: 1,
			product: 'p1',
			effective_on,
			floor_price: 5,
			sealed: false,
			...more
		});
		const text: Readonly<Record<string, string>> = { ...VIEW_ZH, 'models.products.label': '产品' };
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog,
				t: (key, vars = {}) => fill(text[key] ?? key, vars),
				act: committed,
				read: (model): { rows: Record<string, Json>[]; next: null } => ({
					rows:
						model === 'products'
							? [{ id: 'p1', revision: 1, name: '一号' }]
							: [
									floor('f1', '2026-12-07'),
									floor('f2', '2026-12-08', { sealed: true }),
									floor('f3', '2026-12-09', {
										$approval: {
											revision: 1, request_id: 'r1',
											status: 'Pending',
											step: 0,
											steps: [{ name: '财务', teams: ['finance'], users: [], required: 1 }],
											requester: '小王'
										}
									})
								],
					next: null
				})
			})
		);
		vi.spyOn(fuselage, 'clock').mockReturnValue({
			today: '2026-12-09',
			now: '2026-12-09T10:00:00Z'
		});
		const ctx: UiContext = { ui: { fuselage, kinds: { catalog, locale: 'zh-CN' } } };
		const target = yield* show(
			{
				ctx,
				of: 'pricing_floors',
				rows: 'products',
				row_key: 'product',
				date: 'effective_on',
				value: 'floor_price',
				span: 'week'
			},
			UI_ZH
		);
		expect(element(target, 'thead th').textContent).toContain('产品');
		expect(element(target, '[data-matrix-prev]').getAttribute('aria-label')).toBe('上一期');
		expect(element(target, '[data-matrix-next]').getAttribute('aria-label')).toBe('下一期');
		expect(cellAt(target, 0, 1).title).toBe(UI_ZH.state_locked);
		expect(cellAt(target, 0, 2).title).toContain('等待 财务');
		expect(cellAt(target, 0, 3).title).toBe(UI_ZH.no_grant);
		const cell = cellAt(target, 0, 0);
		yield* select(cell);
		yield* paste(cell, '6');
		expect(element(target, '[data-dirty-save]').textContent).toContain(UI_ZH.requestApproval);
		expect(english(target)).toEqual([]);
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
