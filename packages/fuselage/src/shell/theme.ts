// The member record is authoritative. fuselage.theme is the before-paint cache and the signed-out choice.
import { Effect, Schema } from 'effect';
import { APPEARANCES } from '../decl/preferences.ts';
import { theme_css, WORKSPACE_THEME_STYLE_ID, type WorkspaceThemeDataType } from '../decl/theme.ts';
import { base } from './nav.ts';

class ThemeStorageFailed extends Schema.TaggedError<ThemeStorageFailed>()('ThemeStorageFailed', {
	cause: Schema.Defect()
}) {}

export const THEMES = APPEARANCES;
export type Theme = (typeof THEMES)[number];
const KEY = 'fuselage.theme';

/** Reads the stored theme preference synchronously so the shell initializes without flashing system mode. */
export function readStoredThemeSync(): Theme {
	if (typeof localStorage === 'undefined') return 'system';
	try {
		const value = localStorage.getItem(KEY);
		if (value === 'light' || value === 'dark' || value === 'system') return value;
	} catch {
		// fuselage-check:allow empty-catch -- localStorage may throw in private browsing or restricted iframes
	}
	return 'system';
}

/** Remembers the choice; a denied storage write does not prevent this load switching. */
export const storeTheme = (theme: Theme): Effect.Effect<void> =>
	Effect.try({
		try: () => {
			if (theme === 'system') localStorage.removeItem(KEY);
			else localStorage.setItem(KEY, theme);
		},
		catch: (cause) => new ThemeStorageFailed({ cause })
	}).pipe(
		Effect.tapError((error) => Effect.logWarning('Failed to store theme preference', error)),
		Effect.catch(() => Effect.void)
	);
const SURFACE_LIGHT = '#fdfdfc';
const SURFACE_DARK = '#08090a';

function resolveThemeColor(dark: boolean): string {
	const fallback = dark ? SURFACE_DARK : SURFACE_LIGHT;
	if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
	const root = document.documentElement;
	const customBg = getComputedStyle(root).getPropertyValue('--background').trim();
	if (customBg !== '') return customBg;
	const computedBg = getComputedStyle(root).backgroundColor.trim();
	if (computedBg !== '' && computedBg !== 'transparent' && computedBg !== 'rgba(0, 0, 0, 0)') {
		return computedBg;
	}
	return fallback;
}

/** Syncs a single `<meta name="theme-color">` to the active document background (including workspace themes). */
export function syncThemeColor(): void {
	if (typeof document === 'undefined') return;
	const dark = document.documentElement.classList.contains('dark');
	const color = resolveThemeColor(dark);
	const metas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
	let target = metas[0] ?? null;
	for (let i = 1; i < metas.length; i++) {
		metas[i]?.remove();
	}
	if (target === null && document.head !== null) {
		target = document.createElement('meta');
		target.name = 'theme-color';
		document.head.appendChild(target);
	}
	if (target !== null) {
		target.removeAttribute('media');
		target.setAttribute('content', color);
	}
}

/** Sets `.dark`, native colour scheme and mobile status-bar `theme-color` on the document. */
export function applyTheme(theme: Theme, systemDark: boolean): void {
	const dark = theme === 'dark' || (theme === 'system' && systemDark);
	const wasDark = document.documentElement.classList.contains('dark');
	document.documentElement.classList.toggle('dark', dark);
	document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
	syncThemeColor();
	if (dark !== wasDark && typeof window !== 'undefined')
		window.dispatchEvent(new Event('fuselage:theme'));
}

const WORKSPACE_THEME_PREFIX = 'fuselage.workspace.theme:';

/** Storage key for the compiled runtime workspace theme CSS, scoped to this workspace's base path. */
export const workspaceThemeStorageKey = (): string => `${WORKSPACE_THEME_PREFIX}${base()}`;

function writeWorkspaceThemeCss(css: string): void {
	if (typeof document === 'undefined') return;
	const existing = document.getElementById(WORKSPACE_THEME_STYLE_ID);
	let changed = false;
	if (css === '') {
		if (existing !== null) {
			existing.remove();
			changed = true;
		}
	} else if (existing instanceof HTMLStyleElement) {
		if (existing.textContent !== css) {
			existing.textContent = css;
			changed = true;
		}
	} else {
		const style = document.createElement('style');
		style.id = WORKSPACE_THEME_STYLE_ID;
		style.textContent = css;
		document.head.appendChild(style);
		changed = true;
	}
	syncThemeColor();
	if (changed && typeof window !== 'undefined') window.dispatchEvent(new Event('fuselage:theme'));
}

/**
 * Applies a runtime workspace theme directly to `<head>` (`#fuselage-runtime-theme`).
 * When `persist` is true (default), also caches the compiled CSS in `localStorage` so repeat and uncached
 * loads paint themed synchronously before first paint with zero extra network round-trips.
 */
export function applyWorkspaceTheme(
	theme: WorkspaceThemeDataType | null | undefined,
	options: { readonly persist?: boolean } = {}
): void {
	const css = theme_css(theme);
	writeWorkspaceThemeCss(css);
	if (options.persist === false || typeof localStorage === 'undefined') return;
	try {
		const key = workspaceThemeStorageKey();
		if (css === '') localStorage.removeItem(key);
		else localStorage.setItem(key, css);
	} catch {
		// fuselage-check:allow empty-catch -- localStorage is an optional before-paint cache and may throw in private browsing
	}
}

/** Previews an uncommitted theme draft in `<head>` without touching `localStorage`. */
export const previewWorkspaceTheme = (theme: WorkspaceThemeDataType | null | undefined): void =>
	applyWorkspaceTheme(theme, { persist: false });

/** Keeps open tabs in sync immediately when another tab saves or resets the workspace theme. */
export function subscribeWorkspaceThemeStorage(): () => void {
	if (typeof window === 'undefined') return () => {};
	const key = workspaceThemeStorageKey();
	const onStorage = (event: StorageEvent) => {
		if (event.key !== key) return;
		writeWorkspaceThemeCss(event.newValue ?? '');
	};
	window.addEventListener('storage', onStorage);
	return () => window.removeEventListener('storage', onStorage);
}
