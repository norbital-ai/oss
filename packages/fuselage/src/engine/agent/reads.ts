// The live reads the agent panel and the shell inbox open. Direct typed DB reads keep the read service independent of
// the agent execution service.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { inboxSql, visibleRequests } from '../approvals/inbox.ts';
import type { Reader } from '../contracts.ts';
import { transcriptSql } from '../conversations/store.ts';
import { decodeRows, decodeValue } from '../db/rows.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineManifest } from '../manifest.ts';
import { INBOX_LIMIT, noticeProjector, StoredNotice } from '../notifications/rows.ts';
import { readSnapshot, ReadSnapshots } from '../query/snapshot.ts';
import {
	CONVERSATIONS,
	conversationRow,
	ConversationListRow,
	sharedConversations
} from './conversation-list.ts';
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
		from === undefined
			? sql(transcriptSql(), conversation)
			: sql(transcriptSql('AND m.seq >= $2 ORDER BY m.seq'), conversation, from),
		sql(
			`SELECT c.status, c.inputs, c.outputs, EXISTS (SELECT 1 FROM fus_conversation_notify n
				WHERE n.conversation = c.id AND n.member = $2::text) AS notify
			FROM sys_conversation c WHERE c.id = $1`,
			conversation,
			viewer
		)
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
	{ member, id, workspace, envoy, archived }: Of<'conversations'>,
	reader: Reader
) {
	// an automation's inference transcripts and envoy session lists are an administrator's to read
	const admin = reader.as === 'workspace' || reader.authority.admin,
		staff = reader.as === 'workspace' || isStaff(reader.authority);
	if ((workspace || envoy !== undefined) && !admin)
		return yield* FuselageError.make(
			'forbidden',
			'admission',
			'Only administrators may inspect workspace AI sessions.'
		);
	const shared = sharedConversations({ member: '$1::text', admin: '$2', staff: '$3' });
	const params: (string | boolean)[] = [member, admin, staff];
	const nextParam = (value: string | boolean) => {
		params.push(value);
		return `$${params.length}`;
	};
	const where = [
		envoy !== undefined
			? `c.envoy = ${nextParam(envoy)} AND $2`
			: workspace
				? `((c.integration IS NULL AND c.owner IS NOT NULL AND $2) OR ${shared})`
				: `c.parent IS NULL AND (c.owner = $1 OR ${shared})`,
		...(id === undefined ? [] : [`c.id = ${nextParam(id)}`]),
		...((workspace || envoy !== undefined) && archived === undefined
			? []
			: [`c.archived_at IS ${archived === true ? 'NOT NULL' : 'NULL'}`])
	];
	const rows = yield* db.rows(
		Schema.Struct({ r: ConversationListRow }).annotate({ identifier: 'sys_conversation' }),
		sql(
			`SELECT (to_jsonb(c) - '{inputs,outputs}'::text[]) || jsonb_build_object(
				'peer', CASE WHEN c.kind = 'dm' THEN (SELECT u.name FROM sys_message p
					JOIN sys_user u ON u.id = COALESCE(p."as"->'envoy'->>'member', p."as"->>'member', p.author) WHERE p.conversation = c.id
					ORDER BY p.seq LIMIT 1) ${workspace ? 'ELSE (SELECT u.name FROM sys_user u WHERE u.id = c.owner)' : ''} END,
				'task_run', CASE WHEN c.kind = 'task' THEN (SELECT split_part(m."as"->>'run', ':', 1) FROM sys_message m
					WHERE m.conversation = c.id AND m."as"->>'run' IS NOT NULL ORDER BY m.seq LIMIT 1) END,
				'indicator', CASE
					WHEN c.status = 'running' THEN NULL
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.copied_from IS NULL AND m.state = 'confirm') THEN 'approval'
					ELSE (
						SELECT CASE
							WHEN m.meta->>'tag' = 'failed' THEN 'error'
							WHEN (m.meta->>'asked')::boolean IS TRUE AND COALESCE((m.meta->>'answered')::boolean, false) IS NOT TRUE THEN 'question'
							WHEN m.meta->>'tag' = 'reply' THEN 'done'
							ELSE NULL
						END
						FROM sys_message m
						WHERE m.conversation = c.id AND m.copied_from IS NULL AND m.role = 'assistant'
							AND m.state IS DISTINCT FROM 'streaming' AND m.meta->>'tag' IN ('reply', 'failed')
						ORDER BY m.seq DESC LIMIT 1
					)
				END
			) AS r FROM sys_conversation c WHERE ${where.join(' AND ')}
			ORDER BY c.updated_at DESC, c.id COLLATE "C" DESC LIMIT ${CONVERSATIONS}`,
			...params
		)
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
		sql(
			`SELECT to_jsonb(n) AS r FROM (SELECT id, source, title, body, link, recipient->'i18n' AS i18n, at, read_at
				FROM sys_notification WHERE member = $1 ORDER BY at DESC, id COLLATE "C" DESC LIMIT ${INBOX_LIMIT}) n
			ORDER BY n.at DESC, n.id COLLATE "C" DESC`,
			read.member
		),
		sql(
			`SELECT jsonb_build_object('unread', count(*)::int, 'snapshot', pg_current_snapshot()::text) AS state
			FROM sys_notification WHERE member = $1 AND read_at IS NULL`,
			read.member
		),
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
