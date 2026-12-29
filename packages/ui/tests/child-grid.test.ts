import { committed, single_act, type SentAct } from './act-envelope.ts';
import { required, textOf } from './view-fixture.ts';
import { confirmDialog, element } from './elements.ts';
import { viewFixture, jsonArray, jsonRecord, type ReadOptions, browser } from './view-fixture.ts';
import { Effect } from 'effect';
import './dom.ts';
import assert from 'node:assert/strict';
import type { Json } from '@norbital-ai/store';
import type {
	PermissionScope,
	RecordCapabilities,
	RecordParentContext
} from '../src/record/types.ts';
import type { KindsHost, ChildInput } from '../src/kinds/context.ts';
import type { ApprovalView } from '../src/client/contract.ts';
import { it } from '@effect/vitest';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: ChildGrid } = await import('../src/relations/ChildGrid.svelte');
const { default: RecordShell } = await import('../src/record/RecordShell.svelte');
const settle = async () => {
	flushSync();
	for (let i = 0; i < 5; i++) {
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
};
/** Discarding a dirty grid asks in-app; the test agrees through the real dialog. */
const agree = async () => {
	await settle();
	confirmDialog()?.answer(true);
	await settle();
};
const input = {
	model: 'lines',
	parent: 'job',
	owned: true,
	create: { columns: ['amount'] },
	update: { columns: ['amount'] },
	delete: true
} as const;
const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: { title: { kind: 'text' } },
		update: { columns: ['title'], with: { lines: input } },
		children: { lines: input }
	},
	lines: {
		record_label: 'record.amount',
		label: ['amount'],
		fields: { amount: { kind: 'int' } },
		relations: { job: { targets: ['jobs'] } },
		create: { columns: ['amount', 'job'] },
		update: { columns: ['amount'] },
		delete: true
	}
} satisfies NonNullable<KindsHost['catalog']>;
async function fixture(
	cat: NonNullable<KindsHost['catalog']> = catalog,
	requests: readonly ApprovalView[] = []
) {
	const acts: SentAct[] = [],
		reads: { c: string; options: ReadOptions }[] = [];
	const capabilities = (model: string, id: string): RecordCapabilities => ({
		model,
		id,
		revision: model === 'jobs' ? 3 : id === 'l1' ? 7 : 8,
		fields:
			model === 'jobs'
				? { title: { writable: true, proposal: false, reasons: [] } }
				: {
						amount: { writable: true, proposal: false, reasons: [] },
						job: { writable: false, proposal: false, reasons: ['owned_parent'] }
					},
		update: { allowed: true, proposal: false, reasons: [] },
		delete: { allowed: true, proposal: false, reasons: [] },
		moves: {},
		proposal_moves: {}
	});
	const { fuselage, script } = await viewFixture({
		catalog: cat,
		get: (_c, id) => ({ id, revision: 3, title: 'Job' }),
		history: () => [],
		approval: () => requests,
		read: (c, options) => {
			reads.push({ c, options });
			const row = {
				id: options.after ? 'l2' : 'l1',
				revision: options.after ? 8 : 7,
				amount: 1,
				job: 'j1'
			};
			return {
				rows: [
					Object.fromEntries(
						Object.entries(row).filter(
							([field]) =>
								field === 'id' || options.fields === undefined || options.fields.includes(field)
						)
					)
				],
				next: options.after ? null : 'page2'
			};
		},
		capabilities,
		act: (body, key) => {
			const { callable, input } = single_act(body);
			acts.push({ callable, input, key });
			return {
				...committed(body),
				records: [
					{ model: 'jobs', id: 'j1', revision: 4 },
					{ model: 'lines', id: 'l1', revision: 9 },
					{ model: 'lines', id: 'l2', revision: 9 }
				]
			};
		}
	});
	return { fuselage, script, capabilities, acts, reads };
}
const button = (target: ParentNode, text: string) =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find(
		(node) => textOf(node).trim() === text
	);
it.live(
	'nested rows save explicit changed operations with original revisions across pagination',
	() =>
		Effect.gen(function* () {
			const { fuselage, script, capabilities, acts, reads } = yield* browser(fixture);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'record',
					view: RecordShell,
					props: { of: 'jobs', id: 'j1' }
				}
			});
			try {
				yield* browser(() => settle());
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				const first = element<HTMLInputElement>(
					target,
					'[data-child-grid] [data-field=amount] input'
				);
				assert.ok(first);
				first.value = '2';
				first.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(() => settle());
				required(button(target, 'Next page')).click();
				yield* browser(() => settle());
				const second = element<HTMLInputElement>(
					target,
					'[data-child-grid] [data-field=amount] input'
				);
				second.value = '4';
				second.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(() => settle());
				required(button(element<HTMLElement>(target, '[data-record-foot]'), 'Save')).click();
				yield* browser(() => settle());
				assert.deepEqual(required(acts[0]).input, [
					{
						target: { id: 'j1', revision: 3 },
						set: {
							lines: {
								update: [
									{ target: { id: 'l1', revision: 7 }, set: { amount: 2 } },
									{ target: { id: 'l2', revision: 8 }, set: { amount: 4 } }
								]
							}
						}
					}
				]);
				assert.deepEqual(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).target, {
					id: 'j1',
					revision: 3
				});
				assert.ok(reads.some(({ options }) => options.after === 'page2'));
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);
it.live(
	'independent row drafts guard unloading until Cancel, and save their own native update, leaving the parent untouched',
	() =>
		Effect.gen(function* () {
			const { fuselage, script, capabilities, acts } = yield* browser(fixture);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'child',
					view: ChildGrid,
					props: {
						of: 'jobs',
						relation: 'lines',
						id: 'j1',
						save: 'independent',
						columns: ['amount']
					}
				}
			});
			try {
				yield* browser(() => settle());
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				const draft = element<HTMLInputElement>(target, '[data-field=amount] input');
				draft.value = '2';
				draft.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(() => settle());
				const dirty = new Event('beforeunload', { cancelable: true });
				window.dispatchEvent(dirty);
				assert.equal(dirty.defaultPrevented, true);
				required(button(target, 'Cancel')).click();
				yield* browser(agree);
				const clean = new Event('beforeunload', { cancelable: true });
				window.dispatchEvent(clean);
				assert.equal(clean.defaultPrevented, false);
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				const amount = element<HTMLInputElement>(target, '[data-field=amount] input');
				amount.value = '6';
				amount.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(() => settle());
				required(button(target, 'Save')).click();
				yield* browser(() => settle());
				assert.equal(required(acts[0]).callable, 'lines.update');
				assert.deepEqual(required(acts[0]).input, [
					{ target: { id: 'l1', revision: 7 }, set: { amount: 6 } }
				]);
				assert.deepEqual(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).target, {
					id: 'l1',
					revision: 7
				});
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live(
	'a grid on its own, outside any record, edits through the child model: it has its own Edit',
	() =>
		Effect.gen(function* () {
			const { fuselage } = yield* browser(fixture);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'child',
					view: ChildGrid,
					props: { of: 'jobs', relation: 'lines', id: 'j1', columns: ['amount'] }
				}
			});
			try {
				yield* browser(() => settle());
				assert.equal(element(target, '[data-child-grid]').dataset['saveScope'], 'independent');
				assert.ok(button(target, 'Edit'), 'a standalone grid is editable');
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live('parent-only row editing is judged through its parent, for every answer of its rows', () =>
	Effect.gen(function* () {
		const { fuselage, script, capabilities, acts } = yield* browser(fixture);
		const contexts: (RecordParentContext | undefined)[] = [];
		const original = capabilities;
		script.capabilities = (model, id, parent) => {
			const result = original(model, id);
			if (model !== 'lines') return result;
			contexts.push(parent);
			return parent?.model === 'jobs' && parent.id === 'j1' && parent.relation === 'lines'
				? result
				: {
						...result,
						fields: { amount: { writable: false, proposal: false, reasons: ['no_grant'] } },
						update: { allowed: false, proposal: false, reasons: ['no_grant'] }
					};
		};
		const nested: NonNullable<KindsHost['catalog']> = {
			...catalog,
			lines: {
				label: catalog.lines.label,
				fields: catalog.lines.fields,
				relations: catalog.lines.relations
			}
		};
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: nested,
				part: 'record',
				view: RecordShell,
				props: { of: 'jobs', id: 'j1' }
			}
		});
		try {
			yield* browser(() => settle());
			required(button(target, 'Edit')).click();
			yield* browser(() => settle());
			const amount = element<HTMLInputElement>(
				target,
				'[data-child-grid] [data-field=amount] input'
			);
			assert.ok(amount);
			assert.equal(amount.disabled, false);
			amount.value = '3';
			amount.dispatchEvent(new Event('input', { bubbles: true }));
			yield* browser(() => settle());
			required(button(element<HTMLElement>(target, '[data-record-foot]'), 'Save')).click();
			yield* browser(() => settle());
			assert.ok(contexts.length > 0);
			for (const parent of contexts)
				assert.deepEqual(parent, { model: 'jobs', id: 'j1', relation: 'lines' });
			assert.deepEqual(
				jsonRecord(
					jsonRecord(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).set).lines
				).update,
				[{ target: { id: 'l1', revision: 7 }, set: { amount: 3 } }]
			);
			assert.deepEqual(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).target, {
				id: 'j1',
				revision: 3
			});
		} finally {
			yield* browser(() => unmount(app));
			target.remove();
		}
	})
);

it.live(
	"the rows' permissions come with the read that lists them, under the parent, and never hold it back",
	() =>
		Effect.gen(function* () {
			const { fuselage, script } = yield* browser(fixture);
			script.read = () => ({
				rows: ['l1', 'l2', 'l3'].map((id) => ({
					id,
					revision: id === 'l1' ? 7 : 8,
					amount: 1,
					job: 'j1'
				})),
				next: null
			});
			const scopes: PermissionScope[] = [];
			const native = required(fuselage.permitted_query);
			fuselage.permitted_query = (request, scope) => {
				if (Object.hasOwn(request, 'lines')) scopes.push(scope);
				return native(request, scope);
			};
			// the lines' permissions stay out until the rows have shown
			const judged = Promise.withResolvers<void>();
			const permit = required(script.capabilities);
			script.capabilities = async (model, id, parent) => {
				if (model === 'lines') await judged.promise;
				return permit(model, id, parent);
			};
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'record',
					view: RecordShell,
					props: { of: 'jobs', id: 'j1' }
				}
			});
			try {
				yield* browser(() => settle());
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				for (const scope of scopes)
					assert.deepEqual(scope, { parent: { model: 'jobs', id: 'j1', relation: 'lines' } });
				assert.ok(scopes.length > 0);
				assert.ok(target.querySelectorAll('[data-child-grid] [role=status]').length >= 3);
				judged.resolve();
				yield* browser(() => settle());
				const amounts = [
					...target.querySelectorAll<HTMLInputElement>(
						'[data-child-grid] [data-field=amount] input'
					)
				];
				assert.equal(amounts.length, 3);
				assert.ok(amounts.every((input) => !input.disabled));
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live(
	'parent Cancel resets child drafts and operations; create and delete stay explicit, and unloaded children never become deletions',
	() =>
		Effect.gen(function* () {
			const { fuselage, acts } = yield* browser(fixture);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'record',
					view: RecordShell,
					props: { of: 'jobs', id: 'j1' }
				}
			});
			const deleteAndAdd = Effect.gen(function* () {
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				required(button(target, 'Delete row')).click();
				yield* browser(() => settle());
				required(button(target, 'Add row')).click();
				yield* browser(() => settle());
			});
			try {
				yield* browser(() => settle());
				yield* deleteAndAdd;
				required(button(element<HTMLElement>(target, '[data-record-foot]'), 'Cancel')).click();
				yield* browser(agree);
				assert.equal(target.querySelector('[data-child-grid] input'), null);
				assert.equal(
					target.querySelectorAll<HTMLElement>('[data-child-grid] [data-field=amount]').length,
					1
				);
				assert.equal(acts.length, 0);
				yield* deleteAndAdd;
				const amount = element<HTMLInputElement>(
					target,
					'[data-child-grid] [data-field=amount] input'
				);
				amount.value = '9';
				amount.dispatchEvent(new Event('input', { bubbles: true }));
				yield* browser(() => settle());
				required(button(element<HTMLElement>(target, '[data-record-foot]'), 'Save')).click();
				yield* browser(() => settle());
				assert.deepEqual(required(acts[0]).input, [
					{
						target: { id: 'j1', revision: 3 },
						set: { lines: { delete: [{ id: 'l1', revision: 7 }], create: [{ amount: 9 }] } }
					}
				]);
				assert.deepEqual(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).target, {
					id: 'j1',
					revision: 3
				});
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live(
	'a row taken out stays in place, struck through, until the parent saves, and can be kept after all',
	() =>
		Effect.gen(function* () {
			const { fuselage, acts } = yield* browser(fixture);
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					part: 'record',
					view: RecordShell,
					props: { of: 'jobs', id: 'j1' }
				}
			});
			const removed = () =>
				target.querySelector<HTMLElement>('[data-child-grid] tbody tr[data-row-change=removed]');
			try {
				yield* browser(() => settle());
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				assert.equal(removed(), null);
				required(button(target, 'Delete row')).click();
				yield* browser(() => settle());
				const row = required(removed());
				assert.equal(
					textOf(element<HTMLElement>(row, '[data-row-change-badge]')).trim(),
					'Removed'
				);
				assert.match(textOf(element<HTMLElement>(row, '[data-field=amount]')), /1/);
				assert.equal(row.querySelector('input'), null, 'a row going away is not edited');
				element<HTMLButtonElement>(row, 'button[aria-label=Undo]').click();
				yield* browser(() => settle());
				assert.equal(removed(), null);
				assert.ok(target.querySelector('[data-child-grid] [data-field=amount] input'));
				assert.equal(acts.length, 0);
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live(
	'lines an open request changed, added and took out show it in the list, the removed one as it was',
	() =>
		Effect.gen(function* () {
			// a line linked to its record, not owned by it: the list is the record's all the same
			const linked = {
				...catalog,
				jobs: { ...catalog.jobs, children: { lines: { ...input, owned: undefined } } }
			};
			const request = {
				revision: 1,
				id: 'held',
				model: 'jobs',
				record: 'j1',
				action: 'update',
				label: null,
				at: '2026-09-01T00:00:00Z',
				status: 'ChangesRequested',
				step: 0,
				steps: [{ name: 'Review', teams: ['reviewers'], users: [], required: 1 }],
				superseded_by: [],
				team_names: {},
				user_names: {},
				requester: { ref: 'u1', name: 'Ada' },
				log: [],
				records: [
					{
						model: 'lines',
						id: 'l1',
						op: 'update',
						changes: [{ field: 'amount', before: 4, after: 1 }]
					},
					{ model: 'lines', id: 'l2', op: 'create' },
					{
						model: 'lines',
						id: 'l3',
						op: 'delete',
						changes: [
							{ field: 'amount', before: 9, after: null },
							{ field: 'job', before: 'j1', after: null }
						]
					}
				],
				moves: [],
				mine: true,
				participant: true,
				stalled: false
			} as const;
			const { fuselage, script } = yield* browser(() => fixture(linked, [request]));
			script.read = () => ({
				rows: [
					{ id: 'l1', revision: 8, amount: 1, job: 'j1' },
					{ id: 'l2', revision: 1, amount: 2, job: 'j1' }
				],
				next: null
			});
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: linked,
					part: 'record',
					view: RecordShell,
					props: { of: 'jobs', id: 'j1' }
				}
			});
			const told = () =>
				[...target.querySelectorAll<HTMLElement>('[data-child-grid] tbody tr')].map((row) => [
					row.dataset['rowChange'],
					textOf(row).replaceAll(/\s+/g, ' ').trim()
				]);
			try {
				yield* browser(() => settle());
				assert.deepEqual(told(), [
					[undefined, 'Amount 4 1'],
					['added', 'New Amount 2'],
					['removed', 'Removed Amount 9']
				]);
				assert.equal(target.querySelector('[data-untold]'), null, 'the list tells every change');
				// a line already taken out is neither edited nor taken out again
				required(button(target, 'Edit')).click();
				yield* browser(() => settle());
				const removed = element<HTMLElement>(
					target,
					'[data-child-grid] tr[data-row-change=removed]'
				);
				assert.deepEqual(
					[...removed.querySelectorAll('input, [role=status], button:not([aria-label=Copy])')].map(
						(el) => el.outerHTML
					),
					[]
				);
				assert.ok(target.querySelector('[data-child-grid] tbody input'));
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live('link and unlink send explicit IDs and both original snapshots', () =>
	Effect.gen(function* () {
		const { owned, ...related } = input;
		const child: ChildInput = { ...related, link: true, unlink: true };
		const shown: NonNullable<KindsHost['catalog']> = {
			jobs: {
				...catalog.jobs,
				update: { columns: ['title'], with: { lines: child } },
				children: { lines: child }
			},
			lines: {
				...catalog.lines,
				relations: { job: { targets: ['jobs'], optional: true } },
				update: { columns: ['amount', 'job'] }
			}
		};
		const { fuselage, script, capabilities, acts } = yield* browser(() => fixture(shown));
		const originalRead = script.read,
			originalGet = script.get,
			originalCapabilities = capabilities;
		script.read = (model, options) =>
			options.fields?.includes('job') === true
				? originalRead(model, options)
				: { rows: [{ id: 'free', revision: 11, amount: 5, job: null }], next: null };
		script.get = (model, id) =>
			model === 'jobs' ? originalGet(model, id) : { id, revision: 11, amount: 5, job: null };
		script.capabilities = (model, id) => {
			const capability = originalCapabilities(model, id);
			return model === 'jobs'
				? capability
				: {
						...capability,
						revision: id === 'free' ? 11 : capability.revision,
						fields: { ...capability.fields, job: { writable: true, proposal: false, reasons: [] } }
					};
		};
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog: shown,
				part: 'record',
				view: RecordShell,
				props: { of: 'jobs', id: 'j1' }
			}
		});
		try {
			yield* browser(() => settle());
			required(button(target, 'Edit')).click();
			yield* browser(() => settle());
			required(button(target, 'Unlink')).click();
			yield* browser(() => settle());
			element<HTMLElement>(target, '[data-child-grid] [role=combobox]').click();
			yield* browser(() => settle());
			const option = element<HTMLElement>(document, '[role=option][data-value=free]');
			assert.ok(option);
			element<HTMLButtonElement>(option, 'button').click();
			yield* browser(() => settle());
			required(button(target, 'Link existing')).click();
			yield* browser(() => settle());
			required(button(element<HTMLElement>(target, '[data-record-foot]'), 'Save')).click();
			yield* browser(() => settle());
			assert.deepEqual(required(acts[0]).input, [
				{
					target: { id: 'j1', revision: 3 },
					set: {
						lines: { link: [{ id: 'free', revision: 11 }], unlink: [{ id: 'l1', revision: 7 }] }
					}
				}
			]);
			assert.deepEqual(jsonRecord(required(jsonArray(required(acts[0]).input)[0])).target, {
				id: 'j1',
				revision: 3
			});
		} finally {
			yield* browser(() => unmount(app));
			target.remove();
		}
	})
);

it.effect(
	'requests companion currency fields for money columns and formats them in row currency',
	() =>
		Effect.gen(function* () {
			const moneyInput = {
				model: 'lines',
				parent: 'job',
				owned: true,
				create: { columns: ['price'] },
				update: { columns: ['price'] },
				delete: true
			} as const;
			const moneyCatalog = {
				jobs: {
					record_label: 'record.title',
					label: ['title'],
					fields: { title: { kind: 'text' } },
					update: { columns: ['title'], with: { lines: moneyInput } },
					children: { lines: moneyInput }
				},
				lines: {
					record_label: 'record.price',
					label: ['price'],
					fields: {
						currency: { kind: 'currency' },
						price: { kind: 'money', currency: 'currency' }
					},
					relations: { job: { targets: ['jobs'] } },
					create: { columns: ['price', 'job'] },
					update: { columns: ['price'] },
					delete: true
				}
			} satisfies NonNullable<KindsHost['catalog']>;
			const {
				fuselage,
				script,
				reads,
				capabilities: origCaps
			} = yield* browser(() => fixture(moneyCatalog));
			script.capabilities = (model, id) => {
				const c = origCaps(model, id);
				return model === 'lines'
					? {
							...c,
							fields: { ...c.fields, price: { writable: true, proposal: false, reasons: [] } }
						}
					: c;
			};
			script.read = (model, options) => {
				reads.push({ c: model, options });
				if (model !== 'lines') return { rows: [], next: null };
				const row = { id: 'l1', revision: 7, job: 'j1', currency: 'CNY', price: '18.00' };
				return {
					rows: [
						Object.fromEntries(
							Object.entries(row).filter(
								([field]) =>
									field === 'id' || options.fields === undefined || options.fields.includes(field)
							)
						)
					],
					next: null
				};
			};
			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog: moneyCatalog,
					part: 'child',
					view: ChildGrid,
					props: { of: 'jobs', id: 'j1', relation: 'lines', columns: ['price'] }
				}
			});
			try {
				yield* browser(() => settle());
				const lineRead = reads.find((entry) => entry.c === 'lines');
				assert.ok(lineRead);
				assert.ok(lineRead.options.fields?.includes('currency'));
				const rendered = textOf(target);
				assert.ok(
					rendered.includes('CNY') || rendered.includes('CN¥') || rendered.includes('¥'),
					`expected CNY formatting, got: ${rendered}`
				);
				assert.ok(!rendered.includes('SGD'), `unexpected SGD fallback in: ${rendered}`);
			} finally {
				yield* browser(() => unmount(app));
				target.remove();
			}
		})
);

it.live('create and delete props lock adding rows and deleting specific saved rows', () =>
	Effect.gen(function* () {
		const { fuselage } = yield* browser(() => fixture());
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog,
				part: 'child',
				view: ChildGrid,
				props: {
					of: 'jobs',
					id: 'j1',
					relation: 'lines',
					create: false,
					delete: (row: { id: string }) => row.id !== 'l1'
				}
			}
		});
		try {
			yield* browser(() => settle());
			button(target, 'Edit')?.click();
			yield* browser(() => settle());
			assert.equal(button(target, 'Add'), undefined);
			assert.equal(button(target, 'Delete'), undefined);
		} finally {
			yield* browser(() => unmount(app));
			target.remove();
		}
	})
);
