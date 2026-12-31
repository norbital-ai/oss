// The conversations' statements (`index.ts`), each built whole from its inputs and described against the schema by
// `index.verify.sql.ts`.
import { Predicate } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { unknownSenders } from '../envoys/senders.ts';
import { delivery_piece } from '../integrations/outbound.ts';
import { classifierEnabled } from '../integrations/scope.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueue, next_due, queue_writes, triggers_of, visitorTrigger } from '../runs/queue.ts';
import { inboxPiece } from '../sync/hint.ts';
import { Chain } from '../write/sql.ts';
import type { Inbound } from './inbound.ts';
import type { Instance } from './index.ts';
import { sendPiece } from './outbound.ts';
import { is_auto_reply } from './status.ts';
import {
	CHANNEL_TRIAGE,
	conversationId,
	extendTriageHold,
	msg as messagePiece,
	preview,
	providerThread,
	SENDER,
	triageKey
} from './store.ts';

/** How a scope picker lists a message's thread. */
export type SeenThread = {
	readonly thread: string;
	readonly kind: 'group' | 'dm';
	readonly title: string | null;
};
/** An attachment the host's files hold, for the row that names it; `position`: its place among the message's attachments. */
export type StoredFile = {
	readonly position: number;
	readonly id: string;
	readonly name: string;
	readonly mime: string;
	readonly size: number;
	readonly key: string;
	readonly sha256: string;
};

/** An admitted row (`role` set) keeps its transcript content; only unadmitted history is rewritten by an edit or a revoke. */
const KEEP = (col: string) =>
	`CASE WHEN sys_message.role IS NULL AND excluded.version > sys_message.version THEN excluded.${col} ELSE sys_message.${col} END`;
/** A revoke, a delete for me or a cleared chat stamps `deleted_at` on every row; it erases content only where no agent saw it. */
const TOMBSTONE = `text = CASE WHEN sys_message.role IS NULL THEN '' ELSE sys_message.text END, preview = CASE WHEN sys_message.role IS NULL THEN '' ELSE sys_message.preview END,
	email = CASE WHEN sys_message.role IS NULL THEN NULL ELSE sys_message.email END`;
/** How many threads a reconcile walks at most. */
const RECENT_THREADS = 200;
/** The stored rows of a thread a repair compares at most, newest first; an older one stays as it is. */
const REPAIR_ROWS = 1000;
/** What an ingest or a clear answers: whether the import start still stood, and when its runs are due. */
const queued = (c: Chain): Commit => ({
	chain: c,
	select: `EXISTS (SELECT 1 FROM source) AS admitted, ${next_due(c)}::text AS next_due`
});
/** The row lock and equality fence make a concurrent boundary change precede or follow this whole statement. */
const fenced = (inst: Instance): Chain => {
	const c = new Chain();
	c.cte(
		'source',
		`SELECT id FROM sys_integration WHERE id = ${c.p(inst.id)} AND import_start IS NOT DISTINCT FROM ${c.p(inst.importStartRaw)}::jsonb FOR SHARE`
	);
	return c;
};
const originOf = (inst: Instance, inbound: Inbound): 'sync' | 'live' =>
	inbound.history || inst.owner !== null ? 'sync' : 'live';
/** SQL: whether someone not signed in here sent it. */
const visitorOf = (c: Chain, inst: Instance, inbound: Inbound) => () =>
	inbound.direction === 'outbound'
		? 'false'
		: unknownSenders(
				c,
				inst.id,
				inst.handle,
				inst.kind === 'email' && inbound.email?.['authenticated'] !== true ? [] : [inbound.sender]
			);

/** The conversation instance a link's event arrived on. */
export const instanceSql = (id: string): Sql =>
	sql(
		'SELECT name, integration, owner, import_start, listen, classifier FROM sys_integration WHERE id = $1',
		id
	);

/** One of Fuselage's own sends, by the id its provider gave it. */
export const ownSendSql = (instance: string, provider_id: string): Sql =>
	sql(
		`SELECT id FROM sys_message WHERE integration = $1 AND provider_id = $2 AND origin IS NULL LIMIT 1`,
		instance,
		provider_id
	);

/** The conversation of the newest message a mail refers to, sent to or by one of `peers`. */
export const linkedThreadSql = (
	instance: string,
	references: readonly string[],
	peers: readonly string[],
	direction: Inbound['direction']
): Sql =>
	sql(
		`SELECT c.thread FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS ref(id, position)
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
		instance,
		JSON.stringify(references),
		JSON.stringify(peers),
		direction
	);

/** A thread the listening scope keeps out: its name and time alone, for the scope pickers. */
export const seenThreadSql = (instance: string, seen: SeenThread, inbound: Inbound): Sql =>
	sql(
		`INSERT INTO fus_seen_thread (instance, thread, kind, title, sender, sender_name, last_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
			 ON CONFLICT (instance, thread) DO UPDATE SET
			 title = coalesce(excluded.title, fus_seen_thread.title),
			 sender = coalesce(nullif(excluded.sender, ''), fus_seen_thread.sender),
			 sender_name = coalesce(excluded.sender_name, fus_seen_thread.sender_name),
			 last_at = greatest(fus_seen_thread.last_at, excluded.last_at)`,
		instance,
		seen.thread,
		seen.kind,
		seen.title,
		inbound.sender,
		inbound.sender_name,
		inbound.sent_at
	);

/** When the source says a stored message was sent. */
export const sourceAtSql = (id: string, instance: string): Sql =>
	sql(
		'SELECT source_at::text AS source_at FROM sys_message WHERE id = $1 AND integration = $2',
		id,
		instance
	);

/** The stored version of a message. */
export const versionSql = (id: string): Sql =>
	sql('SELECT version FROM sys_message WHERE id = $1', id);

/** Fails with `source_changed` once the instance's import start is no longer `importStart`: the first statement of an ingest that carries files. */
export const importFenceSql = (instance: string, importStart: Json): Sql =>
	sql(
		"SELECT fus_assert(EXISTS (SELECT id FROM sys_integration WHERE id = $1 AND import_start IS NOT DISTINCT FROM $2::jsonb FOR SHARE), 'source_changed', NULL)",
		instance,
		importStart
	);

/**
 * The runs a changed message queues in its own statement: the definition's sync inbox (its edits and recalls
 * too), one coalescing `channel.triage` run per conversation when auto-processing is enabled (for both workspace
 * `sys_message` create listeners and active envoys), and any non-create (`update`/`delete`) message listeners.
 */
function queue(
	m: EngineManifest,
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

/** A revoke that names no thread: the message's row is tombstoned, or its id held. */
export const revokeCommit = (
	m: EngineManifest,
	inst: Instance,
	inbound: Inbound,
	id: string,
	now: string
): Commit => {
	const c = fenced(inst);
	// a bare revoke: tombstone the row, or hold the id so the message never lands
	c.cte(
		'msg',
		`SELECT * FROM ${messagePiece(c, `UPDATE sys_message SET deleted_at = ${c.p(now)}::timestamptz, ${TOMBSTONE} WHERE id = ${c.p(id)} AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM source)`, (before, after) => `false AS inserted, to_jsonb(${before}) AS o, to_jsonb(${after}) AS n`)}`
	);
	messagePiece(
		c,
		`INSERT INTO sys_message (id, integration, direction, origin, provider_id, text, preview, deleted_at, created_at)
		SELECT ${c.p(id)}, ${c.p(inst.id)}, 'inbound', ${c.p(originOf(inst, inbound))}, ${c.p(inbound.id)}, '', '', ${c.p(now)}::timestamptz, ${c.p(now)}::timestamptz
		WHERE EXISTS (SELECT 1 FROM source) AND NOT EXISTS (SELECT 1 FROM sys_message WHERE id = ${c.p(id)}) ON CONFLICT (id) DO NOTHING`,
		'id'
	);
	queue(
		m,
		c,
		inst,
		'msg',
		id,
		null,
		inbound.version,
		false,
		now,
		visitorOf(c, inst, inbound),
		true
	);
	return queued(c);
};

/**
 * One inbound message, new, edited or deleted, as one statement: its stored `files`, its conversation, its row, the
 * outbound message it replies to, and the runs it queues. `refs` are its attachments as its conversation keeps them.
 */
export const messageCommit = (
	m: EngineManifest,
	inst: Instance,
	inbound: Inbound,
	{
		id,
		seen,
		files,
		refs,
		now
	}: {
		readonly id: string;
		readonly seen: SeenThread;
		readonly files: readonly StoredFile[];
		readonly refs: readonly Json[];
		readonly now: string;
	}
): Commit => {
	const c = fenced(inst),
		personal = inst.owner !== null,
		origin = originOf(inst, inbound),
		conv = conversationId(inst.id, inbound.thread);
	for (const file of files)
		capturePiece(
			c,
			`f${file.position}`,
			'sys_file',
			`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at) SELECT ${c.p(file.id)}, ${c.p(file.name)}, ${c.p(file.mime)},
			${c.p(file.size)}, ${c.p(file.key)}, ${c.p(file.sha256)}, 'sys_conversation.inputs', ${c.p(now)}::timestamptz WHERE EXISTS (SELECT 1 FROM source) ON CONFLICT (id) DO NOTHING`
		);
	if (!inbound.deleted && inbound.thread !== '') {
		c.cte(
			'seen_thread',
			`INSERT INTO fus_seen_thread (instance, thread, kind, title, sender, sender_name, last_at)
			 SELECT ${c.p(inst.id)}, ${c.p(seen.thread)}, ${c.p(seen.kind)}, ${c.p(seen.title)}, ${c.p(inbound.sender)}, ${c.p(inbound.sender_name)}, ${c.p(inbound.sent_at)}::timestamptz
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
	const inputs = refs.map((ref) => (Predicate.isObject(ref) ? { ...ref, message: id } : ref));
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
		const answers =
			mail !== null ? [...inbound.references, providerThread(inbound.thread)] : [inbound.reply_to];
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
				? { ...mail, attachments: refs }
				: {
						id: inbound.id,
						thread: inbound.thread,
						sent_at: inbound.sent_at,
						from: { handle: inbound.sender, name: inbound.sender_name },
						reply_to: inbound.reply_to,
						text: inbound.text,
						attachments: refs
					};
		delivery_piece(
			m,
			c,
			`integration = ${c.p(inst.id)} AND conversation = ${c.p(conv)}
			AND (provider_id IN (SELECT jsonb_array_elements_text(${c.p(answers)}::jsonb))
				OR thread IN (SELECT jsonb_array_elements_text(${c.p(answers)}::jsonb)))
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
		m,
		c,
		inst,
		'changed',
		id,
		conv,
		inbound.version,
		liveEnvoyCandidate,
		now,
		visitorOf(c, inst, inbound),
		inbound.deleted
	);
	return queued(c);
};

/** A cleared or deleted chat: its rows up to `before` are tombstoned, and the sync inbox names them. */
export const clearCommit = (
	m: EngineManifest,
	inst: Instance,
	thread: string,
	before: string,
	now: string
): Commit => {
	const c = fenced(inst);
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
	return queued(c);
};

/** The sender is still typing: the thread's held burst is decided later (`extendTriageHold`). */
export const typingCommit = (instance: string, thread: string, now: string): Commit => {
	const chain = new Chain();
	extendTriageHold(
		chain,
		`(SELECT id FROM sys_conversation WHERE integration = ${chain.p(instance)} AND thread = ${chain.p(thread)})`,
		chain.p(now)
	);
	return { chain, select: '(SELECT min(due_at)::text FROM held) AS due' };
};

/** The threads of an instance active since `since`, the latest first. */
export const recentThreadsSql = (instance: string, since: string): Sql =>
	sql(
		// one probe of (conversation, seq) per conversation of the instance: its newest row says when it was last active
		`SELECT c.thread FROM sys_conversation c CROSS JOIN LATERAL
			(SELECT m.created_at FROM sys_message m WHERE m.conversation = c.id ORDER BY m.seq DESC LIMIT 1) newest
			WHERE c.integration = $1 AND c.thread IS NOT NULL AND newest.created_at >= $2::timestamptz
			ORDER BY newest.created_at DESC LIMIT ${RECENT_THREADS}`,
		instance,
		since
	);

/** A provider thread's stored messages sent since `since`; `settled`: sent from `from` on and before `until`. */
export const storedThreadSql = (
	instance: string,
	thread: string,
	since: string,
	from: string,
	until: string
): Sql =>
	sql(
		`SELECT provider_id, version, origin, deleted_at IS NOT NULL AS deleted,
			sent_at >= $4::timestamptz AND sent_at < $5::timestamptz AS settled FROM sys_message
			WHERE conversation IN (SELECT id FROM sys_conversation WHERE integration = $2 AND (id = $1 OR starts_with(thread, $6)))
			AND integration = $2 AND provider_id IS NOT NULL AND sent_at >= $3::timestamptz
			ORDER BY seq DESC LIMIT ${REPAIR_ROWS}`,
		conversationId(instance, thread),
		instance,
		since,
		from,
		until,
		`${thread}${SENDER}`
	);

/** A message already built, queued for delivery. */
export const sendCommit = (message: Parameters<typeof sendPiece>[1], now: string): Commit => {
	const c = new Chain();
	sendPiece(c, message, now);
	return { chain: c, select: `${next_due(c)}::text AS due` };
};
