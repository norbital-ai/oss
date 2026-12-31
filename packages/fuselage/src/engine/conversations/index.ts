// Conversations: what a conversation instance's link hands the engine, and the messages it sends. Each
// inbound message is one statement keyed by its instance: the conversation (a DM or a group), the message by
// `(instance, provider_id)` — a newer version converges it, a revoke tombstones it, an admitted row keeps the transcript
// the agent saw — its files, the sync inbox and, for a new live message on an active workspace
// instance with an envoy, its `envoys.admit` run: everything is durable before the link acknowledges. A personal (owner)
// instance imports its account (origin `sync`), never sends and never admits. A file a row cannot store stays a named
// descriptor (no `id`) and a malformed message is logged: neither is a failure the link would redeliver forever.
// Replies are matched to the outbound row they answer — a redelivered one again, since a match that failed after its row
// was stored is what the provider redelivers it for; every send is a queued row `integrations.deliver` delivers. A cleared
// or deleted chat tombstones its rows up to the clear in one statement, under the same admitted-transcript rule.
// A webhook is a hint, not the state: `recent` names the threads a link reconciles and `repair` passes what differs
// from the platform's view of one through this same path.
import { madeByConnection } from '../log.ts';
import { sql } from '../db/sql.ts';
import { Clock, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { enqueue, next_due, queue_writes, triggers_of, visitorTrigger } from '../runs/queue.ts';
import type { Json } from '../../decl/values.ts';
import {
	DbError,
	type DriverEvent,
	ImportStart,
	media_type,
	Port,
	type ReconcilePage
} from '@norbital-ai/host-api';
import { Files, Logs, type LogsShape } from '../ports.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import {
	Activation,
	Conversations as ConversationsTag,
	Manifest,
	Live,
	Outbound as OutboundTag,
	Wake,
	RunHandlers,
	type OutboundShape
} from '../services.ts';
import { LIMITS } from '../contracts.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { AgentEngine } from '../agent/index.ts';
import { conversationOf, definitionOf } from '../integrations/instances.ts';
import { ClassifierConfigSchema, type ClassifierConfig } from '../../decl/message-import.ts';
import {
	classifierEnabled,
	emailRecipientsOf,
	ListeningScope,
	matchesListeningScope,
	scopeNeedsDirectory
} from '../integrations/scope.ts';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import { SHELL_ZH } from '../../shell/i18n-zh.ts';
import { directoryMatchesForHandles, unknownSenders } from '../envoys/senders.ts';
import { notice_sends, prepareNoticeFiles } from '../notifications/notify.ts';
import { consumeLinkCode, isLinkCode } from '../notifications/preferences.ts';
import { NOTICE_DELIVER } from '../notifications/queue.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { inboxPiece } from '../sync/hint.ts';
import { canonical } from '@norbital-ai/store';
import { Chain } from '../write/sql.ts';
import { InboundMessage, normalizeInbound, type Inbound } from './inbound.ts';
import { permitsImport } from '../integrations/import-start.ts';
import { prepareSend, sendPiece } from './outbound.ts';
import { is_auto_reply, is_reported } from './status.ts';
import { delivery_piece } from '../integrations/outbound.ts';
import {
	CHANNEL_TRIAGE,
	conversationId,
	extendTriageHold,
	messageId,
	preview,
	providerThread,
	SENDER,
	senderThread,
	stableId,
	triageKey,
	msg as messagePiece
} from './store.ts';
type ConversationsConfig = {
	crypto: SecureRandom.SecureRandom['Service'];
	engine: Pick<AgentEngine, 'manifest' | 'db' | 'live'>;
	files?: Files['Service'];
	filesReady: (ids: readonly string[]) => Effect.Effect<void, import('../errors.ts').EngineError>;
	logs: LogsShape;
	clock?: Effect.Effect<string>;
	/** The engine's wake: a statement here queued runs due at `at` (admission, sync, delivery). */
	announce?: (at: string) => Effect.Effect<void>;
	/** The outbound area's delivery (`integrations.deliver`), its reports and reply matching. */
	outbound: Pick<OutboundShape, 'deliver' | 'delivered' | 'reference'>;
	/** Public workspace URL used to resolve notice links into clickable URLs in chat/email deliveries. */
	publicUrl?: string;
	/** Tells administrators of a notice that did not go out on a channel switched on for its member (`WorkspaceNotices.undelivered`). */
	undelivered: (channel: string, reason: string) => Effect.Effect<void>;
};
/** The instance a message arrived on: its definition, the kind of messages it carries and its owner (personal: sync only). */
type Instance = {
	id: string;
	name: string;
	integration: string;
	owner: string | null;
	kind: 'chat' | 'email';
	handle: HandleKind | null;
	import_start: ImportStart | null;
	importStartRaw: Json;
	listen: ListeningScope | null;
	classifier: ClassifierConfig | null;
};
/** An admitted row (`role` set) keeps its transcript content; only unadmitted history is rewritten by an edit or a revoke. */
const KEEP = (col: string) =>
	`CASE WHEN sys_message.role IS NULL AND excluded.version > sys_message.version THEN excluded.${col} ELSE sys_message.${col} END`;
/** A revoke, a delete for me or a cleared chat stamps `deleted_at` on every row; it erases content only where no agent saw it. */
const TOMBSTONE = `text = CASE WHEN sys_message.role IS NULL THEN '' ELSE sys_message.text END, preview = CASE WHEN sys_message.role IS NULL THEN '' ELSE sys_message.preview END,
	email = CASE WHEN sys_message.role IS NULL THEN NULL ELSE sys_message.email END`;
/** What a reconcile walks: threads with activity this recently, this many at most. */
const RECENT_MS = 7 * 86_400_000,
	RECENT_THREADS = 200;
/** The stored rows of a thread a repair compares at most, newest first; an older one stays as it is. */
const REPAIR_ROWS = 1000;
/** A message this young may simply not be in the page yet, so it is never called deleted. Above a link call's wall. */
const SETTLE_MS = 5 * 60_000;
/**
 * The rule for a repaired message and an envoy: it is history, which no envoy answers, unless it is new and younger
 * than this. A sender that recent may still be waiting, so it is admitted as its delivery would have been; anything
 * older has moved on, and a reply would answer something long past. An edit or a delete never admits.
 */
const REPLY_WINDOW_MS = 3_600_000;
const StoredMessage = Schema.Struct({
	provider_id: Schema.String,
	version: Schema.NullOr(Schema.String),
	origin: Schema.NullOr(Schema.String),
	deleted: Schema.Boolean,
	settled: Schema.Boolean
});
const decodeInbound = Schema.decodeUnknownOption(InboundMessage);
const Queued = Schema.Struct({
	...CapturedResult.fields,
	admitted: Schema.Boolean,
	next_due: Schema.NullOr(Schema.String)
});
const Due = Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) });
const source_changed = (event: 'message' | 'clear') =>
	FuselageError.make(
		'source_changed',
		'admission',
		`The integration import start changed; redeliver this ${event}.`
	);
export function conversations(cfg: ConversationsConfig) {
	const { manifest: m, db } = cfg.engine;
	const newId = cfg.crypto.uuidV7();
	const clock =
		cfg.clock ?? Clock.currentTimeMillis.pipe(Effect.map((now) => new Date(now).toISOString()));
	const announce = (at: string | null | undefined) =>
		at == null ? Effect.void : (cfg.announce?.(at) ?? Effect.void);
	const instanceOf = Effect.fn('Agents.instanceOf')(function* (id: string) {
		const found = yield* db.one(
			Schema.Struct({
				name: Schema.String,
				integration: Schema.String,
				owner: Schema.NullOr(Schema.String),
				import_start: Schema.NullOr(Schema.Json),
				listen: Schema.NullOr(Schema.Json),
				classifier: Schema.NullOr(Schema.Json)
			}),
			{
				text: 'SELECT name, integration, owner, import_start, listen, classifier FROM sys_integration WHERE id = $1',
				params: [id]
			}
		);
		const row = Option.getOrUndefined(found),
			def = row === undefined ? undefined : definitionOf(m, row.integration);
		const conv = def === undefined ? undefined : conversationOf(def);
		if (row === undefined || conv === undefined)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'decode', `no conversation instance '${id}'`)
			);
		const import_start = yield* Schema.decodeUnknownEffect(Schema.NullOr(ImportStart))(
			row.import_start
		).pipe(
			Effect.mapError(() =>
				FuselageError.make('invalid_input', 'admission', 'The integration import start is invalid.')
			)
		);
		const listen =
			row.listen === null
				? null
				: yield* Schema.decodeUnknownEffect(ListeningScope)(row.listen).pipe(
						Effect.mapError((error) =>
							FuselageError.make(
								'corrupt',
								'decode',
								`integration '${id}' has an invalid listen scope: ${error.message}`,
								error
							)
						)
					);
		const classifier =
			row.classifier === null
				? null
				: yield* Schema.decodeUnknownEffect(ClassifierConfigSchema)(row.classifier).pipe(
						Effect.mapError((error) =>
							FuselageError.make(
								'corrupt',
								'decode',
								`integration '${id}' has an invalid classifier config: ${error.message}`,
								error
							)
						)
					);
		return {
			id,
			name: row.name,
			integration: row.integration,
			owner: row.owner,
			kind: conv.kind,
			handle: conv.handle,
			import_start,
			importStartRaw: row.import_start,
			listen,
			classifier
		};
	});
	const files = Effect.fn('Agents.files')(function* (
		instance: string,
		inbound: Inbound,
		bins: readonly Uint8Array[] | undefined,
		c: Chain,
		now: string
	) {
		const out: Json[] = [];
		for (const [i, a] of inbound.attachments.entries()) {
			const data = a.bin === undefined ? undefined : bins?.[a.bin];
			// mail often sends a photo without its type: its first bytes tell it
			const mime =
				data !== undefined && a.mime === 'application/octet-stream'
					? (media_type(data) ?? a.mime)
					: a.mime;
			const named = { name: a.name, mime, bytes: a.bytes };
			if (
				a.id !== undefined ||
				data === undefined ||
				data.byteLength !== a.bytes ||
				data.byteLength > LIMITS.storedFileBytes
			) {
				out.push(a.id === undefined ? named : { id: a.id, ...named });
				continue;
			}
			const port = cfg.files;
			if (port === undefined)
				return yield* Effect.fail(
					FuselageError.make('files', 'facility', 'the host provides no files')
				);
			const blob = yield* port.put(data, { name: a.name, mime }).pipe(
				Port.call('files', LIMITS.callMs.attachment),
				Effect.mapError((error) => FuselageError.make('files', 'facility', error.message, error))
			);
			const id = stableId('file', instance, inbound.id, String(i));
			capturePiece(
				c,
				`f${i}`,
				'sys_file',
				`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at) SELECT ${c.p(id)}, ${c.p(a.name)}, ${c.p(mime)},
				${c.p(data.byteLength)}, ${c.p(blob.key)}, ${c.p(blob.sha256)}, 'sys_conversation.inputs', ${c.p(now)}::timestamptz WHERE EXISTS (SELECT 1 FROM source) ON CONFLICT (id) DO NOTHING`
			);
			out.push({ id, ...named });
		}
		return out;
	});
	/**
	 * The runs a changed message queues in its own statement: the definition's sync inbox (its edits and recalls
	 * too), one coalescing `channel.triage` run per conversation when auto-processing is enabled (for both workspace
	 * `sys_message` create listeners and active envoys), and any non-create (`update`/`delete`) message listeners.
	 */
	function queue(
		c: Chain,
		inst: Instance,
		msg: string,
		id: string,
		conv: string | null,
		version: string,
		liveEnvoyCandidate: boolean,
		now: string,
		/** SQL: whether someone not signed in here sent it. Asked only where it is used: a statement types every parameter it is given. */
		visitor: () => string,
		deleted = false
	): void {
		inboxPiece(
			m,
			c,
			'message_inbox',
			inst.id,
			inst.integration,
			() => `SELECT ${c.p(`${id}:${version}:${deleted}`)}::text AS delivery,
			jsonb_build_object('kind', 'message', 'id', ${c.p(id)}::text) AS body WHERE EXISTS (SELECT 1 FROM ${msg})`,
			now
		);
		if (!classifierEnabled(inst.classifier)) return;
		const messageListeners = triggers_of(m).writes.filter((w) => w.model === 'sys_message');
		const hasCreateListeners = messageListeners.some((w) => w.verbs.includes('create'));
		if (!deleted && conv !== null && (hasCreateListeners || liveEnvoyCandidate)) {
			const envoyCheck = hasCreateListeners
				? 'true'
				: `EXISTS (
					SELECT 1 FROM sys_integration i
					JOIN sys_envoy_channel ec ON ec.integration = i.id AND ec.active
					JOIN sys_envoy e ON e.id = ec.envoy AND e.active
					WHERE i.id = ${c.p(inst.id)} AND i.active AND i.owner IS NULL
				)`;
			enqueue(
				c,
				{
					select: `SELECT '${CHANNEL_TRIAGE}'::text AS automation,
					 jsonb_build_object('conversation', ${c.p(conv)}::text) AS input,
					 ${c.p(now)}::timestamptz AS due_at,
					 ${c.p(triageKey(conv))}::text AS key,
					 'provider'::text AS cause, 0 AS depth, ${visitorTrigger(`${c.p(now)}::text`, visitor())} AS trigger
					 WHERE EXISTS (SELECT 1 FROM ${msg} WHERE inserted) AND ${envoyCheck}`
				},
				{ conflict: 'keep' }
			);
		}
		// Non-create reactive listeners (`update` / `delete`) continue to trigger directly on edits or revokes.
		const nonCreate = messageListeners
			.map((w) => ({ ...w, verbs: w.verbs.filter((v) => v !== 'create') }))
			.filter((w) => w.verbs.length > 0);
		if (nonCreate.length > 0)
			queue_writes(
				c,
				nonCreate,
				`${c.p(now)}::timestamptz`,
				`(SELECT 'sys_message'::text AS c, ${c.p(id)}::text AS id, CASE WHEN inserted THEN 'create'::text WHEN ${deleted ? 'true' : 'false'} THEN 'delete'::text ELSE 'update'::text END AS op, o, n FROM ${msg})`,
				0,
				{ visitor: visitor() }
			);
	}
	const ingest = Effect.fn('Agents.ingest')(function* (
		inst: Instance,
		message: Json,
		bins: readonly Uint8Array[] | undefined,
		history: boolean
	) {
		const now = yield* clock,
			c = new Chain();
		const decoded = yield* Schema.decodeUnknownEffect(InboundMessage)(message).pipe(
			Effect.tapError((error) => Effect.logWarning('Malformed inbound message', error)),
			Effect.catch(() => Effect.succeed(null))
		);
		let normalized =
			decoded === null || !Predicate.isObject(message)
				? null
				: normalizeInbound(inst.kind, decoded, message, history, now);
		if (normalized === null) {
			// the link's bug, never a row: recorded, and acknowledged so the message does not hold the instance's inbound
			yield* cfg.logs
				.write({
					severity: 'warn',
					event: 'conversation.malformed',
					attributes: { message: preview(JSON.stringify(message)) }
				})
				.pipe(madeByConnection(inst));
			return null;
		}
		// Airtight anti-loop: echoes of Fuselage's own sends (`origin IS NULL`) already exist by `(integration, provider_id)`.
		const fuselageEcho = yield* db.one(Schema.Struct({ id: Schema.String }), {
			text: `SELECT id FROM sys_message WHERE integration = $1 AND provider_id = $2 AND origin IS NULL LIMIT 1`,
			params: [inst.id, normalized.id]
		});
		if (Option.isSome(fuselageEcho)) return null;

		// A member linking their own account to this workspace connection: the code their Notifications settings showed
		// them, sent from that account. It is consumed here, before any envoy or automation, and is never a message.
		const code = normalized.text.trim();
		if (
			inst.owner === null &&
			inst.kind === 'chat' &&
			normalized.direction === 'inbound' &&
			!normalized.group &&
			!normalized.deleted &&
			!history &&
			isLinkCode(code)
		) {
			const linked = yield* consumeLinkCode(db, inst.id, normalized.sender, code, now);
			if (linked !== null) {
				const said = 'Linked. Notifications switched on for this account now arrive here.',
					definition = definitionOf(m, inst.integration),
					address = (definition === undefined ? undefined : conversationOf(definition))?.address;
				yield* send(inst.id, {
					to: (address ?? '{}').replace('{}', normalized.sender),
					text: linked.locale?.toLowerCase().startsWith('zh') ? (SHELL_ZH[said] ?? said) : said
				});
				return null;
			}
		}

		let linkedOpen = false;
		if (inst.kind === 'email' && !normalized.deleted && normalized.references.length > 0) {
			// Provider ids are registered before sending; a fast reply may precede its acknowledgement.
			const peerAddresses =
				normalized.direction === 'outbound'
					? emailRecipientsOf(normalized.email)
					: [normalized.sender];
			const linked = yield* db.one(Schema.Struct({ thread: Schema.String }), {
				text: `SELECT c.thread FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS ref(id, position)
				JOIN sys_message sent ON sent.integration = $1 AND sent.provider_id = ref.id
				JOIN sys_conversation c ON c.id = sent.conversation
				WHERE sent.deleted_at IS NULL
				AND (
					(sent.direction = 'outbound' AND EXISTS (
						SELECT 1 FROM jsonb_array_elements_text(
							coalesce(sent.message->'to', '[]'::jsonb) || coalesce(sent.message->'cc', '[]'::jsonb) || coalesce(sent.message->'bcc', '[]'::jsonb)
							|| coalesce(sent.email->'to', '[]'::jsonb) || coalesce(sent.email->'cc', '[]'::jsonb) || coalesce(sent.email->'bcc', '[]'::jsonb)
						) recipient(address)
						WHERE lower(recipient.address) = ANY(SELECT lower(v) FROM jsonb_array_elements_text($3::jsonb) v)
					))
					OR (sent.direction = 'inbound' AND $4 = 'outbound' AND lower(coalesce(sent.sender, '')) = ANY(SELECT lower(v) FROM jsonb_array_elements_text($3::jsonb) v))
				)
				ORDER BY ref.position, sent.seq DESC LIMIT 1`,
				params: [
					inst.id,
					JSON.stringify(normalized.references),
					JSON.stringify(peerAddresses),
					normalized.direction
				]
			});
			if (Option.isSome(linked)) {
				normalized = { ...normalized, thread: linked.value.thread };
				linkedOpen = !linked.value.thread.includes(SENDER);
			}
		}
		// a served mailbox: a conversation the workspace opened to its recipients is joined as linked; any other is the
		// (thread, sender) pair's own, so a stranger in a thread never joins another sender's conversation
		if (inst.kind === 'email' && inst.owner === null && normalized.thread !== '' && !linkedOpen) {
			const peer =
				normalized.direction === 'outbound'
					? (emailRecipientsOf(normalized.email)[0] ?? normalized.sender)
					: normalized.sender;
			normalized = {
				...normalized,
				thread: senderThread(
					normalized.thread,
					peer,
					normalized.direction === 'outbound' || normalized.email?.['authenticated'] === true
				)
			};
		}
		const inbound = normalized;
		const isOutbound = inbound.direction === 'outbound';
		const visitor = (c: Chain) => () =>
			isOutbound
				? 'false'
				: unknownSenders(
						c,
						inst.id,
						inst.handle,
						inst.kind === 'email' && inbound.email?.['authenticated'] !== true
							? []
							: [inbound.sender]
					);
		const seenThread =
			inst.kind === 'email'
				? isOutbound
					? (emailRecipientsOf(inbound.email)[0] ?? inbound.sender)
					: inbound.sender
				: inbound.thread;
		const seenKind = inbound.group ? 'group' : 'dm';
		const seenTitle = inbound.group ? inbound.title : inbound.sender_name;
		if (!inbound.deleted && inst.listen !== null) {
			const peerHandles = inbound.group
				? []
				: isOutbound
					? inst.kind === 'email'
						? emailRecipientsOf(inbound.email)
						: [inbound.thread]
					: [inbound.sender];
			const directory =
				!inbound.group && scopeNeedsDirectory(inst.listen)
					? yield* directoryMatchesForHandles(
							db,
							m.workspace,
							inst.id,
							inst.handle,
							peerHandles,
							now
						)
					: { members: [], teams: [] };
			const allowed = matchesListeningScope(inst.listen, {
				group: inbound.group,
				thread: inbound.thread,
				handles: peerHandles,
				handleKind: inst.handle,
				members: directory.members,
				teams: directory.teams
			});
			if (!allowed.matched) {
				// Record lightweight thread metadata even for filtered traffic so scope pickers list real group/DM names without storing content.
				if (inbound.thread !== '')
					yield* db
						.write(
							sql(
								`INSERT INTO fus_seen_thread (instance, thread, kind, title, sender, sender_name, last_at)
								 VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
								 ON CONFLICT (instance, thread) DO UPDATE SET
								 title = coalesce(excluded.title, fus_seen_thread.title),
								 sender = coalesce(nullif(excluded.sender, ''), fus_seen_thread.sender),
								 sender_name = coalesce(excluded.sender_name, fus_seen_thread.sender_name),
								 last_at = greatest(fus_seen_thread.last_at, excluded.last_at)`,
								inst.id,
								seenThread,
								seenKind,
								seenTitle,
								inbound.sender,
								inbound.sender_name,
								inbound.sent_at
							)
						)
						.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
				return null;
			}
		}
		if (!permitsImport(inst.import_start, inbound.source_at ?? undefined)) {
			if (!inbound.deleted || inbound.source_at !== null) return null;
			const previous = yield* db.one(Schema.Struct({ source_at: Schema.NullOr(Schema.String) }), {
				text: 'SELECT source_at::text AS source_at FROM sys_message WHERE id = $1 AND integration = $2',
				params: [messageId(inst.id, inbound.id), inst.id]
			});
			if (
				Option.isNone(previous) ||
				!permitsImport(inst.import_start, previous.value.source_at ?? undefined)
			)
				return null;
		}
		// The row lock and equality fence make a concurrent boundary change precede or follow this whole ingest.
		c.cte(
			'source',
			`SELECT id FROM sys_integration WHERE id = ${c.p(inst.id)} AND import_start IS NOT DISTINCT FROM ${c.p(inst.importStartRaw)}::jsonb FOR SHARE`
		);
		const personal = inst.owner !== null,
			origin = inbound.history || personal ? 'sync' : 'live';
		const conv = conversationId(inst.id, inbound.thread),
			id = messageId(inst.id, inbound.id);

		const content =
			inbound.deleted || !inbound.attachments.some((attachment) => attachment.bin !== undefined)
				? true
				: yield* db
						.one(Schema.Struct({ version: Schema.NullOr(Schema.String) }), {
							text: 'SELECT version FROM sys_message WHERE id = $1',
							params: [id]
						})
						.pipe(
							Effect.map(
								(row) =>
									Option.isNone(row) ||
									row.value.version === null ||
									row.value.version < inbound.version
							)
						);
		// Uploads finish before SQL acquisition; the batch rechecks the source under its native row lock.
		const stored = inbound.deleted || !content ? [] : yield* files(inst.id, inbound, bins, c, now);
		let nextDueAt: string | undefined;
		const persist = (write: typeof db.write) =>
			Effect.gen(function* () {
				if (inbound.deleted && inbound.thread === '') {
					// a bare revoke: tombstone the row, or hold the id so the message never lands
					c.cte(
						'msg',
						`SELECT * FROM ${messagePiece(c, `UPDATE sys_message SET deleted_at = ${c.p(now)}::timestamptz, ${TOMBSTONE} WHERE id = ${c.p(id)} AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM source)`, (before, after) => `false AS inserted, to_jsonb(${before}) AS o, to_jsonb(${after}) AS n`)}`
					);
					messagePiece(
						c,
						`INSERT INTO sys_message (id, integration, direction, origin, provider_id, text, preview, deleted_at, created_at)
				SELECT ${c.p(id)}, ${c.p(inst.id)}, 'inbound', ${c.p(origin)}, ${c.p(inbound.id)}, '', '', ${c.p(now)}::timestamptz, ${c.p(now)}::timestamptz
				WHERE EXISTS (SELECT 1 FROM source) AND NOT EXISTS (SELECT 1 FROM sys_message WHERE id = ${c.p(id)}) ON CONFLICT (id) DO NOTHING`,
						'id'
					);
					queue(c, inst, 'msg', id, null, inbound.version, false, now, visitor(c), true);
					const row = yield* nativeCommit(
						write,
						cfg.engine.live.publish,
						c,
						Queued,
						`EXISTS (SELECT 1 FROM source) AS admitted, ${next_due(c)}::text AS next_due`
					);
					if (!row.admitted) return yield* Effect.fail(source_changed('message'));
					if (row.next_due !== null) nextDueAt = row.next_due;
					return null;
				}
				if (!inbound.deleted && inbound.thread !== '') {
					c.cte(
						'seen_thread',
						`INSERT INTO fus_seen_thread (instance, thread, kind, title, sender, sender_name, last_at)
						 SELECT ${c.p(inst.id)}, ${c.p(seenThread)}, ${c.p(seenKind)}, ${c.p(seenTitle)}, ${c.p(inbound.sender)}, ${c.p(inbound.sender_name)}, ${c.p(inbound.sent_at)}::timestamptz
						 WHERE EXISTS (SELECT 1 FROM source)
						 ON CONFLICT (instance, thread) DO UPDATE SET
						 title = coalesce(excluded.title, fus_seen_thread.title),
						 sender = coalesce(nullif(excluded.sender, ''), fus_seen_thread.sender),
						 sender_name = coalesce(excluded.sender_name, fus_seen_thread.sender_name),
						 last_at = greatest(fus_seen_thread.last_at, excluded.last_at)`
					);
				}
				c.cte('previous', `SELECT version FROM sys_message WHERE id = ${c.p(id)}`);
				// a group's name follows the provider's latest (a renamed group), never erased by a message that does not carry it;
				// `envoy` is stamped when the instance has one sole active envoy binding (shared channels resolve per message on triage)
				// a received file is one of the conversation's inputs, naming its message, once: a redelivery or an edit adds none
				const inputs = stored.map((ref) =>
					Predicate.isObject(ref) ? { ...ref, message: id } : ref
				);
				capturePiece(
					c,
					'conv',
					'sys_conversation',
					`INSERT INTO sys_conversation (id, integration, thread, kind, title, envoy, participants, inputs) SELECT ${c.p(conv)}, ${c.p(inst.id)}, ${c.p(inbound.thread)},
			${c.p(inbound.group ? 'group' : 'dm')}, ${c.p(inbound.title)},
			(SELECT CASE WHEN count(*) = 1 THEN min(ec.envoy::text) END FROM sys_envoy_channel ec JOIN sys_envoy e ON e.id = ec.envoy WHERE ec.integration = ${c.p(inst.id)} AND ec.active AND e.active),
			${c.p(personal ? (inbound.participants ?? null) : null)}::jsonb, ${c.p(inputs)}::jsonb WHERE EXISTS (SELECT 1 FROM source) ON CONFLICT (id) DO UPDATE SET
			title = coalesce(excluded.title, sys_conversation.title), participants = coalesce(excluded.participants, sys_conversation.participants),
			inputs = sys_conversation.inputs || (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(excluded.inputs) e
				WHERE NOT sys_conversation.inputs @> jsonb_build_array(jsonb_build_object('message', e->'message')))
			WHERE (excluded.title IS NOT NULL AND sys_conversation.title IS DISTINCT FROM excluded.title)
			OR (excluded.participants IS NOT NULL AND sys_conversation.participants IS DISTINCT FROM excluded.participants) OR excluded.inputs <> '[]'::jsonb`,
					{ returning: 'id, inputs' }
				);
				const text = inbound.deleted ? '' : inbound.text;
				const direction = inbound.direction;
				const initialAddressed = classifierEnabled(inst.classifier) ? 'NULL' : 'false';
				c.cte(
					'msg',
					`SELECT * FROM ${messagePiece(
						c,
						`INSERT INTO sys_message (id, conversation, integration, direction, origin, provider_id, version, sender, sender_name, sent_at, source_at, invocation,
			preview, text, email, reply_to, addressed, deleted_at, created_at)
		SELECT ${c.p(id)}, ${c.p(conv)}, ${c.p(inst.id)}, ${c.p(direction)}, ${c.p(origin)}, ${c.p(inbound.id)}, ${c.p(inbound.version)},
			${c.p(inbound.sender)}, ${c.p(inbound.sender_name)}, ${c.p(inbound.sent_at)}::timestamptz, ${c.p(inbound.source_at)}::timestamptz, ${c.p(inbound.invocation)}, ${c.p(preview(text))}, ${c.p(text)},
			${c.p(inbound.email)}::jsonb, ${c.p(inbound.reply_to)}, ${initialAddressed}, ${inbound.deleted ? `${c.p(now)}::timestamptz` : 'NULL'}, ${c.p(now)}::timestamptz
		WHERE EXISTS (SELECT 1 FROM source)
		AND NOT EXISTS (SELECT 1 FROM sys_message WHERE integration = ${c.p(inst.id)} AND provider_id = ${c.p(inbound.id)} AND origin IS NULL)
		ON CONFLICT (id) DO UPDATE SET ${
			inbound.deleted
				? `deleted_at = excluded.deleted_at, ${TOMBSTONE} WHERE sys_message.deleted_at IS NULL`
				: // an admitted row is the agent's transcript: an edit never rewrites what the model already saw
					`text = ${KEEP('text')}, preview = ${KEEP('preview')}, email = ${KEEP('email')}, source_at = coalesce(sys_message.source_at, excluded.source_at), version = greatest(sys_message.version, excluded.version),
				sender_name = CASE WHEN excluded.version > sys_message.version THEN coalesce(excluded.sender_name, sys_message.sender_name) ELSE sys_message.sender_name END, edited_at = CASE WHEN excluded.version > sys_message.version THEN ${c.p(now)}::timestamptz ELSE sys_message.edited_at END
			WHERE sys_message.deleted_at IS NULL AND (excluded.version > sys_message.version OR (sys_message.source_at IS NULL AND excluded.source_at IS NOT NULL))`
		}
		`,
						(before, after) =>
							`(xmax = 0) AS inserted, to_jsonb(${before}) AS o, to_jsonb(${after}) AS n`,
						`(SELECT coalesce(jsonb_agg(f.e - 'message' ORDER BY f.at), '[]'::jsonb)
						FROM jsonb_array_elements(coalesce((SELECT inputs FROM conv),
							(SELECT inputs FROM sys_conversation WHERE id = ${c.p(conv)}), '[]'::jsonb)) WITH ORDINALITY AS f(e, at)
						WHERE f.e->>'message' = ${c.p(id)})`
					)}`
				);
				c.cte(
					'changed',
					`SELECT * FROM msg WHERE inserted OR ${inbound.deleted ? 'true' : 'false'} OR EXISTS (SELECT 1 FROM previous WHERE version < ${c.p(inbound.version)})`
				);
				const liveEnvoyCandidate =
					origin === 'live' && !inbound.deleted && direction === 'inbound' && !personal;
				const mail = inbound.email;
				if (
					!personal &&
					!inbound.deleted &&
					direction === 'inbound' &&
					(mail !== null ? inbound.references.length > 0 : inbound.reply_to !== null)
				) {
					const refs =
						mail !== null
							? [...inbound.references, providerThread(inbound.thread)]
							: [inbound.reply_to];
					const headers =
						mail !== null && Predicate.isObject(mail['headers'])
							? Object.fromEntries(
									Object.entries(mail['headers']).map(([key, value]) => [key, String(value)])
								)
							: {};
					const automatic =
						mail !== null &&
						is_auto_reply(headers, typeof mail['subject'] === 'string' ? mail['subject'] : '');
					const reply: Json =
						mail !== null
							? { ...mail, attachments: stored }
							: {
									id: inbound.id,
									thread: inbound.thread,
									sent_at: inbound.sent_at,
									from: { handle: inbound.sender, name: inbound.sender_name },
									reply_to: inbound.reply_to,
									text: inbound.text,
									attachments: stored
								};
					delivery_piece(
						m,
						c,
						`integration = ${c.p(inst.id)} AND conversation = ${c.p(conv)}
						AND (provider_id IN (SELECT jsonb_array_elements_text(${c.p(refs)}::jsonb))
							OR thread IN (SELECT jsonb_array_elements_text(${c.p(refs)}::jsonb)))
						AND EXISTS (SELECT 1 FROM msg WHERE inserted)`,
						{
							kind: automatic ? 'auto_replied' : 'replied',
							at: inbound.sent_at,
							provider: 'fuselage',
							reply: id
						},
						{ reply }
					);
				}
				queue(
					c,
					inst,
					'changed',
					id,
					conv,
					inbound.version,
					liveEnvoyCandidate,
					now,
					visitor(c),
					inbound.deleted
				);
				const row = yield* nativeCommit(
					write,
					cfg.engine.live.publish,
					c,
					Queued,
					`EXISTS (SELECT 1 FROM source) AS admitted, ${next_due(c)}::text AS next_due`
				);
				if (!row.admitted) return yield* Effect.fail(source_changed('message'));
				if (row.next_due !== null) nextDueAt = row.next_due;
			});
		const binary =
			!inbound.deleted &&
			content &&
			inbound.attachments.some((attachment) => attachment.bin !== undefined);
		yield* persist(
			binary
				? (statement) =>
						db
							.transaction({
								statements: [
									sql(
										"SELECT fus_assert(EXISTS (SELECT id FROM sys_integration WHERE id = $1 AND import_start IS NOT DISTINCT FROM $2::jsonb FOR SHARE), 'source_changed', NULL)",
										inst.id,
										inst.importStartRaw
									),
									statement
								]
							})
							.pipe(
								Effect.flatMap((rows) =>
									rows[1] === undefined
										? Effect.fail(
												DbError.make('XX000', 'an inbound transaction returned no mutation answer')
											)
										: Effect.succeed(rows[1])
								)
							)
				: db.write
		).pipe(
			Effect.catch((error) =>
				error instanceof DbError && error.sqlstate === 'BA001' && error.message === 'source_changed'
					? Effect.fail(source_changed('message'))
					: Effect.fail(error)
			)
		);
		yield* announce(nextDueAt);
	});
	/** A cleared or deleted chat: one statement tombstones its rows up to `before`; the sync inbox names them. */
	const clear = Effect.fn('Agents.clear')(function* (
		inst: Instance,
		thread: string,
		before: string
	) {
		const now = yield* clock,
			c = new Chain();
		c.cte(
			'source',
			`SELECT id FROM sys_integration WHERE id = ${c.p(inst.id)} AND import_start IS NOT DISTINCT FROM ${c.p(inst.importStartRaw)}::jsonb FOR SHARE`
		);
		const gone = messagePiece(
			c,
			`UPDATE sys_message SET deleted_at = ${c.p(now)}::timestamptz, ${TOMBSTONE}
		WHERE conversation = ${c.p(conversationId(inst.id, thread))} AND sent_at <= ${c.p(before)}::timestamptz AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM source)`,
			'id'
		);
		inboxPiece(
			m,
			c,
			'cleared_inbox',
			inst.id,
			inst.integration,
			() => `SELECT 'clear:' || id || ':' || ${c.p(now)}::text AS delivery,
			jsonb_build_object('kind', 'message', 'id', id) AS body FROM ${gone}`,
			now
		);
		const row = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			c,
			Queued,
			`EXISTS (SELECT 1 FROM source) AS admitted, ${next_due(c)}::text AS next_due`
		);
		if (!row.admitted) return yield* Effect.fail(source_changed('clear'));
		yield* announce(row.next_due);
	});
	/** The sender is still typing: the thread's held burst is decided later, within its cap (`extendTriageHold`). */
	const stillTyping = Effect.fn('Conversations.stillTyping')(function* (
		instance: string,
		thread: string
	) {
		const chain = new Chain();
		extendTriageHold(
			chain,
			`(SELECT id FROM sys_conversation WHERE integration = ${chain.p(instance)} AND thread = ${chain.p(thread)})`,
			chain.p(yield* clock)
		);
		const held = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			chain,
			Due,
			'(SELECT min(due_at)::text FROM held) AS due'
		);
		yield* announce(held.due);
	});
	const receive = Effect.fn('Agents.receive')(function* (
		instance: string,
		event: Exclude<
			DriverEvent,
			{
				kind: 'invalidate';
			}
		>,
		expectedImportStart?: ImportStart | null
	) {
		if (event.kind === 'outbound_ref') {
			yield* cfg.outbound.reference(instance, {
				message: event.message,
				provider_id: event.provider_id
			});
			return;
		}
		if (event.kind === 'delivery') {
			if (is_reported(event.report.kind))
				yield* cfg.outbound.delivered(instance, event.provider_id, event.report);
			return;
		}
		if (event.kind === 'presence') {
			if (event.typing) yield* stillTyping(instance, event.thread);
			return;
		}
		const inst = yield* instanceOf(instance);
		if (
			expectedImportStart !== undefined &&
			canonical(expectedImportStart) !== canonical(inst.import_start)
		)
			return yield* Effect.fail(
				FuselageError.make(
					'source_changed',
					'admission',
					'The integration import start changed; reopen the link before importing.'
				)
			);
		if (event.kind === 'clear') return yield* clear(inst, event.thread, event.before);
		for (const message of event.messages)
			yield* ingest(inst, message, event.bins, event.history === true);
	});
	const recent = Effect.fn('Conversations.recent')(function* (instance: string) {
		const since = new Date(Date.parse(yield* clock) - RECENT_MS).toISOString();
		// one probe of (conversation, seq) per conversation of the instance: its newest row says when it was last active
		const rows = yield* db.rows(Schema.Struct({ thread: Schema.String }), {
			text: `SELECT c.thread FROM sys_conversation c CROSS JOIN LATERAL
			(SELECT m.created_at FROM sys_message m WHERE m.conversation = c.id ORDER BY m.seq DESC LIMIT 1) newest
			WHERE c.integration = $1 AND c.thread IS NOT NULL AND newest.created_at >= $2::timestamptz
			ORDER BY newest.created_at DESC LIMIT ${RECENT_THREADS}`,
			params: [instance, since]
		});
		// a provider thread once, however many senders' conversations it holds
		return { since, threads: [...new Set(rows.map((row) => providerThread(row.thread)))] };
	});
	const repair = Effect.fn('Conversations.repair')(function* (
		instance: string,
		thread: string,
		since: string,
		page: ReconcilePage,
		expectedImportStart?: ImportStart | null
	) {
		const inst = yield* instanceOf(instance),
			now = yield* clock,
			at = Date.parse(now);
		const stored = yield* db.rows(StoredMessage, {
			text: `SELECT provider_id, version, origin, deleted_at IS NOT NULL AS deleted,
			sent_at >= $4::timestamptz AND sent_at < $5::timestamptz AS settled FROM sys_message
			WHERE conversation IN (SELECT id FROM sys_conversation WHERE integration = $2 AND (id = $1 OR starts_with(thread, $6)))
			AND integration = $2 AND provider_id IS NOT NULL AND sent_at >= $3::timestamptz
			ORDER BY seq DESC LIMIT ${REPAIR_ROWS}`,
			params: [
				conversationId(instance, thread),
				instance,
				since,
				page.since !== undefined && Date.parse(page.since) > Date.parse(since) ? page.since : since,
				new Date(at - SETTLE_MS).toISOString(),
				`${thread}${SENDER}`
			]
		});
		const rows = new Map(stored.map((row) => [row.provider_id, row])),
			seen = new Set<string>(),
			live: Json[] = [],
			history: Json[] = [];
		for (const message of page.messages) {
			const decoded = decodeInbound(message);
			const inbound =
				Option.isNone(decoded) || !Predicate.isObject(message)
					? null
					: normalizeInbound(inst.kind, decoded.value, message, true, now);
			// the path it belongs to records a malformed message
			if (inbound === null) {
				history.push(message);
				continue;
			}
			seen.add(inbound.id);
			const row = rows.get(inbound.id);
			// a page may echo what fuselage sent (no `origin`): that row is the message already
			if (
				row === undefined
					? inbound.deleted
					: row.origin === null ||
						row.deleted ||
						(!inbound.deleted && row.version !== null && row.version >= inbound.version)
			)
				continue;
			(row === undefined && Date.parse(inbound.sent_at) >= at - REPLY_WINDOW_MS
				? live
				: history
			).push(message);
		}
		if (page.complete)
			for (const row of stored)
				if (row.origin !== null && row.settled && !row.deleted && !seen.has(row.provider_id))
					history.push({ id: row.provider_id, deleted: true });
		const bins = page.bins === undefined ? {} : { bins: page.bins };
		if (live.length > 0)
			yield* receive(instance, { kind: 'messages', messages: live, ...bins }, expectedImportStart);
		if (history.length > 0)
			yield* receive(
				instance,
				{ kind: 'messages', messages: history, history: true, ...bins },
				expectedImportStart
			);
	});
	const send = Effect.fn('Agents.send')(function* (
		to: string,
		message: Json,
		options: {
			kind?: 'dm' | 'group' | undefined;
			id?: string | undefined;
		} = {}
	) {
		const prepared = yield* prepareSend(m, db, to, message, cfg.crypto);
		if ('error' in prepared)
			return yield* Effect.fail(FuselageError.make('invalid_input', 'decode', prepared.error));
		const now = yield* clock,
			c = new Chain(),
			id = options.id ?? (yield* newId);
		sendPiece(
			c,
			{ ...prepared, id, ...(options.kind === undefined ? {} : { kind: options.kind }) },
			now
		);
		const queued = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			c,
			Due,
			`${next_due(c)}::text AS due`
		);
		yield* announce(queued.due);
		yield* cfg.outbound.deliver.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
		return id;
	});
	const notify = Effect.fn('Agents.notify')(function* (input: Json) {
		const ids =
			Predicate.isObject(input) && Array.isArray(input['ids']) ? input['ids'].map(String) : [];
		if (ids.length === 0) return { queued: 0, unreachable: 0 };
		yield* cfg.filesReady(ids);
		const { sends, unreachable } = yield* notice_sends(m, db, ids, cfg.publicUrl);
		for (const s of sends) yield* send(s.slot, s.message, { id: s.id });
		// a channel switched on that cannot carry the notice: said in its own log and to administrators, never sent elsewhere
		for (const missed of unreachable) {
			yield* cfg.logs
				.write({
					severity: 'error',
					event: 'connection.notice_undelivered',
					attributes: { error: missed.reason }
				})
				.pipe(madeByConnection({ id: missed.connection, name: missed.name, owner: null }));
			yield* cfg.undelivered(missed.name, missed.reason);
		}
		return { queued: sends.length, unreachable: unreachable.length };
	});
	return {
		receive,
		recent,
		repair,
		send,
		/** The notices' platform run: `runs.platform`. */
		handlers: { [NOTICE_DELIVER]: notify }
	};
}
export type Conversations = ReturnType<typeof conversations>;

export const ConversationsLive = Layer.effect(
	ConversationsTag,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			activation = yield* Activation,
			db = yield* TenantDb,
			live = yield* Live,
			files = yield* Files,
			outbound = yield* OutboundTag,
			wake = yield* Wake,
			handlers = yield* RunHandlers,
			notices = yield* WorkspaceNotices;
		const fileContext =
			yield* Effect.context<Effect.Services<ReturnType<typeof prepareNoticeFiles>>>();
		const api = conversations({
			crypto: yield* SecureRandom.SecureRandom,
			engine: {
				manifest,
				db,
				live
			},
			files,
			filesReady: (ids) => prepareNoticeFiles(ids).pipe(Effect.provideContext(fileContext)),
			logs: yield* Logs,
			outbound,
			announce: wake.at,
			publicUrl: activation.public_url,
			undelivered: notices.undelivered
		});
		yield* handlers.register(api.handlers);
		return api;
	})
);
