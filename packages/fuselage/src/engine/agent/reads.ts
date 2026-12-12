import { Effect, Schema } from 'effect';
import type { Reader } from '../contracts.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { decodeValue } from '../db/rows.ts';
import { readSnapshot, ReadSnapshots } from '../query/snapshot.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineManifest } from '../manifest.ts';
import { inboxSql, visibleRequests } from '../approvals/inbox.ts';
import { INBOX_LIMIT, noticeProjector, StoredNotice } from '../notifications/rows.ts';
import {
	CONVERSATIONS,
	conversationRow,
	ConversationListRow,
	isStaff,
	rowsOf,
	sharedConversations,
	transcriptRow
} from './schema.ts';
import { MSG } from '../conversations/store.ts';

/** Direct typed DB reads keep the read service independent of the agent execution service. */
export const agentRead = Effect.fn('Agents.read')(function* (
	db: TenantDbShape,
	manifest: EngineManifest,
	read: ReadIR,
	reader: Reader
) {
	switch (read.kind) {
		case 'transcript': {
			const viewer =
				reader.as === 'caller' && reader.authority.actor.kind === 'member'
					? reader.authority.actor.id
					: null;
			const [result, conv] = yield* db.read([
				{
					text: `SELECT ${MSG} FROM sys_message m WHERE conversation = $1${read.from === undefined ? '' : ' AND seq >= $2'} ORDER BY seq`,
					params: read.from === undefined ? [read.conversation] : [read.conversation, read.from]
				},
				{
					text: `SELECT status, inputs, outputs,
	CASE WHEN $2::text IS NULL THEN false
		ELSE EXISTS (SELECT 1 FROM fus_conversation_notify n WHERE n.conversation = sys_conversation.id AND n.member = $2::text)
	END AS notify
FROM sys_conversation WHERE id = $1`,
					params: [read.conversation, viewer]
				}
			]);
			if (result === undefined || conv === undefined)
				return yield* FuselageError.make('corrupt', 'decode', 'The transcript read returned an incomplete answer.');
			const rows = yield* rowsOf(result.rows);
			const staff = reader.as === 'workspace' || isStaff(reader.authority);
			const status = conv?.rows[0]?.['status'];
			const notify = conv?.rows[0]?.['notify'] === true;
			// the conversation's files, for the session rail: what came in and what its work made
			const files = (key: 'inputs' | 'outputs') => {
				const refs = conv?.rows[0]?.[key];
				return Array.isArray(refs) && refs.length > 0 ? { [key]: refs } : {};
			};
			return {
				...files('inputs'),
				...files('outputs'),
				// the conversation's own status: a stop between steps leaves no row that says so
				...(status === 'idle' || status === 'running' || status === 'stopped' ? { status } : {}),
				...(notify ? { notify: true as const } : {}),
				rows: rows.flatMap((row) => transcriptRow(row, staff, read.access === 'thread') ?? []),
				...(read.from === undefined ? {} : { from: read.from }),
				access: read.access
			};
		}
		case 'conversations': {
			if (read.workspace && reader.as !== 'workspace' && !reader.authority.admin)
				return yield* FuselageError.make(
					'forbidden',
					'admission',
					'Only administrators may inspect workspace AI sessions.'
				);
			const [result] = yield* db.read([
				{
					text: `SELECT to_jsonb(c) || jsonb_build_object(
    'peer', CASE WHEN c.kind = 'dm' THEN (SELECT u.name FROM sys_message p
    JOIN sys_user u ON u.id = COALESCE(p."as"->'envoy'->>'member', p."as"->>'member', p.author) WHERE p.conversation = c.id
    ORDER BY p.seq LIMIT 1) ${read.workspace ? 'ELSE (SELECT u.name FROM sys_user u WHERE u.id = c.owner)' : ''} END,
    'task_run', CASE WHEN c.kind = 'task' THEN (SELECT split_part(m."as"->>'run', ':', 1) FROM sys_message m WHERE m.conversation = c.id AND m."as"->>'run' IS NOT NULL ORDER BY m.seq LIMIT 1) ELSE NULL END
    ) AS r FROM sys_conversation c WHERE (${read.workspace ? 'true' : 'c.parent IS NULL'}) AND
    (${read.workspace ? '(c.integration IS NULL AND c.owner IS NOT NULL AND $2)' : 'c.owner = $1'} OR ${sharedConversations({ member: '$1::text', admin: '$2', staff: '$3' })})${read.id === undefined ? '' : ' AND c.id = $4'}
    ${read.workspace && read.archived === undefined ? '' : `AND c.archived_at IS ${read.archived === true ? 'NOT NULL' : 'NULL'}`}
    ORDER BY updated_at DESC, id COLLATE "C" DESC LIMIT ${CONVERSATIONS}`,
					// an automation's inference transcripts are an administrator's to read
					params: [
						read.member,
						reader.as === 'workspace' || reader.authority.admin,
						reader.as === 'workspace' || isStaff(reader.authority),
						...(read.id === undefined ? [] : [read.id])
					]
				}
			]);
			if (result === undefined)
				return yield* FuselageError.make('corrupt', 'decode', 'The conversation read returned no answer.');
			const rows = yield* Schema.decodeUnknownEffect(
				Schema.Array(ConversationListRow)
			)(result.rows.map((row) => row['r'])).pipe(
				Effect.mapError((error) =>
					FuselageError.make(
						'corrupt',
						'decode',
						'the conversation list does not match its schema',
						error
					)
				)
			);
			return { rows: rows.map(conversationRow) };
		}
		case 'inbox': {
			if (
				reader.as !== 'caller' ||
				reader.authority.actor.kind !== 'member' ||
				reader.authority.actor.external ||
				reader.authority.actor.id !== read.member
			)
				return yield* FuselageError.make('forbidden', 'admission', 'No inbox for this member.');
			const [rows, count, open] = yield* db.read([
				{
					text: `SELECT to_jsonb(n) AS r FROM (SELECT id, source, title, body, link, recipient->'i18n' AS i18n, at, read_at FROM sys_notification WHERE member = $1
    ORDER BY at DESC, id COLLATE "C" DESC LIMIT ${INBOX_LIMIT}) n ORDER BY n.at DESC, n.id COLLATE "C" DESC`,
					params: [read.member]
				},
				{
					text: "SELECT jsonb_build_object('unread', count(*)::int, 'snapshot', pg_current_snapshot()::text) AS state FROM sys_notification WHERE member = $1 AND read_at IS NULL",
					params: [read.member]
				},
				...(read.requests ? [inboxSql(reader.authority)] : [])
			]);
			if (rows === undefined || count === undefined || (read.requests && open === undefined))
				return yield* FuselageError.make('internal', 'decode', 'The inbox read returned an incomplete answer.');
			const decoded = yield* Schema.decodeUnknownEffect(
				Schema.Array(StoredNotice)
			)(rows.rows.map((row) => row['r'])).pipe(
				Effect.mapError((error) =>
					FuselageError.make('corrupt', 'decode', 'the inbox does not match its schema', error)
				)
			);
			const state = yield* decodeValue(Schema.Struct({ unread: Schema.Number, snapshot: Schema.String }), count);
			const snapshots = yield* ReadSnapshots;
			if (snapshots !== undefined) {
				const snapshot = yield* Effect.try({ try: () => readSnapshot(state.snapshot), catch: (error) =>
					error instanceof FuselageError ? error : FuselageError.make('corrupt', 'decode', 'The inbox snapshot did not decode.', error) });
				snapshots.set(JSON.stringify(read), snapshot);
			}
			return {
				rows: decoded.map(noticeProjector(manifest.messages)),
				unread: state.unread,
				...(read.requests ? { requests: yield* visibleRequests(db, reader.authority, open?.rows ?? []) } : {})
			};
		}
		default:
			return yield* Effect.fail(
				FuselageError.make(
					'unsupported',
					'decode',
					`the agent read delegate does not handle ${read.kind}`
				)
			);
	}
});
