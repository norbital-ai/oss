// The message queue: how a person's message reaches a turn. A message goes at once: it is queued in one
// statement with the conversation's `agent.turn` run, so no process death strands it, the next step of a running turn takes
// it (an open `wait` gives way, so the step ends) and an idle conversation starts a turn. Only the sender holds a message
// back: `schedule` keeps it until a time (its own run) or until the running work has finished, one message per finish, after
// the plan's verifier cleared, with no sub-agent running and no card awaiting the person. A stop cancels what waits for
// the finish, never what waits for a time.
import { Context, Effect, Option, PubSub, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { chargedPiece } from '../access/rate.ts';
import type { Authority } from '../contracts.ts';
import {
	cancel as cancelMessage,
	move,
	msg as messagePiece,
	MSG,
	post as postMessage,
	preview
} from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { enqueue } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { type Commit, inserted } from './commit.ts';
import { answered, opened, reopened } from './conversation.ts';
import { restart } from './restart.ts';
import {
	AgentRefusal,
	memberAs,
	Message,
	signature,
	visitorAs,
	type As,
	type MessageRow
} from './schema.ts';

/** A person's message as the row it posts, in `state`: their text (with their zone) and files. */
export const personMessage = (
	o: {
		readonly conversation: string;
		readonly text: string;
		readonly tz?: string | undefined;
		readonly mode?: MessageRow['mode'] | undefined;
		readonly as: As;
		readonly author?: string | null | undefined;
		readonly files?: readonly Json[] | undefined;
	},
	state: 'queued' | 'scheduled' | 'pending'
) => ({
	conversation: o.conversation,
	role: 'user' as const,
	content: { text: o.text, ...(o.tz === undefined ? {} : { tz: o.tz }) },
	text: o.text,
	state,
	mode: o.mode,
	as: o.as,
	author: o.author,
	files: o.files
});
/** One scheduled message's time: its input names the row. */
export const SCHEDULED_RUN = 'agent.scheduled';
type QueueConfig = {
	readonly db: TenantDbShape;
	readonly commit: Commit;
	readonly now: Effect.Effect<string>;
	/** Runs the conversation's turn, now or once the running one ends; never waits for it. */
	readonly start: (conversation: string) => Effect.Effect<void>;
};
const ScheduledInput = Schema.Struct({ conversation: Schema.String, message: Schema.String });
const owns = (by: Authority | undefined, as: As | null) =>
	by === undefined ||
	by.admin ||
	(by.actor.kind === 'member' && as !== null && 'member' in as && as.member === by.actor.id);

export const messageQueue = Effect.fn('MessageQueue.make')(function* (cfg: QueueConfig) {
	const { db, commit } = cfg;
	/** Conversations whose running turn just got input: an open `wait` hears it (`heard`). */
	const steers = yield* PubSub.unbounded<string>();

	const stored = Effect.fn('MessageQueue.stored')(function* (message: string) {
		const found = yield* db.one(
			Schema.Struct({ r: Message }),
			sql(`SELECT ${MSG} FROM sys_message m WHERE id = $1`, message)
		);
		return Option.getOrUndefined(found)?.r;
	});

	/** Input is waiting for the conversation. */
	const waiting = (conversation: string) =>
		db.value(
			Schema.Boolean,
			sql(
				`SELECT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'queued')`,
				conversation
			)
		);

	const post = Effect.fn('MessageQueue.post')(function* (o: Parameters<AgentsShape['post']>[0]) {
		yield* commit(opened(o.conversation, o.text));
		const chain = new Chain();
		if (o.charged !== undefined) chargedPiece(chain, o.charged);
		const question =
			o.question === undefined
				? undefined
				: messagePiece(
						chain,
						`UPDATE sys_message m SET meta = meta || '{"answered":true}'::jsonb
			WHERE id = ${chain.p(o.question)} AND conversation = ${chain.p(o.conversation)} AND role = 'assistant'
			AND meta->>'tag' = 'reply' AND meta->>'asked' = 'true' AND meta ? 'question' AND NOT (meta ? 'answered')
			AND NOT EXISTS (SELECT 1 FROM sys_message newer WHERE newer.conversation = m.conversation AND newer.seq > m.seq
			AND newer.role = 'user' AND newer.meta->>'tag' IS DISTINCT FROM 'report'
			AND newer.state IS DISTINCT FROM 'cancelled' AND newer.state IS DISTINCT FROM 'scheduled')`
					);
		const source = postMessage(
			chain,
			{
				...personMessage(o, 'queued'),
				...(o.question === undefined ? {} : { meta: { tag: 'answer', question: o.question } }),
				supersedes: o.supersedes
			},
			question === undefined ? 'true' : `EXISTS (SELECT 1 FROM ${question})`
		);
		answered(chain, o.conversation, yield* cfg.now, source, visitorAs(o.as));
		if (o.question === undefined) return yield* inserted(commit, chain, source);
		const [row] = (yield* commit(chain, source)).messages;
		if (row === undefined)
			return yield* FuselageError.make(
				'conflict',
				'commit',
				'This question is no longer waiting for an answer. Read the latest conversation.'
			);
		return row;
	});

	/** Holds a message until `at`, or with `at` null until the running work finishes. */
	const schedule = Effect.fn('MessageQueue.schedule')(function* (
		o: Parameters<AgentsShape['post']>[0] & { readonly at: string | null }
	) {
		const chain = new Chain();
		if (o.charged !== undefined) chargedPiece(chain, o.charged);
		const source = postMessage(chain, {
			...personMessage(o, 'scheduled'),
			meta: { tag: 'scheduled', ...(o.at === null ? {} : { at: o.at }) }
		});
		if (o.at !== null)
			enqueue(chain, {
				select: `SELECT '${SCHEDULED_RUN}'::text AS automation,
					jsonb_build_object('conversation', ${chain.p(o.conversation)}::text, 'message', (SELECT r->>'id' FROM ${source})) AS input,
					${chain.p(o.at)}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth`
			});
		return yield* inserted(commit, chain, source);
	});

	/** A scheduled message's time came: it goes like any message, and like any follow-up reopens a stopped conversation. */
	const due = Effect.fn('MessageQueue.due')(function* (input: Json) {
		const { conversation, message } = yield* Schema.decodeUnknownEffect(ScheduledInput)(input).pipe(
			Effect.mapError((error) =>
				FuselageError.make('invalid_input', 'decode', error.message, error)
			)
		);
		const chain = new Chain();
		const source = move(chain, 'due', `m.id = ${chain.p(message)}`, 'meta = NULL');
		reopened(chain, conversation, `EXISTS (SELECT 1 FROM ${source})`);
		answered(chain, conversation, yield* cfg.now, source);
		const sent = (yield* commit(chain, source)).messages.length > 0;
		if (sent) yield* cfg.start(conversation);
		return { sent };
	});

	/**
	 * The turn would end here: the oldest message scheduled for the finish becomes its next input, once nothing else
	 * is at work. Answers whether one did. The verifier ran before this and a sent-back plan left a queued note.
	 */
	const finished = Effect.fn('MessageQueue.finished')(function* (
		conversation: string,
		turn: string
	) {
		const chain = new Chain(),
			id = chain.p(conversation);
		const source = move(
			chain,
			'due',
			`m.id = (SELECT id FROM sys_message WHERE conversation = ${id} AND state = 'scheduled' AND meta->>'at' IS NULL ORDER BY seq LIMIT 1)
			AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${id} AND state IN ('queued', 'confirm', 'approved'))
			AND EXISTS (SELECT 1 FROM sys_conversation WHERE id = ${id} AND status = 'running' AND lease_turn = ${chain.p(turn)})
			AND NOT EXISTS (SELECT 1 FROM sys_conversation WHERE parent = ${id} AND status = 'running')`,
			'meta = NULL'
		);
		return (yield* commit(chain, source)).messages.length > 0;
	});

	/** Edits waiting input in place, its files with it. */
	const edit = Effect.fn('MessageQueue.edit')(function* (
		row: MessageRow,
		text: string,
		as: As,
		author: string | null,
		files: readonly Json[]
	) {
		const chain = new Chain(),
			id = chain.p(row.id),
			words = chain.p(text),
			refs = `${chain.p(files)}::jsonb`;
		const source = messagePiece(
			chain,
			`UPDATE sys_message m SET text = ${words}, preview = ${chain.p(preview(text))}, content = content || jsonb_build_object('text', ${words}::text),
			"as" = ${chain.p(as)}::jsonb, author = ${chain.p(author)}
			WHERE id = ${id} AND state IN ('queued', 'scheduled')`,
			undefined,
			refs
		);
		capturePiece(
			chain,
			'revised_inputs',
			'sys_conversation',
			`UPDATE sys_conversation SET inputs =
			(SELECT coalesce(jsonb_agg(f ORDER BY at), '[]'::jsonb) FROM jsonb_array_elements(inputs) WITH ORDINALITY AS x(f, at) WHERE f->>'message' IS DISTINCT FROM ${id})
			|| (SELECT coalesce(jsonb_agg(f || jsonb_build_object('message', ${id}::text)), '[]'::jsonb) FROM jsonb_array_elements(${refs}) f)
			WHERE id = ${chain.p(row.conversation)} AND EXISTS (SELECT 1 FROM ${source})`
		);
		if ((yield* commit(chain, source)).messages.length === 0)
			return yield* new AgentRefusal({
				message: 'The message was delivered before the edit. Read the latest conversation.'
			});
	});

	const revise = Effect.fn('MessageQueue.revise')(function* (
		messageId: string,
		text: string,
		by?: Authority,
		attachments?: readonly Json[]
	) {
		const row = yield* stored(messageId);
		if (row === undefined || row.role !== 'user' || row.as === null)
			return yield* new AgentRefusal({ message: 'only a posted message can be revised' });
		if (!owns(by, row.as))
			return yield* new AgentRefusal({ message: 'only its author revises a message' });
		const newer = yield* db.value(
			Schema.Boolean,
			sql(`SELECT EXISTS (SELECT 1 FROM sys_message WHERE supersedes = $1)`, messageId)
		);
		if (newer)
			return yield* new AgentRefusal({ message: 'only the newest revision can be revised' });
		const files = attachments ?? row.files ?? [];
		if (text.trim() === '' && files.length === 0)
			return yield* new AgentRefusal({ message: 'A message needs text or an attachment.' });
		const [as, author] =
			by?.actor.kind === 'member'
				? [memberAs(by.actor.id, by), signature(by.actor.id, by)]
				: [row.as, row.author];
		if (row.state === 'queued' || row.state === 'scheduled') {
			yield* edit(row, text, as, author, files);
			return row.id;
		}
		const { conversation, mode } = row;
		const next = {
			conversation,
			as,
			text,
			author,
			mode: mode ?? 'agent',
			supersedes: row.id,
			files
		};
		return (yield* post(next)).id;
	});

	const remove = Effect.fn('MessageQueue.remove')(function* (messageId: string, by?: Authority) {
		const row = yield* stored(messageId);
		if (by !== undefined && (row === undefined || !owns(by, row.as)))
			return yield* new AgentRefusal({ message: 'only its author removes a queued message' });
		if (row === undefined) return;
		const chain = new Chain();
		runPiece(
			chain,
			'unscheduled',
			`DELETE FROM sys_run WHERE automation = '${SCHEDULED_RUN}' AND state = 'queued' AND input->>'message' = ${chain.p(messageId)}`
		);
		cancelMessage(chain, row.conversation, messageId, true);
		yield* commit(chain);
	});

	const reorder = Effect.fn('MessageQueue.reorder')(function* (
		conversation: string,
		ids: readonly string[],
		by?: Authority
	) {
		const queued = yield* db.rows(
			Schema.Struct({ r: Message }),
			sql(
				`SELECT ${MSG} FROM sys_message m WHERE conversation = $1 AND state = 'queued' AND id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
				conversation,
				JSON.stringify(ids)
			)
		);
		if (queued.length !== new Set(ids).size || queued.length !== ids.length)
			return yield* new AgentRefusal({
				message: 'only queued messages of this conversation can be reordered'
			});
		if (queued.some(({ r }) => !owns(by, r.as)))
			return yield* new AgentRefusal({ message: 'only its author reorders a queued message' });
		// the rows swap their own seq values, so nothing else in the transcript moves
		const chain = new Chain();
		const want = chain.cte(
			'want',
			`SELECT id, ord FROM jsonb_array_elements_text(${chain.p(ids)}::jsonb) WITH ORDINALITY AS t(id, ord)`
		);
		const locked = chain.cte(
			'locked',
			`SELECT m.id, m.seq FROM sys_message m JOIN ${want} w ON w.id = m.id
			WHERE m.conversation = ${chain.p(conversation)} AND m.state = 'queued' ORDER BY m.id FOR UPDATE OF m`
		);
		chain.assert(
			`(SELECT count(*) FROM ${locked}) = ${chain.p(ids.length)}`,
			'conflict',
			{ message: 'The queue changed before it could be reordered. Read the latest conversation.' },
			'true'
		);
		messagePiece(
			chain,
			`WITH slot AS (SELECT seq, row_number() OVER (ORDER BY seq) AS n FROM ${locked})
			UPDATE sys_message m SET seq = slot.seq FROM ${want} JOIN slot ON slot.n = want.ord
			WHERE m.id = want.id AND m.id IN (SELECT id FROM ${locked}) AND m.state = 'queued'`
		);
		yield* commit(chain);
	});

	return {
		post,
		schedule,
		due,
		finished,
		revise,
		remove,
		reorder,
		restart: (message: string, by: Authority) => restart(commit, message, by),
		/** Input landed for a running turn. */
		ring: (conversation: string) => PubSub.publish(steers, conversation).pipe(Effect.asVoid),
		/** Ends once input waits for the conversation. */
		heard: (conversation: string) =>
			Effect.scoped(
				Effect.gen(function* () {
					const rings = yield* PubSub.subscribe(steers);
					while (!(yield* waiting(conversation)))
						yield* PubSub.take(rings).pipe(
							Effect.repeat({ until: (ring) => ring === conversation })
						);
				})
			),
		waiting
	};
});
export type Queue = Effect.Success<ReturnType<typeof messageQueue>>;
export class MessageQueue extends Context.Service<MessageQueue, Queue>()('fuselage/MessageQueue') {}
