/// <reference types="@vitest/browser-playwright" />
// A page's first trips in Chromium: the document starts the boot and the live stream before any module loads, the shell
// takes both, and the opening page's views register in one batch with the shell's own, the inbox among them once.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Effect, Schema, Stream } from 'effect';
import { page } from 'vitest/browser';
import { canonical, sha256_hex, to_hex } from '@norbital-ai/store/hash';
import { mount_shell, type ShellMountConfig } from '../src/shell/mount.ts';
import { create_fuselage } from '../src/page/fuselage.ts';
import { preboot_script } from '../src/page/preboot.ts';
import { LiveBody } from '../src/protocol/schema.ts';
import { PATHS, type Frame, type WireRead } from '../src/protocol/wire.ts';
import { SHELL, type ShellBoot } from '../src/shell/nav.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import PerfOrdersPage from './support/perf-orders-page.svelte';
import './support/shell.css';

// served under a path of its own: its stream's lock is no other file's
const BASE = '/page-load';
const ORDERS = {
	rows: [{ id: '0199a000-0000-7000-8000-000000000001', title: 'Order #1', amount: 100 }],
	next: null,
	total: 1
};
const manifest: ShellMountConfig['manifest'] = {
	workspace: { locale: 'en', tz: 'UTC', landing: { app: 'sales' } },
	apps: {
		sales: {
			title: 'Sales',
			description: 'Sales workspace',
			icon: 'lucide:briefcase',
			policies: 'admin',
			pages: { orders: { title: 'Orders', icon: 'lucide:list' } }
		}
	}
};
const actor: EngineActor = {
	kind: 'member',
	id: 'u1',
	email: 'ada@example.test',
	phone: null,
	external: false,
	teams: [],
	team_path: [],
	admin: true,
	party: null
};
const boot: ShellBoot = {
	workspace: { name: 'Load Fixture', locale: 'en', tz: 'UTC' },
	actor,
	policies: [],
	name: 'Ada',
	admin: true,
	preview: null,
	nav: [
		{
			kind: 'app',
			name: 'sales',
			title: 'Sales',
			description: 'Sales workspace',
			icon: 'lucide:briefcase',
			href: '/app/sales/orders',
			pages: [{ name: 'orders', title: 'Orders', icon: 'lucide:list', href: '/app/sales/orders' }]
		}
	],
	kiosks: [],
	startable: [],
	envoys: {},
	search: [],
	contract: 'load-fixture',
	push: null,
	visitor: null,
	automations: {},
	read_catalog: {
		models: {
			orders: {
				fields: { id: { kind: 'text' }, title: { kind: 'text' }, amount: { kind: 'int' } },
				always: [],
				heavy: []
			}
		},
		queries: { orders: { default: { orders: { model: 'orders', fields: 'all' } } } }
	},
	operation_outputs: { automations: {} },
	surfaces: { inbox: true, runs: true, settings: true, agent: true, studio: true },
	catalog: {
		orders: {
			record_label: 'record.title',
			label: ['title'],
			fields: { id: { kind: 'text' }, title: { kind: 'text' }, amount: { kind: 'int' } }
		}
	}
};

/** The browser's `EventSource` for this file: each one opened, greeted at once, and fed by hand. */
let opened: FakeSource[] = [];
/** What happened first: the document's stream or the page chunk's load. */
let order: string[] = [];
/** Settles once a client takes a stream the document opened (its second listener, after the document's own). */
let adopted = Promise.withResolvers<void>();
class FakeSource {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	readyState = 1;
	#listener: ((event: MessageEvent<string>) => void) | null = null;
	#listeners = 0;
	get onmessage() {
		return this.#listener;
	}
	set onmessage(next: ((event: MessageEvent<string>) => void) | null) {
		this.#listener = next;
		if (++this.#listeners === 2) adopted.resolve();
	}
	onerror: ((event: Event) => void) | null = null;
	readonly url: string;
	constructor(url: string) {
		this.url = url;
		opened.push(this);
		order.push('stream');
		queueMicrotask(() => this.push({ t: 'hello', conn: `c${opened.length}`, v: 0 }));
	}
	push(frame: Frame) {
		if (this.readyState !== 2)
			this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
	}
	close() {
		this.readyState = 2;
	}
}
const original = { fetch: globalThis.fetch, EventSource: globalThis.EventSource, url: '' };
const swap = (key: 'fetch' | 'EventSource', value: unknown) =>
	Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

/** The host: the boot, and every registration answered on the stream it names. */
const host = () => {
	let boots = 0;
	const posts: (typeof LiveBody.Type)[] = [];
	// the page's orders and the inbox; the shell's other reads wait unanswered
	const answer = (read: WireRead): Json | undefined => {
		if (read.m === 'inbox')
			return {
				rows: [
					{
						id: 'n1',
						source: 'workspace',
						title: 'Stock counted',
						body: null,
						link: null,
						at: new Date().toISOString(),
						read: false
					}
				],
				unread: 1,
				requests: []
			};
		return read.m === 'query' && read.a[0] === 'orders' ? ORDERS : undefined;
	};
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const path = new URL(url, location.href).pathname;
		if (path === `${BASE}${SHELL}`) {
			boots++;
			return Response.json({ value: boot });
		}
		if (path === `${BASE}${PATHS.live}`) {
			const body = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(
				await new Response(init?.body).text()
			);
			posts.push(body);
			const source = opened.find((item) => `c${opened.indexOf(item) + 1}` === body.conn);
			for (const { view, read } of body.add ?? []) {
				const value = answer(read);
				if (value !== undefined)
					queueMicrotask(() => source?.push({ t: 'answer', view, v: 1, value }));
			}
			return Response.json({ errors: [] });
		}
		return Response.json({ value: null });
	};
	return { fetch, posts, boots: () => boots };
};

let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
	opened = [];
	order = [];
	adopted = Promise.withResolvers<void>();
	original.url = `${location.pathname}${location.search}${location.hash}`;
	swap('EventSource', FakeSource);
	const meta = Object.assign(document.createElement('meta'), {
		name: 'fuselage-base',
		content: BASE
	});
	document.head.prepend(meta);
});
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	swap('fetch', original.fetch);
	swap('EventSource', original.EventSource);
	document.head.querySelector('meta[name="fuselage-base"]')?.remove();
	Reflect.deleteProperty(window, 'fuselage_preboot');
	history.replaceState(null, '', original.url);
});

it('the shell takes the boot and stream the document started, and registers the page with its own views in one batch', async () => {
	const h = host();
	history.replaceState(null, '', `${BASE}/app/sales/orders`);
	// the document's head, before any module: its script asks the boot of the browser's own fetch
	swap('fetch', h.fetch);
	document.head.append(Object.assign(document.createElement('script'), { text: preboot_script() }));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const unmount = mount_shell(target, {
		manifest,
		fetch: h.fetch,
		pages: {
			// a chunk slower than the boot: it arrives once the shell's client has taken the stream, its hello there, and
			// the shell's own views have asked
			'sales/orders': async () => {
				order.push('chunk');
				await adopted.promise;
				for (let turn = 0; turn < 10; turn++)
					await new Promise((resolve) => setTimeout(resolve, 0));
				return { default: PerfOrdersPage };
			}
		}
	});
	cleanup = async () => {
		await unmount();
		target.remove();
	};
	await expect.element(page.getByTestId('orders-count')).toHaveTextContent('1');
	// the bell reads the one inbox view the Approvals count reads
	await expect.element(page.getByTestId('notification-unread-badge')).toHaveTextContent('1');
	// one boot and one stream, both the document's
	expect(h.boots()).toBe(1);
	expect(opened.map((source) => source.url)).toEqual([`${BASE}${PATHS.live}`]);
	expect(order.slice(0, 2)).toEqual(['stream', 'chunk']);
	// the stream was live before the page mounted; still its views went with the shell's, and the inbox is one view
	const kinds = (body: typeof LiveBody.Type) =>
		(body.add ?? []).map(({ read }) =>
			read.m === 'inbox' ? 'inbox' : JSON.stringify(read).includes('"orders"') ? 'orders' : read.m
		);
	const [first] = h.posts;
	if (first === undefined) throw new Error('No registration');
	expect(kinds(first)).toEqual(expect.arrayContaining(['orders', 'inbox']));
	expect(h.posts.flatMap(kinds).filter((kind) => kind === 'inbox')).toEqual(['inbox']);
	expect(h.posts.flatMap(kinds).filter((kind) => kind === 'orders')).toEqual(['orders']);
});

it.live(
	'tabs share a view by a native digest of the boot, never by hashing its catalogs in script',
	() =>
		Effect.gen(function* () {
			const h = host();
			const config = {
				actor,
				policies: [],
				locale: 'en',
				base: BASE,
				fetch: h.fetch,
				contract: boot.contract,
				catalog: boot.catalog,
				read_catalog: boot.read_catalog,
				operation_outputs: boot.operation_outputs
			};
			const fuselage = yield* create_fuselage(config);
			const read: WireRead = { m: 'query', a: ['orders', { name: 'default' }] };
			yield* fuselage
				.observe({ read }, Schema.Unknown)
				.pipe(Stream.take(1), Stream.runDrain, Effect.timeout('5 seconds'));
			const digest = yield* Effect.promise(() =>
				crypto.subtle.digest(
					'SHA-256',
					new TextEncoder().encode(
						JSON.stringify([
							config.contract,
							config.actor,
							config.catalog,
							config.read_catalog,
							config.operation_outputs
						])
					)
				)
			);
			const group = to_hex(new Uint8Array(digest));
			expect(h.posts[0]?.add?.[0]?.view).toBe(`s${sha256_hex(`${group}${canonical(read)}`)}`);
		}).pipe(Effect.scoped)
);
