// What the bell does with a member's notices: everything one speaker says about one record reads as one line, and each
// line names its speaker, the workspace's apps (business) or the platform running it (system).
import type { NoticeLink, NoticeRow } from '../protocol/schema.ts';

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

export type NoticeSegment =
	| { readonly kind: 'text'; readonly text: string }
	| { readonly kind: 'link'; readonly text: string; readonly href: string };

const INLINE_URL_PATTERN = 'https?:\\/\\/[^\\s<>()]+';
const INLINE_URL_TEST = new RegExp(INLINE_URL_PATTERN, 'i');
const TRAILING_PUNCT = /[.,;:!?)'"\]]+$/;

/** Splits plain notification text into text spans and safe clickable http(s) URLs. */
export const noticeSegments = (text: string): readonly NoticeSegment[] => {
	const out: NoticeSegment[] = [];
	const regex = new RegExp(INLINE_URL_PATTERN, 'gi');
	let cursor = 0;
	for (const match of text.matchAll(regex)) {
		const start = match.index;
		if (start === undefined) continue;
		const raw = match[0];
		const cleaned = raw.replace(TRAILING_PUNCT, '');
		if (cleaned === '') continue;
		if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
		out.push({ kind: 'link', text: cleaned, href: cleaned });
		cursor = start + cleaned.length;
	}
	if (cursor < text.length) out.push({ kind: 'text', text: text.slice(cursor) });
	return out;
};

export const hasNoticeUrl = (text: string): boolean => INLINE_URL_TEST.test(text);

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
