// `RecordForm` is a record's frame and its form in one tag: `view` gives the form its model, mode, row and values, and
// every other `Form` prop passes through, so a record that only names its fields needs no body of its own.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import type { ComponentProps } from 'svelte';
import type { KindsHost } from '../src/kinds/context.ts';
import { mount_edge } from '../src/effect/index.ts';
import { committed, single_act } from './act-envelope.ts';
import { confirmDialog, element } from './elements.ts';
import { browser, textOf, viewFixture } from './view-fixture.ts';

const { createRawSnippet, flushSync, mount, tick, unmount } = await import('svelte');
const { default: RecordForm } = await import('../src/record/RecordForm.svelte');

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: { title: { kind: 'text' }, crew: { kind: 'text', optional: true } },
		create: { columns: ['title', 'crew'] },
		update: { columns: ['title', 'crew'] }
	}
} satisfies NonNullable<KindsHost['catalog']>;
const STORED = { id: 'j1', revision: 3, title: 'Paint', crew: 'B' };
const settle = async () => {
	for (let i = 0; i < 5; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
};
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
});
async function show(props: Omit<ComponentProps<typeof RecordForm>, 'ctx'>) {
	const acts: ReturnType<typeof single_act>[] = [];
	const { fuselage } = await viewFixture({
		catalog,
		get: () => STORED,
		act: (body) => {
			acts.push(single_act(body));
			return committed(body);
		}
	});
	const target = document.body.appendChild(document.createElement('div'));
	mounted.push(mount_edge(ManagedRuntime.make(Layer.empty)));
	const app = mount(RecordForm, {
		target,
		props: {
			ctx: { ui: { fuselage, kinds: { catalog, query: (request) => fuselage.query(request) } } },
			...props
		}
	});
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	await settle();
	return { target, acts };
}
const fields = (target: ParentNode) =>
	[...target.querySelectorAll<HTMLElement>('[data-field]')].map((field) => field.dataset['field']);

it.live(
	'with no body the form is generated, and the form’s own props reach it: fields, submit, confirm',
	() =>
		browser(async () => {
			const { target, acts } = await show({
				view: { model: 'jobs', mode: 'create', values: { crew: 'B' } },
				fields: ['crew', 'title'],
				submit: 'Book the job',
				confirm: ({ values }) => ({
					title: `Book ${String(values['title'])}?`,
					confirm_label: 'Book'
				}),
				on_done: () => {}
			});
			assert.deepEqual(fields(target), ['crew', 'title']);
			const title = element<HTMLInputElement>(target, '[data-field=title] input');
			title.value = 'Paint';
			title.dispatchEvent(new Event('input', { bubbles: true }));
			await settle();
			const save = element<HTMLButtonElement>(target, '[data-record-save]');
			assert.match(textOf(save), /Book the job/);
			save.click();
			await settle();
			assert.deepEqual(acts, []);
			assert.equal(confirmDialog()?.title, 'Book Paint?');
			confirmDialog()?.answer(true);
			await settle();
			assert.deepEqual(acts, [{ callable: 'jobs.create', input: [{ title: 'Paint', crew: 'B' }] }]);
		})
);

it.live('a body lays the stored record’s form out itself, in place of the generated fields', () =>
	browser(async () => {
		const { target } = await show({
			view: { model: 'jobs', mode: 'edit', record: STORED },
			children: createRawSnippet(() => ({ render: () => '<p data-body>Laid out by hand</p>' }))
		});
		assert.equal(textOf(element(target, '[data-body]')), 'Laid out by hand');
		assert.deepEqual(fields(target), []);
	})
);
