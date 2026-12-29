import './dom.ts';
import { flushSync, mount, tick, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import Combobox from '../src/primitives/combobox/combobox.svelte';
import { coarsePointer } from '../src/primitives/utils.ts';
import Chrome from './combobox-chrome.svelte';
import Grouped from './combobox-group-harness.svelte';
import Multiple from './combobox-harness.svelte';
import Search from './combobox-search-harness.svelte';
import Single from './combobox-single-harness.svelte';

const options = [
	{ value: 'a', label: 'Alice' },
	{ value: 'b', label: 'Bob' },
	{ value: 'c', label: 'Carol' }
];
const settle = async () => {
	await tick();
	flushSync();
};
const option = (value: string) => {
	const button = document.querySelector<HTMLButtonElement>(`[data-value="${value}"] button`);
	if (button === null) throw new Error(`no option ${value}`);
	return button;
};

it('multiple selection toggles by keyboard and pointer, stays open, filters and clears', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (readonly string[])[] = [];
	const view = mount(Multiple, {
		target,
		props: { onChange: (v: readonly string[]) => changes.push(v) }
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	const list = () => document.querySelector<HTMLElement>('[role=listbox]');
	expect(list()?.getAttribute('aria-multiselectable')).toBe('true');
	const input = document.querySelector<HTMLInputElement>('input');
	if (input === null) throw new Error('no search input');
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	await settle();
	expect(changes).toEqual([['a']]);
	option('b').click();
	await settle();
	expect(changes.at(-1)).toEqual(['a', 'b']);
	input.value = 'car';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(document.querySelector('[data-value=b]')).toBeNull();
	option('c').click();
	await settle();
	expect(changes.at(-1)).toEqual(['a', 'b', 'c']);
	input.value = '';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	option('a').click();
	await settle();
	expect(changes.at(-1)).toEqual(['b', 'c']);
	option('').click();
	await settle();
	expect(changes.at(-1)).toEqual([]);
	expect(list()).not.toBeNull();
	await unmount(view);
});

it('arrow keys move the active option and Enter chooses it', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (string | null)[] = [];
	const view = mount(Combobox, {
		target,
		props: {
			options,
			searchable: true,
			value: null,
			on_change: (v: string | null) => changes.push(v)
		}
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	const search = document.querySelector<HTMLInputElement>('input');
	if (search === null) throw new Error('no search input');
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
	await settle();
	expect(document.querySelector('[data-value="b"]')?.className).toContain('bg-accent');
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	await settle();
	expect(changes).toEqual(['b']);
	await unmount(view);
});

it('group headings keep filtered keyboard rows and the clear choice aligned', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (string | null)[] = [];
	const view = mount(Combobox, {
		target,
		props: {
			options: options.map((option) => ({
				...option,
				group: option.value === 'b' ? 'Support' : 'Sales'
			})),
			value: 'a',
			clearable: true,
			searchable: true,
			on_change: (value: string | null) => changes.push(value)
		}
	});
	flushSync();
	const trigger = target.querySelector<HTMLButtonElement>('[role=combobox]');
	if (trigger === null) throw new Error('Missing combobox trigger');
	trigger.click();
	await settle();
	const search = document.querySelector<HTMLInputElement>('input');
	if (search === null) throw new Error('Missing combobox search');
	search.value = 'bob';
	search.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(
		[...document.querySelectorAll('[role=listbox] [role=presentation]')].map((row) =>
			row.textContent?.trim()
		)
	).toEqual(['Support']);
	expect(
		[...document.querySelectorAll('[role=option]')].map((row) => row.getAttribute('data-value'))
	).toEqual(['', 'b']);
	const marked = () =>
		document.querySelector('[data-highlighted]')?.getAttribute('data-value') ?? null;
	expect(marked()).toBe('b');
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
	await settle();
	expect(marked()).toBe('');
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
	await settle();
	search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	await settle();
	expect(changes).toEqual(['b']);
	trigger.click();
	await settle();
	const reopened = document.querySelector<HTMLInputElement>('input');
	if (reopened === null) throw new Error('Missing reopened combobox search');
	reopened.value = 'missing';
	reopened.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	reopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	await settle();
	expect(changes).toEqual(['b', null]);
	await unmount(view);
});

it('a trigger snippet replaces the trigger content, lead prefixes each row, and actions sit at the start inside the full-row highlight without a check', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Chrome, { target, props: { onChange: () => {} } });
	flushSync();
	expect(target.querySelector('[role=combobox] [data-trigger]')?.textContent).toBe('Acme');
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	expect([...document.querySelectorAll('[data-lead]')].map((node) => node.textContent)).toEqual([
		'Acme',
		'Beta'
	]);
	const activeRow = document.querySelector<HTMLLIElement>('[data-value="a"]');
	expect(activeRow?.className).toContain('bg-accent');
	expect(activeRow?.getAttribute('data-selected')).toBe('true');
	expect(activeRow?.querySelector('.text-brand-text')?.textContent).toBe('Acme');
	expect(activeRow?.firstElementChild?.hasAttribute('data-combobox-actions')).toBe(true);
	expect(activeRow?.querySelector('[data-action="a"]')?.textContent).toBe('...');
	expect(activeRow?.querySelector('[data-icon="lucide:check"]')).toBeNull();
	await unmount(view);
});

it('single selection answers a scalar and closes', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const changes: (string | null)[] = [];
	const view = mount(Combobox, {
		target,
		props: { options, value: null, on_change: (v: string | null) => changes.push(v) }
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	option('a').click();
	await settle();
	expect(changes).toEqual(['a']);
	expect(target.querySelector('[role=combobox]')?.getAttribute('aria-expanded')).toBe('false');
	await unmount(view);
});

it('truncates long option labels to uniform single-line height with full text on hover', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Combobox, {
		target,
		props: {
			options: [
				{
					value: 'annual',
					label: 'Annual leave with a long descriptive name',
					suffix: '14 days available'
				},
				{
					value: 'coded',
					label: 'M17 resin pellets',
					title: '01.513 | M17 resin pellets'
				}
			],
			value: 'annual',
			on_change: () => {}
		}
	});
	flushSync();
	const trigger = target.querySelector<HTMLButtonElement>('[role=combobox]');
	if (trigger === null) throw new Error('Missing combobox trigger');
	expect(trigger.textContent).toContain('14 days available');
	expect(trigger.querySelector('.truncate')?.textContent).not.toContain('available');
	trigger.click();
	await settle();
	const listbox = document.querySelector('[role=listbox]');
	expect(listbox?.classList.contains('overflow-x-hidden')).toBe(true);
	const row = option('annual');
	expect(row.classList.contains('h-8')).toBe(true);
	expect(row.getAttribute('title')).toBe(
		'Annual leave with a long descriptive name · 14 days available'
	);
	expect(row.querySelector('.truncate')?.textContent).toBe(
		'Annual leave with a long descriptive name'
	);
	expect(
		[...row.querySelectorAll('.shrink-0')].some((node) => node.textContent === '14 days available')
	).toBe(true);
	const coded = option('coded');
	expect(coded.classList.contains('h-8')).toBe(true);
	expect(coded.getAttribute('title')).toBe('01.513 | M17 resin pellets');
	await unmount(view);
});

it('readonly has no trigger and disabled cannot open, single or multiple', async () => {
	for (const multiple of [false, true])
		for (const restriction of [{ readonly: true }, { disabled: true }]) {
			const target = document.body.appendChild(document.createElement('div'));
			let changed = 0;
			const view = multiple
				? mount(Combobox, {
						target,
						props: {
							...restriction,
							multiple: true,
							options,
							value: ['a', 'b'],
							on_change: () => changed++
						}
					})
				: mount(Combobox, {
						target,
						props: { ...restriction, options, value: 'a', on_change: () => changed++ }
					});
			flushSync();
			const trigger = target.querySelector<HTMLButtonElement>('[role=combobox]');
			if (restriction.readonly) {
				expect(trigger).toBeNull();
				const label = target.querySelector('[data-selector-value]');
				expect(label?.textContent?.trim()).toBe(multiple ? 'Alice, Bob' : 'Alice');
				expect(label?.classList.contains('field-frame')).toBe(false);
				expect(target.querySelector('button')).toBeNull();
			} else {
				expect(trigger?.hasAttribute('data-selector-trigger')).toBe(true);
				expect(trigger?.disabled).toBe(true);
				trigger?.click();
				await tick();
				expect(trigger?.getAttribute('aria-expanded')).toBe('false');
			}
			expect(changed).toBe(0);
			await unmount(view);
		}
});

it('a coarse pointer opens the list without focusing search, and a tap still can', async () => {
	vi.spyOn(coarsePointer, 'current', 'get').mockReturnValue(true);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Multiple, { target, props: { onChange: () => {} } });
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	await new Promise(requestAnimationFrame);
	const input = document.querySelector<HTMLInputElement>('input');
	if (input === null) throw new Error('no search input');
	expect(document.activeElement).toBe(document.querySelector('[role=listbox]'));
	input.focus();
	await settle();
	expect(document.activeElement).toBe(input);
	await unmount(view);
});

it('shows the search box by default even on short option lists', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Combobox, {
		target,
		props: { options, value: null, on_change: () => {} }
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	const search = document.querySelector<HTMLInputElement>('input');
	expect(search).not.toBeNull();
	if (search !== null) {
		search.value = 'car';
		search.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		expect(document.querySelector('[data-value=a]')).toBeNull();
		expect(document.querySelector('[data-value=c]')).not.toBeNull();
	}
	await unmount(view);
	target.remove();
});

it('allows opting out of the search box with searchable=false', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Combobox, {
		target,
		props: { options, searchable: false, value: null, on_change: () => {} }
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	expect(document.querySelector('input')).toBeNull();
	await unmount(view);
	target.remove();
});

it('a pick adds no clearing row to the list it closes; the row is there when the list opens again', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Single, { target });
	flushSync();
	const rows = () =>
		[...document.querySelectorAll('[role=option]')].map((row) => row.textContent?.trim());
	const trigger = () => target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	trigger();
	await settle();
	expect(rows()).toEqual(['Alice', 'Bob']);
	// the list is still on screen while it closes
	const list = document.querySelector('[role=listbox]');
	option('b').click();
	flushSync();
	expect(list?.querySelectorAll('[role=option]')).toHaveLength(2);
	await settle();
	trigger();
	await settle();
	expect(rows()).toHaveLength(3);
	await unmount(view);
});

it('inside an input group the list hangs from the group, as wide as it', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Grouped, { target });
	flushSync();
	const group = target.querySelector<HTMLElement>('[data-slot="input-group"]');
	const trigger = target.querySelector<HTMLButtonElement>('[role=combobox]');
	if (group === null || trigger === null) throw new Error('no grouped combobox');
	group.getBoundingClientRect = () => new DOMRect(40, 100, 600, 32);
	trigger.getBoundingClientRect = () => new DOMRect(480, 100, 160, 32);
	trigger.click();
	await settle();
	const panel = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
	expect(panel?.style.left).toBe('40px');
	expect(panel?.style.getPropertyValue('--anchor-width')).toBe('600px');
	await unmount(view);
});

it('a multiple pick never slides the rows: the clear row is there from the start', async () => {
	const rowsOf = () =>
		[...document.querySelectorAll('[role=option]')].map((row) => row.getAttribute('data-value'));
	const open = async (value: readonly string[]) => {
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Combobox, {
			target,
			props: { options, multiple: true, clearable: true, value, on_change: () => {} }
		});
		flushSync();
		target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
		await settle();
		return { target, view };
	};
	const none = await open([]);
	const before = rowsOf();
	expect(before[0]).toBe('');
	document.querySelector<HTMLButtonElement>('[role=option] button')?.click();
	await settle();
	expect(rowsOf()).toEqual(before);
	unmount(none.view);
	none.target.remove();
});

it('a searched list marks its first answer, so Enter never picks one the search left behind', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const picked: (string | null)[] = [];
	const view = mount(Search, {
		target,
		props: { value: 'b', on_change: (next: string | null) => picked.push(next) }
	});
	flushSync();
	target.querySelector<HTMLButtonElement>('[role=combobox]')?.click();
	await settle();
	const input = document.querySelector<HTMLInputElement>('input');
	if (input === null) throw new Error('no search input');
	const press = async (key: string) => {
		input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
		await settle();
	};
	const marked = () =>
		document.querySelector('[data-highlighted]')?.getAttribute('data-value') ?? null;
	input.value = 'al';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	await press('Enter');
	expect(picked).toEqual([]);
	view.answer([
		{ value: 'c', label: 'Alan' },
		{ value: 'd', label: 'Alma' },
		{ value: 'a', label: 'Alice' }
	]);
	await settle();
	expect(marked()).toBe('c');
	await press('ArrowDown');
	view.answer([
		{ value: 'c', label: 'Alan' },
		{ value: 'e', label: 'Alba' },
		{ value: 'd', label: 'Alma' }
	]);
	await settle();
	expect(marked()).toBe('d');
	await press('Enter');
	expect(picked).toEqual(['d']);
	await unmount(view);
	target.remove();
});
