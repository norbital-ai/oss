import './dom.ts';
import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, expect, it, vi } from 'vitest';
import { narrowViewport } from '../src/primitives/utils.ts';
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

it('folds a long phone filter into one picker and keeps counts and the selection', async () => {
	vi.spyOn(narrowViewport, 'current', 'get').mockReturnValue(true);
	const target = document.body.appendChild(document.createElement('div'));
	const picked: string[] = [];
	const app = mount(SegmentedControl, {
		target,
		props: {
			label: 'Show jobs',
			options: [
				{ value: 'all', label: 'All' },
				{ value: 'late', label: 'Needs attention', count: 0 },
				{ value: 'waiting', label: 'Waiting for review', count: 12 }
			],
			value: 'waiting',
			on_change: (next) => picked.push(next)
		}
	});
	close = () => unmount(app);
	flushSync();
	const trigger = target.querySelector<HTMLButtonElement>('[role=combobox]');
	expect(trigger?.textContent).toContain('Waiting for review');
	expect(trigger?.textContent).toContain('12');
	expect(target.querySelector('[role=radio]')).toBeNull();
	trigger?.click();
	await vi.waitFor(() =>
		expect(document.querySelector('[data-value=late]')?.textContent).toContain('0')
	);
	document.querySelector<HTMLButtonElement>('[data-value=late] button')?.click();
	expect(picked).toEqual(['late']);
});
