// What a turn writes: its reply as the model writes it, its own rows, the linked chat's typing, and how it ended.
import { Clock, type Cause, Effect, Fiber, Queue, Schedule, Stream } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { settle as settleMessage, stream as streamMessage } from '../conversations/store.ts';
import { Chain } from '../write/sql.ts';
import {
	STREAM_FLUSH_MS,
	streamFlushMs,
	TYPING_REFRESH_MS
} from './limits.ts';
import type { AgentStore, InsertMessageRow } from './messages.ts';
import { NO_AI } from './models.ts';
import { inApp, storable, type ConversationRow, type MessageRow, type Meta } from './schema.ts';
import { Turn, type Step, type Streamer } from './turn-state.ts';

export type StreamerDeps = {
	readonly id: string;
	readonly turn: string;
	readonly insert: AgentStore['insert'];
	readonly messageStatement: AgentStore['messageStatement'];
};

/**
 * The step's reply as the model writes it: one `streaming` row (the cut row a continuation extends), rewritten with
 * everything so far, `streamFlushMs` after the last write. A step that ends sooner than that writes no row here.
 */
export const makeStreamer = ({ id, turn, insert, messageStatement }: StreamerDeps) =>
	Effect.fn('Agents.streamer')(function* (from: { row: MessageRow; text: string; reasoning: string } | null) {
		let row = from?.row ?? null,
			text = from?.text ?? '',
			reasoning = from?.reasoning ?? '';
		const size = () => text.length + reasoning.length;
		let saved = { size: size(), at: yield* Clock.currentTimeMillis };
		// the text so far lives here; the queue only signals that it grew, so it holds one item however fast the model writes
		const grew = yield* Queue.sliding<void>(1);
		const save = Effect.gen(function* () {
			const at = yield* Clock.currentTimeMillis,
				writing = { size: size(), at };
			if (writing.size === saved.size) return;
			const content = { text, toolCalls: [], ...(reasoning === '' ? {} : { reasoning }) };
			if (row === null)
				row = yield* insert({ conversation: id, role: 'assistant', content, text, state: 'streaming', turn });
			else {
				const chain = new Chain(),
					source = streamMessage(chain, row.id, text, content);
				row = (yield* messageStatement(chain, source))[0] ?? row;
			}
			saved = writing;
		}).pipe(
			// a save only shows progress: one the database refuses is skipped, and the next writes everything so far
			Effect.catch((error) => {
				Queue.offerUnsafe(grew, undefined);
				return Effect.andThen(
					Effect.sync(() => (saved = { ...saved, at: saved.at + STREAM_FLUSH_MS })),
					Effect.logWarning('agent stream flush skipped', error)
				);
			}),
			// `end` interrupts the wait, never a write
			Effect.uninterruptible
		);
		const saver = yield* Effect.gen(function* () {
			yield* Queue.take(grew);
			yield* Effect.sleep(saved.at + streamFlushMs(size()) - (yield* Clock.currentTimeMillis));
			yield* save;
		}).pipe(Effect.forever, Effect.forkScoped);
		const add = (grow: () => void) => {
			grow();
			Queue.offerUnsafe(grew, undefined);
		};
		return {
			delta: (value: string) => add(() => (text += value)),
			reasoning: (value: string) => add(() => (reasoning += value)),
			end: (last = false) =>
				Fiber.interrupt(saver).pipe(
					Effect.andThen(last ? save : Effect.void),
					Effect.map(() => row)
				)
		} satisfies Streamer;
	});

/** The linked chat shows the assistant typing from the step that answers new input until its reply is written. */
export const startTyping = Effect.fnUntraced(function* ({ integration, thread }: ConversationRow) {
	const { agent, state } = yield* Turn;
	const { typing } = agent.config;
	if (state.typing._tag !== 'Due') return;
	if (typing === undefined || integration === null || thread === null) {
		state.typing = { _tag: 'Off' };
		return;
	}
	const shown = yield* Effect.suspend(() => typing(integration, thread, true)).pipe(
		Effect.repeat(Schedule.spaced(TYPING_REFRESH_MS)),
		Effect.forkScoped({ startImmediately: true })
	);
	const stop = Effect.suspend(() => typing(integration, thread, false));
	state.typing = { _tag: 'Showing', shown, stop };
});

/** A reply that reached the chat ends its typing there; a turn that ends without one must take it back (`shipped` false). */
export const stopTyping = Effect.fnUntraced(function* (shipped: boolean) {
	const { state } = yield* Turn;
	const { typing } = state;
	if (typing._tag !== 'Showing') return;
	yield* Fiber.interrupt(typing.shown);
	if (!shipped) yield* typing.stop;
	state.typing = { _tag: 'Off' };
});

/** Ships a finished row (`onWrite`). */
export const wrote = Effect.fnUntraced(function* (row: MessageRow) {
	const { onWrite } = yield* Turn;
	if (row.role === 'assistant' && (row.text ?? '') !== '') yield* stopTyping(true);
	if (onWrite !== undefined)
		yield* onWrite(row).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
	return row;
});

const write = Effect.fnUntraced(function* (row: Omit<InsertMessageRow, 'conversation' | 'turn'>) {
	const { agent, id, turn } = yield* Turn;
	return yield* wrote(yield* agent.store.insert({ ...row, conversation: id, turn }));
});

/** A system row of this turn: the step's closing notes, events, asides, checkpoints and verdicts. */
export const systemRow = (
	text: string,
	meta: Meta = { tag: 'note' },
	extra: Pick<InsertMessageRow, 'state' | 'mode' | 'as'> = {}
) => write({ role: 'system', content: { text }, text, meta, ...extra });

/** Rewrites a row the step already wrote (its streamed reply, its running tool call) as finished, in one statement. */
export const rewrite = Effect.fnUntraced(function* (
	row: MessageRow,
	to: Pick<InsertMessageRow, 'content' | 'text' | 'meta' | 'as'> & { readonly state?: 'confirm' }
) {
	const { agent } = yield* Turn;
	const chain = new Chain();
	const source = settleMessage(chain, row.id, {
		as: to.as,
		content: storable(to.content),
		text: to.text == null ? null : storable(to.text),
		meta: to.meta == null ? null : storable(to.meta),
		state: to.state ?? null
	});
	const [updated] = yield* agent.store.messageStatement(chain, source);
	if (updated === undefined)
		return yield* FuselageError.make('corrupt', 'commit', 'the message settle returned no row');
	return updated;
});

type Said = { readonly text: string; readonly [key: string]: Json };
/** An assistant row: the step's streamed row (`partial`) finished in place, else a new one. */
export const reply = (partial: MessageRow | null, content: Said, meta: Meta | null) =>
	partial === null
		? write({ role: 'assistant', content, text: content.text, meta })
		: Effect.flatMap(rewrite(partial, { content, text: content.text, meta }), wrote);

/** The turn's answer, with what it wrote and what it took. */
export const finalReply = Effect.fn('Agents.finalReply')(function* (
	step: Step,
	partial: MessageRow | null,
	content: Said,
	extra: Pick<Extract<Meta, { readonly tag: 'reply' }>, 'learned' | 'asked' | 'question'>
) {
	const { state } = yield* Turn;
	const row = yield* reply(partial, content, {
		tag: 'reply',
		receipts: [...state.receipts],
		...extra,
		usage: {
			...state.usage,
			context: state.lastInput,
			window: step.window,
			model: step.conv.model
		}
	});
	state.receipts.length = 0;
	state.replied(row);
	return row;
});

/** Answers a turn that failed, in fixed words; the workspace's log line and a member's panel name the real reason. */
export const fail = Effect.fn('Agents.fail')(function* (
	conv: ConversationRow,
	text: string,
	code: string,
	detail?: string
) {
	const { agent, state } = yield* Turn;
	const row = yield* reply(
		null,
		{ text, toolCalls: [] },
		{
			tag: 'failed',
			code,
			...(detail !== undefined && inApp(conv) ? { detail } : {}),
			...(state.usage.calls === 0 ? {} : { usage: { ...state.usage } })
		}
	);
	state.replied(row);
	// only an absent port is the missing provider
	const message =
		code === 'unavailable' && detail === NO_AI ? 'AI provider not configured' : (detail ?? code);
	yield* agent.logs.write({
		severity: code === 'unavailable' ? 'warn' : 'error',
		event: 'agent.failed',
		attributes: { code, message }
	});
});

/** Fails the turn where no waiting input may start another step. */
export const halt = Effect.fnUntraced(function* (...failure: Parameters<typeof fail>) {
	const { agent, id, state } = yield* Turn;
	yield* fail(...failure);
	yield* agent.store.cancelQueued(id);
	state.end();
});

/** The turn has nothing left to do: it ends, unless input landed meanwhile or a message was scheduled for its finish. */
export const settle = Effect.gen(function* () {
	const { agent, id, turn, state } = yield* Turn;
	if (yield* agent.queue.finished(id, turn)) return;
	if ((yield* agent.store.idle(id, turn, true)) === 1) state.end();
});

const ending = (reply: MessageRow | null): string => {
	const meta = reply?.meta;
	if (meta?.tag === 'reply') return meta.asked === true ? 'question' : 'reply';
	if (meta?.tag !== 'failed') return 'question';
	return meta.code === 'spendLimit' ? 'limit' : meta.code === 'stepCap' ? 'steps' : 'failed';
};
/**
 * The turn's one closing line (`agent.turn`): who it served, what it took and how it ended, never its words or its
 * people. `stopped`: `reply`, `question` (asked, or waiting on a confirmation), `failed`, `stopped` (by a person),
 * `limit` (a spend limit) or `steps` (the step cap).
 */
export const summary = Effect.fn('Agents.turnSummary')(function* (
	stopped: boolean,
	startedAt: number
) {
	const { agent, state } = yield* Turn;
	const { cost } = state.usage,
		{ onAiSpend } = agent.config.engine;
	yield* agent.logs.write({
		severity: 'info',
		event: 'agent.turn',
		attributes: {
			audience: state.audience,
			steps: state.steps,
			tool_errors: state.guard.failed,
			stopped: stopped ? 'stopped' : ending(state.reply),
			duration_ms: (yield* Clock.currentTimeMillis) - startedAt,
			...(cost === undefined ? {} : { cost })
		}
	});
	if (onAiSpend !== undefined && cost !== undefined && cost > 0) yield* onAiSpend;
});
