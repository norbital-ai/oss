import { Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { storedInstant } from '@norbital-ai/host-api';
import { NoticeRow } from '../../protocol/schema.ts';

export const INBOX_LIMIT = 200;

// Older sync notices have no translation metadata. Match only reserved catalogue entries
// with a literal reason and one leading record reference. Never translate arbitrary app text.
export function syncNoticeReader(messages?: Readonly<Record<string, string>>) {
	const prefix = '{record}: ';
	const reasons = new Map<string, string | null>();
	for (const [key, value] of Object.entries(messages ?? {})) {
		if (!key.startsWith('sync.refusal.') || !value.startsWith(prefix)) continue;
		const reason = value.slice(prefix.length);
		if (!reason || /[{}]/.test(reason)) continue;
		reasons.set(reason, reasons.has(reason) ? null : key);
	}
	return (row: NoticeRow): NoticeRow => {
		if (
			!row.id.startsWith('sync:') ||
			(row.title !== 'Your change was refused' && row.title !== 'Your change could not be sent')
		)
			return row;
		const at = row.body?.indexOf(': ') ?? -1;
		const key = row.body && at > 0 && !row.i18n?.body ? reasons.get(row.body.slice(at + 2)) : null;
		if (!key && row.i18n?.title) return row;
		return {
			...row,
			i18n: {
				title: { key: row.title },
				...row.i18n,
				...(key && row.body ? { body: { key, values: { record: row.body.slice(0, at) } } } : {})
			}
		};
	};
}

export const StoredNotice = Schema.Struct({
	id: Schema.String,
	source: NoticeRow.fields.source,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: NoticeRow.fields.link,
	at: Schema.String,
	read_at: Schema.NullOr(Schema.String),
	// The initial query selects just the translation. Live captures carry the stored recipient object.
	i18n: NoticeRow.fields.i18n,
	recipient: Schema.optionalKey(Schema.Struct({ i18n: NoticeRow.fields.i18n }))
});
/** Never expose recipient routing. Reads, live patches and arrivals carry the same public message. */
export function noticeProjector(messages?: Readonly<Record<string, string>>) {
	const read = syncNoticeReader(messages);
	return (row: typeof StoredNotice.Type): { [key: string]: Json } => {
		const i18n = row.i18n ?? row.recipient?.i18n;
		return read({
			id: row.id,
			source: row.source,
			title: row.title,
			body: row.body,
			link: row.link,
			at: storedInstant(row.at),
			read: row.read_at !== null,
			...(i18n ? { i18n } : {})
		});
	};
}
