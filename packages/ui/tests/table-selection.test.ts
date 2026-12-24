import { required, textOf } from './view-fixture.ts';
import { element } from './elements.ts';
import { Effect } from 'effect';
import { phoneWidth } from './dom.ts';
import assert from 'node:assert/strict';
import { it, afterEach } from '@effect/vitest';
import { vi } from 'vitest';
import { viewFixture, browser, type ReadOptions } from './view-fixture.ts';
import type { TableProps, TableSource } from '../src/table/Table.svelte';
import type { AgentSelection } from '../src/client/contract.ts';
import type { Value } from '@norbital-ai/store/kind';
import type { KindsHost } from '../src/kinds/context.ts';
import { active_shortcut_scopes } from '../src/behaviors/shortcuts.svelte.ts';
const { createRawSnippet, flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const mounted: (() => Promise<void>)[] = [];
const settle = async () => {
	for (let i = 0; i < 3; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
	flushSync();
};
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
	localStorage.clear();
});
async function show(
	rows: TableSource,
	columns: TableProps['columns'] = ['name'],
	on_open?: TableProps['on_open']
) {
	const calls: Value[] = [];
	const { fuselage } = await viewFixture();
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, {
		target,
		props: {
			fuselage,
			catalog: {},
			part: 'table',
			view: Table,
			props: {
				of: rows,
				columns,
				...(on_open === undefined ? {} : { on_open }),
				toolbar: {
					title: false,
					search: false,
					filter: false,
					export: false,
					new: false,
					actions: [
						{
							icon: 'lucide:download',
							name: 'Export selected',
							requires_selection: true,
							run: (ids) => void calls.push(ids)
						}
					]
				}
			}
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return { target, calls };
}
const button = (text: string) =>
	[...document.querySelectorAll<HTMLButtonElement>('button')].find(
		(b) => textOf(b).includes(text) || b.getAttribute('aria-label') === text
	);
async function menu() {
	element<HTMLButtonElement>(document, '[data-view-actions]').click();
	await settle();
}

it.live(
	'local record projections select stable IDs and pass only the selection to a callback',
	() =>
		Effect.gen(function* () {
			const { target, calls } = yield* browser(() =>
				show([
					{ id: 'run-a', name: 'January' },
					{ id: 'run-b', name: 'February' }
				])
			);
			assert.equal(
				target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]').length,
				2
			);
			yield* browser(() => menu());
			assert.equal(required(button('Export selected')).disabled, true);
			element<HTMLButtonElement>(document, '[data-view-actions]').click();
			yield* browser(() => settle());
			const box = required(
				target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]')[1]
			);
			box.click();
			yield* browser(() => settle());
			yield* browser(() => menu());
			assert.equal(required(button('Export selected')).disabled, false);
			required(button('Export selected')).click();
			yield* browser(() => settle());
			assert.deepEqual(calls, [['run-b']]);
		})
);

it.live('select all uses record IDs rather than local row positions', () =>
	Effect.gen(function* () {
		const { target, calls } = yield* browser(() =>
			show([
				{ id: 'run-a', name: 'January' },
				{ id: 'run-b', name: 'February' }
			])
		);
		element<HTMLInputElement>(target, '[data-table-select-all]').click();
		yield* browser(() => settle());
		yield* browser(() => menu());
		required(button('Export selected')).click();
		yield* browser(() => settle());
		assert.deepEqual(calls, [['run-a', 'run-b']]);
	})
);

it.live(
	'controlled server pages retain supplied rows and order while default local views use URL filters',
	() =>
		Effect.gen(function* () {
			const rows = [
				{ id: 'b', name: 'Beta' },
				{ id: 'a', name: 'Alpha' }
			];
			const { fuselage } = yield* browser(() => viewFixture());
			const footer = createRawSnippet(() => ({
				render: () => '<span data-provided-footer>Previous page</span>'
			}));
			for (const [key, value, expected] of [
				['q', 'Alpha', ['Alpha']],
				['q', 'no matching event', []],
				['where', '{"name":{"eq":"Alpha"}}', ['Alpha']],
				['order', 'name:asc', ['Alpha', 'Beta']]
			] as const) {
				for (const controlled of [false, true]) {
					const params = new URLSearchParams({
						[`server-page.${key}`]: value,
						'elsewhere.q': 'keep'
					});
					history.replaceState(null, '', `/?${params}`);
					const target = document.body.appendChild(document.createElement('div'));
					const app = mount(Harness, {
						target,
						props: {
							fuselage,
							catalog: {},
							part: 'table',
							view: Table,
							props: {
								of: rows,
								columns: ['name'],
								key: 'server-page',
								toolbar: false,
								controlled,
								footer
							}
						}
					});
					try {
						yield* browser(() => settle());
						assert.deepEqual(
							[...target.querySelectorAll('tbody tr')].map((row) => textOf(row).trim()),
							controlled ? ['Beta', 'Alpha'] : expected
						);
						if (controlled) assert.equal(location.search, `?${params}`);
						assert.ok(target.querySelector('[data-table-footer] [data-provided-footer]'));
					} finally {
						yield* browser(() => unmount(app));
						target.remove();
					}
				}
			}
			history.replaceState(null, '', '/');
		})
);

for (const [label, rows] of [
	['missing IDs', [{ name: 'January' }]],
	['blank IDs', [{ id: ' ', name: 'January' }]]
] as const)
	it.live(`local rows with ${label} cannot manufacture an action selection`, () =>
		Effect.gen(function* () {
			const { target, calls } = yield* browser(() => show(rows));
			assert.equal(
				target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]').length,
				0
			);
			yield* browser(() => menu());
			assert.equal(required(button('Export selected')).disabled, true);
			assert.deepEqual(calls, []);
		})
	);

const stock = {
	stock: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } }
} satisfies NonNullable<KindsHost['catalog']>;
it.live('a read request source shows its root and reads exactly the request it was given', () =>
	Effect.gen(function* () {
		const calls: { model: string; options: ReadOptions }[] = [];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog: stock,
				read: (model, options) => {
					calls.push({ model, options });
					return { rows: [{ id: 's1', revision: 1, name: 'Resin A' }], next: null };
				}
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: stock,
				part: 'table',
				view: Table,
				props: {
					of: fuselage.query({ stock: { where: { warehouse: { eq: 'main' } } } }),
					columns: ['name'],
					toolbar: { new: false }
				}
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(() =>
			vi.waitFor(async () => {
				flushSync();
				await tick();
				assert.equal(textOf(target).includes('Resin A'), true);
			})
		);
		// no page options are added to an authored read
		assert.deepEqual(required(calls[0]), {
			model: 'stock',
			options: { where: { warehouse: { eq: 'main' } } }
		});
	})
);

it.live('a phone card is its title and three fields; the row opens the rest', () =>
	Effect.gen(function* () {
		phoneWidth();
		const opened: Value[] = [];
		const { target } = yield* browser(() =>
			show(
				[
					{
						name: 'Sales',
						reference: 'INV-1',
						date: '2026-10-11',
						partner: 'Customer',
						sku: 'Resin A',
						net: '6.80',
						tax: '0.72'
					}
				],
				['name', 'reference', { field: 'date', label: 'Delivery date', card_label: 'Due' }, 'partner', 'sku', 'net', 'tax'],
				(row) => opened.push(row)
			)
		);
		const card = element<HTMLElement>(target, '[data-table-list] [data-row-card]');
		assert.ok(textOf(card).includes('Customer'));
		assert.equal(element(card, '.sr-only + [aria-hidden="true"]').textContent, 'Due');
		assert.ok(textOf(card).includes('Delivery date'));
		assert.equal(textOf(card).includes('Resin A'), false);
		assert.equal(card.querySelector('summary, a, button'), null);
		card.click();
		assert.equal(opened.length, 1);
		const { target: open } = yield* browser(() =>
			show(
				[
					{
						name: 'Sales',
						reference: 'INV-1',
						date: '2026-10-11',
						partner: 'Customer',
						sku: 'Resin A'
					}
				],
				['name', 'reference', 'date', 'partner', 'sku']
			)
		);
		assert.ok(textOf(element<HTMLElement>(open, '[data-row-card]')).includes('Resin A'));
	})
);

it.live('a phone card carries its own tick box, and once one is ticked a tap on a card selects it', () =>
	Effect.gen(function* () {
		phoneWidth();
		const opened: Value[] = [];
		const { target } = yield* browser(() =>
			show(
				[
					{ id: 'a', name: 'Resin A' },
					{ id: 'b', name: 'Resin B' }
				],
				['name'],
				(row) => opened.push(row)
			)
		);
		const boxes = () => [
			...target.querySelectorAll<HTMLInputElement>('[data-table-list] [data-row-select] input')
		];
		const cards = [...target.querySelectorAll<HTMLElement>('[data-table-list] [data-row-card]')];
		const ticked = () => boxes().map((box) => box.checked);
		assert.deepEqual(ticked(), [false, false], 'every card shows its box before anything is selected');
		required(boxes()[1]).click();
		yield* browser(settle);
		assert.deepEqual(ticked(), [false, true]);
		assert.equal(textOf(element(target, '[data-selected-count]')), '1 selected');
		required(cards[0]).click();
		yield* browser(settle);
		assert.deepEqual(ticked(), [true, true]);
		assert.equal(opened.length, 0, 'neither tap opened a record');
		for (const card of cards) card.click();
		yield* browser(settle);
		assert.equal(target.querySelector('[data-selected-count]'), null);
		required(cards[0]).click();
		assert.equal(opened.length, 1, 'with nothing selected a card opens again');
	})
);

it.live('an author scope changed in place clears the selection its toolbar actions run over', () =>
	Effect.gen(function* () {
		const calls: Value[] = [];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog: stock,
				read: (_model, options) =>
					JSON.stringify(options.where).includes('north')
						? { rows: [{ id: 's2', revision: 1, name: 'Resin B' }], next: null }
						: { rows: [{ id: 's1', revision: 1, name: 'Resin A' }], next: null }
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: stock,
				part: 'table',
				view: Table,
				props: {
					of: 'stock',
					columns: ['name'],
					where: { warehouse: { eq: 'main' } },
					toolbar: {
						title: false,
						search: false,
						filter: false,
						export: false,
						new: false,
						actions: [
							{
								icon: 'lucide:download',
								name: 'Export selected',
								requires_selection: true,
								run: (ids) => void calls.push(ids)
							}
						]
					}
				}
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		const shows = (name: string) =>
			browser(() =>
				vi.waitFor(async () => {
					await settle();
					assert.equal(textOf(target).includes(name), true);
				})
			);
		yield* shows('Resin A');
		element<HTMLInputElement>(target, 'tbody input[type=checkbox]').click();
		yield* browser(() => settle());
		app.setTableScope({ warehouse: { eq: 'north' } });
		yield* shows('Resin B');
		yield* browser(() => menu());
		assert.equal(required(button('Export selected')).disabled, true);
		assert.deepEqual(calls, []);
	})
);

it.live('clicking a sortable header cycles sort and persists it in the URL', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() =>
			show([
				{ id: 'b', name: 'Beta' },
				{ id: 'a', name: 'Alpha' }
			])
		);
		const nameTh = element<HTMLElement>(target, 'thead th[data-column="name"]');
		const rowNames = () =>
			[...target.querySelectorAll('tbody td[data-column-cell="name"]')].map((td) => textOf(td).trim());
		assert.deepEqual(rowNames(), ['Beta', 'Alpha']);
		nameTh.click();
		yield* browser(() => settle());
		assert.deepEqual(rowNames(), ['Alpha', 'Beta']);
		assert.equal(nameTh.getAttribute('aria-sort'), 'ascending');
		assert.equal(new URLSearchParams(location.search).get('rows.order'), 'name:asc');
		nameTh.click();
		yield* browser(() => settle());
		assert.deepEqual(rowNames(), ['Beta', 'Alpha']);
		assert.equal(nameTh.getAttribute('aria-sort'), 'descending');
		assert.equal(new URLSearchParams(location.search).get('rows.order'), 'name:desc');
		nameTh.click();
		yield* browser(() => settle());
		assert.equal(nameTh.getAttribute('aria-sort'), null);
		assert.equal(new URLSearchParams(location.search).get('rows.order'), null);
		history.replaceState(null, '', '/');
	})
);

it.live('whole-column pointer drag marks body slot cells and swaps live across columns', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() =>
			show(
				[
					{ id: 'a', name: 'Alpha', code: '100' },
					{ id: 'b', name: 'Beta', code: '200' }
				],
				['name', 'code']
			)
		);
		const nameTh = element<HTMLElement>(target, 'thead th[data-column="name"]');
		nameTh.dispatchEvent(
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
				clientX: 200,
				clientY: 16,
				pointerId: 1
			})
		);
		yield* browser(() => settle());
		assert.equal(
			target.querySelectorAll('tbody td[data-column-cell="name"][data-column-slot]').length,
			2
		);
		assert.deepEqual(
			[...target.querySelectorAll<HTMLElement>('thead th[data-column]')].map((th) => th.dataset.column),
			['code', 'name']
		);
		window.dispatchEvent(
			new PointerEvent('pointerup', {
				bubbles: true,
				clientX: 200,
				clientY: 16,
				pointerId: 1
			})
		);
		yield* browser(() => settle());
		assert.equal(target.querySelectorAll('[data-column-slot]').length, 0);
		assert.deepEqual(
			[...target.querySelectorAll<HTMLElement>('thead th[data-column]')].map((th) => th.dataset.column),
			['code', 'name']
		);
	})
);

it.live('selected rows swap --row-bg classes cleanly without conflicting default card class', () =>
	Effect.gen(function* () {
		const { target } = yield* browser(() =>
			show([
				{ id: 'run-a', name: 'January' },
				{ id: 'run-b', name: 'February' }
			])
		);
		const rows = [...target.querySelectorAll<HTMLTableRowElement>('tbody tr')];
		assert.equal(rows.length, 2);
		const first = required(rows[0]);
		const second = required(rows[1]);
		assert.ok(first.className.includes('[--row-bg:var(--color-card)]'));
		assert.ok(!first.className.includes('[--row-bg:color-mix(in_oklab,var(--color-brand)_9%'));
		required(target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]')[0]).click();
		yield* browser(() => settle());
		assert.equal(element<HTMLTableElement>(target, 'table').getAttribute('data-selecting'), 'true');
		assert.ok(first.className.includes('[--row-bg:color-mix(in_oklab,var(--color-brand)_9%'));
		assert.ok(!first.className.includes('[--row-bg:var(--color-card)]'));
		assert.ok(!first.className.includes('hover:[--row-bg:color-mix(in_oklab,var(--color-muted)_45%'));
		assert.ok(second.className.includes('[--row-bg:var(--color-card)]'));
	})
);

it.live('row selector uses pure hover/selecting classes (never focus-within), footer unhides columns, and cell selection + keyboard copy work', () =>
	Effect.gen(function* () {
		let copied = '';
		const prevClipboard = navigator.clipboard;
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copied = text;
				}
			}
		});
		try {
			const { target } = yield* browser(() =>
				show(
					[
						{ id: 'run-a', name: 'January', code: 'M1' },
						{ id: 'run-b', name: 'February', code: 'M2' }
					],
					['name', 'code']
				)
			);
			const table = element<HTMLTableElement>(target, 'table');
			const firstRow = required(target.querySelectorAll<HTMLTableRowElement>('tbody tr')[0]);
			const firstSelect = element<HTMLElement>(firstRow, '[data-row-select]');
			assert.ok(firstSelect.className.includes('group-hover/row:opacity-100'));
			assert.ok(!firstSelect.className.includes('group-focus-within'));

			// Clicking a non-lead cell focuses/selects it and Cmd+C copies cell text
			const codeCell = element<HTMLTableCellElement>(firstRow, 'td[data-column-cell="code"]');
			codeCell.click();
			yield* browser(settle);
			assert.equal(codeCell.dataset.cellFocused, 'true');
			const wide = element<HTMLElement>(target, '[data-table-wide]');
			wide.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true }));
			yield* browser(settle);
			assert.equal(copied, 'M1');
			wide.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			yield* browser(settle);
			assert.equal(codeCell.dataset.cellFocused, undefined);

			// Hide a column and verify footer unhide control restores it
			element<HTMLButtonElement>(target, '[data-column-menu="code"]').click();
			yield* browser(settle);
			const hideItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
				textOf(el).includes('Hide')
			);
			required(hideItem).click();
			yield* browser(settle);
			assert.equal(target.querySelector('[data-column="code"]'), null);
			element<HTMLButtonElement>(target, '[data-hidden-columns-trigger]').click();
			yield* browser(settle);
			element<HTMLButtonElement>(document, '[data-unhide-column="code"]').click();
			yield* browser(settle);
			assert.ok(target.querySelector('[data-column="code"]'));

			// Keyboard Cmd/Ctrl+A selects all rows and Cmd/Ctrl+C copies TSV to clipboard
			wide.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true }));
			yield* browser(settle);
			assert.equal(table.getAttribute('data-selecting'), 'true');
			wide.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true }));
			yield* browser(settle);
			assert.equal(copied, 'Name\tCode\nJanuary\tM1\nFebruary\tM2');
		} finally {
			Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
		}
	})
);

it.live('Table SelectionBar forwards Ask Norbius for row & cell-range selection and registers table shortcut scope', () =>
	Effect.gen(function* () {
		const asked: AgentSelection[] = [];
		const catalog: NonNullable<KindsHost['catalog']> = {
			orders: {
				record_label: 'record.code',
				label: ['code'],
				fields: {
					code: { kind: 'text' },
					notes: { kind: 'text' }
				},
				update: { columns: ['code', 'notes'] },
				grants: { create: 'allow', update: 'allow', delete: 'allow' }
			}
		};
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog,
				read: () => ({
					rows: [
						{ id: 'o1', revision: 1, code: 'ORD-1', notes: 'First' },
						{ id: 'o2', revision: 1, code: 'ORD-2', notes: 'Second' }
					],
					next: null,
					total: 2
				})
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog,
				ask_agent: (selection) => {
					asked.push(selection);
				},
				part: 'table',
				view: Table,
				props: {
					of: 'orders',
					columns: ['code', 'notes'],
					inline_edit: true,
					toolbar: { title: false, search: false, filter: false, export: false, new: false }
				}
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(() =>
			vi.waitFor(async () => {
				await settle();
				assert.equal(target.querySelectorAll('tbody tr').length, 2);
			})
		);

		// Shortcut scope registered while Table is mounted
		const scopes = active_shortcut_scopes();
		const tableScope = scopes.find((s) => s.id === 'table');
		assert.ok(tableScope !== undefined);
		assert.ok(tableScope.entries.some((entry) => entry.keys === 'mod+c'));

		// Row selection Ask Norbius
		required(target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]')[0]).click();
		yield* browser(settle);
		element<HTMLButtonElement>(target, '[data-selection] [data-ask-norbius]').click();
		assert.deepEqual(asked, [{ model: 'orders', ids: ['o1'] }]);

		// Clear row selection and select a 2x2 cell range -> matrix stays selected with no Ask Norbius clutter
		element<HTMLButtonElement>(target, '[data-select-clear]').click();
		yield* browser(settle);
		const firstCell = required(target.querySelectorAll<HTMLTableCellElement>('tbody td[data-column-cell="code"]')[0]);
		const lastCell = required(target.querySelectorAll<HTMLTableCellElement>('tbody td[data-column-cell="notes"]')[1]);
		firstCell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
		lastCell.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
		window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
		yield* browser(settle);

		assert.equal(target.querySelector('[data-cell-range-bar] [data-ask-norbius]'), null);
		assert.equal(target.querySelectorAll('tbody td[data-cell-selected]').length, 4);
	})
);
