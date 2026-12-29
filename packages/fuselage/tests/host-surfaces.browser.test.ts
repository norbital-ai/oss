/// <reference types="@vitest/browser-playwright" />
// The count on a host's own surface: the sidebar shows what waits there, behind the More menu and on its row, and reads
// it again when a notice arrives and when the person leaves the surface's pages; a person who sees none asks for none.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import type { HostSurface } from '@norbital-ai/host-api';
import { page } from 'vitest/browser';
import type { EventSourceLike } from '../src/page/stream.ts';
import { mount_shell, type ShellMountConfig } from '../src/shell/mount.ts';
import { LiveBody, type NoticeRow } from '../src/protocol/schema.ts';
import { SHELL, type ShellBoot } from '../src/shell/nav.ts';
import { PATHS, type Frame } from '../src/protocol/wire.ts';
import './support/shell.css';

const manifest: ShellMountConfig['manifest'] = { workspace: { locale: 'en', tz: 'UTC' }, apps: {} };
const bootOf = (host_surfaces?: readonly HostSurface[]): ShellBoot => ({
	workspace: { name: 'Acme', locale: 'en', tz: 'UTC' },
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
	nav: [],
	kiosks: [],
	startable: [],
	envoys: {},
	search: [],
	contract: 'fixture',
	push: null,
	visitor: null,
	automations: {},
	read_catalog: { models: {}, queries: {} },
	operation_outputs: { automations: {} },
	surfaces: { inbox: true, runs: true, settings: true, agent: false, studio: true },
	catalog: {},
	...(host_surfaces === undefined ? {} : { host_surfaces })
});
const fixes = (badge?: number): HostSurface => ({
	key: 'fixes',
	label: 'Fixes',
	icon: 'lucide:wrench',
	segment: 'workspace/fixes',
	...(badge === undefined ? {} : { badge })
});

let cleanup: (() => Promise<void>) | undefined;
let initialUrl = '';
beforeEach(async () => {
	initialUrl = `${location.pathname}${location.search}${location.hash}`;
	await page.viewport(1280, 800);
});
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	history.replaceState(null, '', initialUrl);
});

/** The shell at `at`, whose host answers `boot` and then `next` surfaces; what each metadata read asked for. */
const shown = (at: string, boot: ShellBoot, next: readonly HostSurface[]) => {
	history.replaceState(null, '', at);
	const asked: string[] = [];
	const inboxes = new Set<string>();
	let notices: readonly NoticeRow[] = [];
	let stream: EventSourceLike | null = null,
		v = 0;
	const push = (frame: Frame) =>
		stream?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
	// A late subscription receives the current inbox. Registering an unrelated
	// view must never clear an unread count that has already arrived.
	const answer = (view: string) =>
		push({
			t: 'answer',
			view,
			v,
			value: { rows: [...notices], unread: notices.length, requests: [] }
		});
	const inbox = (rows: readonly NoticeRow[]) => {
		notices = rows;
		v++;
		for (const view of inboxes) answer(view);
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const unmount = mount_shell(target, {
		manifest,
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
			if (url.pathname === SHELL) return Response.json({ value: boot });
			if (url.pathname === `${SHELL}/meta`) {
				asked.push(url.search);
				return Response.json({
					value: url.searchParams.has('surfaces') ? { host_surfaces: next } : {}
				});
			}
			if (url.pathname !== PATHS.live) return Response.json({ value: null });
			const { add = [], drop = [] } = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(
				await new Response(init?.body).text()
			);
			for (const view of drop) inboxes.delete(view);
			for (const { view, read } of add) {
				if (read.m !== 'inbox') continue;
				inboxes.add(view);
				queueMicrotask(() => {
					if (inboxes.has(view)) answer(view);
				});
			}
			return Response.json({ errors: [] });
		},
		open_stream: () => {
			let handler: EventSourceLike['onmessage'] = null;
			const source: EventSourceLike = {
				get onmessage() {
					return handler;
				},
				set onmessage(next) {
					if (handler === null && next !== null)
						queueMicrotask(() => push({ t: 'hello', conn: 'fixture', v }));
					handler = next;
				},
				onerror: null,
				close() {}
			};
			stream = source;
			return source;
		},
		pages: {}
	});
	cleanup = async () => {
		await unmount();
		target.remove();
	};
	return { asked, inbox, inboxes };
};
const pills = () =>
	[...document.querySelectorAll('[data-testid="nav-count-badge"]')].map((pill) =>
		pill.textContent?.trim()
	);

it('shows what waits on a host surface, and reads it again once the person leaves its pages', async () => {
	const { asked } = shown('/workspace/fixes', bootOf([fixes(120)]), [fixes(1)]);
	await expect.poll(pills).toEqual(['99+']);
	await page.getByRole('button', { name: 'More', exact: true }).click();
	await expect.poll(pills).toEqual(['99+', '99+']);
	expect(asked.filter((search) => search !== '')).toEqual([]);
	await page.getByRole('link', { name: /Command center/ }).click();
	await expect.poll(() => asked.filter((search) => search !== '')).toEqual(['?surfaces']);
	await expect.poll(() => pills()[0]).toBe('1');
});

it('hides the account-menu Feedback button when a host surface declares feedback: true', async () => {
	const boot = {
		...bootOf([{ ...fixes(1), feedback: true }]),
		workspace: { name: 'Acme', locale: 'en', tz: 'UTC', feedback: true as const }
	};
	shown('/workspace/fixes', boot, [{ ...fixes(1), feedback: true }]);
	await expect.poll(pills).toEqual(['1']);
	await page.getByRole('button', { name: 'Open account menu' }).click();
	await expect.element(page.getByTestId('workspace-personal-settings')).toBeVisible();
	await expect.element(page.getByRole('button', { name: 'Feedback' })).not.toBeInTheDocument();
});

const notice = (id: string): NoticeRow => ({
	id,
	source: 'workspace',
	title: id,
	body: null,
	link: null,
	at: new Date().toISOString(),
	read: false
});
it('reads it again as a notice arrives, once for a burst', async () => {
	const { asked, inbox, inboxes } = shown('/workspace/fixes', bootOf([fixes(1)]), [fixes(2)]);
	await expect.poll(pills).toEqual(['1']);
	await expect.poll(() => inboxes.size).toBeGreaterThan(0);
	await expect
		.poll(() => document.querySelector('[data-testid="notification-bell"]'))
		.not.toBeNull();
	inbox([notice('a')]);
	await expect.poll(pills).toEqual(['2']);
	inbox([notice('b'), notice('a')]);
	inbox([notice('c'), notice('b'), notice('a')]);
	await expect.element(page.getByTestId('notification-unread-badge')).toHaveTextContent('3');
	expect(asked.filter((search) => search !== '')).toEqual(['?surfaces']);
});

it('a person who sees no host surface has no count and asks for none', async () => {
	const { asked, inbox, inboxes } = shown('/workspace/foundry', bootOf(), [fixes(1)]);
	await page.getByRole('button', { name: 'More', exact: true }).click();
	await page.getByRole('link', { name: /Command center/ }).click();
	await expect.element(page.getByRole('heading', { name: 'Command center' })).toBeVisible();
	await expect.poll(() => inboxes.size).toBeGreaterThan(0);
	const before = asked.length;
	inbox([notice('a')]);
	await expect.poll(() => asked.length).toBeGreaterThan(before);
	expect(pills()).toEqual([]);
	expect(asked.filter((search) => search !== '')).toEqual([]);
});

it('never overlaps the unread notification badge when the active More button is next to it', async () => {
	const { inbox, inboxes } = shown('/workspace/organization/general', bootOf([fixes(2)]), [
		fixes(2)
	]);
	await expect.poll(() => inboxes.size).toBeGreaterThan(0);
	inbox(Array.from({ length: 16 }, (_, i) => notice(`n${i}`)));
	await expect.element(page.getByTestId('notification-unread-badge')).toHaveTextContent('16');
	const bell = document.querySelector<HTMLElement>('[data-testid="notification-bell"]');
	const badge = document.querySelector<HTMLElement>('[data-testid="notification-unread-badge"]');
	const more = document.querySelector<HTMLElement>('button[aria-label="More"]');
	if (bell === null || badge === null || more === null)
		throw new Error('Expected bell, badge, and More button');
	expect(more.getAttribute('data-active')).toBe('true');
	const bellRect = bell.getBoundingClientRect();
	const badgeRect = badge.getBoundingClientRect();
	const moreRect = more.getBoundingClientRect();
	expect(badgeRect.right).toBeLessThanOrEqual(bellRect.right);
	expect(badgeRect.right).toBeLessThanOrEqual(moreRect.left);
	expect(Number(getComputedStyle(badge).zIndex)).toBeGreaterThanOrEqual(10);
});
