// What reaches a conversation, its parent and its person between turns: late job lines, a sub-agent's report, the run that
// carries a turn, the end of a run nobody here watches, and what a dead host left behind.
import { Port, type TaskEnd } from '@norbital-ai/host-api';
import { Effect, FiberSet, PubSub, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { NoticeI18n } from '../../protocol/schema.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineError } from '../errors.ts';
import { noticePiece } from '../notifications/queue.ts';
import { Chain } from '../write/sql.ts';
import { makeCommit } from './commit.ts';
import type { AgentConfig } from './config.ts';
import { TurnInput } from './conversation.ts';
import { given, isObj } from './json.ts';
import { FIXED } from './replies.ts';
import { TASK, type As, type MessageRow } from './schema.ts';
import type { JobLine } from './tools/jobs.ts';
import { messagesWhere } from './turn-context.ts';
import type { RunningTurns } from './running-turns.ts';
import type { AgentRuntime } from './turn-state.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

type LifecycleDeps = Pick<
	AgentRuntime,
	'config' | 'store' | 'detached' | 'watched' | 'reports' | 'kick' | 'drain'
> &
	Pick<RunningTurns, 'turning'>;

/** A report's summary line, by how the sub-agent's turn ended. */
const ENDED = {
	cancelled: 'Background task cancelled',
	confirm: 'Background task awaits approval',
	question: 'Background task asks you',
	error: 'Background task failed',
	completed: 'Background task completed'
} as const satisfies Record<TaskEnd['state'], string>;

const asks = (reply: MessageRow | null): boolean =>
	reply?.meta?.tag === 'reply' && reply.meta.asked === true;
/** OpenCode's background `task` states; a question, confirmation pause, and a stop are ours. A turn that left no reply failed. */
const stateOf = (reply: MessageRow | null, held: boolean, stopped: boolean): TaskEnd['state'] => {
	if (stopped) return 'cancelled';
	if (held) return 'confirm';
	if (asks(reply)) return 'question';
	return reply === null || reply.meta?.tag === 'failed' ? 'error' : 'completed';
};
/** What a confirmation card holds, by name. */
const heldName = ({ meta }: MessageRow): string =>
	meta?.tag === 'confirm' ? (meta.inner ?? meta.call).name : '';
/** What a sub-agent's report says while its card waits for the person. */
const waitsFor = (held: MessageRow): string => {
	const writes = held.meta?.tag === 'confirm' ? held.meta.acts : undefined;
	return `Its ${writes?.join(', ') ?? heldName(held)} waits for the person, who answers its card in this conversation. It then goes on by itself and reports again. Say what waits and end your turn.`;
};
/** A sub-agent's report, as its parent reads it. */
const reportText = (child: string, state: TaskEnd['state'], title: string, said: string): string => {
	const tag = state === 'error' ? 'task_error' : 'task_result';
	return [
		`<task id="${child}" state="${state}">`,
		`<summary>${ENDED[state]}: ${title}</summary>`,
		`<${tag}>`,
		said,
		`</${tag}>`,
		'</task>'
	].join('\n');
};
/** Tells a system agent's starter how its task ended: the bulletin first, else the host. */
const tellStarter = Effect.fnUntraced(function* (
	{ task_ended, engine: { bulletinEnded } }: AgentConfig,
	end: TaskEnd
) {
	if (bulletinEnded !== undefined && (yield* bulletinEnded(end))) return;
	if (task_ended !== undefined)
		yield* Port.attempt('agent.task_ended', () => task_ended(end));
});

/** A completion notice's title, by how the turn left its conversation, and its body when the agent's own words say none. */
const NOTICE = {
	confirm: {
		title: 'Norbius needs your confirmation',
		body: 'Norbius paused and is waiting for your confirmation to continue.'
	},
	approval: {
		title: 'Norbius needs approval',
		body: 'A change proposed by Norbius is awaiting approval.'
	},
	question: { title: 'Norbius has a question', body: 'Norbius is waiting for your reply.' },
	failed: { title: 'Norbius ran into a problem', body: 'The run could not be completed.' },
	done: { title: 'Norbius finished', body: 'Your request is complete.' }
} as const;

/** Which notice a settled conversation sends, and the words of the agent's it carries. */
const noticeOf = (
	held: boolean,
	latest: MessageRow | undefined
): { readonly kind: keyof typeof NOTICE; readonly said: string | null | undefined } => {
	if (held) return { kind: 'confirm', said: null };
	const meta = latest?.meta,
		said = latest?.text;
	if (meta?.tag !== 'reply') return { kind: 'failed', said };
	if (meta.receipts.some((receipt) => receipt.outcome === 'pending_approval'))
		return { kind: 'approval', said };
	return meta.asked === true
		? { kind: 'question', said: meta.question?.question ?? said }
		: { kind: 'done', said };
};

const NOTICE_CHARS = 240;
/** A notice is plain text: a reply's markdown marks go, a link keeps its words. */
const plain = (value: string): string => {
	const clean = value
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/^\s*#{1,6}\s+|\*\*|__|~~|`/gm, '')
		.replace(/\s+/g, ' ')
		.trim();
	return clean.length <= NOTICE_CHARS
		? clean
		: `${clean.slice(0, NOTICE_CHARS - 1).trimEnd()}…`;
};

/** The notice in the conversation's name, with the agent's own words when it has any. */
const wordedAs = ({ kind, said }: ReturnType<typeof noticeOf>, named: string | null) => {
	const { title, body } = NOTICE[kind],
		words = plain(said ?? '');
	const i18n: NoticeI18n = {
		title:
			named === null
				? { key: title }
				: { key: `${title} · {title}`, values: { title: named } },
		...(words === '' ? { body: { key: body } } : {}),
		label: { key: 'Open conversation' }
	};
	return { title: named === null ? title : `${title} · ${named}`, body: words || body, i18n };
};

const PENDING_CARD = `role = 'tool' AND state = 'confirm' ORDER BY seq DESC`;
const FIRST_REQUEST = `role = 'user' ORDER BY seq`;
const LAST_ANSWER = `role = 'assistant' AND meta->>'tag' IN ('reply', 'failed') ORDER BY seq DESC`;

const Subscribed = Schema.Struct({
	member: Schema.String,
	channel: Schema.Literals(['email', 'sms']),
	title: Schema.NullOr(Schema.String)
});
const EndedRun = Schema.Struct({
	id: Schema.String,
	automation: Schema.String,
	state: Schema.String,
	error: Schema.NullOr(Schema.String),
	conversation: Schema.String
});

const turnInput = Schema.decodeUnknownEffect(TurnInput, { onExcessProperty: 'error' });
const idsOf = (row: unknown): readonly string[] =>
	isObj(row) && typeof row['id'] === 'string' ? [row['id']] : [];

export const makeAgentLifecycle = (deps: LifecycleDeps) => {
	const { config, store, detached, watched, reports, turning, kick, drain } = deps;
	const { db, live, announce } = config.engine;
	const commit = makeCommit({ db, publish: live.publish, announce });

	/** The first row each clause finds in a conversation. */
	const firstOf = (conversation: string, ...clauses: string[]) => {
		const picks = clauses.map(
			(clause) => `(SELECT id FROM sys_message WHERE conversation = $1 AND ${clause} LIMIT 1)`
		);
		return messagesWhere(db, `m.id IN (${picks.join(', ')})`, conversation);
	};

	const steer = (conversation: string, as: As | null, lines: readonly JobLine[]) =>
		Effect.gen(function* () {
			for (const line of lines) yield* store.queuedNote(conversation, as, line.text, line.meta);
			yield* FiberSet.run(detached, kick(conversation));
		}).pipe(Effect.ignoreCause({ log: 'Warn' }));

	/**
	 * Report interrupted confirmations once. A crash can leave the claim with no receipt, while a graceful
	 * interruption records the same unknown outcome before shutdown. Never submit the saved call on startup.
	 */
	const resumeSettled = Effect.gen(function* () {
		const rows = yield* store.changed(
			sql(
				`UPDATE sys_message m SET state = NULL, content = content ||
					jsonb_build_object('resumed', true, 'result', jsonb_build_object('error', $1::text))
				WHERE m.role = 'tool' AND m.copied_from IS NULL AND m.meta->>'tag' = 'confirm' AND NOT m.content ? 'resumed'
				AND (m.state = 'approved' OR (m.state IS NULL AND m.content->'result'->>'error' = $1))
				AND NOT EXISTS (SELECT 1 FROM sys_message a WHERE a.conversation = m.conversation AND a.seq > m.seq AND a.role = 'assistant')`,
				FIXED.unreported
			)
		);
		for (const id of new Set(rows.map((r) => r.conversation)))
			yield* FiberSet.run(
				detached,
				drain(id, { force: true }).pipe(Effect.ignoreCause({ log: 'Warn' }))
			);
	}).pipe(Effect.ignoreCause({ log: 'Warn' }));

	/**
	 * A system agent's task ended: its starter is told once through the host (`task_ended`).
	 * A sub-agent's turn ended (its answer, a question for its parent, a failure or a stop): its report lands in the parent
	 * conversation as a queued input from the same sender, which a running parent turn claims at its next step and an idle
	 * parent runs a turn on. The sub-agent runs detached, so the parent can answer the person and finish meanwhile. A stop
	 * is reported by whoever stopped the turn (`stopped`), wherever the turn ran; the stopped turn's own end says nothing.
	 */
	const reportUp = Effect.fn('Agents.reportUp')(function* (
		child: string,
		reply: MessageRow | null,
		stopped: boolean = false
	) {
		const { parent, kind, status, title } = yield* store.conversation(child);
		if (parent === null && kind !== TASK) return;
		if (status === 'running' || (status === 'stopped') !== stopped) return;
		const rows = yield* firstOf(child, FIRST_REQUEST, PENDING_CARD);
		const as = rows.find((r) => r.role === 'user')?.as ?? null,
			held = rows.find((r) => r.role === 'tool');
		const state = stateOf(reply, held !== undefined, stopped),
			said = reply?.text ?? '';
		if (parent === null) {
			// a system agent's task has no parent conversation: its starter hears the end through the host
			if (as === null || !('run' in as)) return;
			const text = held === undefined ? said : heldName(held);
			return yield* tellStarter(config, { run: as.run, conversation: child, state, text });
		}
		const text = reportText(child, state, title ?? '', held === undefined ? said : waitsFor(held));
		yield* store.insert({
			conversation: parent,
			role: 'user',
			content: { text },
			text,
			state: 'queued',
			mode: 'agent',
			as,
			author: 'sub-agent',
			meta: {
				tag: 'report',
				conversation: child,
				...given({
					asked: asks(reply) ? (true as const) : undefined,
					held: held === undefined ? undefined : (true as const)
				})
			}
		});
		yield* PubSub.publish(reports, parent);
		yield* FiberSet.run(detached, kick(parent));
	});

	/**
	 * When an in-app Norbius turn settles (reply, question, confirmation card, held approval, or failure) and nothing it
	 * started still works (a job's record, a run it started or one those scheduled to start at once), consumes any
	 * subscription on `fus_conversation_notify` and queues the member's transactional email and/or SMS + inbox
	 * notification with a direct `/?agent=<id>` deep link. Work still going keeps it: the turn its end wakes sends it.
	 */
	const notifyDone = Effect.fn('Agents.notifyDone')(function* (
		conversation: string,
		reply: MessageRow | null
	) {
		const { now } = yield* config.bindings;
		const consumed = yield* db.returning(
			Subscribed,
			sql(
				`DELETE FROM fus_conversation_notify n
USING sys_conversation c
WHERE n.conversation = c.id
	AND c.id = $1
	AND c.status = 'idle'
	AND c.integration IS NULL
	AND c.parent IS NULL
	AND NOT EXISTS (SELECT 1 FROM sys_message j WHERE j.conversation IS NULL AND j.state = 'job' AND j.content->>'conversation' = c.id)
	AND NOT EXISTS (
		WITH RECURSIVE up AS (
			SELECT r.id::text AS id, r.trigger FROM sys_run r
			WHERE r.state = 'running' OR (r.state = 'queued' AND (r.attempts > 0 OR r.due_at <= $2::timestamptz))
			UNION
			SELECT p.id::text, p.trigger FROM sys_run p JOIN up ON p.id::text = up.trigger->'by'->>'run'
		)
		SELECT 1 FROM up WHERE up.trigger->'agent'->>'conversation' = c.id
	)
RETURNING n.member, n.channel, c.title`,
				conversation,
				now
			)
		);
		const [first] = consumed;
		if (first === undefined) return;
		const rows = yield* firstOf(conversation, PENDING_CARD, LAST_ANSWER);
		const latest = reply ?? rows.find((r) => r.role === 'assistant');
		const held = rows.some((r) => r.role === 'tool');
		const { title, body, i18n } = wordedAs(noticeOf(held, latest), first.title || null);
		const link = { path: `/?agent=${encodeURIComponent(conversation)}`, label: 'Open conversation' };
		const chain = new Chain();
		const recipients = consumed.map(({ member, channel }) => {
			const once = `agent-done:${conversation}:${latest?.id ?? now}:${member}`;
			return { id: once, member, channel, once };
		});
		noticePiece(
			chain,
			'agent_done',
			`INSERT INTO sys_notification (id, recipient, member, title, body, link, once, attachments, at)
SELECT r.id,
	jsonb_build_object('channel', 'inbox', 'recipients', jsonb_build_array(jsonb_build_object('user', r.member)),
		'email', r.channel = 'email', 'sms', r.channel = 'sms', 'i18n', ${chain.p(i18n)}::jsonb),
	r.member, ${chain.p(title)}, ${chain.p(body)}, ${chain.p(link)}::jsonb, r.once, '[]'::jsonb, ${chain.p(now)}::timestamptz
FROM jsonb_to_recordset(${chain.p(recipients)}::jsonb) AS r(id text, member text, channel text, once text)
ON CONFLICT (once) DO NOTHING`
		);
		capturePiece(
			chain,
			'agent_done_conv',
			'sys_conversation',
			`UPDATE sys_conversation SET updated_at = ${chain.p(now)}::timestamptz WHERE id = ${chain.p(conversation)}`
		);
		yield* commit(chain);
	});

	/** Turns that died with their host: each says so, and a sub-agent's parent hears it. */
	const gaveUp = Effect.fnUntraced(function* (conversations: readonly string[]) {
		const text = FIXED.unreported;
		for (const conversation of conversations) {
			const row = yield* store.insert({
				conversation,
				role: 'assistant',
				content: { text, toolCalls: [] },
				text,
				meta: { tag: 'failed', code: 'gaveUp' }
			});
			yield* reportUp(conversation, row).pipe(Effect.ignoreCause({ log: 'Warn' }));
			yield* notifyDone(conversation, row).pipe(Effect.ignoreCause({ log: 'Warn' }));
		}
	});

	/** Releases the conversations of failed turn runs. */
	const released = Effect.fnUntraced(function* (runs: readonly (typeof EndedRun.Type)[]) {
		if (runs.length === 0) return [];
		const rows = yield* store.convChanged(
			sql(
				`UPDATE sys_conversation AS c SET status = 'idle', lease_turn = NULL, revision = revision + 1, updated_at = now()
				WHERE c.status = 'running' AND c.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
				JSON.stringify(runs.map((run) => run.conversation))
			)
		);
		return rows.flatMap(idsOf);
	});

	/**
	 * A run an in-app agent started ended where no turn of this process watches it (its watcher died with its host, or
	 * another generation ran it): one queued note in its conversation, once per run, which wakes it. A turn run that
	 * failed for good, with no turn running here, releases its conversation and reports it now, not at the next boot.
	 */
	const runsEnded = Effect.fn('Agents.runsEnded')(function* (ids: readonly string[]) {
		const unwatched = ids.filter((id) => !watched.delete(id));
		if (unwatched.length === 0) return;
		const ended = yield* db.rows(
			EndedRun,
			sql(
				`SELECT r.id::text AS id, r.automation, r.state, r.error->>'message' AS error,
				coalesce(r.trigger->'agent'->>'conversation', r.input->>'conversation') AS conversation
				FROM sys_run r WHERE r.id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) AND r.state NOT IN ('queued', 'running')
				AND ((r.trigger->'agent'->>'conversation' IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = r.trigger->'agent'->>'conversation' AND m.meta->>'run' = r.id::text))
				OR (r.automation = '${TURN_RUN}' AND r.state = 'failed'))`,
				JSON.stringify(unwatched)
			)
		);
		const turns = ended.filter((run) => run.automation === TURN_RUN && !turning(run.conversation));
		yield* gaveUp(yield* released(turns));
		const runs = ended.filter((run) => run.automation !== TURN_RUN);
		for (const { id, automation, state, error, conversation } of runs) {
			const why = error === null ? '' : `: ${error}`;
			const text = `[run ${id} ${state}] automation ${automation}${why}`;
			yield* store.queuedNote(conversation, null, text, { tag: 'note', run: id });
			yield* FiberSet.run(detached, kick(conversation));
		}
	});

	/** The `agent.turn` run: the turn it names, or, while one runs here, another run to stand behind that one. */
	const turnRun = Effect.fn('Agents.turnRun')(function* (
		input: Json,
		run: (conversation: string, envoy: boolean) => Effect.Effect<{ ran: boolean }, EngineError>
	) {
		const { conversation: id } = yield* turnInput(input).pipe(
			Effect.mapError((error) =>
				FuselageError.make(
					'invalid_input',
					'decode',
					'An agent turn needs a conversation id.',
					error
				)
			)
		);
		const conv = yield* store.maybeConversation(id);
		if (conv === null) return { conversation: id, gone: true };
		if ((yield* run(id, conv.envoy !== null && conv.integration !== null)).ran)
			return { conversation: id, ran: true };
		if (!turning(id)) {
			// a card it left waits for the person: the conversation is not running, and their answer starts its next turn
			yield* store.convChanged(
				sql(
					`UPDATE sys_conversation AS c SET status = 'idle', lease_turn = NULL
					WHERE id = $1 AND status = 'running' AND lease_turn IS NOT DISTINCT FROM $2::text`,
					id,
					conv.lease_turn ?? null
				)
			);
			return { conversation: id, ran: false };
		}
		// its turn is running here, now: this run steps aside, and another stands behind that turn in its place
		const chain = new Chain();
		enqueueTurn(chain, id, (yield* config.bindings).now);
		yield* commit(chain);
		return { conversation: id, running: true };
	});

	return { steer, resumeSettled, reportUp, notifyDone, gaveUp, runsEnded, turnRun };
};
