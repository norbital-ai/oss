// The required marker is derived, never authored: a field's label shows `*` and its control `aria-required` when its
// exposed kind (or relation) must be given, whether the kind's editor or an `editor` snippet renders the control.
import './dom.ts';
import assert from 'node:assert/strict';
import { it, afterEach } from '@effect/vitest';
import { Effect } from 'effect';
import { viewFixture, browser } from './view-fixture.ts';
import { element } from './elements.ts';
import type { KindsHost } from '../src/kinds/context.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./required-harness.svelte');

const catalog = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text' },
			notes: { kind: 'text', optional: true },
			status: { kind: 'enum', values: ['open', 'done'], default: 'open' },
			urgent: { kind: 'bool' },
			consent: {
				kind: 'json',
				optional: true,
				shape: {
					kind: 'object',
					fields: {
						night_work: { kind: 'bool' },
						overtime: { kind: 'bool' },
						reference: { kind: 'text' }
					}
				}
			},
			code: { kind: 'text' }
		},
		relations: {
			customer_id: { targets: ['customers'] },
			owner_id: { targets: ['owners'], optional: true }
		},
		create: {
			columns: ['title', 'notes', 'status', 'urgent', 'consent', 'customer_id', 'owner_id', 'code']
		},
		update: {
			columns: ['title', 'notes', 'status', 'urgent', 'consent', 'customer_id', 'owner_id', 'code']
		}
	},
	customers: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } },
	owners: { record_label: 'record.name', label: ['name'], fields: { name: { kind: 'text' } } }
} satisfies NonNullable<KindsHost['catalog']>;
const settle = async () => {
	for (let i = 0; i < 5; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
	flushSync();
};
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of mounted.splice(0).reverse()) await close();
});
async function show(record?: Record<string, string | boolean> & { id: string }) {
	const { fuselage } = await viewFixture({});
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, {
		target,
		props: { fuselage, catalog, ...(record === undefined ? {} : { record }) }
	});
	await settle();
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	return target;
}
const marked = (t: ParentNode, field: string) =>
	element(t, `[data-field=${field}] label`).querySelector('span[aria-label]')?.textContent === '*';
const control = (t: ParentNode, field: string) =>
	element(
		t,
		`#${CSS.escape(element(t, `[data-field=${field}] label`).getAttribute('for') ?? '')}`
	).getAttribute('aria-required');

it.live('a required scalar, relation and snippet-rendered field are marked; others are not', () =>
	Effect.gen(function* () {
		const target = yield* browser(() => show());
		for (const field of ['title', 'customer_id', 'code']) {
			assert.ok(marked(target, field), `${field} shows *`);
			assert.equal(control(target, field), 'true', `${field}'s control is aria-required`);
		}
		for (const field of ['notes', 'status', 'urgent', 'consent', 'owner_id'])
			assert.ok(!marked(target, field), `${field} shows no *`);
		for (const field of ['notes', 'owner_id'])
			assert.equal(control(target, field), null, `${field}'s control is not aria-required`);
	})
);

it.live(
	"a viewed record's fields are readonly, an `editor` snippet included: nothing is editable before Edit",
	() =>
		Effect.gen(function* () {
			const target = yield* browser(() =>
				show({
					id: 'j1',
					title: 'Pipe',
					code: 'X1',
					status: 'open',
					urgent: false,
					customer_id: 'c1'
				})
			);
			for (const field of ['title', 'code', 'customer_id'])
				assert.ok(element(target, `[data-field=${field}]`).hasAttribute('data-readonly'), field);
			assert.equal(
				target.querySelector('input, select, textarea, [role=combobox]'),
				null,
				'no editor'
			);
		})
);

it.live(
	'boolean checkboxes stay non-stretching and optional shaped JSON fields round-trip dirty state through Add and Clear',
	() =>
		Effect.gen(function* () {
			const target = yield* browser(() => show());
			const boolField = element(target, '[data-field=urgent]');
			const checkbox = element<HTMLButtonElement>(boolField, '[role=checkbox]');
			assert.ok(checkbox.className.includes('size-4'), 'checkbox keeps square size');
			assert.ok(checkbox.className.includes('flex-none'), 'checkbox never grows in flex parents');
			assert.ok(
				checkbox.parentElement?.className.includes('[&>*:not([role=checkbox]):not([role=switch])]:flex-1'),
				'FieldControl excludes checkbox from flex-1 stretching'
			);
			assert.equal(boolField.querySelector('[data-field-dirty-mark]'), null);
			yield* browser(async () => {
				checkbox.click();
				await settle();
			});
			assert.ok(boolField.querySelector('[data-field-dirty-mark]'), 'checking marks dirty');
			yield* browser(async () => {
				checkbox.click();
				await settle();
			});
			assert.equal(
				boolField.querySelector('[data-field-dirty-mark]'),
				null,
				'unchecking restores clean state'
			);

			const consentField = element(target, '[data-field=consent]');
			assert.equal(consentField.querySelector('[data-field-dirty-mark]'), null);
			assert.equal(
				consentField.querySelectorAll('[role=checkbox]').length,
				0,
				'absent optional shaped JSON shows Add instead of indeterminate checkboxes'
			);
			const addBtn = [...consentField.querySelectorAll<HTMLButtonElement>('button')].find(
				(button) => button.textContent?.trim() === 'Add'
			);
			assert.ok(addBtn, 'optional shaped JSON exposes Add through Form -> Field -> Editor');
			yield* browser(async () => {
				addBtn.click();
				await settle();
			});
			assert.ok(consentField.querySelector('[data-field-dirty-mark]'), 'adding marks dirty');
			const clearBtn = [...consentField.querySelectorAll<HTMLButtonElement>('button')].find(
				(button) => button.textContent?.trim() === 'Clear'
			);
			assert.ok(clearBtn, 'populated optional shaped JSON exposes Clear');
			yield* browser(async () => {
				clearBtn.click();
				await settle();
			});
			assert.equal(
				consentField.querySelector('[data-field-dirty-mark]'),
				null,
				'clearing optional shaped JSON restores clean state'
			);
		})
);
