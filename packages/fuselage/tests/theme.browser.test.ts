/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { Button, Surface } from '@norbital-ai/ui';
import { bind_viewport } from '@norbital-ai/ui/behaviors';
import { ConceptIcon } from '@norbital-ai/ui/brand';
import { mount_edge } from '@norbital-ai/ui/effect';
import { cdp, page } from 'vitest/browser';
import {
	theme_css,
	WORKSPACE_THEME_STYLE_ID,
	type WorkspaceThemeDataType
} from '../src/decl/theme.ts';
import ThemeSettings from '../src/shell/settings/ThemeSettings.svelte';
import { applyTheme, applyWorkspaceTheme, workspaceThemeStorageKey } from '../src/shell/theme.ts';
import './support/shell.css';

it('applies workspace colour, font and radius overrides to native controls in both modes', async () => {
	const root = document.documentElement;
	const wasDark = root.classList.contains('dark');
	const target = document.body.appendChild(document.createElement('div'));
	const pointer = document.body.appendChild(document.createElement('div'));
	pointer.dataset.testid = 'theme-pointer-boundary';
	pointer.style.cssText = 'position:fixed;right:0;bottom:0;width:16px;height:16px';
	const style = document.head.appendChild(document.createElement('style'));
	style.textContent = theme_css({
		light: {
			primary: '#124c8c',
			'primary-foreground': '#ffffff',
			'font-sans': 'Arial, sans-serif',
			radius: '1rem'
		},
		dark: { primary: '#9cc4ff', 'primary-foreground': '#101218', radius: '0rem' }
	});
	const view = mount(Button, {
		target,
		props: { children: createRawSnippet(() => ({ render: () => '<span>Action</span>' })) }
	});
	try {
		// A previous browser test can leave the pointer over this newly mounted button.
		await page.getByTestId('theme-pointer-boundary').hover();
		root.classList.remove('dark');
		const button = target.querySelector('button');
		if (button === null) throw new Error('Missing native button');
		await expect.poll(() => getComputedStyle(button).backgroundColor).toBe('rgb(18, 76, 140)');
		expect(getComputedStyle(button).color).toBe('rgb(255, 255, 255)');
		expect(getComputedStyle(button).borderRadius).toBe('8px');
		expect(getComputedStyle(button).fontFamily).toContain('Arial');
		root.classList.add('dark');
		await expect.poll(() => getComputedStyle(button).backgroundColor).toBe('rgb(156, 196, 255)');
		expect(getComputedStyle(button).color).toBe('rgb(16, 18, 24)');
		expect(getComputedStyle(button).borderRadius).toBe('0px');
	} finally {
		await unmount(view);
		target.remove();
		pointer.remove();
		style.remove();
		root.classList.toggle('dark', wasDark);
	}
});

it('applies high-level palette, accent and radius knobs to Surface and Button across light and dark modes', async () => {
	const root = document.documentElement;
	const wasDark = root.classList.contains('dark');
	const target = document.body.appendChild(document.createElement('div'));
	const style = document.head.appendChild(document.createElement('style'));
	style.textContent = theme_css({ palette: 'neutral', accent: 'emerald', radius: 'sharp' });
	const view = mount(Surface, {
		target,
		props: {
			tone: 'card',
			padding: 'sm',
			children: createRawSnippet(() => ({ render: () => '<span>Card</span>' }))
		}
	});
	try {
		root.classList.remove('dark');
		const surface = target.querySelector<HTMLElement>('[data-surface="card"]');
		if (surface === null) throw new Error('Missing Surface');
		await expect.poll(() => getComputedStyle(surface).backgroundColor).toBe('rgb(255, 255, 255)');
		expect(getComputedStyle(surface).borderRadius).toBe('4px');
		root.classList.add('dark');
		await expect.poll(() => getComputedStyle(surface).backgroundColor).toBe('rgb(18, 21, 28)');
		expect(getComputedStyle(surface).borderRadius).toBe('4px');
	} finally {
		await unmount(view);
		target.remove();
		style.remove();
		root.classList.toggle('dark', wasDark);
	}
});

it('keeps a compact desktop button and gives the same action a thumb-sized target on touch', async () => {
	const touch = (enabled: boolean) => cdp().send('Emulation.setTouchEmulationEnabled', { enabled });
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Button, {
		target,
		props: { size: 'icon', 'aria-label': 'Add' }
	});
	try {
		const button = target.querySelector('button');
		if (button === null) throw new Error('Missing button');
		expect(button.offsetHeight).toBe(32);
		const coarse = matchMedia('(pointer: coarse)');
		let changes = 0;
		coarse.addEventListener('change', () => changes++);
		await touch(true);
		await expect.poll(() => button.offsetHeight).toBeGreaterThanOrEqual(36);
		// Only this query and the desktop fixture's touch detector can relay the switch.
		expect(changes).toBeLessThanOrEqual(2);
		expect(button.offsetWidth).toBeGreaterThanOrEqual(36);
		expect(getComputedStyle(document.documentElement).touchAction).toBe('pan-x pan-y');
		// Non-interactive content also inherits pan-x pan-y from the base layer to block double-tap and browser pinch zoom,
		// while explicit touch-none surfaces still override cleanly.
		const plain = target.appendChild(document.createElement('p'));
		plain.textContent = 'Double tap should not zoom';
		const canvas = target.appendChild(document.createElement('div'));
		canvas.className = 'touch-none';
		expect(getComputedStyle(plain).touchAction).toBe('pan-x pan-y');
		expect(getComputedStyle(canvas).touchAction).toBe('none');
	} finally {
		await touch(false);
		await unmount(view);
		target.remove();
	}
});

it('locks Safari browser pinch-zoom gestures via bind_viewport and releases cleanly on unmount', () => {
	const stop = bind_viewport()(document.documentElement);
	try {
		const start = new Event('gesturestart', { cancelable: true });
		document.dispatchEvent(start);
		expect(start.defaultPrevented).toBe(true);
		const change = new Event('gesturechange', { cancelable: true });
		document.dispatchEvent(change);
		expect(change.defaultPrevented).toBe(true);
	} finally {
		stop?.();
	}
	const after = new Event('gesturestart', { cancelable: true });
	document.dispatchEvent(after);
	expect(after.defaultPrevented).toBe(false);
});

it('previews runtime theme edits live in Organization → Appearance, saves, caches, and resets cleanly', async () => {
	const runtime = ManagedRuntime.make(Layer.empty);
	const dispose = mount_edge(runtime);
	const target = document.body.appendChild(document.createElement('div'));
	const saves: Record<string, unknown>[] = [];
	const callbacks: (WorkspaceThemeDataType | null)[] = [];
	applyWorkspaceTheme(null);
	const clickSelector = async (selector: string) => {
		const el = target.querySelector<HTMLElement>(selector);
		if (el === null) throw new Error(`Missing element ${selector}`);
		el.click();
		await tick();
	};
	const view = mount(ThemeSettings, {
		target,
		props: {
			t: (key: string) => key,
			savedTheme: null,
			on_save: (input: { [key: string]: import('../src/decl/values.ts').Json | undefined }) =>
				Effect.sync(() => {
					saves.push(input);
					if (Object.keys(input).length === 1 && input['reset'] === true) return null;
					const { reset: _r, ...rest } = input;
					return Object.fromEntries(
						Object.entries(rest).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
					);
				}),
			on_theme_change: (next: WorkspaceThemeDataType | null) => {
				callbacks.push(next);
			}
		}
	});
	try {
		// Clicking the Ocean Blue preset previews immediately in <head> without persisting to localStorage yet,
		// and updates both --chart-1 on the preview trend line and custom ConceptIcon accents inside nested .dark scrims.
		const darkScrim = target.appendChild(document.createElement('div'));
		darkScrim.className = 'dark';
		const iconView = mount(ConceptIcon, { target: darkScrim, props: { name: 'workspace' } });
		try {
			await clickSelector('[data-theme-preset="ocean"]');
			await expect
				.poll(() => document.getElementById(WORKSPACE_THEME_STYLE_ID)?.textContent ?? '')
				.toContain('--brand:#1467a6;');
			expect(document.getElementById(WORKSPACE_THEME_STYLE_ID)?.textContent ?? '').toContain(
				'--chart-1:#1467a6;'
			);
			const chartPath = target.querySelector<SVGPathElement>('[data-theme-preview] svg path');
			const iconAccent = darkScrim.querySelector<SVGGElement>('[data-concept-icon="workspace"] g');
			if (chartPath === null || iconAccent === null)
				throw new Error('Missing preview chart path or ConceptIcon accent group');
			await expect.poll(() => getComputedStyle(chartPath).stroke).not.toBe('rgb(255, 142, 36)');
			await expect.poll(() => getComputedStyle(iconAccent).stroke).not.toBe('rgb(255, 142, 36)');
			expect(localStorage.getItem(workspaceThemeStorageKey())).toBeNull();
		} finally {
			await unmount(iconView);
			darkScrim.remove();
		}

		// Switching Surface palette or Brand accent after a rich preset clears conflicting preset token overrides
		await clickSelector('[data-theme-preset="forest"]');
		await expect
			.poll(() => document.getElementById(WORKSPACE_THEME_STYLE_ID)?.textContent ?? '')
			.toContain('--primary:#166534;');
		await clickSelector('[data-theme-palette="crisp"]');
		await expect
			.poll(() => document.getElementById(WORKSPACE_THEME_STYLE_ID)?.textContent ?? '')
			.toContain('--background:#ffffff;');
		await clickSelector('[data-theme-accent="rose"]');
		await expect
			.poll(() => document.getElementById(WORKSPACE_THEME_STYLE_ID)?.textContent ?? '')
			.not.toContain('--primary:#166534;');

		// Discard restores default cleanly
		await clickSelector('[data-theme-discard]');
		await expect.poll(() => document.getElementById(WORKSPACE_THEME_STYLE_ID)).toBeNull();

		// Select Crisp palette + custom accent and Save -> persists to on_save + localStorage cache
		await clickSelector('[data-theme-palette="crisp"]');
		await clickSelector('[data-theme-accent="emerald"]');
		await clickSelector('[data-theme-save]');
		await expect.poll(() => saves.length).toBe(1);
		expect(saves[0]).toMatchObject({ reset: true, palette: 'crisp', accent: 'emerald' });
		expect(callbacks.at(-1)).toEqual({ palette: 'crisp', accent: 'emerald' });
		expect(localStorage.getItem(workspaceThemeStorageKey())).toContain('--background:#ffffff;');

		// Reset to default clears <style> and localStorage cache
		await clickSelector('[data-theme-reset-default]');
		await expect.poll(() => saves.length).toBe(2);
		expect(saves[1]).toEqual({ reset: true });
		expect(document.getElementById(WORKSPACE_THEME_STYLE_ID)).toBeNull();
		expect(localStorage.getItem(workspaceThemeStorageKey())).toBeNull();

		// Live preview reacts immediately to Light/Dark mode toggle, preview tab switches, and dark token edits
		const preview = target.querySelector<HTMLElement>('[data-theme-preview]');
		if (preview === null) throw new Error('Missing preview canvas');
		await clickSelector('[data-theme-token-mode="light"]');
		await expect.poll(() => getComputedStyle(preview).backgroundColor).toBe('rgb(253, 253, 252)');
		await clickSelector('[data-theme-token-mode="dark"]');
		await expect.poll(() => getComputedStyle(preview).backgroundColor).toBe('rgb(8, 9, 10)');

		// Preview tabs genuinely switch rendered widgets
		expect(target.querySelector('[data-theme-preview-view="overview"]')).not.toBeNull();
		await clickSelector('[data-theme-preview-tab="board"]');
		expect(target.querySelector('[data-theme-preview-view="board"]')).not.toBeNull();
		await clickSelector('[data-theme-preview-tab="table"]');
		expect(target.querySelector('[data-theme-preview-view="table"]')).not.toBeNull();

		// Editing a dark token in the Tokens inspector immediately updates the dark preview canvas
		await clickSelector('[data-theme-inspector="tokens"]');
		const surfacesBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
			b.textContent?.includes('Surfaces & text')
		);
		if (surfacesBtn === undefined) throw new Error('Missing Surfaces & text group');
		surfacesBtn.click();
		await tick();
		const bgInput = target.querySelector<HTMLInputElement>('[data-theme-token="dark.background"]');
		if (bgInput === null) throw new Error('Missing dark.background input');
		bgInput.value = '#101820';
		bgInput.dispatchEvent(new Event('input', { bubbles: true }));
		await tick();
		await expect.poll(() => getComputedStyle(preview).backgroundColor).toBe('rgb(16, 24, 32)');
	} finally {
		await unmount(view);
		await dispose();
		await runtime.dispose();
		target.remove();
		applyWorkspaceTheme(null);
	}
});

it('dispatches fuselage:theme and syncs a single meta theme-color across light/dark and workspace themes', () => {
	const root = document.documentElement;
	const wasDark = root.classList.contains('dark');
	const metaLight = document.createElement('meta');
	metaLight.name = 'theme-color';
	metaLight.media = '(prefers-color-scheme: light)';
	metaLight.content = '#fdfdfc';
	const metaDark = document.createElement('meta');
	metaDark.name = 'theme-color';
	metaDark.media = '(prefers-color-scheme: dark)';
	metaDark.content = '#08090a';
	document.head.append(metaLight, metaDark);
	let events = 0;
	const onTheme = () => {
		events++;
	};
	window.addEventListener('fuselage:theme', onTheme);
	try {
		root.classList.remove('dark');
		applyTheme('light', false);
		expect(events).toBe(0);
		applyTheme('dark', false);
		expect(events).toBe(1);
		applyTheme('dark', false);
		expect(events).toBe(1);
		applyTheme('light', false);
		expect(events).toBe(2);

		applyWorkspaceTheme(
			{ light: { background: '#f0f5fa' }, dark: { background: '#08111b' } },
			{ persist: false }
		);
		const metasLight = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
		expect(metasLight.length).toBe(1);
		expect(metasLight[0]?.hasAttribute('media')).toBe(false);
		expect(metasLight[0]?.content).toBe('#f0f5fa');

		applyTheme('dark', false);
		const metasDark = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
		expect(metasDark.length).toBe(1);
		expect(metasDark[0]?.content).toBe('#08111b');
	} finally {
		window.removeEventListener('fuselage:theme', onTheme);
		applyWorkspaceTheme(null, { persist: false });
		for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.remove();
		root.classList.toggle('dark', wasDark);
	}
});
