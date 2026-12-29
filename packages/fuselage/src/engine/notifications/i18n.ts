// Localization helpers for notices: accepts plain strings, bare declared catalogue keys, or `{ key, values }`
// payloads built with `msg()`, renders a readable fallback for storage, and re-renders per recipient/viewer locale.
import { Schema } from 'effect';
import { LocalizedMessagePayload, type NoticeI18n } from '../../protocol/schema.ts';
import { fill_message, workspace_text } from '../../shell/i18n.ts';
import { SHELL_ZH } from '../../shell/i18n-zh.ts';

export const NoticeTextSchema = Schema.Union([Schema.String, LocalizedMessagePayload]);
export type NoticeText = typeof NoticeTextSchema.Type;

type NoticeManifest = {
	readonly messages?: { readonly [key: string]: string } | undefined;
	readonly locales?: { readonly [locale: string]: { readonly [key: string]: string } } | undefined;
	readonly workspace: { readonly locale: string };
};

/** Resolves a `LocalizedMessagePayload` against `manifest`'s base and locale catalogues plus framework copy. */
export function formatNoticeMessage(
	manifest: NoticeManifest,
	locale: string | null | undefined,
	payload: LocalizedMessagePayload
): string {
	const resolvedLocale = locale ?? manifest.workspace.locale;
	const catalog = workspace_text(manifest.messages, manifest.locales, resolvedLocale);
	const framework = resolvedLocale.toLowerCase().startsWith('zh') ? SHELL_ZH : undefined;
	const lookup = (key: string) =>
		catalog[key] ?? framework?.[key] ?? manifest.messages?.[key] ?? key;
	const template = lookup(payload.key);
	const keySet = payload.keys === undefined ? undefined : new Set(payload.keys);
	const values =
		payload.values === undefined || keySet === undefined
			? payload.values
			: Object.fromEntries(
					Object.entries(payload.values).map(([name, val]) => [
						name,
						typeof val === 'string' && keySet.has(name) ? lookup(val) : val
					])
				);
	return fill_message(template, values);
}

/**
 * Normalizes an authored `NoticeText` into its stored fallback text (the base catalogue's) plus an optional
 * `LocalizedMessagePayload` when the input is a `{ key, values }` payload or a bare declared key in `manifest.messages`.
 */
export function normalizeNoticeText(
	manifest: NoticeManifest,
	value: NoticeText
): { readonly text: string; readonly payload?: LocalizedMessagePayload } {
	if (typeof value === 'string') {
		if (manifest.messages !== undefined && Object.hasOwn(manifest.messages, value)) {
			const payload: LocalizedMessagePayload = { key: value };
			return { text: formatNoticeMessage(manifest, 'en', payload), payload };
		}
		return { text: value };
	}
	return { text: formatNoticeMessage(manifest, 'en', value), payload: value };
}

/** Renders a stored notice's text in `locale` when `payload` is present, else returns the stored `fallback`. */
export function renderNoticeText(
	manifest: NoticeManifest,
	locale: string | null | undefined,
	fallback: string,
	payload?: LocalizedMessagePayload
): string {
	return payload === undefined ? fallback : formatNoticeMessage(manifest, locale, payload);
}

/** Renders a `NoticeI18n` bundle over stored `(title, body, label)` for one recipient's locale. */
export function renderNoticeForLocale(
	manifest: NoticeManifest,
	locale: string | null | undefined,
	stored: {
		readonly title: string;
		readonly body: string | null;
		readonly label?: string | undefined;
	},
	i18n?: NoticeI18n | null
): { readonly title: string; readonly body: string | null; readonly label?: string } {
	const title = renderNoticeText(manifest, locale, stored.title, i18n?.title);
	const body =
		stored.body === null ? null : renderNoticeText(manifest, locale, stored.body, i18n?.body);
	const label =
		stored.label === undefined
			? undefined
			: renderNoticeText(manifest, locale, stored.label, i18n?.label);
	return label === undefined ? { title, body } : { title, body, label };
}
