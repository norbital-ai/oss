import { committed, single_act } from './act-envelope.ts';
// Semantic (invariant) validation: a registered rule's issues disable Save and block submit without locking the
// field, and fixing the value clears them reactively.
import './dom.ts';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { it, afterEach, vi } from '@effect/vitest';
import type { Json } from '@norbital-ai/store';
import type { KindsHost } from '../src/kinds/context.ts';
import type { FormSpec } from '../src/form/draft.ts';
import type { FormState as Form, SemanticIssue } from '../src/form/form-state.svelte.ts';
import { browser, required, textOf, viewFixture } from './view-fixture.ts';
import { confirmDialog, element } from './elements.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const d = await import('../src/form/draft.ts');
const { FormState } = await import('../src/form/form-state.svelte.ts');
const { default: Harness } = await import('./semantic-harness.svelte');

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: { title: { kind: 'text' } },
		create: { columns: ['title'] },
		update: { columns: ['title'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;
const text = {
	pending_approval: 'held',
	conflict: 'conflict',
	unknown: 'unknown',
	running: 'running'
};
const notBad = (form: Form) => (): readonly SemanticIssue[] =>
	form.get('title') === 'bad' ? [{ field: 'title', message: 'Title cannot be bad' }] : [];
const specOf = (...args: Parameters<typeof d.formSpec>): FormSpec => required(d.formSpec(...args));

const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
	localStorage.clear();
});
const settle = async () => {
	flushSync();
	for (let i = 0; i < 5; i++) {
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
};
async function show(part: 'record' | 'create' | 'sheet') {
	const acts: Json[] = [];
	const { fuselage } = await viewFixture({
		catalog,
		get: (c, id) =>
			c === 'jobs' && id === 'j1' ? { id: 'j1', revision: 1, title: 'Paint' } : null,
		act: (body) => {
			const { input } = single_act(body);
			acts.push(input);
			return committed(body);
		}
	});
	const target = document.body.appendChild(document.createElement('div'));
	let form: Form | undefined;
	const app = mount(Harness, {
		target,
		props: { fuselage, catalog, part, onForm: (f: Form) => (form = f) }
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return { target, acts, form: () => required(form) };
}
const button = (root: ParentNode, label: string) =>
	required(
		[...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => textOf(b).trim() === label)
	);
const type = async (root: ParentNode, value: string) => {
	const input = element<HTMLInputElement>(root, '[data-field=title] input');
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
};

it.live('closing a sheet never asks: the create draft stays, and reopening resumes it', () =>
	Effect.gen(function* () {
		const v = yield* browser(() => show('sheet'));
		yield* browser(() => type(v.target, 'Paint'));
		const stored = localStorage.length;
		assert.ok(stored > 0);
		element<HTMLButtonElement>(v.target, '[data-sheet-close]').click();
		yield* browser(async () => {
			await settle();
			await Promise.allSettled(
				Array.from(v.target.querySelectorAll('*'), (node) => node.getAnimations())
					.flat()
					.map((animation) => animation.finished)
			);
			await settle();
		});
		assert.equal(confirmDialog(), undefined);
		assert.equal(v.target.querySelector('[role=dialog]'), null);
		button(v.target, 'Reopen').click();
		yield* browser(() => settle());
		assert.equal(v.form().get('title'), 'Paint');
		assert.equal(v.form().restored, true);
		assert.equal(localStorage.length, stored);
		assert.deepEqual(v.acts, []);
	})
);

it.live('Clear resets a create form and its saved draft without submitting or closing', () =>
	Effect.gen(function* () {
		const v = yield* browser(() => show('sheet'));
		yield* browser(() => type(v.target, 'bad'));
		assert.equal(button(v.target, 'Create').disabled, true);
		const clear = button(v.target, 'Clear');
		assert.equal(clear.type, 'button');
		assert.equal(clear.disabled, false, 'invalid drafts can still be cleared');
		v.form().pending = true;
		yield* browser(() => settle());
		assert.equal(clear.disabled, true);
		v.form().pending = false;
		yield* browser(() => settle());
		clear.click();
		yield* browser(() => settle());
		assert.ok(v.target.querySelector('[role=dialog]'));
		assert.equal(v.form().get('title'), null);
		assert.equal(v.form().dirty, false);
		assert.equal(v.form().field_errors.size, 0);
		assert.equal(localStorage.length, 0);
		assert.deepEqual(v.acts, []);
	})
);

it.live('a broken invariant disables the create footer Save until the value is fixed', () =>
	Effect.gen(function* () {
		const v = yield* browser(() => show('create'));
		yield* browser(() => type(v.target, 'bad'));
		assert.equal(button(v.target, 'Create').disabled, true);
		const input = element<HTMLInputElement>(v.target, '[data-field=title] input');
		assert.equal(input.getAttribute('aria-invalid'), 'true');
		const issue = element<HTMLButtonElement>(
			v.target,
			'[data-field=title] [data-field-description]'
		);
		assert.equal(issue.getAttribute('title'), 'Title cannot be bad');
		assert.equal(issue.getAttribute('aria-label'), 'Title cannot be bad');
		assert.ok(input.getAttribute('aria-errormessage'));
		assert.match(
			textOf(element(v.target, '[data-field=title] [role=alert]')),
			/Title cannot be bad/
		);
		assert.equal(input.disabled || input.readOnly, false, 'the field stays editable');
		yield* browser(() => type(v.target, 'good'));
		assert.equal(button(v.target, 'Create').disabled, false);
		assert.equal(v.target.querySelector('[data-field=title] [role=alert]'), null);
		assert.equal(v.target.querySelector('[data-field=title] [data-field-description]'), null);
	})
);

it.live('a broken invariant disables the record header Save until the value is fixed', () =>
	Effect.gen(function* () {
		const v = yield* browser(() => show('record'));
		assert.equal(
			[...v.target.querySelectorAll('button')].some((b) => textOf(b).trim() === 'Clear'),
			false
		);
		button(v.target, 'Edit').click();
		yield* browser(() => settle());
		yield* browser(() => type(v.target, 'bad'));
		assert.equal(button(v.target, 'Save').disabled, true);
		yield* browser(() => type(v.target, 'Paint v2'));
		assert.equal(button(v.target, 'Save').disabled, false);
		button(v.target, 'Save').click();
		yield* browser(() => settle());
		assert.equal(v.acts.length, 1);
	})
);

it.live('submit sends nothing while an issue exists; unregister removes the rule', () =>
	Effect.gen(function* () {
		const acts: Json[] = [];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog,
				act: (body) => {
					const { input } = single_act(body);
					acts.push(input);
					return committed(body);
				}
			})
		);
		const form = new FormState(
			specOf('jobs', catalog.jobs, 'create'),
			null,
			{},
			fuselage.act,
			text
		);
		const unregister = form.add_validation(notBad(form));
		form.set('title', 'bad');
		assert.deepEqual(form.semantic_errors, [{ field: 'title', message: 'Title cannot be bad' }]);
		assert.equal(form.field_errors.get('title'), 'Title cannot be bad');
		form.errors = new Map([['title', 'The server refused this title']]);
		assert.equal(form.field_errors.get('title'), 'The server refused this title');
		form.errors = new Map();
		assert.equal(form.semantic_error('title'), 'Title cannot be bad');
		assert.equal(form.semantic_error('other'), undefined);
		assert.equal(form.can_submit, true, 'permission is unaffected');
		assert.equal(form.locked('title'), false);
		assert.equal(form.can_save, false);
		assert.equal(form.validate(), false);
		assert.equal(yield* form.submit(), null);
		assert.equal(yield* form.prepare(), false);
		assert.deepEqual(acts, []);
		unregister();
		assert.deepEqual(form.semantic_errors, []);
		assert.equal(form.can_save, true);
		assert.equal((yield* form.submit())?.kind, 'committed');
		assert.deepEqual(acts, [[{ title: 'bad' }]]);
	})
);

it.live('untouched create fields hide initial semantic lint until touched or submitted', () =>
	Effect.gen(function* () {
		const acts: Json[] = [];
		const { fuselage } = yield* browser(() =>
			viewFixture({
				catalog,
				act: (body) => {
					const { input } = single_act(body);
					acts.push(input);
					return committed(body);
				}
			})
		);
		const form = new FormState(
			specOf('jobs', catalog.jobs, 'create'),
			null,
			{ title: 'draft' },
			fuselage.act,
			text
		);
		form.add_validation(() =>
			form.get('title') === 'draft' ? [{ field: 'title', message: 'Title cannot be draft' }] : []
		);
		// Initial mount: semantic_errors tracks the invariant, but field_errors stays quiet until touched or submitted
		assert.equal(form.semantic_errors.length, 1);
		assert.equal(form.field_errors.size, 0);
		assert.equal(form.can_save, true);
		// Clicking submit marks submitted, surfaces the error, and refuses to send
		assert.equal(yield* form.submit(), null);
		assert.equal(form.submitted, true);
		assert.equal(form.field_errors.get('title'), 'Title cannot be draft');
		assert.equal(form.can_save, false);
		assert.deepEqual(acts, []);
		// Fixing the field clears the error and allows commit
		form.set('title', 'Ready');
		assert.equal(form.field_errors.size, 0);
		assert.equal(form.can_save, true);
		assert.equal((yield* form.submit())?.kind, 'committed');
		assert.deepEqual(acts, [[{ title: 'Ready' }]]);
	})
);

it.live(
	'a refused combination can be corrected through a different field without losing the draft',
	() =>
		Effect.gen(function* () {
			const { fuselage } = yield* browser(() => viewFixture({ catalog, act: committed }));
			const spec = specOf(
				'jobs',
				{
					...catalog.jobs,
					fields: { ...catalog.jobs.fields, unit: { kind: 'text', optional: true } },
					create: { columns: ['title', 'unit'] }
				},
				'create'
			);
			const form = new FormState(spec, null, {}, fuselage.act, text);
			form.set('title', 'Pier');
			form.set('unit', 'A');
			form.accept({ kind: 'refused', code: 'check', message: 'Already used', field: 'title' });
			assert.equal(form.can_save, false);
			form.set('unit', 'A');
			assert.equal(form.field_errors.get('title'), 'Already used');
			form.set('unit', 'B');
			assert.equal(form.field_errors.size, 0);
			assert.equal(form.get('title'), 'Pier');
			assert.equal(form.can_save, true);
			assert.equal(yield* form.prepare(), true);
		})
);

it.live("a form's one Save commits the writes the view's own editors leave with its record", () =>
	Effect.gen(function* () {
		const acts: Json[] = [];
		const { fuselage, client } = yield* browser(() =>
			viewFixture({
				catalog,
				act: (body) => (acts.push('acts' in body ? body.acts : null), committed(body))
			})
		);
		const target = document.body.appendChild(document.createElement('div'));
		let form: Form | undefined;
		const app = mount(Harness, {
			target,
			props: {
				fuselage,
				catalog,
				part: 'create' as const,
				writes: () => [client.update.sys_envoy([]), client.create.sys_envoy([{ name: 'Desk' }])],
				onForm: (f: Form) => (form = f)
			}
		});
		mounted.push(async () => {
			await unmount(app);
			target.remove();
		});
		yield* browser(() => settle());
		assert.equal(required(form).dirty, true, 'a write that holds a row is something to save');
		yield* browser(() => type(target, 'Paint'));
		button(target, 'Create').click();
		yield* browser(() => settle());
		// a write of no rows is left out
		assert.deepEqual(acts, [
			{ 'jobs.create': [{ title: 'Paint' }], 'sys_envoy.create': [{ name: 'Desk' }] }
		]);
	})
);
