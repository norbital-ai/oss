// A `FieldControl` given no `id` makes one, and the first kit input inside takes it: the label names the control with
// no id written on either. An input that brings its own keeps it, and an id the page gives stays the page's to wire.
import './dom.ts';
import { expect, it } from '@effect/vitest';
import { element } from './elements.ts';

const { flushSync, mount, unmount } = await import('svelte');
const { default: Harness } = await import('./field-control-harness.svelte');

it('the label names the first kit input beneath, whichever kind it is, and no other; an unsaved mark takes no row', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, { target });
	flushSync();
	const named = (field: HTMLElement) => [
		...field.querySelectorAll(`#${CSS.escape(element<HTMLLabelElement>(field, 'label').htmlFor)}`)
	];
	const made = [...target.querySelectorAll<HTMLElement>('[data-made]')];
	expect(made).toHaveLength(6);
	for (const field of made)
		expect(named(field), field.dataset['made']).toEqual([
			element(field, field.dataset['made'] ?? '')
		]);
	expect(element(target, '[data-made=input] input').getAttribute('aria-required')).toBe('true');

	const own = element(target, '[data-own]');
	expect([...own.querySelectorAll('input')].map((input) => input.id)).toEqual([
		'own',
		named(own)[0]?.id
	]);
	const given = element(target, '[data-given]');
	expect(named(given)).toEqual([element(given, 'textarea')]);
	expect(element(given, 'input').id).toBe('');

	// the unsaved mark stands in the label's line, or over an editor that labels itself: it never pushes one down
	const line = (field: string) =>
		element(target, `${field} [data-field-dirty-mark]`).parentElement?.classList;
	expect(line('[data-labelled]')?.contains('absolute')).toBe(false);
	expect(line('[data-unlabelled]')?.contains('absolute')).toBe(true);
	await unmount(app);
	target.remove();
});
