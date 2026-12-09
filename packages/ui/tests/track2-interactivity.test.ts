import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { vi } from 'vitest';
import type { AgentSelection, Json, UiContext } from '../src/client/contract.ts';
import type { KindsHost } from '../src/kinds/context.ts';
import { mount_edge } from '../src/effect/index.ts';
import { active_shortcut_scopes } from '../src/behaviors/shortcuts.svelte.ts';
import { element } from './elements.ts';
import { gl, reset } from './maplibre.ts';
import { browser, viewFixture } from './view-fixture.ts';

vi.mock(
	'https://cdn.jsdelivr.net/npm/maplibre-gl@6.16.0/dist/maplibre-gl.mjs',
	() => import('./maplibre.ts')
);

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: DateMatrix } = await import('../src/date-matrix/DateMatrix.svelte');
const { default: EventCalendar } = await import('../src/event-calendar/event-calendar.svelte');
const { default: MapView } = await import('../src/map/Map.svelte');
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

beforeEach(() => {
	gl.zoom = 16;
	gl.inView = true;
});
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
	localStorage.clear();
	history.replaceState(null, '', '/');
	toasts.splice(0);
	reset();
	vi.restoreAllMocks();
});

describe('DateMatrix model-bound mode & Repeat previous', () => {
	it.live(
		'queries rows and cells, navigates periods, enforces locks/$approval, commits atomic update+create, and repeats previous period',
		() =>
			Effect.gen(function* () {
				const disposeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
				mounted.push(disposeEdge);

				const actBodies: Readonly<Record<string, unknown>>[] = [];
				const readCalls: { model: string; where: unknown }[] = [];
				const catalog: NonNullable<KindsHost['catalog']> = {
					products: {
						label: ['name'],
						record_label: 'record.name',
						fields: { name: { kind: 'text', label: 'Product' } }
					},
					pricing_floors: {
						label: ['floor_price'],
						fields: {
							product: { kind: 'text' },
							effective_on: { kind: 'date' },
							floor_price: { kind: 'int', min: 1 },
							locked_flag: { kind: 'bool' }
						},
						create: { columns: ['product', 'effective_on', 'floor_price'] },
						update: { columns: ['floor_price'] },
						grants: { create: 'allow', update: 'allow', delete: 'denied' },
						locks: [{ where: { locked_flag: { eq: true } } }]
					}
				};

				const { fuselage } = yield* browser(() =>
					viewFixture({
						catalog,
						read: (model, options) => {
							readCalls.push({ model, where: options.where });
							if (model === 'products') {
								return {
									rows: [
										{ id: 'p1', revision: 1, name: 'Arabica' },
										{ id: 'p2', revision: 1, name: 'Robusta' }
									],
									next: null
								};
							}
							const whereStr = JSON.stringify(options.where ?? {});
							// Previous week query: 2026-11-30 .. 2026-12-06
							if (whereStr.includes('2026-11-30')) {
								return {
									rows: [
										{
											id: 'prev-1',
											revision: 1,
											product: 'p1',
											effective_on: '2026-11-30',
											floor_price: 420,
											locked_flag: false
										},
										{
											id: 'prev-2',
											revision: 1,
											product: 'p2',
											effective_on: '2026-12-01',
											floor_price: 310,
											locked_flag: false
										}
									],
									next: null
								};
							}
							// Active week: 2026-12-07 .. 2026-12-13
							const activeRows: readonly Record<string, Json>[] = [
								{
									id: 'pf1',
									revision: 3,
									product: 'p1',
									effective_on: '2026-12-07',
									floor_price: 500,
									locked_flag: false
								},
								{
									id: 'pf-locked',
									revision: 1,
									product: 'p2',
									effective_on: '2026-12-07',
									floor_price: 200,
									locked_flag: true
								},
								{
									id: 'pf-approval',
									revision: 2,
									product: 'p2',
									effective_on: '2026-12-08',
									floor_price: 250,
									locked_flag: false,
									$approval: {
										request_id: 'req-9',
										status: 'Pending',
										step: 0,
										steps: [{ name: 'Finance', teams: ['finance'], users: [], required: 1 }],
										requester: 'Ada'
									}
								}
							];
							return { rows: activeRows, next: null };
						},
						act: (body) => {
							if ('acts' in body) actBodies.push(body.acts);
							return committed(body);
						}
					})
				);

				vi.spyOn(fuselage, 'clock').mockReturnValue({
					today: '2026-12-09',
					now: '2026-12-09T10:00:00Z'
				});
				const ctx: UiContext = { ui: { fuselage, kinds: { catalog, locale: 'en-US' } } };
				const target = document.body.appendChild(document.createElement('div'));
				const app = mount(DateMatrix, {
					target,
					props: {
						ctx,
						of: 'pricing_floors',
						rows: 'products',
						row_key: 'product',
						date: 'effective_on',
						value: 'floor_price',
						span: 'week',
						initial_date: '2026-12-09',
						title: 'Daily Floor Prices'
					}
				});
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				yield* browser(settle);

				// Shortcut scope registered
				expect(active_shortcut_scopes().map((s) => s.id)).toContain('date-matrix');

				// 7 columns for Mon 2026-12-07 .. Sun 2026-12-13; today highlighted on 2026-12-09
				const cols = [...target.querySelectorAll('th[data-matrix-col]')];
				expect(cols).toHaveLength(7);
				expect(cols[0]?.getAttribute('data-matrix-col')).toBe('2026-12-07');
				expect(cols[2]?.getAttribute('data-matrix-col')).toBe('2026-12-09');
				expect(cols[2]?.hasAttribute('data-col-today')).toBe(true);
				expect(cols[5]?.hasAttribute('data-col-weekend')).toBe(true);

				// Entity rows rendered via recordText
				expect(target.querySelector('[data-matrix-row="p1"]')?.textContent).toContain('Arabica');
				expect(target.querySelector('[data-matrix-row="p2"]')?.textContent).toContain('Robusta');

				// Locked row via matchesLock & $approval indicator
				const lockedCell = element<HTMLTableCellElement>(
					target,
					'td[data-cell-row="1"][data-cell-col="0"]'
				);
				expect(lockedCell.dataset['cellReadonly']).toBe('true');

				const approvalCell = element<HTMLTableCellElement>(
					target,
					'td[data-cell-row="1"][data-cell-col="1"]'
				);
				expect(approvalCell.dataset['cellApproval']).toBe('Pending');
				expect(approvalCell.querySelector('[data-approval-mark]')).not.toBeNull();
				expect(approvalCell.dataset['cellReadonly']).toBe('true');

				// Edit an existing cell (p1, 2026-12-07) and an empty cell (p1, 2026-12-08)
				const existingCell = element<HTMLTableCellElement>(
					target,
					'td[data-cell-row="0"][data-cell-col="0"]'
				);
				existingCell.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
				window.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
				yield* browser(settle);
				const dt1 = new DataTransfer();
				dt1.setData('text/plain', '550\t600');
				existingCell.dispatchEvent(
					new ClipboardEvent('paste', { clipboardData: dt1, bubbles: true, cancelable: true })
				);
				yield* browser(settle);

				// Save commits ONE atomic act with both update and create
				element<HTMLButtonElement>(target, '[data-dirty-save]').click();
				yield* browser(settle);

				expect(actBodies).toHaveLength(1);
				expect(actBodies[0]).toEqual({
					'pricing_floors.update': [
						{ target: { id: 'pf1', revision: 3 }, set: { floor_price: 550 } }
					],
					'pricing_floors.create': [{ product: 'p1', effective_on: '2026-12-08', floor_price: 600 }]
				});

				// Clear selection so Repeat previous targets all visible rows
				window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
				yield* browser(settle);

				// Repeat previous queries [2026-11-30, 2026-12-06] and stages unlocked cell (p1, 2026-12-07 -> 420)
				// while skipping locked/approval cell (p2, 2026-12-08)!
				element<HTMLButtonElement>(target, '[data-matrix-repeat]').click();
				yield* browser(settle);
				expect(existingCell.dataset['cellDirty']).toBe('true');
				expect(existingCell.textContent).toContain('420');
				expect(approvalCell.dataset['cellDirty']).toBeUndefined();

				// Period navigation shifts to next week
				element<HTMLButtonElement>(target, '[data-matrix-next]').click();
				yield* browser(settle);
				const nextCols = [...target.querySelectorAll('th[data-matrix-col]')];
				expect(nextCols[0]?.getAttribute('data-matrix-col')).toBe('2026-12-14');
				expect(
					readCalls.some(
						(c) => c.model === 'pricing_floors' && JSON.stringify(c.where).includes('2026-12-14')
					)
				).toBe(true);
			})
	);

	it.live('callback mode supports on_repeat_previous', () =>
		Effect.gen(function* () {
			const disposeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
			mounted.push(disposeEdge);

			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(DateMatrix, {
				target,
				props: {
					rows: [{ id: 'e1', label: 'Ada' }],
					columns: [
						{ id: 'd1', label: 'Mon' },
						{ id: 'd2', label: 'Tue' }
					],
					value: () => '',
					on_repeat_previous: async () => [{ row: 'e1', column: 'd1', value: 'AM' }],
					on_save: () => {}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(settle);

			element<HTMLButtonElement>(target, '[data-matrix-repeat]').click();
			yield* browser(settle);
			const c0 = element<HTMLTableCellElement>(target, 'td[data-cell-row="0"][data-cell-col="0"]');
			expect(c0.dataset['cellDirty']).toBe('true');
			expect(c0.textContent).toContain('AM');
		})
	);
});

describe('EventCalendar model-bound mode & inline quick-edit popover', () => {
	it.live(
		'projects model rows, opens quick-edit popover with Save + Open record, and supports drag-move with Undo toast',
		() =>
			Effect.gen(function* () {
				const disposeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
				mounted.push(disposeEdge);

				const acts: ReturnType<typeof single_act>[] = [];
				const catalog: NonNullable<KindsHost['catalog']> = {
					people: {
						label: ['name'],
						record_label: 'record.name',
						fields: { name: { kind: 'text' } }
					},
					shifts: {
						label: ['title'],
						record_label: 'record.title',
						fields: {
							title: { kind: 'text' },
							starts_at: { kind: 'instant' },
							ends_at: { kind: 'instant' },
							assignee: { kind: 'text' },
							finalized: { kind: 'bool' }
						},
						relations: {
							assignee: { targets: ['people'] }
						},
						layers: ['assignee'],
						create: { columns: ['title', 'starts_at', 'ends_at', 'assignee'] },
						update: { columns: ['title', 'starts_at', 'ends_at', 'assignee'] },
						grants: { create: 'allow', update: 'allow', delete: 'allow' },
						locks: [{ where: { finalized: { eq: true } } }]
					}
				};

				const dayStart = new Date(2026, 11, 9, 9, 0, 0, 0);
				const dayEnd = new Date(2026, 11, 9, 11, 0, 0, 0);
				const lockedStart = new Date(2026, 11, 9, 13, 0, 0, 0);
				const lockedEnd = new Date(2026, 11, 9, 15, 0, 0, 0);

				const { fuselage } = yield* browser(() =>
					viewFixture({
						catalog,
						read: () => ({
							rows: [
								{
									id: 's1',
									revision: 2,
									title: 'Morning Shift',
									starts_at: dayStart.toISOString(),
									ends_at: dayEnd.toISOString(),
									assignee: { id: 'u1', name: 'Alex Rivera' },
									finalized: false
								},
								{
									id: 's2',
									revision: 1,
									title: 'Locked Shift',
									starts_at: lockedStart.toISOString(),
									ends_at: lockedEnd.toISOString(),
									assignee: { id: 'u2', name: 'Sam Patel' },
									finalized: true
								}
							],
							next: null
						}),
						act: (body) => {
							acts.push(single_act(body));
							return committed(body);
						}
					})
				);

				vi.spyOn(fuselage, 'clock').mockReturnValue({
					today: '2026-12-09',
					now: '2026-12-09T10:00:00Z'
				});
				const ctx: UiContext = { ui: { fuselage, kinds: { catalog, locale: 'en-US' } } };
				const target = document.body.appendChild(document.createElement('div'));
				const app = mount(EventCalendar, {
					target,
					props: {
						ctx,
						of: 'shifts',
						start: 'starts_at',
						end: 'ends_at',
						title: 'title',
						resource: 'assignee',
						view: 'week',
						views: ['week', 'timeline'],
						initial_date: '2026-12-09',
						hour_height: 60
					}
				});
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				yield* browser(settle);

				// Shortcut scope registered
				expect(active_shortcut_scopes().map((s) => s.id)).toContain('event-calendar');

				// Both events rendered; s2 is locked via matchesLock
				const ev1 = element<HTMLElement>(target, '[data-event="s1"]');
				const ev2 = element<HTMLElement>(target, '[data-event="s2"]');
				expect(ev1.dataset['eventLocked']).toBeUndefined();
				expect(ev2.dataset['eventLocked']).toBe('true');

				// Click editable event -> opens inline quick-edit popover
				ev1.click();
				yield* browser(settle);
				const popover = element<HTMLElement>(target, '[data-event-popover="edit"]');
				const titleInput = element<HTMLInputElement>(popover, '[data-event-popover-title]');
				expect(titleInput.value).toBe('Morning Shift');
				titleInput.value = 'Updated Shift';
				titleInput.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(settle);
				element<HTMLButtonElement>(popover, '[data-event-popover-save]').click();
				yield* browser(settle);

				expect(acts).toHaveLength(1);
				expect(acts[0]?.callable).toBe('shifts.update');
				expect(target.querySelector('[data-event-popover]')).toBeNull();

				// Click again -> Open record navigates via open_record
				ev1.click();
				yield* browser(settle);
				element<HTMLButtonElement>(target, '[data-event-popover-open]').click();
				yield* browser(settle);
				expect(new URL(location.href).searchParams.getAll('record')).toEqual(['shifts/s1']);
				expect(target.querySelector('[data-event-popover]')).toBeNull();

				// Drag-move s1 down by 1 hour -> commits shifts.update + Undo toast reverts
				const gridEl = element<HTMLElement>(target, '[data-calendar-grid]');
				vi.spyOn(gridEl, 'getBoundingClientRect').mockReturnValue({
					left: 0,
					top: 0,
					right: 700,
					bottom: 1440,
					width: 700,
					height: 1440,
					x: 0,
					y: 0,
					toJSON: () => ({})
				});
				const startY = 9 * 60 + 10; // 09:10
				const endY = 10 * 60 + 10; // +1 hour
				ev1.dispatchEvent(
					new PointerEvent('pointerdown', {
						button: 0,
						pointerId: 1,
						clientX: 250,
						clientY: startY,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointermove', {
						button: 0,
						pointerId: 1,
						clientX: 250,
						clientY: endY,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointerup', {
						button: 0,
						pointerId: 1,
						clientX: 250,
						clientY: endY,
						bubbles: true
					})
				);
				yield* browser(settle);

				expect(acts).toHaveLength(2);
				expect(acts[1]?.callable).toBe('shifts.update');
				const undoToast = toasts.find((item) => item.action?.label === 'Undo');
				assert.ok(undoToast?.action !== undefined, 'Expected Undo toast after drag-move');

				// Click Undo -> reverts to original starts_at / ends_at
				undoToast.action.on_click();
				yield* browser(settle);
				expect(acts).toHaveLength(3);
				expect(acts[2]?.callable).toBe('shifts.update');
				const undoInput = acts[2]?.input;
				expect(undoInput).toEqual([
					{
						target: { id: 's1', revision: 3 },
						set: { starts_at: dayStart.toISOString(), ends_at: dayEnd.toISOString() }
					}
				]);

				// Drag-create on empty grid opens create popover and Save commits shifts.create
				gridEl.dispatchEvent(
					new PointerEvent('pointerdown', {
						button: 0,
						pointerId: 5,
						clientX: 250,
						clientY: 16 * 60,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointermove', {
						button: 0,
						pointerId: 5,
						clientX: 250,
						clientY: 17 * 60,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointerup', {
						button: 0,
						pointerId: 5,
						clientX: 250,
						clientY: 17 * 60,
						bubbles: true
					})
				);
				yield* browser(settle);
				const createPopover = element<HTMLElement>(target, '[data-event-popover="create"]');
				const createTitle = element<HTMLInputElement>(createPopover, '[data-event-popover-title]');
				createTitle.value = 'Evening Shift';
				createTitle.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(settle);
				element<HTMLButtonElement>(createPopover, '[data-event-popover-save]').click();
				yield* browser(settle);
				expect(acts).toHaveLength(4);
				expect(acts[3]?.callable).toBe('shifts.create');
				expect(target.querySelector('[data-event-popover]')).toBeNull();

				// Switch to timeline view -> automatically derives resources from assignee relation labels
				const timelineTab = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
					(btn) => btn.textContent?.trim() === 'Timeline'
				);
				assert.ok(timelineTab !== undefined, 'Expected Timeline view tab');
				timelineTab.click();
				yield* browser(settle);
				expect(target.querySelector('[data-timeline-row="u1"]')?.textContent).toContain(
					'Alex Rivera'
				);
				expect(target.querySelector('[data-timeline-row="u2"]')?.textContent).toContain(
					'Sam Patel'
				);
			})
	);
});

describe('Map lasso multi-select & draggable pins', () => {
	it.live(
		'supports lasso marquee selection with SelectionBar + Ask Norbius + BulkActions and draggable pin coordinate update with Undo',
		() =>
			Effect.gen(function* () {
				const disposeEdge = mount_edge(ManagedRuntime.make(Layer.empty));
				mounted.push(disposeEdge);

				const acts: ReturnType<typeof single_act>[] = [];
				const asked: AgentSelection[] = [];
				const catalog: NonNullable<KindsHost['catalog']> = {
					places: {
						record_label: 'record.name',
						label: ['name'],
						fields: {
							name: { kind: 'text' },
							position: { kind: 'point' },
							locked_pin: { kind: 'bool' }
						},
						update: { columns: ['name', 'position'] },
						delete: true,
						grants: { create: 'allow', update: 'allow', delete: 'allow' },
						locks: [{ where: { locked_pin: { eq: true } } }]
					}
				};

				const { fuselage } = yield* browser(() =>
					viewFixture({
						catalog,
						read: () => ({
							rows: [
								{
									id: 'a',
									revision: 2,
									name: 'Alpha',
									position: { lat: 10, lng: 10 },
									locked_pin: false
								},
								{
									id: 'b',
									revision: 1,
									name: 'Bravo',
									position: { lat: 15, lng: 15 },
									locked_pin: true
								},
								{
									id: 'c',
									revision: 1,
									name: 'Charlie',
									position: { lat: 40, lng: 40 },
									locked_pin: false
								}
							],
							next: null
						}),
						act: (body) => {
							acts.push(single_act(body));
							return committed(body);
						}
					})
				);

				const ctx: UiContext = {
					ui: {
						fuselage,
						kinds: { catalog, locale: 'en-US' },
						ask_agent: (selection) => {
							asked.push(selection);
						}
					}
				};
				const target = document.body.appendChild(document.createElement('div'));
				const app = mount(MapView, {
					target,
					props: {
						ctx,
						of: 'places',
						at: 'position',
						label: 'name'
					}
				});
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				yield* browser(settle);

				// Shortcut scope registered
				expect(active_shortcut_scopes().map((s) => s.id)).toContain('map');

				const pinA = element<HTMLButtonElement>(target, '[data-map-point="a"]');
				const pinB = element<HTMLButtonElement>(target, '[data-map-point="b"]');
				const pinC = element<HTMLButtonElement>(target, '[data-map-point="c"]');
				expect(pinA.dataset['draggable']).toBe('true');
				expect(pinB.dataset['draggable']).toBeUndefined();

				const overlay = element<HTMLElement>(target, '[data-map-overlay]');
				const lassoSurface = element<HTMLElement>(target, '[data-map-lasso-surface]');
				const rectOf = (x: number, y: number, w: number, h: number): DOMRect => ({
					left: x,
					top: y,
					right: x + w,
					bottom: y + h,
					width: w,
					height: h,
					x,
					y,
					toJSON: () => ({})
				});
				vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(rectOf(0, 0, 500, 500));
				vi.spyOn(lassoSurface, 'getBoundingClientRect').mockReturnValue(rectOf(0, 0, 500, 500));
				vi.spyOn(pinA, 'getBoundingClientRect').mockReturnValue(rectOf(90, 90, 20, 20));
				vi.spyOn(pinB, 'getBoundingClientRect').mockReturnValue(rectOf(140, 140, 20, 20));
				vi.spyOn(pinC, 'getBoundingClientRect').mockReturnValue(rectOf(390, 390, 20, 20));

				// Toggle lasso mode -> disables map dragPan
				element<HTMLButtonElement>(target, '[data-map-lasso-toggle]').click();
				yield* browser(settle);
				expect(gl.dragPanCalls).toContain('disable');

				// Drag marquee box from (50, 50) to (200, 200) -> intersects pinA and pinB
				lassoSurface.dispatchEvent(
					new PointerEvent('pointerdown', {
						button: 0,
						pointerId: 2,
						clientX: 50,
						clientY: 50,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointermove', {
						button: 0,
						pointerId: 2,
						clientX: 200,
						clientY: 200,
						bubbles: true
					})
				);
				yield* browser(settle);
				expect(target.querySelector('[data-map-lasso]')).not.toBeNull();
				window.dispatchEvent(
					new PointerEvent('pointerup', {
						button: 0,
						pointerId: 2,
						clientX: 200,
						clientY: 200,
						bubbles: true
					})
				);
				yield* browser(settle);

				// Selection dock appears with SelectionBar, Ask Norbius, and BulkActions
				const dock = element<HTMLElement>(target, '[data-map-selection-dock]');
				expect(dock.querySelector('[data-bulk-edit]')).not.toBeNull();
				expect(dock.querySelector('[data-bulk-delete]')).not.toBeNull();
				element<HTMLButtonElement>(dock, '[data-ask-norbius]').click();
				expect(asked).toEqual([{ model: 'places', ids: ['a', 'b'] }]);

				// Exit lasso mode & clear selection
				element<HTMLButtonElement>(dock, '[data-select-clear]').click();
				element<HTMLButtonElement>(target, '[data-map-lasso-toggle]').click();
				yield* browser(settle);
				expect(target.querySelector('[data-map-selection-dock]')).toBeNull();

				// Drag writable pinA to (250, 220) -> unproject gives { lng: 25, lat: 22 }
				pinA.dispatchEvent(
					new PointerEvent('pointerdown', {
						button: 0,
						pointerId: 3,
						clientX: 100,
						clientY: 100,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointermove', {
						button: 0,
						pointerId: 3,
						clientX: 250,
						clientY: 220,
						bubbles: true
					})
				);
				window.dispatchEvent(
					new PointerEvent('pointerup', {
						button: 0,
						pointerId: 3,
						clientX: 250,
						clientY: 220,
						bubbles: true
					})
				);
				yield* browser(settle);

				expect(acts).toHaveLength(1);
				expect(acts[0]).toEqual({
					callable: 'places.update',
					input: [{ target: { id: 'a', revision: 2 }, set: { position: { lat: 22, lng: 25 } } }]
				});
				// Drag did NOT open the record
				expect(new URL(location.href).searchParams.getAll('record')).toEqual([]);

				// Click Undo toast -> reverts to { lat: 10, lng: 10 }
				const undoToast = toasts.find((item) => item.action?.label === 'Undo');
				assert.ok(undoToast?.action !== undefined, 'Expected Undo toast after pin drag');
				undoToast.action.on_click();
				yield* browser(settle);
				expect(acts).toHaveLength(2);
				expect(acts[1]).toEqual({
					callable: 'places.update',
					input: [{ target: { id: 'a', revision: 3 }, set: { position: { lat: 10, lng: 10 } } }]
				});
			})
	);
});
