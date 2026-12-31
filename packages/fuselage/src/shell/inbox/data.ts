// The caller's approval inbox and addressed notifications.
import { Effect, Schema } from 'effect';
import type { Authority } from '../../engine/contracts.ts';
import type { TenantDbShape } from '../../engine/db/tenant-db.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { NoticeRow } from '../../protocol/schema.ts';
import { inboxSql, visibleRequests, type InboxRequest } from '../../engine/approvals/inbox.ts';
export type { InboxRequest } from '../../engine/approvals/inbox.ts';

import { syncNoticeReader } from '../../engine/notifications/rows.ts';
import { noticesSql, unreadSql } from './data.sql.ts';

const Rows = Schema.Struct({
	notices: Schema.Array(NoticeRow),
	count: Schema.Array(Schema.Struct({ unread: Schema.Number }))
});

/** The inbox's reads, one trip: the open requests, the member's latest notices and their unread count. */
const inboxReads = (auth: Authority, member: string) => [
	inboxSql(auth),
	noticesSql(member),
	unreadSql(member)
];
/** The inbox from what `inboxReads` answered, in their order. */
const inboxOf = (
	db: TenantDbShape,
	auth: Authority,
	[open, notes, count]: Effect.Success<ReturnType<TenantDbShape['read']>>,
	readNotice: (row: NoticeRow) => NoticeRow
) =>
	Schema.decodeUnknownEffect(Rows)({
		notices: notes?.rows ?? [],
		count: count?.rows ?? []
	}).pipe(
		Effect.mapError((e) => FuselageError.make('internal', 'decode', String(e))),
		Effect.flatMap((rows) =>
			Effect.map(visibleRequests(db, auth, open?.rows ?? []), (requests) => ({
				requests,
				unread: rows.count[0]?.unread ?? 0,
				notices: rows.notices.map(readNotice)
			}))
		)
	);

export const inbox = Effect.fn('shell.inbox')(function* (
	db: TenantDbShape,
	auth: Authority,
	readNotice: (row: NoticeRow) => NoticeRow = syncNoticeReader()
) {
	const a = auth.actor;
	if (a.kind !== 'member' || a.external) return { requests: [], notices: [], unread: 0 };
	return yield* inboxOf(db, auth, yield* db.read(inboxReads(auth, a.id)), readNotice);
});
