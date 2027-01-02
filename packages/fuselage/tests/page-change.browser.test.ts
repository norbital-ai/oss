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
import TabsSheet from './support/tabs-sheet.svelte';
import { reactive } from './support/reactive.svelte.ts';
import './support/shell.css';

const BASE = '/page-change';
const app = (title: string, pages: readonly string[]) => ({
	title,
	description: `${title} of the workspace`,
	icon: 'lucide:briefcase' as const,
	policies: 'admin' as const,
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
	read_catalog: {
		models: {
			orders: { fields: { id: { kind: 'text' }, title: { kind: 'text' } }, always: [], heavy: [] }
		},
		queries: { orders: { default: { orders: { model: 'orders', fields: 'all' } } } }
	},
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
/** The viewer's own row once a test names their language (`null`: they saved none), and the views that read it. */
let language: string | null | undefined;
const personalViews: string[] = [];
const personal = (locale: string | null): Json => ({
	sys_user: {
		rows: [{ id: 'u1', revision: 1, name: 'Ada', preferences: locale === null ? {} : { locale } }],
		next: null,
		total: 1
	},
	sys_workspace: { rows: [], next: null, total: 0 }
});
/** What the shell wrote. */
const acts: unknown[] = [];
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
	if (path === `${BASE}${PATHS.act}`) {
		acts.push(JSON.parse(await new Response(init?.body).text()));
		const output = { 'sys_user.update': null },
			records = [{ model: 'sys_user', id: 'u1', revision: 2 }];
		return Response.json({ outcome: { kind: 'committed', output, records }, v: 1 });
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
				: own
					? personal(language ?? null)
					: { rows: [], next: null, total: 0 };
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
	acts.length = 0;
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
		pages: {
			'sales/orders': loads,
			'sales/customers': loads,
			'stock/bins': loads,
			'kiosk/door/clock': loads
		}
	});
	cleanup = async () => {
		await close();
		target.remove();
	};
	await expect.poll(showing).toEqual({ orders: 1 });
};

it('switches sibling pages immediately under the app’s own banner with directional motion and zero ghosting', async () => {
	await mountShell();
	await expect.element(page.getByRole('button', { name: 'orders action' })).toBeVisible();
	const told = () => [
		banner()?.querySelector('h1')?.textContent?.trim(),
		banner()?.textContent?.includes('Sales of the workspace')
	];
	expect(told()).toEqual(['Sales', true]);
	waiting.set('customers', []);
	open('/app/sales/customers');
	// old page unmounts immediately (zero dead freeze, zero double-page ghosting)
	await expect.poll(() => Object.keys(showing())).toEqual([]);
	expect(document.querySelector('main [aria-busy="true"]')).not.toBeNull();
	expect(told()).toEqual(['Sales', true]);
	release('customers');
	await expect.poll(showing).toEqual({ customers: 1 });
	expect(told()).toEqual(['Sales', true]);
	expect(document.title).toBe('customers page');
	await expect.element(page.getByRole('button', { name: 'customers action' })).toBeVisible();
	expect(document.querySelectorAll('main [inert]')).toHaveLength(0);
});

it('switches between top-level apps immediately with zero cross-fade overlap', async () => {
	await mountShell();
	open('/app/stock/bins');
	await expect.poll(showing).toEqual({ bins: 1 });
	expect(banner()?.querySelector('h1')?.textContent?.trim()).toBe('Stock');
	expect(document.querySelectorAll('[data-testid=page]')).toHaveLength(1);
	expect(document.querySelectorAll('main [inert]')).toHaveLength(0);
});

it('a page gone back to before the next was ready speaks for itself again', async () => {
	await mountShell();
	waiting.set('bins', []);
	open('/app/stock/bins');
	await expect.poll(() => waiting.get('bins')?.length).toBe(1);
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

it.each([false, true])(
	'a sheet opened under a row of tabs lies over them, and its button takes the click (strip: %s)',
	async (strip) => {
		const { innerHeight: height, innerWidth: width } = window;
		await page.viewport(1360, 900);
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		let connected = 0;
		const view = mount(TabsSheet, { target, props: { strip, on_connect: () => connected++ } });
		try {
			const sheet = () => document.querySelector<HTMLElement>('[role=dialog]');
			await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
			await expect.poll(() => sheet()?.getAnimations().length).toBe(0);
			const over = sheet()?.getBoundingClientRect();
			const covered = [...target.querySelectorAll<HTMLElement>('[role=tab]')].flatMap((tab) => {
				const { height, left, top, width } = tab.getBoundingClientRect(),
					[x, y] = [left + width / 2, top + height / 2];
				return over !== undefined && x > over.left ? [document.elementFromPoint(x, y)] : [];
			});
			expect(covered.length).toBeGreaterThan(0);
			expect(covered.map((at) => sheet()?.contains(at))).toEqual(covered.map(() => true));
			await page.getByRole('button', { name: 'Connect' }).click();
			expect(connected).toBe(1);
		} finally {
			await unmount(view);
			await page.viewport(width, height);
		}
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

it.each([
	{ place: 'the account menu', saved: null },
	{ place: 'the settings page', saved: null },
	{ place: 'the account menu', saved: 'en' }
])(
	'picking the language already shown in $place, with $saved saved, saves what is not yet saved and redraws nothing',
	async ({ place, saved }) => {
		language = saved;
		await mountShell();
		await expect.poll(() => personalViews.length).toBeGreaterThan(0);
		if (place === 'the account menu') {
			await page.getByRole('button', { name: 'Open account menu' }).click();
			await page.getByRole('button', { name: 'Switch language' }).click();
		} else {
			history.pushState(null, '', `${BASE}/personal/settings/preferences`);
			dispatchEvent(new PopStateEvent('popstate'));
		}
		const shown = page.getByRole('radio', { name: 'English' });
		await expect.element(shown).toHaveAttribute('aria-checked', 'true');
		const shell = document.querySelector('[data-testid="workspace-nav"], nav');
		await shown.click();
		if (saved === null)
			await expect
				.poll(() => acts)
				.toEqual([
					expect.objectContaining({
						acts: {
							'sys_user.update': [
								{ target: { id: 'u1', revision: 1 }, set: { preferences: { locale: 'en' } } }
							]
						}
					})
				]);
		await frame();
		await frame();
		if (saved !== null) expect(acts).toEqual([]);
		else await expect.poll(() => localStorage.getItem('fuselage.locale')).toBe('en');
		expect(shell?.isConnected).toBe(true);
		expect(document.documentElement.lang).toBe('en');
	}
);
