// The shell's copy in each framework locale. English is the key itself and Chinese is written out here.
// The member record owns the language choice; fuselage.locale caches it before boot and serves signed-out pages.
import { Effect, Result } from 'effect';
import {
	UI_TEXT,
	ui_messages_for,
	ui_text_for,
	use_ui_zh,
	type UiTextKey
} from '@norbital-ai/ui/i18n';
import { PERSONAL_LOCALES } from '../decl/preferences.ts';
import { resolveViewerLocale } from './locale.kernel.ts';

export const LOCALES = PERSONAL_LOCALES;
/** Whether Fuselage ships built-in framework translations for this locale (`en`, `zh`, and their subtags). */
export const is_native_locale = (locale: string): boolean => {
	const base = locale.trim().toLowerCase().split('-')[0] ?? '';
	return base === 'en' || base === 'zh';
};
const LANGUAGE_OVERRIDES: { readonly [code: string]: string } = { en: 'English', zh: '中文' };
/** A BCP-47 language tag's native endonym (e.g. `'en'` → `'English'`, `'zh'` → `'中文'`, `'ja'` → `'日本語'`). */
export function languageLabel(code: string): string {
	const trimmed = code.trim();
	if (trimmed === '') return code;
	const override = LANGUAGE_OVERRIDES[trimmed.toLowerCase()];
	if (override !== undefined) return override;
	const resolved = Result.try({
		try: () => {
			const display = new Intl.DisplayNames([trimmed], { type: 'language' }).of(trimmed);
			if (display === undefined || display.trim() === '') return trimmed;
			return display.charAt(0).toLocaleUpperCase(trimmed) + display.slice(1);
		},
		catch: () => trimmed
	});
	return Result.isSuccess(resolved) ? resolved.success : trimmed;
}
const CHOICE = 'fuselage.locale';

const browserLanguages = (): readonly string[] => {
	if (typeof navigator === 'undefined') return [];
	if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
		return navigator.languages;
	}
	return typeof navigator.language === 'string' && navigator.language !== ''
		? [navigator.language]
		: [];
};

/**
 * The viewer's chosen locale: explicit stored choice, else the first matching browser language
 * among the workspace's declared languages, else the workspace's default locale. Storage may be
 * absent or refuse (a private window).
 */
export function chosenLocale(
	workspace: string,
	available: readonly string[] = [workspace, ...LOCALES]
): string {
	const stored = Result.getOrElse(
		Result.try({
			try: () => localStorage.getItem(CHOICE),
			catch: (cause) => ({ _tag: 'LocaleStorageFailed' as const, cause })
		}),
		() => null
	);
	return resolveViewerLocale(stored, browserLanguages(), workspace, available);
}
/** Keeps the viewer's choice in this browser, where `chosenLocale` reads it. */
export const storeLocale = (locale: string): Effect.Effect<void> =>
	Effect.try({
		try: () => localStorage.setItem(CHOICE, locale),
		catch: (cause) => ({ _tag: 'LocaleStorageFailed' as const, cause })
	}).pipe(
		Effect.tapError((error) => Effect.logWarning('Failed to persist locale preference', error)),
		Effect.catch(() => Effect.void)
	);

/** Handle text keeps repeated separators and leading/trailing whitespace exactly as authored. */
export const handle_words = (value: string): string => value.replaceAll('_', ' ');
/** Agent names uppercase their first character, including a leading Unicode letter. */
export const humanise = (value: string): string =>
	handle_words(value).replace(/^./, (character) => character.toUpperCase());
/** Native form labels and verbs uppercase an initial ASCII word character only. */
export const humanise_word = (value: string): string =>
	handle_words(value).replace(/^\w/, (character) => character.toUpperCase());

/** How long ago `at` was, in its largest whole unit (`3 minutes ago`, `now`). */
export const time_ago = (at: string, locale?: Intl.LocalesArgument): string => {
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }),
		seconds = Math.round((Date.parse(at) - Date.now()) / 1000);
	const units: readonly [Intl.RelativeTimeFormatUnit, number][] = [
		['day', 86_400],
		['hour', 3_600],
		['minute', 60]
	];
	const unit = units.find(([, size]) => Math.abs(seconds) >= size);
	return unit === undefined
		? relative.format(0, 'second')
		: relative.format(Math.round(seconds / unit[1]), unit[0]);
};
export const BRIEF_TIMESTAMP = { dateStyle: 'medium', timeStyle: 'short' } as const;
/** Native display semantics: the runtime locale remains the default, and invalid text reads as Invalid Date. */
export const date_time = (
	value: string,
	locale?: Intl.LocalesArgument,
	options?: Intl.DateTimeFormatOptions
): string => new Date(value).toLocaleString(locale, options);
/** Both shell USD views retain Intl's runtime locale and currency defaults; session costs show up to four decimals. */
export const usd = (value: number, maximum_fraction_digits?: number): string =>
	new Intl.NumberFormat(undefined, {
		style: 'currency',
		currency: 'USD',
		...(maximum_fraction_digits === undefined
			? {}
			: { maximumFractionDigits: maximum_fraction_digits })
	}).format(value);

let shellZh: { readonly [key: string]: string } = {};
/** The shell's Chinese copy once `use_framework_zh` has it; none before. */
export const shell_zh = (): { readonly [key: string]: string } => shellZh;
/** Makes the framework's Chinese copy (the shell's and `@norbital-ai/ui`'s) the one its lookups answer with. */
export const use_framework_zh = (
	shell: { readonly SHELL_ZH: { readonly [key: string]: string } },
	ui: Parameters<typeof use_ui_zh>[0]
): void => {
	shellZh = shell.SHELL_ZH;
	use_ui_zh(ui);
};
/** Fetches the framework's Chinese copy: only a page in a Chinese locale downloads it. */
export const load_framework_zh = (): Promise<void> =>
	Promise.all([import('./i18n-zh.ts'), import('@norbital-ai/ui/i18n-zh')]).then(([shell, ui]) =>
		use_framework_zh(shell, ui)
	);

/** The framework copy of a locale (none for English: the key is the text). */
export const framework_text = (locale: string): { readonly [key: string]: string } => ({
	...(locale.toLowerCase().startsWith('zh') ? shellZh : {}),
	...ui_messages_for(locale)
});

const isUiTextKey = (key: string): key is UiTextKey => Object.hasOwn(UI_TEXT, key);

/** Every framework message key (Fuselage shell, `@norbital-ai/ui` views, and `ui.<UiTextKey>` chrome). */
export const framework_keys = (): readonly string[] => [
	...Object.keys(shellZh),
	...Object.keys(ui_messages_for('zh')),
	...Object.keys(UI_TEXT).map((key) => `ui.${key}`)
];

/** `@norbital-ai/ui` chrome copy in a locale, with workspace `ui.<key>` overrides taking precedence. */
export function ui_text_with_overrides(
	locale: string,
	workspace_messages: { readonly [key: string]: string }
): Partial<Record<UiTextKey, string>> {
	const merged: Partial<Record<UiTextKey, string>> = { ...ui_text_for(locale) };
	for (const key of Object.keys(UI_TEXT)) {
		if (!isUiTextKey(key)) continue;
		const override = workspace_messages[`ui.${key}`];
		if (override !== undefined) merged[key] = override;
	}
	return merged;
}

/** Puts `values` in a catalogue text's `{name}` placeholders; one without a value stays as written. */
export const fill_message = (
	template: string,
	values: { readonly [name: string]: string | number } = {}
): string =>
	template.replace(/\{([a-zA-Z0-9_]+)\}/g, (token, name: string) =>
		Object.hasOwn(values, name) ? String(values[name]) : token
	);

/** The workspace's base copy with the viewer's locale over it (`zh-SG` falls back to `zh`). */
export function workspace_text(
	base: { readonly [key: string]: string } | undefined,
	locales: { readonly [locale: string]: { readonly [key: string]: string } } | undefined,
	locale: string
): { readonly [key: string]: string } {
	const tag = locale.toLowerCase(),
		overlay = locales?.[tag] ?? locales?.[tag.split('-')[0] ?? tag];
	return { ...base, ...overlay };
}
