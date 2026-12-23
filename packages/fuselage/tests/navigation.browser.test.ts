import { expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { page, userEvent } from 'vitest/browser';
import { framework_text, load_framework_zh } from '../src/shell/i18n.ts';
import { ShellNoticeSchema } from '../src/shell/api-types.ts';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import Nav from '../src/shell/Nav.svelte';
import type { NavModel } from '../src/shell/model.ts';
import './support/shell.css';

it('a preview shows application modules without account, search or workspace controls', async () => {
	const model: NavModel = {
		workspace: {
			name: 'Preview',
			handle: 'preview',
			logo: null,
			switch: 'https://platform.test/pick'
		},
		user: { name: 'Admin', email: 'admin@example.test', role: 'Administrator' },
		sections: [
			{
				key: 'operations',
				label: 'Operations',
				items: [{ key: 'norbius', label: 'Norbius', icon: null, href: '#norbius', active: false }]
			},
			{
				key: 'applications',
				label: 'Applications',
				items: [{ key: 'sales', label: 'Sales', icon: null, href: '/app/sales', active: false }]
			}
		],
		utilities: [
			{
				key: 'settings',
				label: 'Settings',
				icon: null,
				href: '/settings/organization',
				active: false
			}
		]
	};
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '700px';
	const visited: string[] = [];
	const view = mount(Nav, {
		target,
		props: {
			model,
			app_only: true,
			t: (key: string) => key,
			on_navigate: (href: string) => visited.push(href),
			on_sign_out: () => Effect.void,
			on_search: () => {}
		}
	});
	try {
		await expect.element(page.getByText('Sales', { exact: true })).toBeVisible();
		await expect.element(page.getByText('Norbius', { exact: true })).not.toBeInTheDocument();
		await expect.element(page.getByText('Settings', { exact: true })).not.toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'Open account menu' }))
			.not.toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'More', exact: true }))
			.not.toBeInTheDocument();
		expect(target.querySelector('[data-testid="workspace-omni-trigger"]')).toBeNull();
		await expect
			.element(page.getByRole('button', { name: /Switch workspace/ }))
			.not.toBeInTheDocument();
		await expect
			.element(page.getByRole('link', { name: /Switch workspace/ }))
			.not.toBeInTheDocument();
		await page.getByText('Sales', { exact: true }).click();
		expect(visited).toEqual(['/app/sales']);
	} finally {
		await unmount(view);
		target.remove();
	}
});

it('account menu renders the multi-language Globe picker for declared languages and hides it for single-language workspaces', async () => {
	const switchBase = `${location.origin}/__platform/pick`;
	const model: NavModel = {
		workspace: { name: 'Acme', handle: 'acme', logo: null, switch: switchBase },
		user: { name: 'Ada', email: 'ada@example.test', role: 'Administrator' },
		sections: [
			{
				key: 'applications',
				label: 'Applications',
				items: [{ key: 'sales', label: 'Sales', icon: null, href: '/app/sales', active: false }]
			}
		],
		utilities: []
	};

	const picked: string[] = [];
	const target = document.body.appendChild(document.createElement('div'));
	target.style.height = '700px';
	const multi = mount(Nav, {
		target,
		props: {
			model,
			t: (key: string) => key,
			languages: ['en', 'zh', 'ja'],
			locale: 'en',
			on_locale: (code: string) => picked.push(code),
			on_navigate: () => {},
			on_sign_out: () => Effect.void
		}
	});
	try {
		// the host's own origin renders the switcher inside an isolated iframe; this workspace never sees the list
		const switcherTrigger = page.getByRole('button', { name: 'Acme: Switch workspace' });
		await expect.element(switcherTrigger).toBeVisible();
		expect(document.querySelector('iframe[title="Switch workspace"]')).toBeNull();
		await switcherTrigger.click();
		const frame = document.querySelector('iframe[title="Switch workspace"]');
		if (!(frame instanceof HTMLIFrameElement)) throw new Error('Missing switcher iframe');
		expect(frame.getAttribute('referrerpolicy')).toBe('origin');
		const frameUrl = new URL(frame.src);
		expect(`${frameUrl.origin}${frameUrl.pathname}`).toBe(switchBase);
		expect(frameUrl.searchParams.get('embed')).toBe('1');
		expect(frameUrl.searchParams.get('theme')).toBe('system');
		expect(frameUrl.searchParams.get('lang')).toBe('en');
		// close messages from any other origin are ignored; the host origin closes the popover
		window.dispatchEvent(
			new MessageEvent('message', { data: 'norbital:switcher:close', origin: 'https://evil.test' })
		);
		await new Promise(requestAnimationFrame);
		expect(document.querySelector('iframe[title="Switch workspace"]')).not.toBeNull();
		window.dispatchEvent(
			new MessageEvent('message', { data: 'norbital:switcher:close', origin: location.origin })
		);
		await expect
			.poll(() => document.querySelector('iframe[title="Switch workspace"]'))
			.toBeNull();
		await page.getByRole('button', { name: 'Open account menu' }).click();
		const langButton = page.getByRole('button', { name: 'Switch language' });
		await expect.element(langButton).toBeVisible();
		await expect.element(langButton).toHaveTextContent('LanguageEnglish');
		const menu = langButton.element().closest('[data-slot="popover-content"]');
		if (!(menu instanceof HTMLElement)) throw new Error('Missing account popover');
		await Promise.all(menu.getAnimations().map((animation) => animation.finished));
		const bottom = menu.getBoundingClientRect().bottom;
		const positions: number[] = [];
		// A resizing menu must stay anchored in every painted frame, including the first.
		const observer = new ResizeObserver(() => {
			positions.push(menu.getBoundingClientRect().bottom);
		});
		observer.observe(menu);
		try {
			for (const expanded of [true, false, true]) {
				await langButton.click();
				await expect.element(langButton).toHaveAttribute('aria-expanded', String(expanded));
				await Promise.allSettled(menu.getAnimations({ subtree: true }).map((a) => a.finished));
				await new Promise(requestAnimationFrame);
				expect(menu.isConnected && menu.dataset.state === 'open').toBe(true);
			}
		} finally {
			observer.disconnect();
		}
		expect(positions.length).toBeGreaterThan(0);
		expect(Math.max(...positions.map((y) => Math.abs(y - bottom)))).toBeLessThanOrEqual(1);

		await expect.element(page.getByRole('radio', { name: 'English' })).toHaveAttribute('aria-checked', 'true');
		await expect.element(page.getByRole('radio', { name: '中文' })).toHaveAttribute('aria-checked', 'false');
		await expect.element(page.getByRole('radio', { name: '日本語' })).toHaveAttribute('aria-checked', 'false');

		await page.getByRole('radio', { name: '日本語' }).click();
		expect(picked).toEqual(['ja']);
	} finally {
		await unmount(multi);
		target.remove();
	}

	const singleTarget = document.body.appendChild(document.createElement('div'));
	singleTarget.style.height = '700px';
	const single = mount(Nav, {
		target: singleTarget,
		props: {
			model,
			t: (key: string) => key,
			languages: ['en'],
			locale: 'en',
			on_locale: () => {},
			on_navigate: () => {},
			on_sign_out: () => Effect.void
		}
	});
	try {
		await page.getByRole('button', { name: 'Open account menu' }).click();
		await expect.element(page.getByRole('button', { name: 'Switch language' })).not.toBeInTheDocument();
	} finally {
		await unmount(single);
		singleTarget.remove();
	}
});

it('account menu names a build on the local Fuselage as the local build, and a published one by its version', async () => {
	const model: NavModel = {
		workspace: { name: 'Acme', handle: 'acme', logo: null, switch: null },
		user: { name: 'Ada', email: 'ada@example.test', role: 'Administrator' },
		sections: [],
		utilities: []
	};
	// the entry `fuselage build` writes sets it (`globalThis.__FUSELAGE_BUILD__`)
	const shown = async (local: boolean) => {
		Reflect.set(globalThis, '__FUSELAGE_BUILD__', {
			workspace: '0.0.1',
			fuselage: '0.0.22',
			local,
			node: '26.0.0'
		});
		const target = document.body.appendChild(document.createElement('div'));
		target.style.height = '700px';
		const nav = mount(Nav, {
			target,
			props: {
				model,
				t: (key: string) => key,
				languages: ['en'],
				locale: 'en',
				on_locale: () => {},
				on_navigate: () => {},
				on_sign_out: () => Effect.void
			}
		});
		try {
			await page.getByRole('button', { name: 'Open account menu' }).click();
			await expect.poll(() => document.querySelector('[data-build]')).not.toBeNull();
			return document.querySelector('[data-build]')?.textContent?.replace(/\s+/g, ' ').trim();
		} finally {
			await unmount(nav);
			target.remove();
			Reflect.deleteProperty(globalThis, '__FUSELAGE_BUILD__');
		}
	};
	expect(await shown(true)).toBe('Workspace 0.0.1 · Fuselage local build');
	expect(await shown(false)).toBe('Workspace 0.0.1 · Fuselage 0.0.22');
});

it('localizes the rename, remembers dismissal per member and revision, and expires in an open sidebar', async () => {
	await load_framework_zh();
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.body.appendChild(document.createElement('div'));
	target.style.cssText = 'width: min(100%, 260px); height: 640px';
	const expiresAt = Date.now() + 600_000;
	const show = (language: string, member: string, end = expiresAt) => {
		const copy = framework_text(language);
		const notice = Schema.decodeUnknownSync(ShellNoticeSchema)({
			text: 'fallback',
			tone: 'warning',
			rename: {
				from: 'old-name',
				to: 'sales',
				url: 'https://sales.staging.example.com',
				expiresAt: end
			}
		});
		return mount(Nav, {
			target,
			props: {
				model: {
					workspace: { name: 'Sales', handle: 'sales', logo: null, switch: null },
					user: { name: 'Ada', email: 'ada@example.test', role: 'Administrator' },
					sections: [],
					utilities: []
				},
				t: (key: string) => copy[key] ?? key,
				mobile: language === 'zh-SG',
				member,
				notice,
				on_navigate: () => {},
				on_sign_out: () => Effect.void
			}
		});
	};
	const banner = () => target.querySelector<HTMLElement>('[data-shell-notice]');
	await page.viewport(320, 700);
	target.classList.add('dark');
	let view = show('zh-SG', 'one');
	try {
		await expect
			.element(
				page.getByText(
					'工作区已从“old-name”更名为“sales”。请将书签更新为 https://sales.staging.example.com。'
				)
			)
			.toBeVisible();
		expect(banner()?.textContent).not.toContain('Workspace renamed');
		expect(target.scrollWidth).toBeLessThanOrEqual(target.clientWidth);
		await page.getByRole('button', { name: '关闭' }).click();
		expect(banner()).toBeNull();
		await unmount(view);
		await page.viewport(1280, 800);
		target.classList.remove('dark');
		view = show('en', 'one');
		expect(banner()).toBeNull();
		await unmount(view);
		view = show('en', 'two');
		await expect
			.element(
				page.getByText(
					'Workspace renamed from old-name to sales. Update your bookmark to https://sales.staging.example.com.'
				)
			)
			.toBeVisible();
		target.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.focus();
		await userEvent.keyboard('{Enter}');
		expect(banner()).toBeNull();
		await unmount(view);
		view = show('en', 'one', Date.now() + 600);
		expect(banner()).not.toBeNull();
		await expect.poll(banner).toBeNull();
	} finally {
		await unmount(view);
		target.remove();
		for (const id of ['one', 'two']) localStorage.removeItem(`fuselage.rename:sales:${id}`);
		await dispose();
		await page.viewport(1200, 900);
	}
});
