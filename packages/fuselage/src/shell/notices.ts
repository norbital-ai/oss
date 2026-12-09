// What the bell does with a member's notices. Attention is what it spends, so it answers "does this need me?" for the
// reader: what the workspace's apps tell them comes first, everything about one record reads as one line, and what the
// platform running the workspace says waits in a section of its own.
import type { NoticeLink, NoticeRow } from '../protocol/schema.ts';

export type NoticeGroup = {
	readonly key: string;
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
const grouped = (rows: readonly NoticeRow[]): readonly NoticeGroup[] => {
	const groups = new Map<string, NoticeRow[]>();
	for (const row of rows) {
		const key = linkKey(row.link, row.id);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	return [...groups].map(([key, rows]) => ({
		key,
		rows,
		unread: rows.filter((row) => !row.read).map((row) => row.id)
	}));
};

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
/** `rows` newest first, as the inbox answers them: each list keeps that order by its newest notice. */
export const sortNotices = (rows: readonly NoticeRow[]) => ({
	forYou: grouped(rows.filter((row) => row.source === 'app')),
	workspace: grouped(rows.filter((row) => row.source === 'workspace'))
});

const MINUTE = 60_000,
	HOUR = 60 * MINUTE,
	DAY = 24 * HOUR;
/** How long ago, in the fewest characters: `now`, `5m`, `3h`, `2d`, `6w`. */
export const noticeAge = (at: string, now: number): string => {
	const since = now - Date.parse(at);
	if (since < MINUTE) return 'now';
	if (since < HOUR) return `${Math.floor(since / MINUTE)}m`;
	if (since < DAY) return `${Math.floor(since / HOUR)}h`;
	if (since < 7 * DAY) return `${Math.floor(since / DAY)}d`;
	return `${Math.floor(since / (7 * DAY))}w`;
};
