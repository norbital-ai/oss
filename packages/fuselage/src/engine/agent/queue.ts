// The message queue: how a person's message reaches a turn. A message goes at once: it is queued in one
// statement with the conversation's `agent.turn` run, so no process death strands it, the next step of a running turn takes
// it (an open `wait` gives way, so the step ends) and an idle conversation starts a turn. Only the sender holds a message
// back: `schedule` keeps it until a time (its own run) or until the running work has finished, one message per finish, after
// the plan's verifier cleared, with no sub-agent running and no card awaiting the person. A stop cancels what waits for
// the finish, never what waits for a time.
import { Effect, Option, PubSub, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { Authority } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { AgentsShape } from '../services.ts';
import { type Commit, inserted } from './commit.ts';
import { opened } from './conversation.sql.ts';
import {
	dueCommit,
	editCommit,
	finishedCommit,
	postCommit,
	queuedSql,
	removeChain,
	reorderChain,
	scheduleCommit,
	storedSql,
	supersededSql,
	waitingSql
} from './queue.sql.ts';
import { restart } from './restart.ts';
import { AgentRefusal, memberAs, Message, signature, type As, type MessageRow } from './schema.ts';

/** A person's message as the row it posts, in `state`: their text (with their zone and their page's language) and files. */
export const personMessage = (
	o: {
		readonly conversation: string;
		readonly text: string;
		readonly tz?: string | undefined;
		readonly locale?: string | undefined;
		readonly mode?: MessageRow['mode'] | undefined;
		readonly as: As;
		readonly author?: string | null | undefined;
		readonly files?: readonly Json[] | undefined;
	},
	state: 'queued' | 'scheduled' | 'pending'
) => ({
	conversation: o.conversation,
	role: 'user' as const,
	content: {
		text: o.text,
		...(o.tz === undefined ? {} : { tz: o.tz }),
		...(o.locale === undefined ? {} : { locale: o.locale })
	},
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
		const found = yield* db.one(Schema.Struct({ r: Message }), storedSql(message));
		return Option.getOrUndefined(found)?.r;
	});

	/** Input is waiting for the conversation. */
	const waiting = (conversation: string) => db.value(Schema.Boolean, waitingSql(conversation));

	const post = Effect.fn('MessageQueue.post')(function* (o: Parameters<AgentsShape['post']>[0]) {
		yield* commit(opened(o.conversation, o.text));
		const { chain, source } = postCommit(o, personMessage(o, 'queued'), yield* cfg.now);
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
		const { chain, source } = scheduleCommit(o, personMessage(o, 'scheduled'), SCHEDULED_RUN);
		return yield* inserted(commit, chain, source);
	});

	/** A scheduled message's time came: it goes like any message, and like any follow-up reopens a stopped conversation. */
	const due = Effect.fn('MessageQueue.due')(function* (input: Json) {
		const { conversation, message } = yield* Schema.decodeUnknownEffect(ScheduledInput)(input).pipe(
			Effect.mapError((error) =>
				FuselageError.make('invalid_input', 'decode', error.message, error)
			)
		);
		const { chain, source } = dueCommit(conversation, message, yield* cfg.now);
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
		const { chain, source } = finishedCommit(conversation, turn);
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
		const { chain, source } = editCommit(row, text, as, author, files);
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
		const newer = yield* db.value(Schema.Boolean, supersededSql(messageId));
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
		yield* commit(removeChain(row.conversation, messageId, SCHEDULED_RUN));
	});

	const reorder = Effect.fn('MessageQueue.reorder')(function* (
		conversation: string,
		ids: readonly string[],
		by?: Authority
	) {
		const queued = yield* db.rows(Schema.Struct({ r: Message }), queuedSql(conversation, ids));
		if (queued.length !== new Set(ids).size || queued.length !== ids.length)
			return yield* new AgentRefusal({
				message: 'only queued messages of this conversation can be reordered'
			});
		if (queued.some(({ r }) => !owns(by, r.as)))
			return yield* new AgentRefusal({ message: 'only its author reorders a queued message' });
		yield* commit(reorderChain(conversation, ids));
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
