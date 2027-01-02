import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { vi } from 'vitest';
import type { AgentSelection, FileRef, UiContext } from '../src/client/contract.ts';
import type { KindsHost } from '../src/kinds/context.ts';
import type { TableProps } from '../src/table/Table.svelte';
import type { Row } from '../src/model/types.ts';
import { active_shortcut_scopes } from '../src/behaviors/shortcuts.svelte.ts';
import { element } from './elements.ts';
import { browser, required, textOf, viewFixture, type ViewScript } from './view-fixture.ts';
import { settle } from './settle.ts';

const { mount, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
// The filter panel loads with its popover (or its trigger's hover or focus); loaded here, an open renders it within `settle`.
await import('../src/filter/FilterPanel.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');

const mounted: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
	localStorage.clear();
	history.replaceState(null, '', '/');
	toasts.splice(0);
	vi.restoreAllMocks();
});

async function mountModelTable({
	model,
	catalog,
	rows,
	props = {},
	script = {},
	upload,
	ask_agent,
	url = '/'
}: {
	model: string;
	catalog: NonNullable<KindsHost['catalog']>;
	rows: readonly Row[];
	props?: Partial<Omit<TableProps, 'ctx' | 'of'>>;
	script?: Partial<ViewScript>;
	upload?: KindsHost['upload'];
	ask_agent?: UiContext['ui']['ask_agent'];
	url?: string;
}) {
	history.replaceState(null, '', url);
	const acts: ReturnType<typeof single_act>[] = [];
	const fixture = await viewFixture({
		catalog,
		...script,
		read: () => ({ rows: [...rows], next: null, total: rows.length }),
		act: (body, key) => {
			const { callable, input } = single_act(body);
			acts.push({ callable, input });
			return script.act?.(body, key) ?? committed(body);
		}
	});
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			fuselage: fixture.fuselage,
			catalog,
			upload,
			ask_agent,
			part: 'table',
			view: Table,
			props: {
				of: model,
				...props
			}
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await vi.waitFor(async () => {
		await settle();
		assert.ok(target.querySelector('tbody tr'));
	});
	return { target, acts };
}

describe('Table group_by collapsible sections & URL round-trip', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		tasks: {
			record_label: 'record.title',
			label: ['title'],
			fields: {
				title: { kind: 'text' },
				status: {
					kind: 'state',
					initial: 'open',
					states: { open: { to: ['done'] }, done: {} }
				},
				priority: { kind: 'enum', values: ['high', 'low'] },
				urgent: { kind: 'bool' },
				hours: { kind: 'int' }
			},
			relations: {
				owner: { targets: ['sys_user'], optional: true }
			}
		},
		sys_user: {
			record_label: 'record.name',
			label: ['name'],
			fields: { name: { kind: 'text' } }
		}
	};

	const rows: Row[] = [
		{
			id: 't1',
			revision: 1,
			title: 'Fix billing',
			status: 'open',
			priority: 'high',
			urgent: true,
			hours: 3,
			owner: null
		},
		{
			id: 't2',
			revision: 1,
			title: 'Ship docs',
			status: 'done',
			priority: 'low',
			urgent: false,
			hours: 2,
			owner: null
		},
		{
			id: 't3',
			revision: 1,
			title: 'Add tests',
			status: 'open',
			priority: 'low',
			urgent: true,
			hours: 4,
			owner: null
		}
	];

	it.live(
		'renders collapsible group sections for default group_by and collapses/expands rows',
		() =>
			Effect.gen(function* () {
				const { target } = yield* browser(() =>
					mountModelTable({
						model: 'tasks',
						catalog,
						rows,
						props: {
							columns: ['title', 'status', 'priority', 'urgent', 'hours'],
							group_by: 'status'
						}
					})
				);

				const headers = [
					...target.querySelectorAll<HTMLTableRowElement>('tbody tr[data-group-header]')
				];
				expect(headers.map((h) => h.dataset['groupHeader'])).toEqual(['open', 'done']);
				expect(textOf(element<HTMLElement>(required(headers[0]), '[data-group-count]'))).toBe('2');
				expect(textOf(element<HTMLElement>(required(headers[1]), '[data-group-count]'))).toBe('1');

				const dataRows = () =>
					target.querySelectorAll('tbody tr:not([data-group-header]):not([aria-hidden])');
				expect(dataRows().length).toBe(3);

				// Collapse 'open' group
				const openToggle = element<HTMLButtonElement>(required(headers[0]), 'button');
				expect(openToggle.getAttribute('aria-expanded')).toBe('true');
				openToggle.click();
				yield* browser(settle);
				expect(openToggle.getAttribute('aria-expanded')).toBe('false');
				expect(required(headers[0]).dataset['groupCollapsed']).toBe('true');
				expect(dataRows().length).toBe(1);

				// Re-expand 'open' group
				openToggle.click();
				yield* browser(settle);
				expect(openToggle.getAttribute('aria-expanded')).toBe('true');
				expect(dataRows().length).toBe(3);
			})
	);

	it.live(
		'offers enum/state/bool/ref columns in ViewPopover and persists ?<key>.group= override in URL',
		() =>
			Effect.gen(function* () {
				const { target } = yield* browser(() =>
					mountModelTable({
						model: 'tasks',
						catalog,
						rows,
						props: {
							key: 'backlog',
							columns: ['title', 'status', 'priority', 'urgent', 'hours'],
							group_by: 'status'
						}
					})
				);

				// Open ViewPopover and inspect Group by options
				element<HTMLElement>(document, '[data-view-trigger]').click();
				yield* browser(settle);
				element<HTMLButtonElement>(document, '[data-group-by] [role="combobox"]').click();
				yield* browser(settle);

				const optionValues = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
					.map((opt) => opt.dataset['value'])
					.filter((val): val is string => val !== undefined && val !== '');
				expect(optionValues).toContain('status');
				expect(optionValues).toContain('priority');
				expect(optionValues).toContain('urgent');
				expect(optionValues).toContain('owner');
				expect(optionValues).not.toContain('title');
				expect(optionValues).not.toContain('hours');

				// Switch grouping to 'priority' -> URL ?backlog.group=priority
				element<HTMLButtonElement>(
					document,
					'[role="option"][data-value="priority"] button'
				).click();
				yield* browser(settle);
				expect(new URLSearchParams(location.search).get('backlog.group')).toBe('priority');
				const headers = [
					...target.querySelectorAll<HTMLTableRowElement>('tbody tr[data-group-header]')
				];
				expect(headers.map((h) => h.dataset['groupHeader'])).toEqual(['high', 'low']);

				// Mounting with ?backlog.group=urgent overrides group_by="status"
				const { target: target2 } = yield* browser(() =>
					mountModelTable({
						model: 'tasks',
						catalog,
						rows,
						url: '/?backlog.group=urgent',
						props: {
							key: 'backlog',
							columns: ['title', 'status', 'urgent'],
							group_by: 'status'
						}
					})
				);
				const urlHeaders = [
					...target2.querySelectorAll<HTMLTableRowElement>('tbody tr[data-group-header]')
				];
				expect(urlHeaders.map((h) => h.dataset['groupHeader'])).toEqual(['true', 'false']);
			})
	);
});

describe('Table reorder_by drag & keyboard row reordering', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		steps: {
			record_label: 'record.name',
			label: ['name'],
			fields: {
				name: { kind: 'text' },
				position: { kind: 'int' },
				locked: { kind: 'bool' }
			},
			update: { columns: ['name', 'position'] },
			locks: [{ where: { locked: { eq: true } } }],
			grants: { create: 'allow', update: 'allow', delete: 'allow' }
		}
	};

	const rows: Row[] = [
		{ id: 's1', revision: 10, name: 'Step One', position: 1, locked: false },
		{ id: 's2', revision: 11, name: 'Step Two', position: 2, locked: false },
		{ id: 's3', revision: 12, name: 'Step Three', position: 3, locked: false }
	];

	it.live('submits one atomic fuselage.act rank update on Alt+ArrowDown and drag-drop', () =>
		Effect.gen(function* () {
			const { target, acts } = yield* browser(() =>
				mountModelTable({
					model: 'steps',
					catalog,
					rows,
					props: {
						columns: ['name', 'position'],
						reorder_by: 'position',
						toolbar: { title: false, search: false, filter: false, export: false, new: false }
					}
				})
			);

			expect(target.querySelectorAll('[data-row-reorder]').length).toBe(3);
			// Verify table shortcut scope documents alt+ArrowUp / alt+ArrowDown
			const tableScope = active_shortcut_scopes().find((s) => s.id === 'table');
			assert.ok(tableScope !== undefined);
			expect(tableScope.entries.some((e) => e.keys === 'alt+ArrowDown')).toBe(true);

			// Move row s1 down via Alt+ArrowDown on its grip handle
			const grip1 = element<HTMLButtonElement>(target, '[data-row-reorder="s1"]');
			grip1.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: 'ArrowDown',
					altKey: true,
					bubbles: true,
					cancelable: true
				})
			);
			yield* browser(settle);

			expect(acts).toEqual([
				{
					callable: 'steps.update',
					input: [
						{ target: { id: 's2', revision: 11 }, set: { position: 1 } },
						{ target: { id: 's1', revision: 10 }, set: { position: 2 } }
					]
				}
			]);

			// Also test HTML5 drag-and-drop moving s3 to position of s1
			const trs = [...target.querySelectorAll<HTMLTableRowElement>('tbody tr')];
			const tr1 = required(trs[0]);
			const tr3 = required(trs[2]);
			tr3.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
			tr1.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
			tr1.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
			yield* browser(settle);

			expect(acts[1]).toEqual({
				callable: 'steps.update',
				input: [
					{ target: { id: 's3', revision: 12 }, set: { position: 1 } },
					{ target: { id: 's1', revision: 10 }, set: { position: 2 } },
					{ target: { id: 's2', revision: 11 }, set: { position: 3 } }
				]
			});
		})
	);

	it.live('respects matchesLock and disables reorder handles when grouped or locked', () =>
		Effect.gen(function* () {
			const lockedRows: Row[] = [
				{ id: 's1', revision: 1, name: 'Unlocked', position: 1, locked: false },
				{ id: 's2', revision: 2, name: 'Locked', position: 2, locked: true }
			];
			const { target, acts } = yield* browser(() =>
				mountModelTable({
					model: 'steps',
					catalog,
					rows: lockedRows,
					props: {
						columns: ['name', 'position'],
						reorder_by: 'position',
						toolbar: { title: false, search: false, filter: false, export: false, new: false }
					}
				})
			);

			// Unlocked row has handle; locked row does not
			expect(target.querySelector('[data-row-reorder="s1"]')).not.toBeNull();
			expect(target.querySelector('[data-row-reorder="s2"]')).toBeNull();

			// Trying to move s1 onto locked s2 does NOT emit any act
			const grip1 = element<HTMLButtonElement>(target, '[data-row-reorder="s1"]');
			grip1.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: 'ArrowDown',
					altKey: true,
					bubbles: true,
					cancelable: true
				})
			);
			yield* browser(settle);
			expect(acts).toEqual([]);

			// Grouped table disables row reordering handles
			const { target: groupedTarget } = yield* browser(() =>
				mountModelTable({
					model: 'steps',
					catalog,
					rows,
					props: {
						columns: ['name', 'position'],
						reorder_by: 'position',
						group_by: 'locked',
						toolbar: { title: false, search: false, filter: false, export: false, new: false }
					}
				})
			);
			expect(groupedTarget.querySelectorAll('[data-row-reorder]').length).toBe(0);
		})
	);
});

describe('Table desktop file-drop onto writable file cells', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		invoices: {
			record_label: 'record.number',
			label: ['number'],
			fields: {
				number: { kind: 'text' },
				receipt: { kind: 'file', accept: ['application/pdf'], max: '10MiB', optional: true },
				archived_pdf: { kind: 'file', accept: ['application/pdf'], max: '10MiB', optional: true },
				locked: { kind: 'bool' }
			},
			update: { columns: ['number', 'receipt'] },
			readonly_fields: { archived_pdf: 'sync_owned' },
			locks: [{ where: { locked: { eq: true } } }],
			grants: { create: 'allow', update: 'allow', delete: 'allow' }
		}
	};

	const rows: Row[] = [
		{
			id: 'inv-1',
			revision: 4,
			number: 'INV-001',
			receipt: null,
			archived_pdf: null,
			locked: false
		},
		{ id: 'inv-2', revision: 5, number: 'INV-002', receipt: null, archived_pdf: null, locked: true }
	];

	function makeDropEvent(type: 'dragover' | 'dragleave' | 'drop', file?: File): Event {
		const event = new Event(type, { bubbles: true, cancelable: true });
		if (file !== undefined) {
			Object.defineProperty(event, 'dataTransfer', {
				value: {
					dropEffect: 'none',
					files: [file],
					types: ['Files']
				}
			});
		}
		return event;
	}

	it.live(
		'highlights writable file cell on dragover, uploads on drop, and patches via fuselage.act',
		() =>
			Effect.gen(function* () {
				const uploadedCalls: { readonly name: string; readonly field: string }[] = [];
				const uploadedRef: FileRef = {
					id: 'file-99',
					name: 'receipt.pdf',
					mime: 'application/pdf',
					size: 1024
				};
				const { target, acts } = yield* browser(() =>
					mountModelTable({
						model: 'invoices',
						catalog,
						rows,
						props: {
							columns: ['number', 'receipt', 'archived_pdf'],
							toolbar: { title: false, search: false, filter: false, export: false, new: false }
						},
						upload: (file, field) => {
							uploadedCalls.push({ name: file.name, field });
							return Effect.succeed(uploadedRef);
						}
					})
				);

				const pdf = new File(['%PDF-1.4'], 'receipt.pdf', { type: 'application/pdf' });
				const writableCell = required(
					target.querySelectorAll<HTMLTableCellElement>('tbody td[data-column-cell="receipt"]')[0]
				);

				// dragover highlights active drop target
				writableCell.dispatchEvent(makeDropEvent('dragover', pdf));
				yield* browser(settle);
				expect(writableCell.dataset['fileDropActive']).toBe('true');

				// dragleave clears highlight
				writableCell.dispatchEvent(makeDropEvent('dragleave'));
				yield* browser(settle);
				expect(writableCell.dataset['fileDropActive']).toBeUndefined();

				// drop uploads and calls invoices.update
				writableCell.dispatchEvent(makeDropEvent('drop', pdf));
				yield* browser(settle);

				expect(uploadedCalls).toEqual([{ name: 'receipt.pdf', field: 'invoices.receipt' }]);
				expect(acts).toEqual([
					{
						callable: 'invoices.update',
						input: [
							{
								target: { id: 'inv-1', revision: 4 },
								set: { receipt: uploadedRef }
							}
						]
					}
				]);

				// Readonly file column and locked row ignore file drop
				const readonlyCell = required(
					target.querySelectorAll<HTMLTableCellElement>(
						'tbody td[data-column-cell="archived_pdf"]'
					)[0]
				);
				const lockedCell = required(
					target.querySelectorAll<HTMLTableCellElement>('tbody td[data-column-cell="receipt"]')[1]
				);
				readonlyCell.dispatchEvent(makeDropEvent('drop', pdf));
				lockedCell.dispatchEvent(makeDropEvent('drop', pdf));
				yield* browser(settle);
				expect(uploadedCalls.length).toBe(1);
				expect(acts.length).toBe(1);
			})
	);

	it.live('shows error toast when upload fails without calling fuselage.act', () =>
		Effect.gen(function* () {
			const { target, acts } = yield* browser(() =>
				mountModelTable({
					model: 'invoices',
					catalog,
					rows,
					props: {
						columns: ['number', 'receipt'],
						toolbar: { title: false, search: false, filter: false, export: false, new: false }
					},
					upload: () =>
						Effect.fail({
							_tag: 'TransportFailed' as const,
							name: 'TransportFailed',
							status: 500,
							message: 'Upload storage unavailable'
						})
				})
			);

			const pdf = new File(['%PDF-1.4'], 'receipt.pdf', { type: 'application/pdf' });
			const writableCell = required(
				target.querySelectorAll<HTMLTableCellElement>('tbody td[data-column-cell="receipt"]')[0]
			);
			writableCell.dispatchEvent(makeDropEvent('drop', pdf));
			yield* browser(settle);

			expect(acts).toEqual([]);
			expect(
				toasts.some((t) => t.tone === 'error' && t.text.includes('Upload storage unavailable'))
			).toBe(true);
		})
	);
});

describe('Table universal cell-matrix selection and explicit selection_matrix_aggregation', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		expenses: {
			record_label: 'record.title',
			label: ['title'],
			fields: {
				title: { kind: 'text' },
				currency: { kind: 'text' },
				amount: { kind: 'money', currency: 'currency' },
				qty: { kind: 'int' },
				rate: { kind: 'decimal', scale: 2 }
			}
		}
	};

	const rows: Row[] = [
		{
			id: 'e1',
			revision: 1,
			title: 'Cloud',
			currency: 'USD',
			amount: '1000.00',
			qty: 2,
			rate: '1.50'
		},
		{
			id: 'e2',
			revision: 1,
			title: 'Tools',
			currency: 'USD',
			amount: '200.00',
			qty: 4,
			rate: '2.50'
		},
		{
			id: 'e3',
			revision: 1,
			title: 'Travel',
			currency: 'EUR',
			amount: '400.00',
			qty: 3,
			rate: '2.00'
		}
	];

	it.live('preserves selected text in the clicked row and still opens other records', () =>
		Effect.gen(function* () {
			const opened: string[] = [];
			const { target } = yield* browser(() =>
				mountModelTable({
					model: 'expenses',
					catalog,
					rows,
					props: { columns: ['title'], on_open: (row) => opened.push(String(row['id'])) }
				})
			);
			const cells = target.querySelectorAll<HTMLTableCellElement>(
				'tbody td[data-column-cell="title"]'
			);
			const selection = required(document.getSelection());
			const range = document.createRange();
			range.selectNodeContents(required(cells[1]));
			selection.removeAllRanges();
			selection.addRange(range);
			try {
				expect(selection.toString()).toContain('Tools');
				required(cells[1]).click();
				expect(opened).toEqual([]);
				required(cells[0]).click();
				expect(opened).toEqual(['e1']);
			} finally {
				selection.removeAllRanges();
			}
		})
	);

	it.live(
		'enables 2D matrix selection on browse-first tables without inline edit and runs only explicit selection_matrix_aggregation in the footer',
		() =>
			Effect.gen(function* () {
				const opened: string[] = [];
				const { target } = yield* browser(() =>
					mountModelTable({
						model: 'expenses',
						catalog,
						rows,
						props: {
							columns: ['title', 'amount', 'qty', 'rate'],
							on_open: (row) => opened.push(String(row['id'])),
							toolbar: { title: false, search: false, filter: false, export: false, new: false },
							selection_matrix_aggregation: {
								amount: (cells) => {
									const buckets = new Map<string, number>();
									for (const cell of cells) {
										const cur = String(cell.row['currency'] ?? '');
										const n = Number(cell.value);
										if (!Number.isFinite(n)) continue;
										buckets.set(cur, (buckets.get(cur) ?? 0) + n);
									}
									if (buckets.size === 0) return null;
									return {
										label: 'Amount sum',
										value: [...buckets.entries()]
											.map(([cur, total]) => `${cur} ${total.toFixed(2)}`)
											.join(' · ')
									};
								}
							}
						}
					})
				);

				expect(target.querySelector('tfoot[data-table-summary]')).toBeNull();

				// Single click on a browse-first table still opens the record
				const titleCells = target.querySelectorAll<HTMLTableCellElement>(
					'tbody td[data-column-cell="title"]'
				);
				required(titleCells[0]).click();
				yield* browser(settle);
				expect(opened).toEqual(['e1']);

				// Drag across amount column (3 rows) -> selects 3×1 matrix without opening or exposing inline edit
				const amountCells = target.querySelectorAll<HTMLTableCellElement>(
					'tbody td[data-column-cell="amount"]'
				);
				required(amountCells[0]).dispatchEvent(
					new PointerEvent('pointerdown', { bubbles: true, button: 0 })
				);
				required(amountCells[1]).dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
				required(amountCells[2]).dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
				window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
				yield* browser(settle);

				expect(opened).toEqual(['e1']);
				const rangeBar = element<HTMLElement>(target, '[data-table-footer] [data-cell-range-bar]');
				expect(rangeBar.querySelector('[data-cell-matrix-label]')).toBeNull();
				expect(rangeBar.querySelector('[data-ask-norbius]')).toBeNull();
				expect(rangeBar.querySelector('[data-cell-edit-btn]')).toBeNull();
				expect(textOf(element(rangeBar, '[data-cell-aggregation="Amount sum"]'))).toContain(
					'USD 1200.00 · EUR 400.00'
				);

				// Drag across unconfigured column (rate) -> matrix selection works with NO footer clutter or implicit sum
				const rateCells = target.querySelectorAll<HTMLTableCellElement>(
					'tbody td[data-column-cell="rate"]'
				);
				required(rateCells[0]).dispatchEvent(
					new PointerEvent('pointerdown', { bubbles: true, button: 0 })
				);
				required(rateCells[1]).dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
				window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
				yield* browser(settle);

				expect(target.querySelector('[data-cell-range-bar]')).toBeNull();
				expect(target.querySelectorAll('tbody td[data-cell-selected]').length).toBe(2);
			})
	);
});

describe('Table SelectionBar Ask Norbius for rows and cell ranges', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		deals: {
			record_label: 'record.name',
			label: ['name'],
			fields: {
				name: { kind: 'text' },
				stage: { kind: 'enum', values: ['lead', 'won'] }
			},
			update: { columns: ['name', 'stage'] },
			grants: { create: 'allow', update: 'allow', delete: 'allow' }
		}
	};

	const rows: Row[] = [
		{ id: 'd1', revision: 1, name: 'Acme', stage: 'lead' },
		{ id: 'd2', revision: 1, name: 'Globex', stage: 'won' }
	];

	it.live('calls ctx.ui.ask_agent with selected row ids and with cell-range summary', () =>
		Effect.gen(function* () {
			const asked: AgentSelection[] = [];
			const { target } = yield* browser(() =>
				mountModelTable({
					model: 'deals',
					catalog,
					rows,
					ask_agent: (selection) => {
						asked.push(selection);
					},
					props: {
						columns: ['name', 'stage'],
						inline_edit: true,
						toolbar: { title: false, search: false, filter: false, export: false, new: false }
					}
				})
			);

			// Select both rows -> Ask Norbius
			const boxes = target.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]');
			required(boxes[0]).click();
			required(boxes[1]).click();
			yield* browser(settle);
			element<HTMLButtonElement>(target, '[data-selection] [data-ask-norbius]').click();
			expect(asked[0]).toEqual({ model: 'deals', ids: ['d1', 'd2'] });

			// Clear row selection, select 2 cells in column 'stage' -> no Ask Norbius clutter in cell-range bar
			element<HTMLButtonElement>(target, '[data-select-clear]').click();
			yield* browser(settle);
			const stageCells = target.querySelectorAll<HTMLTableCellElement>(
				'tbody td[data-column-cell="stage"]'
			);
			required(stageCells[0]).dispatchEvent(
				new PointerEvent('pointerdown', { bubbles: true, button: 0 })
			);
			required(stageCells[1]).dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
			window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
			yield* browser(settle);

			expect(target.querySelector('[data-cell-range-bar] [data-ask-norbius]')).toBeNull();
			expect(target.querySelectorAll('tbody td[data-cell-selected]').length).toBe(2);
		})
	);

	it.live(
		'columns with filterable: false and sortable: false hide header filter popovers and ignore header sort clicks',
		() =>
			Effect.gen(function* () {
				const { target } = yield* browser(() =>
					mountModelTable({
						model: 'deals',
						catalog,
						rows,
						props: {
							columns: [
								'name',
								{ field: 'stage', label: 'Derived stage', filterable: false, sortable: false }
							]
						}
					})
				);

				expect(target.querySelector('[data-column-filter="name"]')).not.toBeNull();
				expect(target.querySelector('[data-column-filter="stage"]')).toBeNull();

				const stageHeader = element<HTMLElement>(target, 'th[data-column="stage"]');
				stageHeader.click();
				yield* browser(settle);
				expect(stageHeader.getAttribute('aria-sort')).toBeNull();
			})
	);
});

it.live('offers no change of a row that waits for approval, and does of one sent back', () =>
	Effect.gen(function* () {
		const catalog: NonNullable<KindsHost['catalog']> = {
			steps: {
				record_label: 'record.name',
				label: ['name'],
				fields: {
					name: { kind: 'text' },
					position: { kind: 'int' },
					receipt: { kind: 'file', accept: ['application/pdf'], max: '10MiB', optional: true }
				},
				update: { columns: ['name', 'position', 'receipt'] },
				grants: { create: 'allow', update: 'allow', delete: 'allow' }
			}
		};
		const under = (status: 'Pending' | 'ChangesRequested') => ({
			request_id: 'r1',
			revision: 1,
			status,
			step: 0,
			steps: [{ name: 'Review', teams: ['ops'], users: [], required: 1 }],
			requester: 'Ada'
		});
		const { target, acts } = yield* browser(() =>
			mountModelTable({
				model: 'steps',
				catalog,
				rows: [
					{ id: 'free', revision: 1, name: 'Free', position: 1, receipt: null },
					{
						id: 'waits',
						revision: 1,
						name: 'Waits',
						position: 2,
						receipt: null,
						$approval: under('Pending')
					},
					{
						id: 'back',
						revision: 1,
						name: 'Sent back',
						position: 3,
						receipt: null,
						$approval: under('ChangesRequested')
					}
				],
				props: {
					columns: ['name', 'position', 'receipt'],
					reorder_by: 'position',
					inline_edit: true,
					toolbar: { title: false, search: false, filter: false, export: false, new: false }
				},
				upload: () => Effect.succeed({ id: 'f1', name: 'a.pdf', mime: 'application/pdf', size: 1 })
			})
		);
		const offered = [0, 1, 2].map((at) => {
			const row = required(target.querySelectorAll<HTMLElement>('[data-table-wide] tbody tr')[at]);
			const cell = element<HTMLElement>(row, '[data-column-cell="name"]');
			return {
				edit: cell.dataset['cellReadonly'] === undefined,
				move: row.querySelector('[data-row-reorder]') !== null,
				why: cell.getAttribute('title')
			};
		});
		expect(offered).toEqual([
			{ edit: true, move: true, why: null },
			{
				edit: false,
				move: false,
				why: 'Under approval: nobody may change it while it waits for Review.'
			},
			{ edit: true, move: true, why: null }
		]);
		const drop = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(drop, 'dataTransfer', {
			value: { files: [new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' })] }
		});
		required(
			target.querySelectorAll<HTMLElement>('tbody td[data-column-cell="receipt"]')[1]
		).dispatchEvent(drop);
		yield* browser(settle);
		expect(acts).toEqual([]);
	})
);
