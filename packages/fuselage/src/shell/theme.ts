// The member record is authoritative. fuselage.theme is the before-paint cache and the signed-out choice.
import { Effect, Schema } from 'effect';
import { APPEARANCES } from '../decl/preferences.ts';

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
	document.documentElement.classList.toggle('dark', dark);
	document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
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
