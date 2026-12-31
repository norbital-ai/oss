// What the bell does with a member's notices: everything one speaker says about one record reads as one line, and each
// line names its speaker, the workspace's apps (business) or the platform running it (system).
import type { LocalizedMessagePayload, NoticeLink, NoticeRow } from '../protocol/schema.ts';
import { fill_message } from './i18n.ts';

const renderLocalizedPayload = (
	fallback: string,
	t: (key: string) => string,
	payload?: LocalizedMessagePayload
): string => {
	if (payload === undefined) return fallback;
	const template = t(payload.key);
	const keySet = payload.keys === undefined ? undefined : new Set(payload.keys);
	const translatedValue =
		payload.values !== undefined &&
		keySet !== undefined &&
		Object.entries(payload.values).some(
			([name, val]) => typeof val === 'string' && keySet.has(name) && t(val) !== val
		);
	if (template === payload.key && !translatedValue) return fallback;
	const values =
		payload.values === undefined || keySet === undefined
			? payload.values
			: Object.fromEntries(
					Object.entries(payload.values).map(([name, val]) => [
						name,
						typeof val === 'string' && keySet.has(name) ? t(val) : val
					])
				);
	return fill_message(template, values);
};

/** Resolves a notice row's localized title, body, and link label against the active locale translator. */
export const localizeNotice = (row: NoticeRow, t: (key: string) => string): NoticeRow => {
	const i18n = row.i18n;
	if (i18n === undefined || i18n === null) return row;
	const title = renderLocalizedPayload(row.title, t, i18n.title);
	const body = row.body === null ? null : renderLocalizedPayload(row.body, t, i18n.body);
	const link =
		row.link === null || row.link.label === undefined || i18n.label === undefined
			? row.link
			: { ...row.link, label: renderLocalizedPayload(row.link.label, t, i18n.label) };
	return { ...row, title, body, link };
};

export type NoticeGroup = {
	readonly key: string;
	readonly source: NoticeRow['source'];
	/** Newest first. */
	readonly rows: readonly NoticeRow[];
	readonly unread: readonly string[];
};
const linkKey = (link: NoticeLink | null, id: string): string => {
	if (link === null) return id;
	if ('model' in link) return `${link.model}/${link.id}`;
	if ('path' in link) return `path:${link.path}`;
	return `url:${link.url}`;
};
/** `rows` newest first, as the inbox answers them: the lines keep that order by their newest notice. */
export const groupNotices = (rows: readonly NoticeRow[]): readonly NoticeGroup[] =>
	[...Map.groupBy(rows, (row) => `${row.source}:${linkKey(row.link, row.id)}`)].flatMap(
		([key, rows]) =>
			rows[0] === undefined
				? []
				: [
						{
							key,
							source: rows[0].source,
							rows,
							unread: rows.filter((row) => !row.read).map((row) => row.id)
						}
					]
	);

const INLINE_URL = /https?:\/\/[^\s<>()]+/i;
export const hasNoticeUrl = (text: string): boolean => INLINE_URL.test(text);

const MINUTE = 60_000,
	HOUR = 60 * MINUTE,
	DAY = 24 * HOUR;
/** How long ago, in the fewest characters: `now`, `5m`, `3h`, `2d`, `6w` (localized through `t` when supplied). */
export const noticeAge = (
	at: string,
	now: number,
	t: (key: string) => string = (key) => key
): string => {
	const since = now - Date.parse(at);
	if (since < MINUTE) return t('now');
	if (since < HOUR) return t('{n}m').replace('{n}', String(Math.floor(since / MINUTE)));
	if (since < DAY) return t('{n}h').replace('{n}', String(Math.floor(since / HOUR)));
	if (since < 7 * DAY) return t('{n}d').replace('{n}', String(Math.floor(since / DAY)));
	return t('{n}w').replace('{n}', String(Math.floor(since / (7 * DAY))));
};
