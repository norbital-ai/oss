import './dom.ts';
import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, expect, it } from 'vitest';
import SegmentedControl from '../src/primitives/segmented-control/segmented-control.svelte';

type View = 'list' | 'board';
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});
function show({ value, ...props }: { value?: View; icon_only?: boolean; disabled?: boolean }) {
	const picked: string[] = [];
	const chosen = new SvelteMap<'value', View | undefined>([['value', value]]);
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(SegmentedControl<View>, {
		target,
		props: {
			label: 'View',
			options: [
				{ value: 'list', label: 'List', icon: 'lucide:list', count: 3 },
				{ value: 'board', label: 'Board', icon: 'lucide:columns-3' }
			],
			get value() {
				return chosen.get('value');
			},
			on_change: (next) => {
				picked.push(next);
				chosen.set('value', next);
			},
			...props
		}
	});
	close = () => unmount(app);
	flushSync();
	const choices = [
		...target.querySelectorAll<HTMLButtonElement>('[role=radiogroup] > [role=radio]')
	];
	return { target, picked, choices };
}

it('one choice is checked; picking another says so, picking it again does not', () => {
	const { target, picked, choices } = show({ value: 'list' });
	expect(target.querySelector('[role=radiogroup]')?.getAttribute('aria-label')).toBe('View');
	expect(choices.map((choice) => choice.getAttribute('aria-checked'))).toEqual(['true', 'false']);
	expect(choices.map((choice) => choice.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
		'List 3',
		'Board'
	]);
	choices[0]?.click();
	expect(picked).toEqual([]);
	choices[1]?.click();
	expect(picked).toEqual(['board']);
});

it('is one tab stop whose arrows pick', () => {
	const { picked, choices } = show({ value: 'list' });
	expect(choices.map((choice) => choice.tabIndex)).toEqual([0, -1]);
	choices[0]?.focus();
	choices[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
	expect(picked).toEqual(['board']);
});

it('icons alone keep their labels; nothing chosen checks none; disabled picks nothing', () => {
	const icons = show({ icon_only: true });
	expect(icons.choices.map((choice) => choice.getAttribute('aria-label'))).toEqual([
		'List',
		'Board'
	]);
	expect(icons.choices.map((choice) => choice.textContent?.trim())).toEqual(['3', '']);
	expect(icons.choices.map((choice) => choice.getAttribute('aria-checked'))).toEqual([
		'false',
		'false'
	]);

	const off = show({ value: 'list', disabled: true });
	expect(off.choices.every((choice) => choice.disabled)).toBe(true);
	off.choices[1]?.click();
	expect(off.picked).toEqual([]);
});
