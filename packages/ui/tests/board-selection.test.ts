import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { coarsePointer, narrowViewport } from '../src/primitives/utils.ts';
import { Effect } from 'effect';
import { vi } from 'vitest';
import type { Value } from '@norbital-ai/store/kind';
import type { KindsHost } from '../src/kinds/context.ts';
import type { BoardProps } from '../src/board/Board.svelte';
import type { Row } from '../src/model/types.ts';
import type { ViewFuselage } from '../src/client/contract.ts';
import type { ToolbarItem } from '../src/model/ViewToolbar.svelte';
import { fromWhere } from '../src/filter/where.ts';
import { matches } from '../src/filter/local.ts';
import { confirmDialog, element } from './elements.ts';

import {
	browser,
	everyRow,
	required,
	textOf,
	viewFixture,
	type ReadOptions,
	type ViewScript
} from './view-fixture.ts';
import { settle } from './settle.ts';

const { createRawSnippet, flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');
const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text' },
			group: { kind: 'text' },
			status: { kind: 'enum', values: ['todo', 'done'] }
		},
		delete: true
	}
} satisfies NonNullable<KindsHost['catalog']>;
const rows = [
	{ id: 'a', revision: 1, title: 'In scope A', group: 'mine', status: 'todo' },
	{ id: 'b', revision: 1, title: 'In scope B', group: 'mine', status: 'todo' },
	{ id: 'c', revision: 1, title: 'In scope C', group: 'mine', status: 'done' }
];
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	document.body.replaceChildren();
	localStorage.clear();
	history.replaceState(null, '', '/');
	toasts.splice(0);
	vi.restoreAllMocks();
});

function filtered(input: readonly Row[], options: ReadOptions) {
	const nodes = fromWhere(catalog, 'jobs', options.where ?? {});
	assert.ok(nodes, 'the scripted read receives a valid model scope');
	return input.filter((row) => nodes.every((node) => matches(row, node)));
}
function page(input: readonly Row[], options: ReadOptions) {
	const matching = filtered(input, options);
	if (everyRow(options)) return { rows: matching.map((row) => ({ id: row.id })), next: null };
	const limit = options.limit ?? 25;
	return { rows: matching.slice(0, limit), next: matching.length > limit ? 'next' : null };
}
async function show({
	input = rows,
	script = {},
	toolbar,
	actions,
	card = ['title'],
	lanes,
	where,
	initial_filter,
	exposure = catalog
}: {
	input?: readonly Row[];
	script?: Partial<ViewScript>;
	toolbar?: BoardProps['toolbar'];
	actions?: (fuselage: ViewFuselage) => readonly ToolbarItem[];
	card?: BoardProps['card'];
	lanes?: BoardProps['lanes'];
	where?: BoardProps['where'];
	initial_filter?: BoardProps['initial_filter'];
	exposure?: NonNullable<KindsHost['catalog']>;
} = {}) {
	const reads: ReadOptions[] = [];
	const acts: ReturnType<typeof single_act>[] = [];
	const fixture = await viewFixture({
		catalog: exposure,
		...script,
		get: (model, id, layers, options) => {
			if (script.get !== undefined) return script.get(model, id, layers, options);
			const row = input.find((row) => row.id === id);
			return row === undefined
				? null
				: Object.fromEntries(
						Object.entries(row).filter(
							([field]) =>
								field === 'id' ||
								field === 'revision' ||
								options?.fields === undefined ||
								options.fields.includes(field)
						)
					);
		},
		read: (model, options) => {
			assert.equal(model, 'jobs');
			reads.push(options);
			return script.read?.(model, options) ?? page(input, options);
		},
		aggregate: (model, options) => {
			if (script.aggregate !== undefined) return script.aggregate(model, options);
			const matching = filtered(input, options);
			return {
				rows: ['todo', 'done'].map((status) => ({
					key: { status },
					count: matching.filter((row) => row.status === status).length
				})),
				next: null
			};
		},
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
			catalog: exposure,
			part: 'board',
			view: Board,
			props: {
				of: 'jobs',
				by: 'status',
				card,
				...(lanes === undefined ? {} : { lanes }),
				page_size: 1,
				...(where === undefined ? {} : { where }),
				...(initial_filter === undefined ? {} : { initial_filter }),
				toolbar:
					toolbar === false
						? false
						: {
								title: false,
								search: false,
								filter: false,
								export: false,
								new: false,
								...toolbar,
								...(actions === undefined ? {} : { actions: actions(fixture.fuselage) })
							}
			}
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await vi.waitFor(async () => {
		flushSync();
		await tick();
		const rendered = [...target.querySelectorAll<HTMLElement>('[data-lane]')];
		assert.ok(rendered.length > 0, 'the board has loaded its lanes');
		for (const lane of rendered)
			assert.ok(
				lane.querySelector('[data-board-card], [data-lane-empty]'),
				`lane ${lane.dataset['lane']} has loaded its first page`
			);
		const selectLane = target.querySelector<HTMLButtonElement>('[data-select-lane]');
		if (selectLane !== null) assert.equal(selectLane.disabled, false);
	});
	return { target, app, reads, acts };
}
const select = (target: ParentNode, id: string) =>
	element<HTMLButtonElement>(target, `[data-select-row="${id}"]`);
const selectLane = (target: ParentNode, lane: string) =>
	element<HTMLButtonElement>(target, `[data-select-lane='${JSON.stringify(lane)}']`);
const card = (target: ParentNode, id: string) =>
	element<HTMLElement>(target, `[data-board-card="${id}"]`);
const menuRow = (key: string) =>
	element<HTMLElement>(document, `[data-view-menu] [data-menu-item="${key}"]`);
async function openMenu(target: ParentNode) {
	if (document.querySelector('[data-view-menu]') === null) {
		element<HTMLButtonElement>(target, '[data-view-actions]').click();
		await settle();
	}
}
async function press(key: string) {
	element<HTMLButtonElement>(menuRow(key), 'button').click();
	await settle();
}

it.live(
	'cards selected across lanes and later pages reach the actual bulk update as stable IDs',
	() =>
		Effect.gen(function* () {
			const { target, acts } = yield* browser(() =>
				show({
					actions: (fuselage) => [
						{
							icon: 'lucide:check',
							name: 'Mark reviewed',
							requires_selection: true,
							run: (ids) =>
								fuselage.act({
									'jobs.update': ids.map((id) => ({
										target: { id, revision: 1 },
										set: { reviewed: true }
									}))
								})
						}
					]
				})
			);
			select(target, 'a').click();
			select(target, 'c').click();
			element<HTMLButtonElement>(target, '[data-lane=\'"todo"\'] [data-lane-more]').click();
			yield* browser(settle);
			assert.equal(select(target, 'a').getAttribute('aria-checked'), 'true');
			select(target, 'b').click();
			yield* browser(settle);
			assert.equal(textOf(element(target, '[data-selected-count]')), '3 selected');
			yield* browser(() => openMenu(target));
			yield* browser(() => press('item:Mark reviewed'));
			assert.deepEqual(acts, [
				{
					callable: 'jobs.update',
					input: ['a', 'c', 'b'].map((id) => ({
						target: { id, revision: 1 },
						set: { reviewed: true }
					}))
				}
			]);
			assert.equal(target.querySelector('[data-selected-count]'), null);
			assert.equal(select(target, 'a').getAttribute('aria-checked'), 'false');
		})
);

it.live(
	'delete cancellation and refusal retain cards; a committed delete clears the selection',
	() =>
		Effect.gen(function* () {
			let refuse = true;
			const confirmations: string[] = [];
			// the in-app confirmation (never `window.confirm`, which WebViews suppress): its title, then the answer
			const answer = async (accept: boolean) => {
				await vi.waitFor(() => assert.ok(confirmDialog()));
				const asked = required(confirmDialog());
				confirmations.push(asked.title);
				asked.answer(accept);
				await settle();
			};
			const { target, acts } = yield* browser(() =>
				show({
					toolbar: { delete: true },
					script: {
						act: (body) =>
							refuse
								? { kind: 'refused', code: 'refused', message: 'Deletion is locked' }
								: committed(body)
					}
				})
			);
			assert.equal(target.querySelector('[data-bulk-delete]'), null);
			select(target, 'c').click();
			yield* browser(settle);
			element<HTMLButtonElement>(target, '[data-selection] [data-bulk-delete]').click();
			yield* browser(settle);
			yield* browser(() => answer(false));
			assert.deepEqual(acts, []);
			assert.equal(select(target, 'c').getAttribute('aria-checked'), 'true');
			element<HTMLButtonElement>(target, '[data-selection] [data-bulk-delete]').click();
			yield* browser(settle);
			yield* browser(() => answer(true));
			assert.equal(
				element<HTMLButtonElement>(target, '[data-selection] [data-bulk-delete]').dataset.status,
				'failed'
			);
			assert.equal(
				textOf(element(target, '[data-selection] [data-bulk-delete-error]')),
				'0 deleted, 1 kept: Deletion is locked'
			);
			assert.equal(select(target, 'c').getAttribute('aria-checked'), 'true');
			refuse = false;
			element<HTMLButtonElement>(target, '[data-selection] [data-bulk-delete]').click();
			yield* browser(settle);
			yield* browser(() => answer(true));
			assert.deepEqual(acts, [
				{ callable: 'jobs.delete', input: [{ target: { id: 'c', revision: 1 } }] },
				{ callable: 'jobs.delete', input: [{ target: { id: 'c', revision: 1 } }] }
			]);
			assert.deepEqual(confirmations, ['Delete 1 record?', 'Delete 1 record?', 'Delete 1 record?']);
			assert.equal(target.querySelector('[data-selected-count]'), null);
			assert.equal(select(target, 'c').getAttribute('aria-checked'), 'false');
		})
);

it.live('select loaded and all matching preserve author and viewer scope across lanes', () =>
	Effect.gen(function* () {
		const picked: string[][] = [];
		const { target, app, reads } = yield* browser(() =>
			show({
				input: [
					...rows,
					{ id: 'hidden', revision: 1, title: 'Other title', group: 'mine', status: 'done' },
					{ id: 'outside', revision: 1, title: 'In scope outside', group: 'theirs', status: 'todo' }
				],
				where: { group: { eq: 'mine' } },
				initial_filter: { title: { like: '%In%scope%' } },
				actions: () => [
					{
						icon: 'lucide:download',
						name: 'Use selection',
						requires_selection: true,
						run: (ids) => void picked.push(ids)
					}
				]
			})
		);
		selectLane(target, 'todo').click();
		yield* browser(settle);
		assert.equal(select(target, 'a').getAttribute('aria-checked'), 'true');
		assert.equal(select(target, 'c').getAttribute('aria-checked'), 'false');
		selectLane(target, 'done').click();
		yield* browser(settle);
		assert.equal(textOf(element(target, '[data-selected-count]')), '2 selected');
		assert.equal(select(target, 'a').getAttribute('aria-checked'), 'true');
		assert.equal(select(target, 'c').getAttribute('aria-checked'), 'true');
		const matching = element<HTMLButtonElement>(target, '[data-select-matching]');
		assert.match(textOf(matching), /Select all 3/);
		matching.click();
		yield* browser(settle);
		const all = required(reads.findLast(everyRow));
		assert.deepEqual(all.fields, []);
		assert.deepEqual(all.where, {
			and: [{ group: { eq: 'mine' } }, { title: { like: '%In%scope%' } }]
		});
		assert.equal(all.search, undefined);
		assert.equal(textOf(element(target, '[data-selected-count]')), '3 selected');
		yield* browser(() => openMenu(target));
		yield* browser(() => press('item:Use selection'));
		assert.deepEqual(required(picked[0]).toSorted(), ['a', 'b', 'c']);
		app.setBoardScope({ group: { eq: 'theirs' } });
		yield* browser(settle);
		assert.equal(target.querySelector('[data-selected-count]'), null);
		assert.equal(select(target, 'outside').getAttribute('aria-checked'), 'false');
	})
);

it.live('all matching stays within the authored lanes instead of selecting hidden cards', () =>
	Effect.gen(function* () {
		const { target, reads } = yield* browser(() =>
			show({ toolbar: { select: true }, lanes: ['todo'] })
		);
		assert.equal(target.querySelector('[data-board-card=c]'), null);
		selectLane(target, 'todo').click();
		yield* browser(settle);
		element<HTMLButtonElement>(target, '[data-select-matching]').click();
		yield* browser(settle);
		assert.deepEqual(required(reads.findLast(everyRow)).where, {
			or: [{ status: { eq: 'todo' } }]
		});
		assert.equal(textOf(element(target, '[data-selected-count]')), '2 selected');
	})
);

it.live('a late select-all answer cannot undo a scope change', () =>
	Effect.gen(function* () {
		const requested = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Value>();
		const { target, app } = yield* browser(() =>
			show({
				input: rows,
				where: { group: { eq: 'mine' } },
				toolbar: { select: true },
				script: {
					read: (_model, options) => {
						if (everyRow(options)) {
							requested.resolve();
							return answer.promise;
						}
						return page(rows, options);
					}
				}
			})
		);
		selectLane(target, 'todo').click();
		selectLane(target, 'done').click();
		yield* browser(settle);
		element<HTMLButtonElement>(target, '[data-select-matching]').click();
		yield* browser(() => requested.promise);
		app.setBoardScope({ group: { eq: 'theirs' } });
		yield* browser(settle);
		answer.resolve({ rows: [{ id: 'b' }], next: null });
		yield* browser(settle);
		assert.equal(target.querySelector('[data-selected-count]'), null);
		assert.deepEqual([...target.querySelectorAll('[data-select-row][aria-checked=true]')], []);
	})
);

it.live('selection and custom-card controls keep their own click, keyboard and drag events', () =>
	Effect.gen(function* () {
		const custom = createRawSnippet<[{ row: Row }]>((value) => ({
			render: () => `<button type="button" data-custom-card>Inspect ${value().row.id}</button>`
		}));
		const { target, acts } = yield* browser(() =>
			show({ toolbar: { select: true }, card: custom })
		);
		const checkbox = select(target, 'a');
		assert.equal(checkbox.getAttribute('role'), 'checkbox');
		assert.ok(checkbox.getAttribute('aria-label'));
		element<HTMLButtonElement>(card(target, 'a'), '[data-custom-card]').click();
		checkbox.click();
		yield* browser(settle);
		assert.equal(location.search, '');
		assert.equal(checkbox.getAttribute('aria-checked'), 'true');
		checkbox.dispatchEvent(
			new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
		);
		yield* browser(settle);
		assert.equal(checkbox.getAttribute('aria-checked'), 'false');
		checkbox.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
		);
		checkbox.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
		element<HTMLElement>(target, '[data-lane=\'"done"\']').dispatchEvent(
			new Event('dragover', { bubbles: true, cancelable: true })
		);
		yield* browser(settle);
		assert.equal(target.querySelector('[data-drop-placeholder]'), null);
		assert.equal(location.search, '');
		assert.deepEqual(acts, []);
		card(target, 'a').dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
		);
		assert.equal(new URLSearchParams(location.search).get('record'), 'jobs/a');
	})
);

it.live('a read-only catalogue cannot offer deletion even when the view requests it', () =>
	Effect.gen(function* () {
		const { delete: _delete, ...readonlyJobs } = catalog.jobs;
		const { target, acts } = yield* browser(() =>
			show({ toolbar: { delete: true }, exposure: { jobs: readonlyJobs } })
		);
		assert.equal(target.querySelector('[data-view-actions]'), null);
		assert.equal(target.querySelector('[data-selection]'), null);
		assert.equal(target.querySelector('[data-select-row]'), null);
		assert.equal(document.querySelector('[data-menu-item=delete]'), null);
		assert.deepEqual(acts, []);
	})
);

const waiting = {
	request_id: 'r1',
	revision: 1,
	status: 'Pending',
	step: 0,
	steps: [{ name: 'Review', teams: ['ops'], users: [], required: 1 }],
	requester: 'Ada'
};
const WAITS = 'Under approval: nobody may change it while it waits for Review.';

/** One card that waits for approval in the first lane, and a free one in the second. */
const held = rows.flatMap((row) =>
	row.id === 'b' ? [] : [row.id === 'a' ? { ...row, $approval: waiting } : row]
);

it.live('a card that waits for approval stays in its lane, alone or among the selected', () =>
	Effect.gen(function* () {
		const { target, acts } = yield* browser(() =>
			show({
				input: held,
				toolbar: { select: true },
				exposure: { jobs: { ...catalog.jobs, update: { columns: ['title', 'status'] } } }
			})
		);
		assert.equal(card(target, 'a').getAttribute('draggable'), null);
		assert.equal(card(target, 'c').getAttribute('draggable'), 'true');
		const shift = (id: string, key: string) =>
			card(target, id).dispatchEvent(
				new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true })
			);
		shift('a', 'ArrowRight');
		yield* browser(settle);
		assert.deepEqual(acts, []);
		shift('c', 'ArrowLeft');
		yield* browser(settle);
		assert.deepEqual(acts, [
			{
				callable: 'jobs.update',
				input: [{ target: rows[2], set: { status: 'todo' } }]
			}
		]);
		select(target, 'a').click();
		select(target, 'c').click();
		yield* browser(settle);
		assert.equal(element<HTMLButtonElement>(target, '[data-bulk-edit]').disabled, true);
	})
);

it.live('on a phone the menu of a card that waits says why it does not move', () =>
	browser(async () => {
		vi.spyOn(coarsePointer, 'current', 'get').mockReturnValue(true);
		const { target } = await show({
			input: held,
			exposure: { jobs: { ...catalog.jobs, update: { columns: ['title', 'status'] } } }
		});
		const menu = async (id: string) => {
			element<HTMLButtonElement>(target, `[data-card-move="${id}"]`).click();
			await settle();
			const said = textOf(element(document, '[data-slot=popover-content]'));
			document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			await settle();
			return said;
		};
		assert.ok((await menu('a')).includes(WAITS));
		assert.ok(!(await menu('c')).includes(WAITS));
	})
);

it.live('a phone can select from the card menu, then tap checkboxes without dragging', () =>
	browser(async () => {
		vi.spyOn(coarsePointer, 'current', 'get').mockReturnValue(true);
		vi.spyOn(narrowViewport, 'current', 'get').mockReturnValue(true);
		const { target } = await show({ lanes: ['todo', 'done'], toolbar: { delete: true } });
		assert.equal(target.querySelectorAll('[data-lane]:not([inert])').length, 1);
		assert.equal(target.querySelectorAll('[data-lane-reel] > [data-lane]').length, 2);
		assert.equal(card(target, 'a').getAttribute('draggable'), null);
		assert.equal(card(target, 'a').querySelector('[data-select-row]'), null);
		element<HTMLButtonElement>(target, '[data-card-move]').click();
		await settle();
		const select = Array.from(document.querySelectorAll('button')).find(
			(button) => button.textContent.trim() === 'Select'
		);
		assert.ok(select);
		select.click();
		await settle();
		assert.equal(card(target, 'a').getAttribute('data-selected'), 'true');
		element<HTMLButtonElement>(card(target, 'a'), '[data-select-row]').click();
		await settle();
		assert.equal(card(target, 'a').getAttribute('data-selected'), null);
		element<HTMLButtonElement>(target, '[data-lane] [role=combobox]').click();
		await settle();
		element<HTMLButtonElement>(document, '[data-value=\'"done"\'] button').click();
		await settle();
		assert.ok(card(target, 'c').closest('[data-lane]:not([inert])'));
		assert.ok(card(target, 'a').closest('[data-lane][inert]'));
	})
);
