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
import { Clock, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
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
import { CapturedResult, nativeCommit } from '../db/captured.ts';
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
	emailRecipientsOf,
	ListeningScope,
	matchesListeningScope,
	scopeNeedsDirectory
} from '../integrations/scope.ts';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import { SHELL_ZH } from '../../shell/i18n-zh.ts';
import { directoryMatchesForHandles } from '../envoys/senders.ts';
import { notice_sends, prepareNoticeFiles } from '../notifications/notify.ts';
import { consumeLinkCode, isLinkCode } from '../notifications/preferences.ts';
import { NOTICE_DELIVER } from '../notifications/queue.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { canonical } from '@norbital-ai/store';
import { InboundMessage, normalizeInbound, type Inbound } from './inbound.ts';
import { permitsImport } from '../integrations/import-start.ts';
import { prepareSend } from './outbound.ts';
import { is_reported } from './status.ts';
import { messageId, preview, providerThread, SENDER, senderThread, stableId } from './store.ts';
import {
	clearCommit,
	importFenceSql,
	instanceSql,
	linkedThreadSql,
	messageCommit,
	ownSendSql,
	recentThreadsSql,
	revokeCommit,
	seenThreadSql,
	sendCommit,
	sourceAtSql,
	storedThreadSql,
	typingCommit,
	versionSql,
	type SeenThread,
	type StoredFile
} from './index.sql.ts';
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
export type Instance = {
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
/** What a reconcile walks: threads with activity this recently. */
const RECENT_MS = 7 * 86_400_000;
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
			instanceSql(id)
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
		bins: readonly Uint8Array[] | undefined
	) {
		const refs: Json[] = [],
			files: StoredFile[] = [];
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
				refs.push(a.id === undefined ? named : { id: a.id, ...named });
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
			files.push({
				position: i,
				id,
				name: a.name,
				mime,
				size: data.byteLength,
				key: blob.key,
				sha256: blob.sha256
			});
			refs.push({ id, ...named });
		}
		return { refs, files };
	});
	const ingest = Effect.fn('Agents.ingest')(function* (
		inst: Instance,
		message: Json,
		bins: readonly Uint8Array[] | undefined,
		history: boolean
	) {
		const now = yield* clock;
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
		const fuselageEcho = yield* db.one(
			Schema.Struct({ id: Schema.String }),
			ownSendSql(inst.id, normalized.id)
		);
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
			const linked = yield* db.one(
				Schema.Struct({ thread: Schema.String }),
				linkedThreadSql(inst.id, normalized.references, peerAddresses, normalized.direction)
			);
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
		const seen: SeenThread = {
			thread:
				inst.kind === 'email'
					? isOutbound
						? (emailRecipientsOf(inbound.email)[0] ?? inbound.sender)
						: inbound.sender
					: inbound.thread,
			kind: inbound.group ? 'group' : 'dm',
			title: inbound.group ? inbound.title : inbound.sender_name
		};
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
						.write(seenThreadSql(inst.id, seen, inbound))
						.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
				return null;
			}
		}
		if (!permitsImport(inst.import_start, inbound.source_at ?? undefined)) {
			if (!inbound.deleted || inbound.source_at !== null) return null;
			const previous = yield* db.one(
				Schema.Struct({ source_at: Schema.NullOr(Schema.String) }),
				sourceAtSql(messageId(inst.id, inbound.id), inst.id)
			);
			if (
				Option.isNone(previous) ||
				!permitsImport(inst.import_start, previous.value.source_at ?? undefined)
			)
				return null;
		}
		const id = messageId(inst.id, inbound.id);

		const content =
			inbound.deleted || !inbound.attachments.some((attachment) => attachment.bin !== undefined)
				? true
				: yield* db
						.one(Schema.Struct({ version: Schema.NullOr(Schema.String) }), versionSql(id))
						.pipe(
							Effect.map(
								(row) =>
									Option.isNone(row) ||
									row.value.version === null ||
									row.value.version < inbound.version
							)
						);
		// Uploads finish before SQL acquisition; the batch rechecks the source under its native row lock.
		const stored =
			inbound.deleted || !content ? { refs: [], files: [] } : yield* files(inst.id, inbound, bins);
		let nextDueAt: string | undefined;
		const persist = (write: typeof db.write) =>
			Effect.gen(function* () {
				const built =
					inbound.deleted && inbound.thread === ''
						? revokeCommit(m, inst, inbound, id, now)
						: messageCommit(m, inst, inbound, { id, seen, ...stored, now });
				const row = yield* nativeCommit(
					write,
					cfg.engine.live.publish,
					built.chain,
					Queued,
					built.select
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
								statements: [importFenceSql(inst.id, inst.importStartRaw), statement]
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
		const built = clearCommit(m, inst, thread, before, yield* clock);
		const row = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			built.chain,
			Queued,
			built.select
		);
		if (!row.admitted) return yield* Effect.fail(source_changed('clear'));
		yield* announce(row.next_due);
	});
	/** The sender is still typing: the thread's held burst is decided later, within its cap (`extendTriageHold`). */
	const stillTyping = Effect.fn('Conversations.stillTyping')(function* (
		instance: string,
		thread: string
	) {
		const built = typingCommit(instance, thread, yield* clock);
		const held = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			built.chain,
			Due,
			built.select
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
		const rows = yield* db.rows(
			Schema.Struct({ thread: Schema.String }),
			recentThreadsSql(instance, since)
		);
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
		const stored = yield* db.rows(
			StoredMessage,
			storedThreadSql(
				instance,
				thread,
				since,
				page.since !== undefined && Date.parse(page.since) > Date.parse(since) ? page.since : since,
				new Date(at - SETTLE_MS).toISOString()
			)
		);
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
			id = options.id ?? (yield* newId);
		const built = sendCommit(
			{ ...prepared, id, ...(options.kind === undefined ? {} : { kind: options.kind }) },
			now
		);
		const queued = yield* nativeCommit(
			db.write,
			cfg.engine.live.publish,
			built.chain,
			Due,
			built.select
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
