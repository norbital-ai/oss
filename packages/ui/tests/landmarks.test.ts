// A walkthrough's landmarks on the controls the kit draws: a view's, its New button's, its actions menu's, a tab strip's.
import './dom.ts';
import { Layer, ManagedRuntime } from 'effect';
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { UiContext } from '../src/client/contract.ts';
import { mount_edge } from '../src/effect/index.ts';
import AppHeader from '../src/layout/app-header.svelte';
import CustomView from '../src/model/CustomView.svelte';
import Tabs from '../src/primitives/tabs/tabs.svelte';
import Table from '../src/table/Table.svelte';

let close: () => Promise<void>;
beforeEach(() => {
	close = mount_edge(ManagedRuntime.make(Layer.empty));
});
afterEach(() => close());

/** The shell's landmarks: which element carries each key now. */
function page() {
	const anchored = new Map<string, Element>();
	const landmarks: NonNullable<UiContext['ui']['landmarks']> = {
		activeToolbar: null,
		anchor: (key) => (element) => {
			if (!key) return;
			anchored.set(key, element);
			return () => {
				if (anchored.get(key) === element) anchored.delete(key);
			};
		}
	};
	const ctx: UiContext = { ui: { kinds: {}, landmarks } };
	const keys = () => [...anchored.keys()].toSorted();
	return { ctx, landmarks, anchored, keys };
}
const settle = async () => {
	await tick();
	flushSync();
};
const target = () => document.body.appendChild(document.createElement('div'));
const body = createRawSnippet(() => ({ render: () => '<p>Body</p>' }));

it.each(['Table', 'CustomView'] as const)(
	'a %s carries its landmark, its New button’s and its actions menu’s, which stands for the items inside while closed',
	async (view) => {
		const { ctx, anchored, keys } = page();
		const root = target();
		const rows = [{ id: 'a', name: 'Ada' }];
		const toolbar = {
			new: () => {},
			actions: [{ icon: 'lucide:upload', name: 'Import', landmark: 'import', run: () => {} }]
		};
		const app =
			view === 'Table'
				? mount(Table, {
						target: root,
						props: { ctx, of: rows, columns: ['name'], landmark: 'people', toolbar }
					})
				: mount(CustomView, {
						target: root,
						props: {
							ctx,
							of: rows,
							fields: ['name'],
							key: 'any',
							landmark: 'people',
							toolbar,
							children: body
						}
					});
		await settle();
		const menu = root.querySelector<HTMLButtonElement>('[data-view-actions]');
		expect(keys()).toEqual(['import', 'people', 'people:actions', 'people:new']);
		expect(anchored.get('people')?.contains(menu)).toBe(true);
		expect(anchored.get('people:new')).toBe(root.querySelector('[data-view-new]'));
		expect(anchored.get('people:actions')).toBe(menu);
		expect(anchored.get('import')).toBe(menu);

		menu?.click();
		await settle();
		expect(anchored.get('import')).toBe(
			document.querySelector('[data-menu-item="item:Import"] button')
		);
		menu?.click();
		await settle();
		expect(anchored.get('import')).toBe(menu);
		await unmount(app);
		expect(keys()).toEqual([]);
	}
);

it('a view without a landmark anchors nothing', async () => {
	const { ctx, keys } = page();
	const app = mount(Table, {
		target: target(),
		props: {
			ctx,
			of: [{ id: 'a', name: 'Ada' }],
			columns: ['name'],
			key: 'people',
			toolbar: { new: () => {} }
		}
	});
	await settle();
	expect(keys()).toEqual([]);
	await unmount(app);
});

it('a tab strip carries its landmark from the shell’s, and a hidden tab says which tab it folded into', async () => {
	const { landmarks, anchored } = page();
	const root = target();
	const app = mount(Tabs, {
		target: root,
		props: {
			landmark: 'sections',
			tabs: ['Leave', 'Claims'].map((title) => ({
				name: title,
				title,
				body,
				keep_alive: true as const
			}))
		},
		context: new Map([[Symbol.for('norbital.ui.landmarks'), landmarks]])
	});
	await settle();
	expect(anchored.get('sections')).toBe(root.querySelector('[role=tablist]'));
	const [shown, hidden] = [...root.querySelectorAll('[role=tabpanel]')];
	expect(shown?.hasAttribute('data-folded-into')).toBe(false);
	const claims = root.querySelectorAll('[role=tab]')[1];
	expect(claims?.id).toBeTruthy();
	expect(hidden?.getAttribute('data-folded-into')).toBe(claims?.id);
	await unmount(app);
});

it('a phone’s header says the page scope folded into its button', async () => {
	const root = target();
	const app = mount(AppHeader, {
		target: root,
		props: { compact: true, title: 'People', actions: body }
	});
	await settle();
	const fold = root.querySelector('[data-app-actions]')?.closest('[data-folded-into]');
	const button = root.querySelector('[data-app-actions-trigger]');
	expect(button?.id).toBeTruthy();
	expect(fold?.getAttribute('data-folded-into')).toBe(button?.id);
	await unmount(app);
});
