// Who takes a conversation's turn: the agent, the envoys or triage, each registered here so none imports another.
import { Context, Effect, Layer } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineError } from '../errors.ts';
import { enqueue, visitorMark } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { Turns, type SystemTask, type TurnVia } from '../services.ts';
import type { Chain } from '../write/sql.ts';

export const TURN_RUN = 'agent.turn';
/**
 * How long a conversation's durable run stands behind the process that answers it. That process needs it only for a turn
 * that broke before it could settle, or input no turn took; a new generation starts every one at once
 * (`resumeInterrupted`).
 */
const TURN_BACKSTOP_MS = 180_000;
/** SQL: the newest input `conversation` holds is from someone not signed in: an envoy's unknown sender, or work one caused. */
const fromVisitor = (conversation: string) =>
	`coalesce((SELECT m."as" ? 'visitor' OR (m."as" ? 'envoy' AND m."as"->'envoy'->>'member' IS NULL)
		FROM sys_message m WHERE m.conversation = ${conversation} AND m."as" IS NOT NULL ORDER BY m.seq DESC LIMIT 1), false)`;
const turnRun = (
	conversation: string,
	due: { readonly at: string; readonly text: string },
	visitor: string
) =>
	`SELECT '${TURN_RUN}'::text AS automation, jsonb_build_object('conversation', ${conversation}) AS input,
		${due.at} AS due_at, 'schedule'::text AS cause, 0 AS depth,
		jsonb_build_object('kind', 'system', 'cause', 'schedule', 'key', NULL, 'at', ${due.text}, 'by', jsonb_build_object('conversation', ${conversation})) || ${visitorMark(visitor)} AS trigger`;
const waiting = (conversation: string, states: string) =>
	`EXISTS (SELECT 1 FROM sys_run r WHERE r.automation = '${TURN_RUN}' AND r.state IN (${states}) AND r.input->>'conversation' = ${conversation})`;
/**
 * The conversation's one queued `agent.turn` run: its input is answered, and its turn goes on, whatever becomes of the
 * process that took it. `visitor`: whether the input this statement writes is from someone not signed in; input an
 * earlier one wrote says so itself.
 */
export const enqueueTurn = (
	chain: Chain,
	conversation: string,
	now: string,
	when = 'true',
	visitor?: boolean
) => {
	const id = `${chain.p(conversation)}::text`,
		due = new Date(Date.parse(now) + TURN_BACKSTOP_MS).toISOString();
	return enqueue(chain, {
		select: `${turnRun(id, { at: `${chain.p(due)}::timestamptz`, text: `${chain.p(due)}::text` }, visitor === undefined ? fromVisitor(id) : String(visitor))}
        WHERE ${when} AND NOT ${waiting(id, "'queued'")}`
	});
};
/** SQL: some conversation waits for `resumeInterrupted`: a turn stopped with its generation, or input none took. */
export const interrupted = (now: string) =>
	`(EXISTS (SELECT 1 FROM sys_run WHERE automation = '${TURN_RUN}' AND state = 'queued' AND due_at > ${now}::timestamptz)
	OR EXISTS (SELECT 1 FROM sys_conversation c WHERE c.status = 'running' AND c.run IS NULL AND NOT ${waiting('c.id', "'queued', 'running'")}))`;
/**
 * A generation's first start. The one before it has closed, so every reply it was writing stopped with it, and each goes
 * on now: a queued turn is due at once, and a conversation left `running` that lost its run gets one. Answers the CTE of
 * the moved runs (`due_at`).
 */
export const resumeInterrupted = (chain: Chain, now: string) => {
	const at = `${chain.p(now)}::timestamptz`;
	enqueue(chain, {
		select: `${turnRun('c.id', { at, text: `${chain.p(now)}::text` }, fromVisitor('c.id'))}
		FROM sys_conversation c WHERE c.status = 'running' AND c.run IS NULL AND NOT ${waiting('c.id', "'queued', 'running'")}`
	});
	return runPiece(
		chain,
		'resumed',
		`UPDATE sys_run SET due_at = ${at} WHERE automation = '${TURN_RUN}' AND state = 'queued' AND due_at > ${at}`,
		{ returning: 'due_at' }
	);
};

type Drain = (conversation: string) => Effect.Effect<{ readonly ran: boolean }, EngineError>;
type Release = (conversation: string) => Effect.Effect<void, EngineError>;
type StartTask = (task: SystemTask) => Effect.Effect<string, EngineError>;

export class TurnHandlers extends Context.Service<
	TurnHandlers,
	{
		readonly register: (via: TurnVia, drain: Drain) => Effect.Effect<void>;
		readonly release: (release: Release) => Effect.Effect<void>;
		readonly drain: (conversation: string, via: TurnVia) => ReturnType<Drain>;
		readonly pending: Release;
		readonly tasks: (start: StartTask) => Effect.Effect<void>;
		readonly task: StartTask;
	}
>()('fuselage/TurnHandlers') {}

const absent = (message: string) => FuselageError.make('not_ready', 'guest', message);

const handlers = Layer.sync(TurnHandlers, () => {
	const drains = new Map<TurnVia, Drain>();
	let release: Release = () => Effect.void;
	let start: StartTask = () => Effect.fail(absent('the agent is not running here'));
	return {
		register: (via, drain) => Effect.sync(() => void drains.set(via, drain)),
		release: (next) =>
			Effect.sync(() => {
				release = next;
			}),
		drain: (conversation, via) =>
			Effect.suspend(
				() =>
					drains.get(via)?.(conversation) ??
					Effect.fail(absent(`the ${via} turn handler is not registered`))
			),
		pending: (conversation) => Effect.suspend(() => release(conversation)),
		tasks: (next) =>
			Effect.sync(() => {
				start = next;
			}),
		task: (task) => Effect.suspend(() => start(task))
	};
});

/** The bottom dispatcher lets agents, envoys and triage register without a dependency cycle. */
export const TurnsLive = Layer.effect(
	Turns,
	Effect.map(TurnHandlers, ({ drain, pending, task }) => ({ drain, release: pending, task }))
).pipe(Layer.provideMerge(handlers));
