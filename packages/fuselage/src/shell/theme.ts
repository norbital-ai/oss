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

/** The stored choice; storage may be absent or refuse (a private window). */
export const storedTheme: Effect.Effect<Theme> = Effect.try({
	try: () => localStorage.getItem(KEY),
	catch: (cause) => new ThemeStorageFailed({ cause })
}).pipe(
	Effect.flatMap((value) =>
		value === null
			? Effect.succeed('system' as const)
			: Schema.decodeUnknownEffect(Schema.Literals(THEMES))(value)
	),
	Effect.tapError((error) =>
		Effect.logWarning('Failed to read stored theme; using system default', error)
	),
	Effect.catch(() => Effect.succeed('system' as const))
);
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

/** Sets `.dark`, native colour scheme and mobile status-bar `theme-color` on the document. */
export function applyTheme(theme: Theme, systemDark: boolean): void {
	const dark = theme === 'dark' || (theme === 'system' && systemDark);
	const wasDark = document.documentElement.classList.contains('dark');
	document.documentElement.classList.toggle('dark', dark);
	document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
	if (dark !== wasDark && typeof window !== 'undefined')
		window.dispatchEvent(new Event('fuselage:theme'));
	const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
	if (metas.length === 0) return;
	const active = dark ? SURFACE_DARK : SURFACE_LIGHT;
	for (const meta of metas) {
		const media = meta.getAttribute('media');
		if (theme === 'system') {
			if (media?.includes('dark')) meta.content = SURFACE_DARK;
			else if (media?.includes('light')) meta.content = SURFACE_LIGHT;
			else meta.content = active;
		} else {
			meta.content = active;
		}
	}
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
