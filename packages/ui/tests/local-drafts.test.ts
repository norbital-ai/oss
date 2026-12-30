import { committed } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { afterEach, it } from '@effect/vitest';
import { vi } from 'vitest';
import type { KindsHost } from '../src/kinds/context.ts';
import type { FormSpec } from '../src/form/draft.ts';
import { browser, required, viewFixture } from './view-fixture.ts';
import { element } from './elements.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const d = await import('../src/form/draft.ts');
const { FormState } = await import('../src/form/form-state.svelte.ts');
const { localCreateDrafts, saveLocalDraft } = await import('../src/form/local-drafts.svelte.ts');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Table } = await import('../src/table/Table.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { default: ApprovalAccent } = await import('../src/approval/ApprovalAccent.svelte');
const { default: RecordShell } = await import('../src/record/RecordShell.svelte');

const mounted: (() => Promise<void>)[] = [];
const settle = async () => {
	for (let i = 0; i < 4; i++) {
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

const ordersCatalog: NonNullable<KindsHost['catalog']> = {
	orders: {
		record_label: 'record.number',
		label: ['number'],
		fields: {
			number: { kind: 'text', optional: true },
			direction: { kind: 'enum', values: ['sales', 'purchasing'] },
			state: {
				kind: 'state',
				initial: 'draft',
				states: { draft: { to: ['open'] }, open: {} }
			},
			active: { kind: 'bool', optional: true },
			line_count: { kind: 'int', optional: true },
			open_line_count: { kind: 'int', optional: true },
			memo: { kind: 'text', optional: true }
		},
		create: { columns: ['number', 'direction', 'memo'] },
		update: { columns: ['number', 'memo'] },
		delete: true
	}
};

const specOf = (...args: Parameters<typeof d.formSpec>): FormSpec => required(d.formSpec(...args));
const noticeText = {
	pending_approval: 'held',
	conflict: 'conflict',
	unknown: 'unknown',
	running: 'running'
};

it.live(
	'auto-saves create drafts with unique ids on first real edit and keeps untouched forms draft-free',
	() =>
		Effect.gen(function* () {
			const { fuselage } = yield* browser(() => viewFixture({ catalog: ordersCatalog }));
			const spec = specOf('orders', ordersCatalog.orders, 'create');
			const allocated: string[] = [];

			const first = new FormState(
				spec,
				null,
				{ direction: 'sales' },
				fuselage.act,
				noticeText,
				undefined,
				undefined,
				{
					kind: 'save',
					local: {
						actor: 'u1',
						model: 'orders',
						kind: 'create',
						id: 'default',
						prefill: { direction: 'sales' },
						on_id: (nextId) => allocated.push(nextId)
					}
				}
			);
			assert.equal(first.dirty, false);
			assert.equal(first.has_saved_draft, false);
			assert.equal(localCreateDrafts({ id: 'u1' }, 'orders').length, 0);

			first.set('memo', 'First draft');
			assert.equal(first.dirty, true);
			assert.equal(first.has_saved_draft, true);
			assert.equal(allocated.length, 1);
			assert.notEqual(first.draft_id, 'default');

			const second = new FormState(
				spec,
				null,
				{ direction: 'sales' },
				fuselage.act,
				noticeText,
				undefined,
				undefined,
				{
					kind: 'save',
					local: {
						actor: 'u1',
						model: 'orders',
						kind: 'create',
						id: 'default',
						prefill: { direction: 'sales' },
						on_id: (nextId) => allocated.push(nextId)
					}
				}
			);
			second.set('memo', 'Second draft');
			assert.notEqual(second.draft_id, first.draft_id);

			const all = localCreateDrafts({ id: 'u1' }, 'orders');
			assert.equal(all.length, 2);
		})
);

it.live(
	'Table flushes create drafts unfiltered to the top under active/search/filter scopes while isolating prefill partitions',
	() =>
		Effect.gen(function* () {
			saveLocalDraft({
				id: 'sales-draft-1',
				kind: 'create',
				actor: 'anonymous',
				model: 'orders',
				prefill: { direction: 'sales' },
				values: { memo: 'Sales draft' },
				children: {},
				saved_at: '2026-12-30T10:00:00.000Z'
			});
			saveLocalDraft({
				id: 'po-draft-1',
				kind: 'create',
				actor: 'anonymous',
				model: 'orders',
				prefill: { direction: 'purchasing' },
				values: { memo: 'PO draft' },
				children: {},
				saved_at: '2026-12-30T10:01:00.000Z'
			});

			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: ordersCatalog,
					read: () => ({
						rows: [
							{
								id: 'ord-1',
								revision: 1,
								number: 'SO-001',
								direction: 'sales',
								state: 'open',
								active: true,
								line_count: 1,
								open_line_count: 1,
								memo: 'Live'
							}
						],
						next: null,
						total: 1
					})
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: ordersCatalog,
					part: 'table',
					view: Table,
					props: {
						of: 'orders',
						columns: ['number', 'memo'],
						// Complex operational Active scope + At-risk id filter that would fail naive draft filtering
						where: {
							and: [
								{ direction: { eq: 'sales' } },
								{ active: { eq: true } },
								{ or: [{ line_count: { eq: 0 } }, { open_line_count: { gt: 0 } }] },
								{ id: { in: ['ord-1'] } }
							]
						},
						toolbar: { actions: [{ icon: 'lucide:sparkles', name: 'Batch', run: () => {} }] }
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(async () => {
				await vi.waitFor(async () => {
					await settle();
					assert.ok(target.querySelector('tbody tr'));
				});
			});

			// Outside toolbar uses dual-lightning `zaps`
			assert.ok(target.querySelector('[data-view-actions] [data-icon="zaps"]'));
			// Sales draft stays flushed to row 0; Purchasing draft is isolated out
			const rows = [
				...target.querySelectorAll<HTMLTableRowElement>('table tbody tr:not([aria-hidden="true"])')
			];
			assert.equal(rows[0]?.getAttribute('data-local-draft'), 'sales-draft-1');
			assert.equal(target.querySelector('[data-local-draft="po-draft-1"]'), null);
			// No extra trailing ellipsis column added by drafts, and empty first column stays empty (no hardcoded "Draft / New order")
			assert.equal(target.querySelector('[data-row-actions]'), null);
			assert.equal(rows[0]?.querySelector('[data-draft-badge]'), null);
			const draftNumberCell = rows[0]?.querySelector('td[data-column-cell="number"]');
			assert.equal(draftNumberCell?.textContent?.trim(), '');
			const draftMemoCell = rows[0]?.querySelector('td[data-column-cell="memo"]');
			assert.equal(draftMemoCell?.textContent?.trim(), 'Sales draft');
		})
);

it.live(
	'Table renders in-place green/red edit-draft cell diffs without adding extra columns or text wrapping',
	() =>
		Effect.gen(function* () {
			saveLocalDraft({
				id: 'ord-1',
				record_id: 'ord-1',
				kind: 'update',
				actor: 'anonymous',
				model: 'orders',
				prefill: {},
				values: { memo: 'Updated memo', number: null },
				children: {},
				saved_at: '2026-12-30T10:05:00.000Z'
			});

			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: ordersCatalog,
					read: () => ({
						rows: [
							{
								id: 'ord-1',
								revision: 1,
								number: 'SO-001',
								direction: 'sales',
								state: 'open',
								active: true,
								line_count: 1,
								open_line_count: 1,
								memo: 'Original memo'
							}
						],
						next: null,
						total: 1
					})
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: ordersCatalog,
					part: 'table',
					view: Table,
					props: {
						of: 'orders',
						columns: ['number', 'memo']
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(async () => {
				await vi.waitFor(async () => {
					await settle();
					assert.ok(target.querySelector('tbody tr'));
				});
			});

			// Zero extra trailing column added for edit drafts
			assert.equal(target.querySelector('[data-row-actions]'), null);
			// Changed cell overlays the new draft value in-place in green
			const memoCell = element<HTMLTableCellElement>(target, 'td[data-column-cell="memo"]');
			assert.equal(memoCell.getAttribute('data-draft-diff'), 'changed');
			assert.equal(memoCell.textContent?.trim(), 'Updated memo');
			// Cleared cell shows the removed value in-place in red with strike-through
			const numberCell = element<HTMLTableCellElement>(target, 'td[data-column-cell="number"]');
			assert.equal(numberCell.getAttribute('data-draft-diff'), 'removed');
			assert.equal(numberCell.textContent?.trim(), 'SO-001');
			assert.ok(numberCell.className.includes('line-through'));
		})
);

it.live(
	'Table resolves fresh target labels for edited pre-joined ref columns without redundantly refetching untouched rows',
	() =>
		Effect.gen(function* () {
			const refCatalog: NonNullable<KindsHost['catalog']> = {
				orders: {
					record_label: 'record.number',
					label: ['number'],
					layers: ['party'],
					fields: {
						number: { kind: 'text' },
						party: { kind: 'ref', to: 'parties' }
					},
					relations: {
						party: { targets: ['parties'] }
					},
					update: { columns: ['party'] }
				},
				parties: {
					record_label: 'record.name',
					label: ['name'],
					label_paths: ['name'],
					fields: { name: { kind: 'text' } }
				}
			};
			saveLocalDraft({
				id: 'ord-1',
				record_id: 'ord-1',
				kind: 'update',
				actor: 'anonymous',
				model: 'orders',
				prefill: {},
				values: { party: 'p-new' },
				children: {},
				saved_at: '2026-12-30T10:10:00.000Z'
			});
			const partyReads: unknown[] = [];
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: refCatalog,
					read: (model, options) => {
						if (model === 'parties') {
							partyReads.push(options.where);
							return {
								rows: [{ id: 'p-new', name: 'New Party Co' }],
								next: null,
								total: 1
							};
						}
						// Return the real server wire shape with joined `party` layers (which `view_client` unrefs into `$refs.party`).
						return {
							rows: [
								{
									id: 'ord-1',
									revision: 1,
									number: 'SO-001',
									party: { id: 'p-old', name: 'Old Party Co' }
								},
								{
									id: 'ord-2',
									revision: 1,
									number: 'SO-002',
									party: { id: 'p-keep', name: 'Untouched Party Co' }
								}
							],
							next: null,
							total: 2
						};
					}
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: refCatalog,
					part: 'table',
					view: Table,
					props: { of: 'orders', columns: ['number', 'party'] }
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(async () => {
				await vi.waitFor(async () => {
					await settle();
					const cell = target.querySelector<HTMLTableCellElement>(
						'tbody tr:first-of-type td[data-column-cell="party"]'
					);
					assert.equal(cell?.textContent?.trim(), 'New Party Co');
				});
			});

			// Only the draft's new party id was fetched — untouched pre-joined rows triggered zero redundant party lookups.
			assert.deepEqual(partyReads, [{ id: { in: ['p-new'] } }]);
			const partyCells = [
				...target.querySelectorAll<HTMLTableCellElement>('td[data-column-cell="party"]')
			];
			assert.equal(partyCells[0]?.getAttribute('data-draft-diff'), 'changed');
			assert.equal(partyCells[0]?.textContent?.trim(), 'New Party Co');
			assert.equal(partyCells[0]?.getAttribute('title'), 'Old Party Co → New Party Co');
			assert.equal(partyCells[1]?.getAttribute('data-draft-diff'), null);
			assert.equal(partyCells[1]?.textContent?.trim(), 'Untouched Party Co');
		})
);

it.live(
	'Board flushes create drafts to the top of their matching lane (falling back to initial state)',
	() =>
		Effect.gen(function* () {
			saveLocalDraft({
				id: 'board-draft-open',
				kind: 'create',
				actor: 'anonymous',
				model: 'orders',
				prefill: { direction: 'sales' },
				values: { state: 'open', number: 'DRAFT-OPEN' },
				children: {},
				saved_at: '2026-12-30T10:02:00.000Z'
			});
			saveLocalDraft({
				id: 'board-draft-default',
				kind: 'create',
				actor: 'anonymous',
				model: 'orders',
				prefill: { direction: 'sales' },
				values: { number: 'DRAFT-INIT' },
				children: {},
				saved_at: '2026-12-30T10:01:00.000Z'
			});

			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: ordersCatalog,
					read: () => ({ rows: [], next: null, total: 0 }),
					aggregate: () => ({ count: 0 })
				})
			);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: ordersCatalog,
					part: 'board',
					view: Board,
					props: {
						of: 'orders',
						by: 'state',
						card: ['number'],
						lanes: [
							{ value: 'draft', label: 'Draft' },
							{ value: 'open', label: 'Open' }
						],
						where: { direction: { eq: 'sales' } }
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(() => settle());

			const draftLane = element<HTMLElement>(target, '[data-lane=\'"draft"\']');
			const openLane = element<HTMLElement>(target, '[data-lane=\'"open"\']');
			assert.ok(draftLane.querySelector('[data-local-draft="board-draft-default"]'));
			assert.ok(openLane.querySelector('[data-local-draft="board-draft-open"]'));
		})
);

it.live(
	'ApprovalAccent portals revealed interactive sticky overlay tab with inline discard action',
	() =>
		Effect.gen(function* () {
			let discarded = 0;
			const { fuselage } = yield* browser(() => viewFixture({ catalog: ordersCatalog }));
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: ordersCatalog,
					part: 'accent',
					view: ApprovalAccent,
					props: {
						row: {
							id: '__norbital_draft__:d1',
							$draft: { kind: 'create', id: 'd1', saved_at: '2026-12-30T10:00:00.000Z' }
						},
						on_discard: () => {
							discarded += 1;
						}
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(() => settle());

			const rail = element<HTMLButtonElement>(target, '[data-record-accent="draft_create"]');
			assert.equal(document.querySelector('[data-accent-tab]'), null);
			assert.equal(rail.className.includes('before:-left-2.5'), false);

			rail.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
			yield* browser(() => settle());
			const pill = element<HTMLElement>(document, '[data-accent-tab]');
			assert.equal(
				target.contains(pill),
				false,
				'revealed pill is portaled outside row stacking context'
			);
			assert.ok(pill.className.includes('fixed'));
			assert.ok(pill.className.includes('pointer-events-auto'));

			// Leaving the rail keeps the tab stuck briefly so the user can move onto it
			rail.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
			yield* browser(() => settle());
			assert.ok(document.querySelector('[data-accent-tab]'));

			// Inline discard action works directly from the overlay tab
			const discardBtn = element<HTMLButtonElement>(pill, '[data-accent-discard]');
			discardBtn.click();
			yield* browser(() => settle());
			assert.equal(discarded, 1);
		})
);

it.live(
	'RecordShell surfaces single-lightning zap record_actions in header with automatic native Delete',
	() =>
		Effect.gen(function* () {
			const deleted: unknown[] = [];
			const { fuselage } = yield* browser(() =>
				viewFixture({
					catalog: ordersCatalog,
					get: () => ({
						id: 'ord-9',
						revision: 2,
						number: 'SO-009',
						direction: 'sales',
						state: 'open'
					}),
					read: () => ({
						rows: [
							{ id: 'ord-9', revision: 2, number: 'SO-009', direction: 'sales', state: 'open' }
						],
						next: null,
						total: 1
					}),
					act: (body) => {
						deleted.push(body);
						return committed(body);
					}
				})
			);
			let ranCustom = 0;
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: ordersCatalog,
					part: 'record',
					view: RecordShell,
					props: {
						of: 'orders',
						id: 'ord-9',
						record_actions: [
							{
								key: 'print-contract',
								icon: 'lucide:file-down',
								label: 'Generate contract',
								group: 'documents',
								run: () => {
									ranCustom++;
								}
							},
							{
								key: 'blocked-sync',
								icon: 'lucide:link',
								label: 'Link to Kingdee',
								disabled: 'Kingdee disconnected',
								run: () => {}
							}
						]
					}
				}
			});
			mounted.push(async () => {
				await unmount(app);
				target.remove();
			});
			yield* browser(() => settle());

			// Footer stays strictly single-row (`flex-nowrap`) without custom action clutter
			const foot = element<HTMLElement>(target, '[data-record-foot]');
			assert.ok(foot.className.includes('flex-nowrap'));
			assert.equal(foot.textContent?.includes('Generate contract'), false);

			// Header has single-lightning `zap` trigger
			const trigger = element<HTMLButtonElement>(target, '[data-record-actions]');
			assert.ok(trigger.querySelector('[data-icon="zap"]'));
			trigger.click();
			yield* browser(() => settle());

			// Disabled reason displays inline under label
			const blocked = element<HTMLButtonElement>(document, '[data-record-action="blocked-sync"]');
			assert.equal(blocked.disabled, true);
			assert.match(blocked.textContent ?? '', /Kingdee disconnected/);

			// Built-in native Delete is automatically present in the danger group
			assert.ok(document.querySelector('[data-record-action-group="danger"]'));
			assert.ok(document.querySelector('[data-record-action="__native_delete__"]'));

			// Clicking document action invokes handler and closes menu
			element<HTMLButtonElement>(document, '[data-record-action="print-contract"]').click();
			yield* browser(() => settle());
			assert.equal(ranCustom, 1);
			assert.equal(document.querySelector('[data-record-actions-menu]'), null);
		})
);
