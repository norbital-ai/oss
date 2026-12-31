// The live reads the agent panel and the shell inbox open. Direct typed DB reads keep the read service independent of
// the agent execution service.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { inboxSql, visibleRequests } from '../approvals/inbox.ts';
import type { Reader } from '../contracts.ts';
import { decodeRows, decodeValue } from '../db/rows.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineManifest } from '../manifest.ts';
import { noticeProjector, StoredNotice } from '../notifications/rows.ts';
import { readSnapshot, ReadSnapshots } from '../query/snapshot.ts';
import { conversationRow, ConversationListRow } from './conversation-list.ts';
import { conversationsSql, messagesSql, noticesSql, sessionSql, unreadSql } from './reads.sql.ts';
import { Conversation, isStaff, rowsOf } from './schema.ts';
import { transcriptRow } from './transcript-row.ts';

type Of<K extends ReadIR['kind']> = Extract<ReadIR, { readonly kind: K }>;

const unanswered = (read: string) =>
	FuselageError.make('corrupt', 'decode', `The ${read} read returned an incomplete answer.`);

const Files = Schema.NullOr(Schema.Array(Schema.Json));
/** The conversation beside its rows: its status (a stop between steps leaves no row that says so) and its files. */
const Session = Schema.Struct({
	status: Conversation.fields.status,
	inputs: Files,
	outputs: Files,
	notify: Schema.Boolean
}).annotate({ identifier: 'sys_conversation' });

const transcript = Effect.fn('Agents.readTranscript')(function* (
	db: TenantDbShape,
	{ conversation, access, from }: Of<'transcript'>,
	reader: Reader
) {
	const viewer =
		reader.as === 'caller' && reader.authority.actor.kind === 'member'
			? reader.authority.actor.id
			: null;
	const [messages, session] = yield* db.read([
		messagesSql(conversation, from),
		sessionSql(conversation, viewer)
	]);
	if (messages === undefined || session === undefined) return yield* unanswered('transcript');
	const rows = yield* rowsOf(messages.rows),
		staff = reader.as === 'workspace' || isStaff(reader.authority);
	const [found] = yield* decodeRows(Session, session);
	return {
		...(found === undefined ? {} : { status: found.status }),
		...(found?.inputs?.length ? { inputs: found.inputs } : {}),
		...(found?.outputs?.length ? { outputs: found.outputs } : {}),
		...(found?.notify === true ? { notify: true as const } : {}),
		rows: rows.flatMap((row) => transcriptRow(row, staff, access === 'thread') ?? []),
		...(from === undefined ? {} : { from }),
		access
	};
});

const conversations = Effect.fn('Agents.readConversations')(function* (
	db: TenantDbShape,
	read: Of<'conversations'>,
	reader: Reader
) {
	// an automation's inference transcripts and envoy session lists are an administrator's to read
	const admin = reader.as === 'workspace' || reader.authority.admin,
		staff = reader.as === 'workspace' || isStaff(reader.authority);
	if ((read.workspace || read.envoy !== undefined) && !admin)
		return yield* FuselageError.make(
			'forbidden',
			'admission',
			'Only administrators may inspect workspace AI sessions.'
		);
	const rows = yield* db.rows(
		Schema.Struct({ r: ConversationListRow }).annotate({ identifier: 'sys_conversation' }),
		conversationsSql(read, admin, staff)
	);
	return { rows: rows.map(({ r }) => conversationRow(r)) };
});

const Unread = Schema.Struct({ unread: Schema.Number, snapshot: Schema.String });

const inbox = Effect.fn('Agents.readInbox')(function* (
	db: TenantDbShape,
	manifest: EngineManifest,
	read: Of<'inbox'>,
	reader: Reader
) {
	const authority = reader.as === 'caller' ? reader.authority : undefined,
		actor = authority?.actor;
	if (
		authority === undefined ||
		actor?.kind !== 'member' ||
		actor.external ||
		actor.id !== read.member
	)
		return yield* FuselageError.make('forbidden', 'admission', 'No inbox for this member.');
	const [notices, unread, open] = yield* db.read([
		noticesSql(read.member),
		unreadSql(read.member),
		...(read.requests ? [inboxSql(authority)] : [])
	]);
	if (notices === undefined || unread === undefined || (read.requests && open === undefined))
		return yield* unanswered('inbox');
	const rows = yield* decodeRows(
		Schema.Struct({ r: StoredNotice }).annotate({ identifier: 'sys_notification' }),
		notices
	);
	const state = yield* decodeValue(Unread, unread);
	const snapshots = yield* ReadSnapshots;
	if (snapshots !== undefined) {
		const snapshot = yield* Effect.try({
			try: () => readSnapshot(state.snapshot),
			catch: (error) =>
				error instanceof FuselageError
					? error
					: FuselageError.make('corrupt', 'decode', 'The inbox snapshot did not decode.', error)
		});
		snapshots.set(JSON.stringify(read), snapshot);
	}
	const project = noticeProjector(manifest.messages);
	return {
		rows: rows.map(({ r }) => project(r)),
		unread: state.unread,
		...(read.requests ? { requests: yield* visibleRequests(db, authority, open?.rows ?? []) } : {})
	};
});

export const agentRead = Effect.fn('Agents.read')(function* (
	db: TenantDbShape,
	manifest: EngineManifest,
	read: ReadIR,
	reader: Reader
) {
	switch (read.kind) {
		case 'transcript':
			return yield* transcript(db, read, reader);
		case 'conversations':
			return yield* conversations(db, read, reader);
		case 'inbox':
			return yield* inbox(db, manifest, read, reader);
		default:
			return yield* FuselageError.make(
				'unsupported',
				'decode',
				`the agent read delegate does not handle ${read.kind}`
			);
	}
});
