import './dom.ts';
import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { expect, it } from 'vitest';
import InputGroup from '../src/primitives/input-group/input-group.svelte';
import InputGroupLabel from '../src/primitives/input-group/input-group-label.svelte';

const child = (html: string) => createRawSnippet(() => ({ render: () => html }));

it('joins a non-wrapping label to its control and links it via for', () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(InputGroup, {
		target,
		props: {
			label: 'Region',
			for: 'region-select',
			children: child('<button id="region-select" type="button">CN</button>')
		}
	});
	try {
		flushSync();
		const group = target.querySelector('[data-slot="input-group"]');
		const label = target.querySelector<HTMLLabelElement>('label[data-slot="input-group-addon"]');
		const control = target.querySelector('[data-slot="input-group-control"] > #region-select');
		expect(group).not.toBeNull();
		expect(label?.htmlFor).toBe('region-select');
		expect(label?.textContent?.trim()).toBe('Region');
		expect(label?.className).toContain('whitespace-nowrap');
		expect(control?.textContent).toBe('CN');
	} finally {
		unmount(view);
		target.remove();
	}
});

it('renders leading prefix and trailing suffix addons around the control and propagates invalid', () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(InputGroup, {
		target,
		props: {
			prefix: 'https://',
			suffix: '.com',
			invalid: true,
			children: child('<input type="text" />')
		}
	});
	try {
		flushSync();
		const group = target.querySelector('[data-slot="input-group"]');
		const addons = Array.from(target.querySelectorAll('[data-slot="input-group-addon"]')).map(
			(el) => el.textContent?.trim()
		);
		expect(group?.getAttribute('data-invalid')).toBe('true');
		expect(addons).toEqual(['https://', '.com']);
		expect(target.querySelector('[data-slot="input-group-control"] > input')).not.toBeNull();
	} finally {
		unmount(view);
		target.remove();
	}
});

it('a label between two controls names the one after it', () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(InputGroupLabel, {
		target,
		props: { for: 'on', children: child('<span>Order date</span>') }
	});
	try {
		flushSync();
		const label = target.querySelector<HTMLLabelElement>('label[data-slot="input-group-addon"]');
		expect(label?.htmlFor).toBe('on');
		expect(label?.textContent?.trim()).toBe('Order date');
	} finally {
		unmount(view);
		target.remove();
	}
});
