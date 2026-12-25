/// <reference types="@vitest/browser-playwright" />
// The sign-in page as it opens in Chromium: the document's cover stays until the workspace and its ways to sign in have
// both answered, so the first card anybody sees is the one that stays, and none shows on the way to the host's sign-in.
import { afterEach, beforeEach, expect, it } from '@effect/vitest';
import type { Json } from '../src/decl/values.ts';
import { PATHS } from '../src/protocol/wire.ts';
import type { SignInMethods } from '../src/shell/host.ts';
import { mount_shell } from '../src/shell/mount.ts';
import { SHELL } from '../src/shell/nav.ts';
import './support/shell.css';

const BASE = '/sign-in-opening';
const refusal = (sso: string): Json => ({
	error: {
		code: 'unauthenticated',
		message: 'Sign in first.',
		workspace: { name: 'acme', handle: 'acme', locale: 'en', tz: 'UTC', sso }
	}
});
const methods = (phone: boolean): SignInMethods => ({
	email: true,
	phone,
	whatsapp: false,
	signup: [],
	locale: 'en'
});
const frame = () => new Promise(requestAnimationFrame);
const cover = () => document.getElementById('fuselage-loading');
/** The sign-in card as far as the cover lets it be seen, or `null` while it hides it. */
const seen = () => {
	const over = cover();
	if (over !== null && !over.inert) return null;
	const card = document.querySelector<HTMLElement>('.access-card');
	return {
		name: card?.querySelector('.access-identity p:last-child')?.textContent,
		action: card?.querySelector('.access-action')?.textContent?.trim(),
		field: card?.querySelector('input') !== null,
		height: card?.offsetHeight
	};
};

const url = `${location.pathname}${location.search}${location.hash}`;
let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
	document.head.prepend(
		Object.assign(document.createElement('meta'), { name: 'fuselage-base', content: BASE })
	);
});
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	document.head.querySelector('meta[name="fuselage-base"]')?.remove();
	history.replaceState(null, '', url);
});

/** The document as the host serves it, its boot and its ways to sign in each waiting for its answer. */
const opening = (path: string) => {
	history.replaceState(null, '', `${BASE}${path}`);
	const target = Object.assign(document.createElement('div'), { id: 'fuselage' });
	const loading = Object.assign(document.createElement('div'), {
		id: 'fuselage-loading',
		textContent: 'Opening workspace…'
	});
	loading.style.cssText = 'position:fixed;inset:0;z-index:1;background:black';
	document.body.replaceChildren(target, loading);
	const boot = Promise.withResolvers<Json>();
	const ways = Promise.withResolvers<SignInMethods>();
	const close = mount_shell(target, {
		manifest: { workspace: { locale: 'en', tz: 'UTC' }, apps: {} },
		workspace_name: 'The template',
		pages: {},
		fetch: async (input) => {
			const asked = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			const { pathname } = new URL(asked, location.href);
			if (pathname === `${BASE}${SHELL}`) return Response.json(await boot.promise, { status: 401 });
			if (pathname === `${BASE}${PATHS.session.methods}`)
				return Response.json({ value: await ways.promise });
			return Response.json({ value: null });
		}
	});
	cleanup = async () => {
		await close();
		document.body.replaceChildren();
	};
	return { boot, ways };
};

it.each([
	['/sign-in?signed_out=1', 'the workspace'],
	['/sign-in?signed_out=1', 'its ways to sign in'],
	['/inbox', 'the workspace']
])('%s shows one card, the one that stays, when %s answers first', async (path, first) => {
	const { boot, ways } = opening(path);
	const answers = [() => boot.resolve(refusal('#sso')), () => ways.resolve(methods(true))];
	if (first !== 'the workspace') answers.reverse();
	const cards: ReturnType<typeof seen>[] = [];
	for (const answer of [() => {}, ...answers]) {
		expect(seen()).toBeNull();
		answer();
		for (let turn = 0; turn < 12; turn++) {
			await frame();
			cards.push(seen());
		}
	}
	await expect.poll(cover).toBeNull();
	const last = seen();
	expect(last).toMatchObject({ name: 'acme', action: 'Continue with email', field: false });
	const shown = cards.filter((card) => card !== null);
	expect(shown.length).toBeGreaterThan(0);
	for (const card of shown) expect(card).toEqual(last);
});

it('a workspace that signs in by its host alone is left from under the cover', async () => {
	const { boot, ways } = opening('/sign-in');
	ways.resolve(methods(false));
	for (let turn = 0; turn < 6; turn++) await frame();
	boot.resolve(refusal('#sso'));
	await expect.poll(() => location.hash).toBe('#sso');
	for (let turn = 0; turn < 12; turn++) await frame();
	expect(seen()).toBeNull();
});
