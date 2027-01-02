// The conversation rows: inbound history, the outbox and envoy transcripts are
// `sys_message` rows in a `sys_conversation` (one per provider chat or mail thread of an instance), the system models the
// agents area shares. The notice writer queues each connection delivery in the same captured statement.
import type { Json } from '../../decl/values.ts';
import * as EffectArray from 'effect/Array';
import { Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TenantDb } from '../db/tenant-db.ts';
import { Chain } from '../write/sql.ts';
import { capturePiece } from '../db/captured.ts';
import { sha256_hex } from '@norbital-ai/store';
import type { As, MessageRow } from '../agent/schema.ts';
import { lockedHead } from '../queue.ts';
import { DRAIN_KEY_PREFIX } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { threadSql } from './store.sql.ts';

/** A `sys_message` row as the piece builder writes it. */
export type MessageInsert = {
	readonly conversation: string;
	readonly role: MessageRow['role'];
	readonly content: Json;
	readonly text?: string | null | undefined;
	readonly state?: MessageRow['state'] | undefined;
	readonly mode?: MessageRow['mode'] | undefined;
	readonly as?: As | null | undefined;
	readonly author?: string | null | undefined;
	readonly meta?: Json | undefined;
	readonly files?: Json | undefined;
	readonly turn?: string | null | undefined;
	readonly supersedes?: string | null | undefined;
};

/** The unified platform run that buffers, classifies, and dispatches channel messages per conversation. */
export const CHANNEL_TRIAGE = 'channel.triage';
/** Coalescing drain key for a conversation's channel triage run (released on claim). */
export const triageKey = (conversation: string): string =>
	`${DRAIN_KEY_PREFIX}${CHANNEL_TRIAGE}:${conversation}`;
/** Max burst hold for visibly partial chat messages (ms). */
export const CHANNEL_HOLD_MAX_MS = 3000;
/** Presence typing extension increment (ms), capped by `CHANNEL_HOLD_MAX_MS`. */
export const CHANNEL_TYPING_MS = 1000;

/**
 * Extends an active held `channel.triage` run when a sender is still typing, never earlier than its
 * current `due_at` and never past `first + CHANNEL_HOLD_MAX_MS`. Returns piece alias `held`.
 */
export const extendTriageHold = (chain: Chain, conversationSql: string, nowParam: string) =>
	runPiece(
		chain,
		'held',
		`UPDATE sys_run SET due_at = greatest(due_at, least(${nowParam}::timestamptz + interval '${CHANNEL_TYPING_MS} milliseconds', (input->>'first')::timestamptz + interval '${CHANNEL_HOLD_MAX_MS} milliseconds'))
		WHERE automation = '${CHANNEL_TRIAGE}' AND state = 'queued' AND input->>'conversation' = (${conversationSql})::text AND input ? 'first'`,
		{ returning: 'due_at' }
	);

/** Stable ids: a redelivery of the same provider message is the same row (deduplicated by `(instance, provider_id)`). */
export const stableId = (...parts: readonly string[]): string => {
	const h = sha256_hex(JSON.stringify(parts));
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
export const conversationId = (instance: string, thread: string): string =>
	stableId('conversation', instance, thread);
/**
 * A served mailbox keeps one conversation per (mail thread, sender): `<thread>\x1f<sender>`, `?` before a sender its
 * receiving server did not vouch for, so a stranger replying in a thread, or forging its sender, opens their own.
 */
export const SENDER = '\u001f';
export const senderThread = (thread: string, sender: string, authenticated: boolean): string =>
	`${providerThread(thread)}${SENDER}${authenticated ? '' : '?'}${sender}`;
/** The provider's thread of a conversation's, without its sender. */
export const providerThread = (thread: string): string => thread.split(SENDER)[0] ?? thread;
export const messageId = (instance: string, provider_id: string): string =>
	stableId('message', instance, provider_id);

/** List previews cut on a character boundary at 2 KiB. */
export function preview(text: string): string {
	const bytes = new TextEncoder().encode(text);
	return bytes.length <= 2048
		? text
		: new TextDecoder().decode(bytes.slice(0, 2045)).replace(/\uFFFD+$/, '') + '...';
}
/**
 * A message's files: its conversation's inputs that name it (`message`), in their order. A file is held once, by the
 * conversation (`sys_conversation.inputs`); a message row carries none.
 */
export const filesOf = (m: string): string =>
	`(SELECT coalesce(jsonb_agg(f.e - 'message' ORDER BY f.at), '[]'::jsonb) FROM sys_conversation fc, jsonb_array_elements(fc.inputs) WITH ORDINALITY AS f(e, at)
	WHERE fc.id = ${m}.conversation AND f.e->>'message' = ${m}.id)`;
const messageImage = (alias: string, files = filesOf(alias)): string =>
	`((to_jsonb(${alias}) - 'preview') || jsonb_build_object('files', ${files}))`;
export const MSG = `${messageImage('m')} AS r`;
/** What a transcript never shows or sends: an integration's own record of its delivery. */
const DELIVERY = `'{preview,integration,about,origin,version,source_at,refused,edited_at,attempts,next_attempt_at,claimed_at,read_by,error,message,thread,epoch,delivery,presume_at}'::text[]`;
/** Conversation `$1`'s rows. Its inputs are opened once for every row's files, not once a row (`MSG`). */
export const transcriptSql = (which = 'ORDER BY m.seq'): string =>
	`SELECT (to_jsonb(m) - ${DELIVERY}) || jsonb_build_object('files', coalesce(f.files, '[]'::jsonb)) AS r
	FROM sys_message m LEFT JOIN (
		SELECT x.e->>'message' AS message, jsonb_agg(x.e - 'message' ORDER BY x.at) AS files
		FROM sys_conversation c, jsonb_array_elements(c.inputs) WITH ORDINALITY AS x(e, at) WHERE c.id = $1 GROUP BY 1
	) f ON f.message = m.id
	WHERE m.conversation = $1 ${which}`;
const names = new WeakMap<Chain, number>();
export function msg(
	c: Chain,
	statement: string,
	returning?: string | ((before: string, after: string) => string),
	files?: string
): string {
	const n = names.get(c) ?? 0;
	names.set(c, n + 1);
	return capturePiece(c, `msg${n}`, 'sys_message', statement, {
		returning: returning ?? `${messageImage('m', files)} AS r`,
		image: (alias, side) => messageImage(alias, side === 'new' ? files : undefined)
	});
}

type Move = {
	readonly from: readonly (NonNullable<MessageRow['state']> | 'job')[];
	readonly to: MessageRow['state'];
};
/**
 * A message's `state` is one machine. A message enters it as `pending` (a burst the throttle holds), `queued`,
 * `scheduled`, `streaming` (a reply being written), `running` (a tool call), `confirm` (a card) or `job` (what a dead
 * host's job would say); `null` is settled. These are its moves, the states each leaves and the one it enters. Two are
 * written where they are decided: `claim` (`queued` to `consumed`, below) and a card's answer (`confirm` to `approved`
 * to settled, `agent/confirm.ts`).
 */
const MOVES = {
	/** Held input is waited for no longer: the next step of its conversation hears it. */
	admit: { from: ['pending'], to: 'queued' },
	/** Its time came, or the work it waited for finished. */
	due: { from: ['scheduled'], to: 'queued' },
	cancel: { from: ['queued', 'pending', 'scheduled'], to: 'cancelled' },
	/** The card was never answered. */
	decline: { from: ['confirm'], to: null },
	/** The card was approved, and whatever ran it left no receipt. */
	unreported: { from: ['approved'], to: null },
	/** The step ended before the row did. */
	cut: { from: ['streaming', 'running'], to: null },
	/** The job ended, or its host did: its note becomes input. */
	report: { from: ['job'], to: 'queued' }
} satisfies Record<string, Move>;
/** Moves the messages (`m`) that `where` names, if they are in a state the move leaves, setting `set` with it. */
export const move = (c: Chain, name: keyof typeof MOVES, where: string, set?: string): string => {
	const { from, to }: Move = MOVES[name];
	return msg(
		c,
		`UPDATE sys_message m SET state = ${to === null ? 'NULL' : `'${to}'`}${set === undefined ? '' : `, ${set}`}
		WHERE m.state IN (${from.map((state) => `'${state}'`).join(', ')}) AND ${where}`
	);
};

export function post(
	c: Chain,
	message: MessageInsert & { readonly addressed?: false | undefined },
	where: string = 'true'
): string {
	const text = message.text ?? null,
		files = EffectArray.isArray<typeof message.files>(message.files) ? message.files : [],
		refs = c.p(files);
	const row = msg(
		c,
		`INSERT INTO sys_message AS m (id, conversation, role, content, text, preview, state, mode, "as", author, meta, turn, supersedes, addressed)
	SELECT uuidv7()::text, ${c.p(message.conversation)}, ${c.p(message.role)}, ${c.p(message.content)}::jsonb, ${c.p(text)}, ${c.p(preview(text ?? ''))},
		${c.p(message.state === undefined ? 'queued' : message.state)}, ${c.p(message.mode === undefined ? 'agent' : message.mode)}, ${c.p(message.as ?? null)}::jsonb, ${c.p(message.author ?? null)},
		${c.p(message.meta === undefined ? null : message.meta)}::jsonb, ${c.p(message.turn ?? null)}, ${c.p(message.supersedes ?? null)}, ${c.p(message.addressed ?? true)} WHERE ${where}`,
		// the row it returns carries its files already: a sibling statement's update is not visible to its RETURNING
		`${messageImage('m', `${refs}::jsonb`)} AS r`,
		`${refs}::jsonb`
	);
	// a posted file is one of the conversation's inputs, naming its message
	if (files.length > 0)
		capturePiece(
			c,
			`${row}_inputs`,
			'sys_conversation',
			`UPDATE sys_conversation SET inputs = inputs || (SELECT jsonb_agg(f || jsonb_build_object('message', (SELECT r->>'id' FROM ${row})))
			FROM jsonb_array_elements(${refs}::jsonb) f) WHERE id = ${c.p(message.conversation)} AND EXISTS (SELECT 1 FROM ${row})`
		);
	return row;
}
export function claim(c: Chain, conversation: string, turn: string): string {
	const waiting = `q.conversation = ${c.p(conversation)} AND q.state = 'queued' AND q.delivered_turn IS NULL AND q.addressed IS DISTINCT FROM false
		AND EXISTS (SELECT 1 FROM sys_conversation WHERE id = q.conversation AND status = 'running' AND lease_turn = ${c.p(turn)})`;
	// a message joins the transcript where it is heard, the tail, oldest first: what the model already read never moves
	return msg(
		c,
		`WITH queue_head AS MATERIALIZED (${lockedHead({
			from: 'sys_message q',
			where: `${waiting} AND q."as" IS NOT DISTINCT FROM (SELECT q."as" FROM sys_message q WHERE ${waiting} ORDER BY q.seq LIMIT 1)`,
			order: 'q.seq',
			columns: 'q.id, q.seq'
		})})
	UPDATE sys_message m SET state = 'consumed', turn = ${c.p(turn)}, delivered_turn = ${c.p(turn)}, seq = heard.seq
	FROM (SELECT id, nextval(pg_get_serial_sequence('sys_message', 'seq')) AS seq FROM queue_head ORDER BY queue_head.seq) heard
	WHERE m.id = heard.id`
	);
}
export function stream(
	c: Chain,
	message: string,
	text: string,
	content: Json = { text, toolCalls: [] }
): string {
	return msg(
		c,
		`UPDATE sys_message m SET state = 'streaming', text = ${c.p(text)}, preview = ${c.p(preview(text))}, content = ${c.p(content)}::jsonb WHERE id = ${c.p(message)}`
	);
}
export function settle(
	c: Chain,
	message: string,
	patch: Pick<MessageInsert, 'content' | 'text' | 'state' | 'meta'> & {
		readonly as?: As | null | undefined;
	}
): string {
	return msg(
		c,
		`UPDATE sys_message m SET content = ${c.p(patch.content)}::jsonb, text = ${c.p(patch.text ?? null)},
	preview = ${c.p(preview(patch.text ?? ''))}, state = ${c.p(patch.state === undefined ? null : patch.state)}, meta = ${c.p(patch.meta === undefined ? null : patch.meta)}::jsonb
	${patch.as === undefined ? '' : `, "as" = ${c.p(patch.as)}::jsonb`} WHERE id = ${c.p(message)}`
	);
}
/** Cancels a conversation's waiting input, or one `message` of it. A message scheduled for a time outlives a stop. */
export function cancel(
	c: Chain,
	conversation: string,
	message: string | null,
	all_scheduled = false
): string {
	const source = move(
		c,
		'cancel',
		`m.conversation = ${c.p(conversation)}
		${message === null ? '' : `AND m.id = ${c.p(message)}`}
		${all_scheduled ? '' : "AND (m.state <> 'scheduled' OR m.meta->>'at' IS NULL)"}`
	);
	msg(
		c,
		`UPDATE sys_message m SET meta = meta - 'answered' WHERE id IN
		(SELECT r->'meta'->>'question' FROM ${source} WHERE r->'meta'->>'tag' = 'answer')`
	);
	return source;
}
/** Declines the cards a conversation, or one `turn` of it, still holds for an answer; each names what it left undone. */
export const decline = (c: Chain, conversation: string, reason: string, turn?: string): string =>
	move(
		c,
		'decline',
		`m.conversation = ${c.p(conversation)} AND m.role = 'tool' AND m.meta->>'tag' = 'confirm'
		${turn === undefined ? '' : `AND m.turn = ${c.p(turn)}`}`,
		`content = m.content || jsonb_build_object('result', ${c.p({ declined: true, reason })}::jsonb || coalesce(m.meta->'undone', '{}'::jsonb), 'resumed', true)`
	);
/** A chat address may name its persisted conversation; email carries the provider thread. */
export const threadOf = Effect.fn('Messages.threadOf')(function* (
	instance: string,
	kind: 'chat' | 'email',
	message: { readonly [k: string]: Json },
	crypto: SecureRandom.SecureRandom['Service']
) {
	if (kind === 'email')
		return typeof message['thread'] === 'string' ? message['thread'] : yield* crypto.uuidV7();
	const to = String(message['to']);
	const db = yield* TenantDb;
	const found = yield* db.one(Schema.Struct({ thread: Schema.String }), threadSql(to, instance));
	return Option.match(found, { onNone: () => to, onSome: (row) => row.thread });
});
