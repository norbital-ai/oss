/// <reference types="@vitest/browser-playwright" />
// One page in place of another in Chromium: the page left stays in sight until the next has its first answers, the two
// cross-fade, and the app's banner stays its own. A skeleton fades over the content that took its place.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import type { Json } from '../src/decl/values.ts';
import { LiveBody } from '../src/protocol/schema.ts';
import { PATHS, type Frame } from '../src/protocol/wire.ts';
import { mount_shell, type ShellMountConfig } from '../src/shell/mount.ts';
import { SHELL, type ShellBoot } from '../src/shell/nav.ts';
import ClientPage from './support/client-page.svelte';
import { clients } from './support/client-page.ts';
import Dissolving from './support/dissolve-harness.svelte';
import NamedPage from './support/named-page.svelte';
import TabsHarness from './support/tabs-harness.svelte';
import { reactive } from './support/reactive.svelte.ts';
import './support/shell.css';

const BASE = '/page-change';
const app = (title: string, pages: readonly string[]) => ({
	title,
	description: `${title} of the workspace`,
	icon: 'lucide:briefcase' as const,
	pages: Object.fromEntries(pages.map((name) => [name, { title: name }]))
});
const apps = { sales: app('Sales', ['orders', 'customers']), stock: app('Stock', ['bins']) };
const manifest: ShellMountConfig['manifest'] = {
	workspace: { locale: 'en', tz: 'UTC', landing: { app: 'sales' } },
	apps: { ...apps, door: { ...app('Door', ['clock']), shell: 'kiosk', policies: ['door'] } }
};
const boot: ShellBoot = {
	workspace: { name: 'Change Fixture', locale: 'en', tz: 'UTC' },
	actor: {
		kind: 'member',
		id: 'u1',
		email: 'ada@example.test',
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin: true,
		party: null
	},
	policies: [],
	name: 'Ada',
	admin: true,
	preview: null,
	nav: Object.entries(apps).map(([name, { title, description, icon, pages }]) => ({
		kind: 'app',
		name,
		title,
		description,
		icon,
		href: `/app/${name}/${Object.keys(pages)[0]}`,
		pages: Object.keys(pages).map((at) => ({ name: at, title: at, href: `/app/${name}/${at}` }))
	})),
	kiosks: [],
	startable: [],
	envoys: {},
	search: [],
	contract: 'change-fixture',
	push: null,
	visitor: null,
	automations: {},
	read_catalog: { models: { orders: { fields: { id: { kind: 'text' }, title: { kind: 'text' } }, always: [], heavy: [] } }, queries: { orders: { default: { orders: { model: 'orders', fields: 'all' } } } } },
	operation_outputs: { automations: {} },
	surfaces: { inbox: true, runs: true, settings: true, agent: false, studio: false },
	catalog: {
		orders: {
			record_label: 'record.title',
			label: ['title'],
			fields: { id: { kind: 'text' }, title: { kind: 'text' } }
		}
	}
};

/** The stream each registration is answered on. */
let source: FakeSource | undefined;
class FakeSource {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	readyState = 1;
	onmessage: ((event: MessageEvent<string>) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	constructor() {
		source = this;
		queueMicrotask(() => this.push({ t: 'hello', conn: 'c1', v: 0 }));
	}
	push(frame: Frame) {
		if (this.readyState !== 2)
			this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
	}
	close() {
		this.readyState = 2;
	}
}
/** What the next boots wait for. */
let booting: Promise<void> | undefined;
/** The viewer's own row once a test names their language, and the views that read it. */
let language: string | undefined;
const personalViews: string[] = [];
const personal = (locale: string): Json => ({
	sys_user: { rows: [{ id: 'u1', revision: 1, name: 'Ada', preferences: { locale } }], next: null, total: 1 },
	sys_workspace: { rows: [], next: null, total: 0 }
});
/** Pages whose read waits, with the answer it gets on `release`. */
const waiting = new Map<string, (() => void)[]>();
const release = (name: string) => {
	const answers = waiting.get(name) ?? [];
	waiting.delete(name);
	for (const answer of answers) answer();
};
const fetchFixture: typeof globalThis.fetch = async (input, init) => {
	const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	const path = new URL(url, location.href).pathname;
	if (path === `${BASE}${SHELL}`) {
		await booting;
		return Response.json({ value: boot });
	}
	if (path !== `${BASE}${PATHS.live}`) return Response.json({ value: null });
	const body = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(
		await new Response(init?.body).text()
	);
	for (const { view, read } of body.add ?? []) {
		const own = language !== undefined && JSON.stringify(read).includes('"sys_user"');
		if (own) personalViews.push(view);
		const value: Json =
			read.m === 'inbox'
				? { rows: [], unread: 0, requests: [] }
				: own ? personal(language ?? 'en') : { rows: [], next: null, total: 0 };
		const answer = () => source?.push({ t: 'answer', view, v: 1, value });
		const held = [...waiting].find(([name]) => JSON.stringify(read).includes(`"${name}"`));
		if (held === undefined) queueMicrotask(answer);
		else held[1].push(answer);
	}
	return Response.json({ errors: [] });
};

const original = { EventSource: globalThis.EventSource, url: '' };
const swap = (value: unknown) =>
	Object.defineProperty(globalThis, 'EventSource', { value, configurable: true, writable: true });
let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
	original.url = `${location.pathname}${location.search}${location.hash}`;
	swap(FakeSource);
	document.head.prepend(
		Object.assign(document.createElement('meta'), { name: 'fuselage-base', content: BASE })
	);
});
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	waiting.clear();
	booting = undefined;
	clients.length = 0;
	language = undefined;
	personalViews.length = 0;
	localStorage.removeItem('fuselage.locale');
	swap(original.EventSource);
	document.head.querySelector('meta[name="fuselage-base"]')?.remove();
	history.replaceState(null, '', original.url);
});

const frame = () => new Promise(requestAnimationFrame);
const banner = () => document.querySelector('[data-layout="app-media-header"]');
/** Each mounted page and how much of it shows: its own opacity by its views'. */
const showing = () =>
	Object.fromEntries(
		[...document.querySelectorAll<HTMLElement>('[data-testid=page]')].map((el) => {
			let opacity = 1;
			for (let at: Element | null = el; at !== null; at = at.parentElement)
				opacity *= Number(getComputedStyle(at).opacity);
			return [el.textContent, opacity];
		})
	);
const open = (href: string) => {
	const link = [...document.querySelectorAll<HTMLAnchorElement>('a')].find(
		(a) => new URL(a.href).pathname === `${BASE}${href}` && a.checkVisibility()
	);
	if (link === undefined) throw new Error(`No link to ${href}`);
	link.click();
};
const mountShell = async (
	Page: typeof NamedPage | typeof ClientPage = NamedPage,
	locale_loaders?: ShellMountConfig['locale_loaders']
) => {
	await page.viewport(1280, 800);
	history.replaceState(null, '', `${BASE}/app/sales/orders`);
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const loads = async () => ({ default: Page });
	const close = mount_shell(target, {
		manifest,
		fetch: fetchFixture,
		...(locale_loaders === undefined ? {} : { locale_loaders }),
		pages: { 'sales/orders': loads, 'sales/customers': loads, 'stock/bins': loads, 'kiosk/door/clock': loads }
	});
	cleanup = async () => {
		await close();
		target.remove();
	};
	await expect.poll(showing).toEqual({ orders: 1 });
};

it('the page left stays in sight until the next has answered, then they cross-fade under the app’s own banner', async () => {
	await mountShell();
	await expect.element(page.getByRole('button', { name: 'orders action' })).toBeVisible();
	const told = () => [
		banner()?.querySelector('h1')?.textContent?.trim(),
		banner()?.textContent?.includes('Sales of the workspace')
	];
	expect(told()).toEqual(['Sales', true]);
	waiting.set('customers', []);
	open('/app/sales/customers');
	await expect.poll(() => waiting.get('customers')?.length).toBe(1);
	for (let turn = 0; turn < 3; turn++) {
		await frame();
		expect(showing()).toEqual({ orders: 1 });
		expect(told()).toEqual(['Sales', true]);
	}
	release('customers');
	// what leaves and what comes add up to one whole page on every frame: nothing dims, nothing is blank
	const seen: number[] = [];
	while (showing()['orders'] !== undefined) {
		await frame();
		seen.push(Object.values(showing()).reduce((sum, opacity) => sum + opacity, 0));
	}
	expect(seen.length).toBeGreaterThan(2);
	for (const sum of seen) expect(sum).toBeCloseTo(1, 1);
	expect(showing()).toEqual({ customers: 1 });
	expect(told()).toEqual(['Sales', true]);
	expect(document.title).toBe('customers page');
	await expect.element(page.getByRole('button', { name: 'customers action' })).toBeVisible();
	expect(document.querySelectorAll('main [inert]')).toHaveLength(0);
});

it('a page whose answer is slow shows its own loading state instead of holding the last page', async () => {
	await mountShell();
	waiting.set('customers', []);
	open('/app/sales/customers');
	await expect.poll(() => Object.keys(showing())).toEqual([]);
	expect(document.querySelector('main [aria-busy="true"]')).not.toBeNull();
	release('customers');
	await expect.poll(showing).toEqual({ customers: 1 });
});

it('a page gone back to before the next was ready speaks for itself again', async () => {
	await mountShell();
	waiting.set('bins', []);
	open('/app/stock/bins');
	await expect.poll(() => waiting.get('bins')?.length).toBe(1);
	expect(showing()).toEqual({ orders: 1 });
	open('/app/sales/orders');
	await expect.poll(() => document.title).toBe('orders page');
	await expect.element(page.getByRole('button', { name: 'orders action' })).toBeVisible();
	expect(banner()?.querySelector('h1')?.textContent?.trim()).toBe('Sales');
	await expect.poll(() => document.querySelectorAll('main [aria-busy="true"]').length).toBe(0);
	expect(showing()).toEqual({ orders: 1 });
	expect(document.querySelectorAll('main [inert]')).toHaveLength(0);
});

it('a page stands on the client of its own route from first to last, from an app to a kiosk and back', async () => {
	await mountShell(ClientPage);
	const go = async (path: string, name: string) => {
		const held = Promise.withResolvers<void>();
		booting = held.promise;
		history.pushState(null, '', `${BASE}${path}`);
		dispatchEvent(new PopStateEvent('popstate'));
		// until the route has its own client nothing is mounted on the one it left
		await expect.poll(() => document.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(Object.keys(showing())).not.toContain(name);
		held.resolve();
		await expect.poll(showing).toEqual({ [name]: 1 });
	};
	await go('/kiosk/door/clock', 'clock');
	await go('/app/sales/orders', 'orders');
	const stood: readonly { readonly path: string; readonly given: readonly unknown[] }[] = clients;
	expect(stood.map(({ path }) => path.slice(BASE.length))).toEqual([
		'/app/sales/orders',
		'/kiosk/door/clock',
		'/app/sales/orders'
	]);
	expect(stood.map(({ given }) => given.length)).toEqual([1, 1, 1]);
	expect(new Set(stood.flatMap(({ given }) => given)).size).toBe(3);
});

it.each([0, 1, 3, 6, 12])(
	'a tab gone back to %i frames after it was left is in full sight and speaks for itself',
	async (frames) => {
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(TabsHarness, { target });
		const tab = (name: string) => target.querySelector<HTMLElement>(`[role=tab][id$="-${name}"]`);
		const panels = () => [...target.querySelectorAll<HTMLElement>('[role=tabpanel]')];
		await expect.element(page.getByRole('button', { name: 'One action' })).toBeVisible();
		tab('two')?.click();
		for (let turn = 0; turn < frames; turn++) await frame();
		tab('one')?.click();
		await expect.poll(() => panels().length).toBe(1);
		await expect.poll(() => panels()[0]?.getAnimations().length).toBe(0);
		const [panel] = panels();
		expect(panel && getComputedStyle(panel).opacity).toBe('1');
		expect(panel?.ariaHidden).toBeNull();
		expect(panel?.inert).toBe(false);
		expect(panel?.getAttribute('style') ?? '').toBe('');
		await expect.element(page.getByRole('button', { name: 'One action' })).toBeVisible();
		await unmount(view);
	}
);

it('a skeleton fades where it stood over content that is there at once, and one nobody saw goes at once', async () => {
	const harness = async (seen: boolean) => {
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const read = reactive({ answered: false });
		const view = mount(Dissolving, { target, props: { read } });
		const skeleton = () => target.querySelector<HTMLElement>('[data-testid=skeleton]');
		if (seen)
			await expect.poll(() => Number(getComputedStyle(skeleton() ?? target).opacity)).toBe(1);
		const stood = skeleton()?.getBoundingClientRect();
		read.answered = true;
		await frame();
		const content = target.querySelector('[data-testid=content]')?.getBoundingClientRect();
		const left = skeleton()?.getBoundingClientRect();
		await expect.poll(skeleton).toBeNull();
		const after = target.querySelector('[data-testid=content]')?.getBoundingClientRect();
		await unmount(view);
		return { stood, left, content, after };
	};
	const { stood, left, content, after } = await harness(true);
	expect([left?.x, left?.y, left?.width]).toEqual([stood?.x, stood?.y, stood?.width]);
	expect(content?.y).toBe(stood?.y);
	expect(after).toEqual(content);
	expect((await harness(false)).left).toBeUndefined();
});

it('another language is shown without loading the app again: the same page, its texts fetched once', async () => {
	language = 'en';
	let loads = 0;
	await mountShell(NamedPage, {
		zh: async () => {
			loads++;
			return { default: {} };
		}
	});
	await expect.element(page.getByRole('button', { name: 'Open account menu' })).toBeVisible();
	expect(document.documentElement.lang).toBe('en');
	await expect.poll(() => personalViews.length).toBeGreaterThan(0);
	language = 'zh';
	source?.push({ t: 'answer', view: personalViews.at(-1) ?? '', v: 2, value: personal(language) });
	await expect.element(page.getByRole('button', { name: '打开账号菜单' })).toBeVisible();
	expect(document.documentElement.lang).toBe('zh');
	await expect.poll(showing).toEqual({ orders: 1 });
	expect(location.pathname).toBe(`${BASE}/app/sales/orders`);
	expect(document.querySelectorAll('[data-layout="app-media-header"]')).toHaveLength(1);
	expect(loads).toBe(1);
});
