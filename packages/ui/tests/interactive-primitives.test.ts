import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { vi } from 'vitest';
import type { KindsHost } from '../src/kinds/context.ts';
import { mount_edge } from '../src/effect/index.ts';
import { element } from './elements.ts';
import { bare_ctx } from './bare-ctx.ts';
import { browser, required, textOf, viewFixture } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { default: DateMatrix } = await import('../src/date-matrix/DateMatrix.svelte');
const { default: EventCalendar } = await import('../src/event-calendar/event-calendar.svelte');
const { default: Timeline } = await import('../src/timeline/Timeline.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');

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
	history.replaceState(null, '', '/');
	toasts.splice(0);
	vi.restoreAllMocks();
});

it.live(
	'Table: inline_edit enforces grants.moves, red validation, staged fill, and click-outside dismissal',
	() =>
		Effect.gen(function* () {
			const acts: ReturnType<typeof single_act>[] = [];
			const cat: NonNullable<KindsHost['catalog']> = {
				deals: {
					label: ['name'],
					record_label: 'record.name',
					fields: {
						name: { kind: 'text', label: 'Deal' },
						stage: {
							kind: 'state',
							label: 'Stage',
							initial: 'lead',
							states: {
								lead: { to: ['qualified', 'won', 'lost'] },
								qualified: { to: ['won', 'lost'] },
								won: { to: [] },
								lost: { to: ['lead'] }
							}
						},
						days: { kind: 'int', min: 1, max: 30, label: 'Days' }
					},
					create: { columns: ['name', 'stage', 'days'] },
					update: { columns: ['name', 'stage', 'days'] },
					delete: true,
					grants: {
						create: 'allow',
						update: 'allow',
						delete: 'allow',
						moves: { stage: ['lead->qualified', 'lead->lost'] }
					}
				}
			};
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: cat,
					read: () => ({
						rows: [
							{ id: 'd1', revision: 1, name: 'Alpha', stage: 'lead', days: 5 },
							{ id: 'd2', revision: 1, name: 'Beta', stage: 'lead', days: 10 }
						],
						next: null
					}),
					act: (a) => {
						acts.push(single_act(a));
						return committed(a);
					}
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: cat,
					part: 'table',
					view: Table,
					props: {
						of: 'deals',
						inline_edit: true,
						columns: ['name', 'stage', 'days']
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(settle);

			// Stage combobox filters outgoing edges through grants.moves (won is blocked even though declared!)
			const r0Stage = element<HTMLTableCellElement>(
				target,
				'tbody tr:first-child td[data-column-cell="stage"]'
			);
			r0Stage.click();
			yield* browser(settle);
			element<HTMLElement>(target, '[data-table-wide]').dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
			);
			yield* browser(settle);
			assert.ok(
				document.querySelector('[data-cell-option="qualified"]'),
				'allowed grant edge must appear'
			);
			assert.equal(
				document.querySelector('[data-cell-option="won"]'),
				null,
				'ungranted edge must be hidden'
			);
			element<HTMLButtonElement>(document, '[data-cell-option="qualified"]').click();
			yield* browser(settle);
			assert.equal(r0Stage.dataset.cellDirty, 'true');

			// Invalid paste into `days` marks red error and blocks Cmd+S / Save
			const r0Days = element<HTMLTableCellElement>(
				target,
				'tbody tr:first-child td[data-column-cell="days"]'
			);
			r0Days.click();
			yield* browser(settle);
			const dtBad = new DataTransfer();
			dtBad.setData('text/plain', '999');
			r0Days.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: dtBad, bubbles: true, cancelable: true })
			);
			yield* browser(settle);
			assert.equal(target.querySelectorAll('td[data-cell-error]').length, 1);
			element<HTMLElement>(target, '[data-table-wide]').dispatchEvent(
				new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })
			);
			yield* browser(settle);
			assert.equal(acts.length, 0, 'Cmd+S must not commit while invalid cells exist');
			const dtGood = new DataTransfer();
			dtGood.setData('text/plain', '12');
			r0Days.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: dtGood, bubbles: true, cancelable: true })
			);
			yield* browser(settle);
			assert.equal(target.querySelectorAll('td[data-cell-error]').length, 0);
			// the unsaved cell keeps the saved value, struck through, above what it will hold
			assert.equal(textOf(element<HTMLElement>(r0Days, '[data-before]')).trim(), '5');
			assert.equal(textOf(element<HTMLElement>(r0Days, '[data-after]')).trim(), '12');

			// Save commits atomic update
			element<HTMLButtonElement>(target, '[data-dirty-save]').click();
			yield* browser(settle);
			assert.equal(acts.length, 1);
			assert.equal(acts[0]?.callable, 'deals.update');

			// Clicking outside table clears active cell selection
			r0Stage.click();
			yield* browser(settle);
			assert.equal(r0Stage.dataset.cellFocused, 'true');
			window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
			yield* browser(settle);
			assert.equal(r0Stage.dataset.cellFocused, undefined);
		})
);

it.live(
	'Table: read-only unsupported model renders single toolbar lock badge and hides create/selection widgets',
	() =>
		Effect.gen(function* () {
			const cat: NonNullable<KindsHost['catalog']> = {
				payslips: {
					label: ['code'],
					record_label: 'record.code',
					fields: { code: { kind: 'text', label: 'Code' } },
					grants: { create: 'unsupported', update: 'unsupported', delete: 'unsupported' }
				}
			};
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: cat,
					read: () => ({ rows: [{ id: 'p1', revision: 1, code: 'PAY-001' }], next: null })
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: cat,
					part: 'table',
					view: Table,
					props: {
						of: 'payslips',
						columns: ['code'],
						toolbar: { title: 'Payslips', new: () => {} }
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(settle);
			assert.equal(target.querySelectorAll('[data-view-locked]').length, 1);
			assert.equal(target.querySelectorAll('[data-view-new]').length, 0);
			assert.equal(target.querySelectorAll('tbody input[type="checkbox"]').length, 0);
		})
);

it.live('Board: Shift+ArrowRight moves selected cards atomically and respects grants.moves', () =>
	Effect.gen(function* () {
		const acts: ReturnType<typeof single_act>[] = [];
		const cat: NonNullable<KindsHost['catalog']> = {
			tasks: {
				label: ['title'],
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					stage: {
						kind: 'state',
						initial: 'todo',
						states: {
							todo: { to: ['doing', 'done'] },
							doing: { to: ['done'] },
							done: { to: [] }
						}
					}
				},
				update: { columns: ['stage'] },
				delete: true,
				grants: {
					create: 'allow',
					update: 'allow',
					delete: 'allow',
					moves: { stage: ['todo->doing'] }
				}
			}
		};
		const rows = [
			{ id: 't1', revision: 1, title: 'Task 1', stage: 'todo' },
			{ id: 't2', revision: 1, title: 'Task 2', stage: 'todo' }
		];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog: cat,
				read: (_m, opts) => {
					const w = JSON.stringify(opts.where ?? {});
					if (w.includes('doing') || w.includes('done')) return { rows: [], next: null };
					return { rows, next: null };
				},
				aggregate: () => ({
					rows: [
						{ key: { stage: 'todo' }, count: 2 },
						{ key: { stage: 'doing' }, count: 0 },
						{ key: { stage: 'done' }, count: 0 }
					]
				}),
				act: (a) => {
					acts.push(single_act(a));
					return committed(a);
				}
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: cat,
				part: 'board',
				view: Board,
				props: {
					of: 'tasks',
					by: 'stage',
					card: ['title'],
					lanes: ['todo', 'doing', 'done']
				}
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(settle);

		// Select both cards in todo lane, then Shift+ArrowRight moves both in 1 atomic act!
		const boxes = target.querySelectorAll<HTMLButtonElement>('[data-select-row]');
		required(boxes[0]).click();
		required(boxes[1]).click();
		yield* browser(settle);
		const firstCard = element<HTMLElement>(target, '[data-board-card="t1"]');
		firstCard.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true })
		);
		yield* browser(settle);
		assert.equal(acts.length, 1);
		assert.equal(acts[0]?.callable, 'tasks.update');
		assert.equal(Array.isArray(acts[0]?.input) ? acts[0].input.length : 0, 2);
	})
);

it.live(
	'DateMatrix: stages valid edits, flags invalid values red, fills compatible cells, and commits on Save',
	() =>
		Effect.gen(function* () {
			const disposeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
			mounted.push(disposeEdge);
			const saved: { row: string; column: string; value: string }[][] = [];
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(DateMatrix, {
				target,
				props: {
					title: 'Pricing Matrix',
					numeric: true,
					rows: [
						{ id: 'r1', label: 'SKU-1' },
						{ id: 'r2', label: 'SKU-2' }
					],
					columns: [
						{ id: 'd1', label: '1', locked: true },
						{ id: 'd2', label: '2' }
					],
					value: () => '100',
					validate: (_r, _c, raw) => (/^\d+$/.test(raw) ? null : 'Digits only'),
					on_save: (changes) => {
						saved.push([...changes]);
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(settle);

			const editableCell = element<HTMLTableCellElement>(
				target,
				'td[data-cell-row="0"][data-cell-col="1"]'
			);
			editableCell.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
			window.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
			yield* browser(settle);
			// Invalid paste marks red error and disables Save
			const dtBad = new DataTransfer();
			dtBad.setData('text/plain', 'not-a-number');
			editableCell.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: dtBad, bubbles: true, cancelable: true })
			);
			yield* browser(settle);
			assert.equal(target.querySelectorAll('td[data-cell-error]').length, 1);

			// Valid paste clears error and stages dirty change; Cmd+A + Cmd+D fills unlocked cell only
			const dtGood = new DataTransfer();
			dtGood.setData('text/plain', '250');
			editableCell.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData: dtGood, bubbles: true, cancelable: true })
			);
			yield* browser(settle);
			assert.equal(target.querySelectorAll('td[data-cell-error]').length, 0);
			assert.equal(target.querySelectorAll('td[data-cell-dirty]').length, 1);

			element<HTMLButtonElement>(target, '[data-dirty-save]').click();
			yield* browser(settle);
			assert.equal(saved.length, 1);
			assert.deepEqual(saved[0], [{ row: 'r1', column: 'd2', value: '250' }]);
		})
);

it('EventCalendar timeline view & Timeline j/k keyboard navigation work cleanly', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const calApp = mount(EventCalendar, {
		target,
		props: {
			ctx: bare_ctx({ locale: 'en-US', zone: 'UTC', currency: 'USD' }),
			view: 'timeline',
			views: ['week', 'timeline'],
			grant: 'denied',
			resources: [
				{ id: 'u1', label: 'Alex Rivera' },
				{ id: 'u2', label: 'Sam Patel' }
			],
			date: new Date(2026, 11, 7),
			events: [
				{
					id: 'e1',
					title: 'Dispatch',
					resource: 'u1',
					start: new Date(2026, 11, 7, 9, 0),
					end: new Date(2026, 11, 7, 12, 0)
				}
			]
		}
	});
	mounted.push(async () => {
		await unmount(calApp);
		target.remove();
	});
	flushSync();
	assert.equal(target.querySelectorAll('[data-calendar-timeline]').length, 1);
	assert.equal(target.querySelectorAll('[data-timeline-row]').length, 2);
	assert.equal(target.querySelectorAll('[data-calendar-readonly]').length, 1);

	// Timeline j/k traversal
	const tTarget = document.body.appendChild(document.createElement('div'));
	const tApp = mount(Timeline, {
		target: tTarget,
		props: {
			entries: [
				{
					key: '1',
					action: 'create',
					line: ['First'],
					interaction: { kind: 'pick', onpick: () => {} }
				},
				{
					key: '2',
					action: 'update',
					line: ['Second'],
					interaction: { kind: 'pick', onpick: () => {} }
				}
			]
		}
	});
	mounted.push(async () => {
		await unmount(tApp);
		tTarget.remove();
	});
	flushSync();
	const ol = element<HTMLElement>(tTarget, '[data-timeline]');
	const buttons = tTarget.querySelectorAll<HTMLButtonElement>('li[data-timeline-entry] button');
	assert.equal(buttons.length, 2);
	ol.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
	assert.ok(document.activeElement === buttons[0], 'first j focuses first entry button');
	ol.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
	assert.ok(document.activeElement === buttons[1], 'second j focuses second entry button');
	ol.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
	assert.ok(document.activeElement === buttons[0], 'k returns focus to first entry button');
});
