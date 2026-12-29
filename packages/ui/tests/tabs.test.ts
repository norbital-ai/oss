import './dom.ts';
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { expect, it } from 'vitest';
import Tabs from '../src/primitives/tabs/tabs.svelte';
import TabStrip from '../src/primitives/tabs/tab-strip.svelte';
import Gone from './tabs-gone-harness.svelte';
import { ui_messages_for, ui_text_for, use_ui_zh } from '../src/i18n.ts';
import * as uiZh from '../src/i18n-zh.ts';

use_ui_zh(uiZh);

it('owns primitive and model-view translations', () => {
	expect(ui_text_for('zh-CN').propertyName).toBe('属性名称');
	expect(ui_messages_for('zh-CN')['ui.table.empty']).toBe('暂无{what}');
	expect(ui_messages_for('en')).toEqual({});
});

it.each([
	{ orientation: 'horizontal', arrow: 'ArrowRight' },
	{ orientation: 'vertical', arrow: 'ArrowDown' }
] as const)(
	'$orientation tabs retain keyboard navigation and panel links',
	async ({ orientation, arrow }) => {
		const body = createRawSnippet(() => ({ render: () => '<p>Tab content</p>' }));
		const tabs = ['Overview', 'Measurements', 'History'].map((title) => ({
			name: title,
			title,
			body
		}));
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Tabs, { target, props: { tabs, orientation } });
		await tick();
		const selected = () =>
			target.querySelector('[role=tab][aria-selected=true]')?.textContent?.trim();
		const press = async (key: string) => {
			document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
			await tick();
			flushSync();
		};
		target.querySelector<HTMLButtonElement>('[role=tab]')?.focus();
		expect(target.querySelector('[role=tablist]')?.getAttribute('aria-orientation')).toBe(
			orientation
		);
		await press(arrow);
		expect(selected()).toBe('Measurements');
		await press('End');
		expect(selected()).toBe('History');
		const active = target.querySelector('[role=tab][aria-selected=true]');
		const panel = target.querySelector('[role=tabpanel]:not([hidden])');
		expect(active?.getAttribute('aria-controls')).toBe(panel?.id);
		expect(panel?.getAttribute('aria-labelledby')).toBe(active?.id);
		expect(panel?.textContent?.trim()).toBe('Tab content');
		await unmount(view);
	}
);

it.each([
	{ level: 1, variant: 'default' },
	{ level: 2, variant: 'underline' },
	{ level: 3, variant: 'chips' }
] as const)(
	'a vertical rail at level $level keeps the $variant type',
	async ({ level, variant }) => {
		const body = createRawSnippet(() => ({ render: () => '<p>Tab content</p>' }));
		const tabs = ['Leave', 'Claim'].map((title) => ({ name: title, title, body }));
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Tabs, { target, props: { tabs, orientation: 'vertical', level } });
		await tick();
		const list = target.querySelector('[role=tablist]');
		expect(list?.getAttribute('data-tabs-variant')).toBe(variant);
		const vertical = target.querySelector('[role=tab]')?.className ?? '';
		const horizontal = document.body.appendChild(document.createElement('div'));
		const flat = mount(Tabs, { target: horizontal, props: { tabs, level } });
		await tick();
		// the same type's look, laid out as a rail
		for (const cls of (horizontal.querySelector('[role=tab]')?.className ?? '').split(/\s+/))
			expect(vertical.split(/\s+/)).toContain(cls);
		await unmount(view);
		await unmount(flat);
	}
);

it('default tabs use symmetric inset and concentric track radius without negative margin clipping', async () => {
	const body = createRawSnippet(() => ({ render: () => '<p>Tab content</p>' }));
	const tabs = ['Home', 'Leave'].map((title) => ({ name: title, title, body }));
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Tabs, { target, props: { tabs } });
	await tick();
	const list = target.querySelector('[role=tablist]');
	const listClasses = (list?.className ?? '').split(/\s+/);
	expect(listClasses).toContain('p-0.5');
	expect(listClasses).toContain('rounded-control');
	expect(listClasses).not.toContain('-ms-0.5');
	const activeTrigger = target.querySelector('[role=tab]')?.className ?? '';
	expect(activeTrigger.split(/\s+/)).toContain('rounded-inset');
	const underlineTarget = document.body.appendChild(document.createElement('div'));
	const underline = mount(Tabs, { target: underlineTarget, props: { tabs, level: 2 } });
	await tick();
	const underlineTrigger = (underlineTarget.querySelector('[role=tab]')?.className ?? '').split(
		/\s+/
	);
	expect(underlineTrigger).toContain('rounded-t-control');
	expect(underlineTrigger).toContain('rounded-b-none');
	expect(underlineTrigger).toContain('after:bottom-0');
	expect(underlineTrigger).not.toContain('after:-bottom-0.5');
	await unmount(view);
	await unmount(underline);
	target.remove();
	underlineTarget.remove();
});

it.each([250, 100])(
	'page navigation keeps overflow links and the active page under More at %ipx',
	async (available) => {
		const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
		const room = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
		const style = window.getComputedStyle;
		Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
			configurable: true,
			get: () => 100
		});
		Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
			configurable: true,
			get: () => available
		});
		window.getComputedStyle = () => {
			const flat = document.createElement('div').style;
			flat.columnGap = flat.paddingLeft = flat.paddingRight = '0px';
			return flat;
		};
		try {
			const items = ['Dashboard', 'Drawdowns', 'Bank advices'].map((title, index) => ({
				name: String(index),
				title,
				href: `/page/${index}`
			}));
			const target = document.body.appendChild(document.createElement('div'));
			const view = mount(TabStrip, {
				target,
				props: { items, value: '2', label: 'Treasury pages' }
			});
			await tick();
			flushSync();
			expect(target.querySelector('nav')?.clientWidth).toBe(available);
			expect(target.querySelectorAll('nav > a')).toHaveLength(available === 250 ? 1 : 0);
			const more = target.querySelector<HTMLButtonElement>('[data-tabs-more]');
			expect(more?.dataset['state']).toBe('active');
			more?.click();
			await tick();
			flushSync();
			const active = document.querySelector('a[aria-current=page]');
			expect(active?.textContent?.trim()).toBe('Bank advices');
			expect(active?.getAttribute('href')).toBe('/page/2');
			await unmount(view);
		} finally {
			if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
			if (room) Object.defineProperty(HTMLElement.prototype, 'clientWidth', room);
			else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
			window.getComputedStyle = style;
		}
	}
);

it.each(['en', 'zh'])('an overflow tab keeps its selection with %s chrome', async (locale) => {
	// every trigger 100px wide in a 250px strip: one tab and More fit
	const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
	const room = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
	const style = window.getComputedStyle;
	Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
		configurable: true,
		get: () => 100
	});
	Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
		configurable: true,
		get(this: Element) {
			return this.getAttribute('role') === 'tablist' ? 250 : 0;
		}
	});
	window.getComputedStyle = () => {
		const flat = document.createElement('div').style;
		flat.columnGap = flat.paddingLeft = flat.paddingRight = '0px';
		return flat;
	};
	try {
		const body = createRawSnippet(() => ({ render: () => '<p>Tab content</p>' }));
		const tabs = ['Leave', 'Claim', 'Suspension'].map((title) => ({ name: title, title, body }));
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Tabs, {
			target,
			props: { tabs, value: 'Suspension' },
			context: new Map([[Symbol.for('norbital.ui.text'), ui_text_for(locale)]])
		});
		await tick();
		flushSync();
		const strip = [...target.querySelectorAll('[role=tab]')].map((e) => e.textContent?.trim());
		expect(strip).toEqual(['Leave']);
		// the overflow names the selected tab it holds, so the strip always says where you are
		const more = target.querySelector<HTMLButtonElement>('[data-tabs-more]');
		expect(more?.textContent?.trim()).toBe('Suspension');
		expect(more?.dataset['state']).toBe('active');
		more?.click();
		await tick();
		flushSync();
		expect(document.querySelector('[aria-current=page]')?.textContent?.trim()).toBe('Suspension');
		await unmount(view);
		// with the selection in the strip, it is More in the chrome's language
		const other = mount(Tabs, {
			target,
			props: { tabs, value: 'Leave' },
			context: new Map([[Symbol.for('norbital.ui.text'), ui_text_for(locale)]])
		});
		await tick();
		flushSync();
		const rest = target.querySelector<HTMLButtonElement>('[data-tabs-more]');
		expect(rest?.textContent?.trim()).toBe(locale === 'zh' ? '更多' : 'More');
		expect(rest?.dataset['state']).toBe('inactive');
		await unmount(other);
	} finally {
		if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
		if (room) Object.defineProperty(HTMLElement.prototype, 'clientWidth', room);
		else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
		window.getComputedStyle = style;
	}
});

it('narrow vertical tabs collapse overflowing items into More instead of clipping horizontally', async () => {
	const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
	const room = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
	const style = window.getComputedStyle;
	Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
		configurable: true,
		get: () => 100
	});
	Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
		configurable: true,
		get(this: Element) {
			return this.getAttribute('role') === 'tablist' ? 250 : 0;
		}
	});
	let direction = 'row';
	window.getComputedStyle = () => {
		const flat = document.createElement('div').style;
		flat.flexDirection = direction;
		flat.columnGap = flat.paddingLeft = flat.paddingRight = '0px';
		return flat;
	};
	try {
		const body = createRawSnippet(() => ({ render: () => '<p>Tab content</p>' }));
		const tabs = ['Allowances', 'Overtime', 'Ad hoc'].map((title) => ({
			name: title,
			title,
			body
		}));
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Tabs, {
			target,
			props: { tabs, orientation: 'vertical', level: 2, value: 'Ad hoc' }
		});
		await tick();
		flushSync();
		expect([...target.querySelectorAll('[role=tab]')].map((e) => e.textContent?.trim())).toEqual([
			'Allowances'
		]);
		expect(target.querySelector('[data-tabs-more]')?.getAttribute('data-state')).toBe('active');
		await unmount(view);
		// In wide column layout, all vertical tabs render without a More trigger
		direction = 'column';
		const wide = mount(Tabs, {
			target,
			props: { tabs, orientation: 'vertical', level: 2, value: 'Ad hoc' }
		});
		await tick();
		flushSync();
		expect([...target.querySelectorAll('[role=tab]')]).toHaveLength(3);
		expect(target.querySelector('[data-tabs-more]')).toBeNull();
		await unmount(wide);
		target.remove();
	} finally {
		if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
		if (room) Object.defineProperty(HTMLElement.prototype, 'clientWidth', room);
		else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
		window.getComputedStyle = style;
	}
});

it('a tab that goes while it is open gives way to the first, and does not take the view when it comes back', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Gone, { target });
	const settled = async () => {
		await tick();
		flushSync();
	};
	const shown = () => [
		target.querySelector('[role=tab][aria-selected=true] span')?.textContent,
		target.querySelector('[role=tabpanel]:not([hidden])')?.textContent?.trim()
	];
	await settled();
	expect(shown()).toEqual(['Impact', 'The impact']);
	view.show(false);
	await settled();
	expect(shown()).toEqual(['Record', 'The record']);
	view.show(true);
	await settled();
	expect(shown()).toEqual(['Record', 'The record']);
	await unmount(view);
});

it('a tab in the danger tone is red with its count, and no other is', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Gone, { target });
	await tick();
	flushSync();
	const red = [...target.querySelectorAll('[role=tab]')].map((tab) =>
		[...tab.querySelectorAll('span')].map((part) => part.classList.contains('text-destructive'))
	);
	expect(red).toEqual([
		[false, false],
		[true, true]
	]);
	await unmount(view);
});
