import { committed, single_act } from './act-envelope.ts';
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { vi } from 'vitest';
import type { AgentSelection, UiContext } from '../src/client/contract.ts';
import type { KindsHost } from '../src/kinds/context.ts';
import type { BoardProps } from '../src/board/Board.svelte';
import type { Row } from '../src/model/types.ts';
import { fromWhere } from '../src/filter/where.ts';
import { matches } from '../src/filter/local.ts';
import { active_shortcut_scopes, matches_shortcut } from '../src/behaviors/shortcuts.svelte.ts';
import { lightRowLabel } from '../src/relations/read-light.ts';
import { unref as lightUnref } from '../src/read/index.ts';
import { element } from './elements.ts';
import { browser, viewFixture, type ReadOptions, type ViewScript } from './view-fixture.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Board } = await import('../src/board/Board.svelte');
const { default: SelectionBar } = await import('../src/table/SelectionBar.svelte');
const { default: ShortcutHelpHarness } = await import('./shortcut-help-harness.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');

const mounted: (() => Promise<void>)[] = [];
const settle = async () => {
	for (let i = 0; i < 3; i++) {
		flushSync();
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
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

describe('read-light non-CEL label & unref', () => {
	const catalog: NonNullable<KindsHost['catalog']> = {
		customers: {
			label: ['name', 'city'],
			fields: { name: { kind: 'text' }, city: { kind: 'text' } }
		},
		tags: {
			label: ['code'],
			fields: { code: { kind: 'text' } },
			relations: { job: { targets: ['jobs'], inverse: 'tags' } }
		},
		jobs: {
			label: ['title'],
			fields: { title: { kind: 'text' } },
			relations: { customer: { targets: ['customers'] } },
			layers: ['customer', 'tags'],
			many: ['tags']
		}
	};

	it('lightRowLabel prefers $label, then dotted exposure.label paths, then name/title/code/id', () => {
		expect(
			lightRowLabel(catalog['customers'], { id: 'c1', name: 'Acme', $label: 'Server Label' })
		).toBe('Server Label');
		expect(lightRowLabel(catalog['customers'], { id: 'c1', name: 'Acme', city: 'Singapore' })).toBe(
			'Acme · Singapore'
		);
		expect(
			lightRowLabel(
				{ label: ['org.name', 'code'], fields: { code: { kind: 'text' } } },
				{ id: 'x1', org: { name: 'Norbital' }, code: 'NB-1' }
			)
		).toBe('Norbital · NB-1');
		expect(lightRowLabel(undefined, { id: 'id-only', code: 'C-9' })).toBe('C-9');
		expect(lightRowLabel(undefined, { id: 'id-only' })).toBe('id-only');
	});

	it('ui/read unref normalizes nested one- and many-relations without CEL evaluation', () => {
		const out = lightUnref(
			catalog,
			'jobs',
			['customer', 'tags'],
			[
				{
					id: 'j1',
					title: 'Inspect',
					customer: { id: 'c1', name: 'Acme', city: 'SG' },
					tags: [
						{ id: 't1', code: 'URGENT' },
						{ id: 't2', $label: 'Priority 1', code: 'P1' }
					]
				}
			]
		);
		const row = out[0];
		assert.ok(row !== undefined);
		expect(row['customer']).toBe('c1');
		expect(row['tags']).toEqual(['t1', 't2']);
		expect(row['$refs']).toEqual({
			customer: { of: 'customers', text: 'Acme · SG' },
			tags: {
				of: 'tags',
				text: 'URGENT, Priority 1',
				items: [
					{ id: 't1', text: 'URGENT' },
					{ id: 't2', text: 'Priority 1' }
				]
			}
		});
	});
});

describe('shortcuts shifted punctuation & ShortcutHelp scope registry', () => {
	it('matches_shortcut matches ? when shiftKey is true and parsed.shift is false', () => {
		const shiftedQuestion = new KeyboardEvent('keydown', { key: '?', shiftKey: true });
		expect(matches_shortcut(shiftedQuestion, '?')).toBe(true);
		const plainQuestion = new KeyboardEvent('keydown', { key: '?', shiftKey: false });
		expect(matches_shortcut(plainQuestion, '?')).toBe(true);
		const shiftedLetter = new KeyboardEvent('keydown', { key: 'k', shiftKey: true });
		expect(matches_shortcut(shiftedLetter, 'k')).toBe(false);
	});

	it.live(
		'ShortcutHelp registers scopes, opens on shifted ?, ignores editable inputs, and cleans up on unmount',
		() =>
			Effect.gen(function* () {
				const target = document.body.appendChild(document.createElement('div'));
				const app = mount(ShortcutHelpHarness, { target });
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				yield* browser(settle);

				expect(active_shortcut_scopes().map((s) => s.id)).toContain('board');
				expect(document.querySelector('[data-shortcut-help]')).toBeNull();

				// Typing ? inside an input does NOT open ShortcutHelp
				const input = element<HTMLInputElement>(target, '[data-editable-input]');
				input.focus();
				input.dispatchEvent(
					new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true })
				);
				yield* browser(settle);
				expect(document.querySelector('[data-shortcut-help]')).toBeNull();

				// Pressing ? outside inputs opens ShortcutHelp and shows registered scopes
				window.dispatchEvent(
					new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true })
				);
				yield* browser(settle);
				const dialog = document.querySelector('[data-shortcut-help]');
				assert.ok(dialog !== null, 'ShortcutHelp dialog opened');
				expect(dialog.querySelector('[data-shortcut-scope="board"]')?.textContent).toContain(
					'Open assistant'
				);
				expect(dialog.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(2);

				// Unmounting removes the registered scope
				const close = mounted.pop();
				if (close !== undefined) yield* browser(close);
				yield* browser(settle);
				expect(active_shortcut_scopes().some((s) => s.id === 'board')).toBe(false);
			})
	);
});

describe('SelectionBar Ask Norbius handoff', () => {
	it.live(
		'renders Ask Norbius button when ask and ctx.ui.ask_agent are present and calls ask_agent on click',
		() =>
			Effect.gen(function* () {
				const { fuselage } = yield* browser(() => viewFixture());
				const received: AgentSelection[] = [];
				const ctxWithAgent: UiContext = {
					ui: {
						fuselage,
						kinds: {},
						ask_agent: (selection) => {
							received.push(selection);
						}
					}
				};
				const target = document.body.appendChild(document.createElement('div'));
				const app = mount(SelectionBar, {
					target,
					props: {
						ctx: ctxWithAgent,
						count: 2,
						all: false,
						range: '1–2',
						ask: { model: 'jobs', ids: ['a', 'b'] },
						on_page: () => {},
						on_matching: () => {},
						on_clear: () => {}
					}
				});
				mounted.push(async () => {
					await unmount(app);
					target.remove();
				});
				yield* browser(settle);

				const askBtn = element<HTMLButtonElement>(target, '[data-ask-norbius]');
				expect(askBtn.textContent).toContain('Ask Norbius');
				askBtn.click();
				expect(received).toEqual([{ model: 'jobs', ids: ['a', 'b'] }]);

				// Without ask_agent, button is omitted
				const target2 = document.body.appendChild(document.createElement('div'));
				const app2 = mount(SelectionBar, {
					target: target2,
					props: {
						ctx: { ui: { fuselage, kinds: {} } },
						count: 2,
						all: false,
						range: '1–2',
						ask: { model: 'jobs', ids: ['a', 'b'] },
						on_page: () => {},
						on_matching: () => {},
						on_clear: () => {}
					}
				});
				mounted.push(async () => {
					await unmount(app2);
					target2.remove();
				});
				yield* browser(settle);
				expect(target2.querySelector('[data-ask-norbius]')).toBeNull();
			})
	);
});

describe('Board inline quick-add & Ask Norbius selection handoff', () => {
	const baseRows: Row[] = [
		{ id: 'a', revision: 1, title: 'First task', status: 'todo' },
		{ id: 'b', revision: 1, title: 'Finished task', status: 'done' }
	];

	function makeExposure(
		createGrant: 'allow' | 'conditional' | 'denied'
	): NonNullable<KindsHost['catalog']> {
		return {
			jobs: {
				record_label: 'record.title',
				label: ['title'],
				fields: {
					title: { kind: 'text' },
					status: { kind: 'enum', values: ['todo', 'done'] }
				},
				create: createGrant === 'denied' ? undefined : { columns: ['title', 'status'] },
				delete: true,
				grants: { create: createGrant, update: 'allow', delete: 'allow' }
			}
		};
	}

	async function mountBoard({
		exposure,
		script = {},
		ask_agent
	}: {
		exposure: NonNullable<KindsHost['catalog']>;
		script?: Partial<ViewScript>;
		ask_agent?: UiContext['ui']['ask_agent'];
	}) {
		const acts: ReturnType<typeof single_act>[] = [];
		const filtered = (options: ReadOptions) => {
			const nodes = fromWhere(exposure, 'jobs', options.where ?? {});
			assert.ok(nodes);
			return baseRows.filter((row) => nodes.every((node) => matches(row, node)));
		};
		const fixture = await viewFixture({
			catalog: exposure,
			...script,
			read: (_model, options) => ({ rows: filtered(options), next: null }),
			aggregate: (_model, options) => ({
				rows: ['todo', 'done'].map((status) => ({
					key: { status },
					count: filtered(options).filter((r) => r['status'] === status).length
				})),
				next: null
			}),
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
				ask_agent,
				part: 'board',
				view: Board,
				props: {
					of: 'jobs',
					by: 'status',
					card: ['title'],
					toolbar: {
						title: false,
						search: false,
						filter: false,
						export: false,
						new: false,
						select: true
					}
				} satisfies Omit<BoardProps, 'ctx'>
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		await vi.waitFor(async () => {
			flushSync();
			await tick();
			assert.ok(target.querySelector('[data-board-card="a"]'));
		});
		return { target, acts };
	}

	it.live(
		'allow grant: quick-add submits create with lane value and Escape cancels; SelectionBar forwards Ask Norbius',
		() =>
			Effect.gen(function* () {
				const asked: AgentSelection[] = [];
				const { target, acts } = yield* browser(() =>
					mountBoard({
						exposure: makeExposure('allow'),
						ask_agent: (selection) => {
							asked.push(selection);
						}
					})
				);

				// Open via clicking + Add on todo lane
				const addBtn = element<HTMLButtonElement>(target, '[data-lane-add=\'"todo"\']');
				expect(addBtn.dataset['grant']).toBeUndefined();
				addBtn.click();
				yield* browser(settle);

				const input = element<HTMLInputElement>(target, '[data-lane-quick-add=\'"todo"\']');
				input.value = 'Draft specs';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(settle);

				// Escape cancels without firing act
				input.dispatchEvent(
					new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
				);
				yield* browser(settle);
				expect(target.querySelector('[data-lane-quick-add]')).toBeNull();
				expect(acts).toEqual([]);

				// Pressing `n` on a focused card inside done lane opens quick-add for done lane
				const doneCard = element<HTMLElement>(target, '[data-board-card="b"]');
				doneCard.focus();
				doneCard.dispatchEvent(
					new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true })
				);
				yield* browser(settle);

				const doneInput = element<HTMLInputElement>(target, '[data-lane-quick-add=\'"done"\']');
				doneInput.value = 'Shipped fix';
				doneInput.dispatchEvent(new Event('input', { bubbles: true }));
				doneInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
				yield* browser(settle);

				expect(acts).toEqual([
					{ callable: 'jobs.create', input: [{ title: 'Shipped fix', status: 'done' }] }
				]);
				expect(target.querySelector('[data-lane-quick-add]')).toBeNull();

				// Selecting a card exposes Ask Norbius in Board's SelectionBar
				element<HTMLButtonElement>(target, '[data-select-row="a"]').click();
				yield* browser(settle);
				element<HTMLButtonElement>(target, '[data-selection] [data-ask-norbius]').click();
				expect(asked).toEqual([{ model: 'jobs', ids: ['a'] }]);
			})
	);

	it.live(
		'conditional grant: renders dashed conditional styling and handles pending_approval',
		() =>
			Effect.gen(function* () {
				const { target, acts } = yield* browser(() =>
					mountBoard({
						exposure: makeExposure('conditional'),
						script: {
							act: () => ({
								kind: 'pending_approval',
								request_id: 'req-1',
								records: [{ model: 'jobs', id: 'new-1', revision: 1 }]
							})
						}
					})
				);

				const addBtn = element<HTMLButtonElement>(target, '[data-lane-add=\'"todo"\']');
				expect(addBtn.dataset['grant']).toBe('conditional');
				expect(addBtn.className).toContain('border-dashed');
				addBtn.click();
				yield* browser(settle);

				const input = element<HTMLInputElement>(target, '[data-lane-quick-add=\'"todo"\']');
				expect(input.dataset['grant']).toBe('conditional');
				expect(input.className).toContain('border-dashed');
				input.value = 'Needs review';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
				yield* browser(settle);

				expect(acts).toEqual([
					{ callable: 'jobs.create', input: [{ title: 'Needs review', status: 'todo' }] }
				]);
				expect(target.querySelector('[data-lane-quick-add]')).toBeNull();
			})
	);

	it.live('denied grant: omits quick-add controls completely', () =>
		Effect.gen(function* () {
			const { target } = yield* browser(() => mountBoard({ exposure: makeExposure('denied') }));
			expect(target.querySelector('[data-lane-add]')).toBeNull();
			expect(target.querySelector('[data-lane-quick-add]')).toBeNull();
		})
	);
});
