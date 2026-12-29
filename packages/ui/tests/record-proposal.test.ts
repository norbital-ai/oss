// A write someone else proposes, in the record's own form: it opens on the proposed values, says when the person changed
// them, answers the row to send, and saves, stores and navigates nothing itself.
import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { Effect } from 'effect';
import { vi } from 'vitest';
import type { Json } from '@norbital-ai/store';
import type { FormState } from '../src/form/form-state.svelte.ts';
import { record_proposal } from '../src/form/proposal.ts';
import type { KindsHost } from '../src/kinds/context.ts';
import type { RecordCapabilities } from '../src/record/types.ts';
import type { SentAct } from './act-envelope.ts';
import { element } from './elements.ts';
import { browser, required, textOf, viewFixture } from './view-fixture.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./record-proposal-harness.svelte');

const lines = {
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
		fields: {
			title: { kind: 'text' },
			crew: { kind: 'text', optional: true },
			urgent: { kind: 'bool', default: false }
		},
		create: { columns: ['title', 'crew', 'urgent'], with: { lines } },
		update: { columns: ['title', 'crew', 'urgent'], with: { lines } },
		children: { lines }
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
const writable = { writable: true, proposal: false, reasons: [] };
const allowed = { allowed: true, proposal: false, reasons: [] };
const capabilities = (model: string, id: string): RecordCapabilities => ({
	model,
	id,
	revision: 3,
	fields:
		model === 'jobs' ? { title: writable, crew: writable, urgent: writable } : { amount: writable },
	update: allowed,
	delete: allowed,
	moves: {},
	proposal_moves: {}
});
const settle = async () => {
	flushSync();
	for (let i = 0; i < 6; i++) {
		await tick();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
};
const show = (callable: string, row: Json, body: 'generated' | 'representation' = 'generated') =>
	Effect.acquireRelease(
		browser(async () => {
			const acts: SentAct[] = [];
			const { fuselage } = await viewFixture({
				catalog,
				get: (_model, id) => ({ id, revision: 3, title: 'Paint', crew: 'B', urgent: false }),
				history: () => [],
				read: () => ({
					rows: [
						{ id: 'l1', revision: 7, amount: 1, job: 'j1' },
						{ id: 'l2', revision: 8, amount: 2, job: 'j1' }
					],
					next: null
				}),
				capabilities,
				act: (_body, key) => {
					acts.push({ callable: 'sent', input: null, key });
					throw new Error('A proposal sends nothing itself.');
				}
			});
			const target = document.body.appendChild(document.createElement('div'));
			let shown: FormState | undefined;
			const app = mount(Harness, {
				target,
				props: {
					fuselage,
					catalog,
					proposal: required(record_proposal(catalog, callable, [row])),
					body,
					on_form: (form) => (shown = form)
				}
			});
			// a representation is imported when its record opens: the form is there once its own fields are
			await vi.waitFor(async () => {
				await settle();
				assert.ok(shown);
				if (body === 'representation')
					assert.ok(target.querySelector('[data-authored] [data-field]'));
			});
			return { target, app, acts, form: required(shown) };
		}),
		({ app, target }) =>
			Effect.promise(async () => {
				await unmount(app);
				target.remove();
			})
	);
const type = (target: HTMLElement, field: string, value: string) => {
	const input = element<HTMLInputElement>(target, `[data-field=${field}] input`);
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	input.dispatchEvent(new Event('change', { bubbles: true }));
};

it('reads one create or update of a record its form can show, and nothing else', () => {
	const read = (callable: string, rows: Json) => record_proposal(catalog, callable, rows);
	assert.deepEqual(read('jobs.create', [{ title: 'A', lines: [{ amount: 1 }] }]), {
		model: 'jobs',
		mode: 'create',
		values: { title: 'A' },
		children: { lines: [{ action: 'create', values: { amount: 1 } }] }
	});
	assert.deepEqual(
		read('jobs.update', [{ target: { id: 'j1', revision: 2 }, set: { crew: null } }]),
		{
			model: 'jobs',
			mode: 'edit',
			id: 'j1',
			values: { crew: null },
			children: {}
		}
	);
	assert.equal(read('jobs.create', [{ title: 'A' }, { title: 'B' }]), null);
	assert.equal(read('jobs.create', []), null);
	assert.equal(read('jobs.delete', [{ id: 'j1', revision: 2 }]), null);
	assert.equal(read('jobs.import', { rows: [{ title: 'A' }] }), null);
	assert.equal(read('other.create', [{ title: 'A' }]), null);
	assert.equal(read('jobs.update', [{ target: { id: 'j1' }, set: {}, extra: 1 }]), null);
	// a child row without the revision it was read at has no operation a form could show
	assert.equal(
		read('jobs.update', [{ target: { id: 'j1' }, set: { lines: { delete: [{ id: 'l1' }] } } }]),
		null
	);
});

it.live('a proposed create opens filled, and answers what the person leaves in it', () =>
	Effect.gen(function* () {
		const { target, form, acts } = yield* show('jobs.create', {
			title: 'Paint',
			crew: 'A',
			priority: 'high'
		});
		assert.equal(element<HTMLInputElement>(target, '[data-field=title] input').value, 'Paint');
		assert.equal(form.edited, false);
		// `priority` has no field here: it is shown beside the form, and written
		assert.match(
			required(target.querySelector('[data-proposal-beyond]')).textContent ?? '',
			/high/
		);
		assert.deepEqual(yield* form.propose(), { title: 'Paint', crew: 'A', priority: 'high' });
		type(target, 'title', 'Paint the hall');
		type(target, 'crew', '');
		yield* browser(settle);
		assert.equal(form.edited, true);
		assert.deepEqual(yield* form.propose(), {
			title: 'Paint the hall',
			crew: null,
			priority: 'high'
		});
		form.reset();
		yield* browser(settle);
		assert.equal(form.edited, false);
		assert.equal(element<HTMLInputElement>(target, '[data-field=title] input').value, 'Paint');
		assert.equal(acts.length, 0);
	})
);

it.live('a proposed update stands on the stored record', () =>
	Effect.gen(function* () {
		const { target, form } = yield* show('jobs.update', {
			target: { id: 'j1', revision: 3 },
			set: { title: 'Paint twice' }
		});
		assert.equal(
			element<HTMLInputElement>(target, '[data-field=title] input').value,
			'Paint twice'
		);
		assert.equal(element<HTMLInputElement>(target, '[data-field=crew] input').value, 'B');
		// the field says what it would replace; one the proposal leaves alone says nothing
		assert.equal(textOf(element<HTMLElement>(target, '[data-field=title] del')).trim(), 'Paint');
		assert.equal(target.querySelector('[data-field=crew] del'), null);
		assert.equal(form.edited, false);
		assert.deepEqual(yield* form.propose(), {
			target: { id: 'j1', revision: 3 },
			set: { title: 'Paint twice' }
		});
		type(target, 'crew', 'C');
		yield* browser(settle);
		assert.equal(form.edited, true);
		assert.deepEqual(yield* form.propose(), {
			target: { id: 'j1', revision: 3 },
			set: { title: 'Paint twice', crew: 'C' }
		});
	})
);

it.live('a problem in the form answers no row and is said on its field', () =>
	Effect.gen(function* () {
		const { target, form } = yield* show('jobs.create', { title: 'Paint' });
		type(target, 'title', '');
		yield* browser(settle);
		assert.equal(yield* form.propose(), null);
		yield* browser(settle);
		assert.equal(form.field_errors.has('title'), true);
		type(target, 'title', 'Paint');
		yield* browser(settle);
		assert.deepEqual(yield* form.propose(), { title: 'Paint' });
	})
);

it.live('a proposal has no footer and neither reads nor writes a saved draft', () =>
	Effect.gen(function* () {
		localStorage.clear();
		const { target, form } = yield* show('jobs.create', { title: 'Paint' });
		type(target, 'title', 'Paint the hall');
		yield* browser(settle);
		assert.equal(localStorage.length, 0);
		assert.equal(target.querySelector('[data-record-foot]'), null);
		assert.equal(target.querySelector('[data-form-footer]'), null);
		assert.equal(yield* form.submit(), null);
	}).pipe(Effect.ensuring(Effect.sync(() => localStorage.clear())))
);

it.live('a representation shows the proposal without a word of it', () =>
	Effect.gen(function* () {
		const { target, form } = yield* show(
			'jobs.update',
			{ target: { id: 'j1', revision: 3 }, set: { title: 'Paint twice', crew: 'C' } },
			'representation'
		);
		const title = element<HTMLInputElement>(target, '[data-authored] [data-field=title] input');
		assert.equal(title.value, 'Paint twice');
		assert.equal(target.querySelector('[data-record-foot]'), null);
		type(target, 'title', 'Paint once');
		yield* browser(settle);
		// `crew` is no field of this representation: what was proposed for it still stands
		assert.deepEqual(yield* form.propose(), {
			target: { id: 'j1', revision: 3 },
			set: { title: 'Paint once', crew: 'C' }
		});
	})
);

it.live('proposed child rows stand in their grid, and only a change of theirs is an edit', () =>
	Effect.gen(function* () {
		const set = {
			lines: {
				create: [{ amount: 30 }],
				update: [{ target: { id: 'l1', revision: 7 }, set: { amount: 10 } }],
				delete: [{ id: 'l2', revision: 8 }]
			}
		};
		const { target, form } = yield* show('jobs.update', { target: { id: 'j1', revision: 3 }, set });
		const amounts = () => [
			...target.querySelectorAll<HTMLInputElement>('[data-child-grid] [data-field=amount] input')
		];
		// the deleted row stands struck out, without an input
		assert.deepEqual(
			amounts()
				.map((input) => input.value)
				.toSorted(),
			['10', '30']
		);
		const change = (kind: 'added' | 'removed') => [
			...target.querySelectorAll<HTMLElement>(`[data-child-grid] tbody tr[data-row-change=${kind}]`)
		];
		assert.equal(change('added').length, 1);
		assert.deepEqual(
			change('removed').map((row) =>
				textOf(element<HTMLElement>(row, '[data-field=amount] [data-readonly]')).trim()
			),
			['2']
		);
		assert.deepEqual(
			[...target.querySelectorAll<HTMLElement>('[data-child-grid] [data-field=amount] del')].map(
				(was) => textOf(was).trim()
			),
			['1']
		);
		assert.equal(form.edited, false);
		assert.deepEqual(yield* form.propose(), { target: { id: 'j1', revision: 3 }, set });
		const first = required(amounts().find((input) => input.value === '10'));
		first.value = '11';
		first.dispatchEvent(new Event('input', { bubbles: true }));
		first.dispatchEvent(new Event('change', { bubbles: true }));
		yield* browser(settle);
		assert.equal(form.edited, true);
		assert.deepEqual(yield* form.propose(), {
			target: { id: 'j1', revision: 3 },
			set: {
				lines: {
					...set.lines,
					update: [{ target: { id: 'l1', revision: 7 }, set: { amount: 11 } }]
				}
			}
		});
		form.reset();
		yield* browser(settle);
		assert.equal(form.edited, false);
		assert.deepEqual(yield* form.propose(), { target: { id: 'j1', revision: 3 }, set });
	})
);
