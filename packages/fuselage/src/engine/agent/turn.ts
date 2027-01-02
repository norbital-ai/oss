// A turn from its claim to its close: what may start one, the loop over its steps, what a
// takeover resumes, what a broken turn answers, and how it leaves the conversation. One step is `turn-step.ts`.
import { Port } from '@norbital-ai/host-api';
import { Cause, Clock, Effect, Exit, type Scope } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { EngineError } from '../errors.ts';
import { madeBy, originOfConversation } from '../log.ts';
import { RunUnits } from '../ports.ts';
import type { DrainOptions } from './config.ts';
import { j } from './json.ts';
import { CLOSED, FIXED, NUDGE } from './replies.ts';
import { inApp, TASK } from './schema.ts';
import type { Jobs } from './tools/jobs.ts';
import { transcriptRow } from './transcript-row.ts';
import { openTools } from './turn-context.ts';
import { approvalResultSql, heldSql } from './turn.sql.ts';
import { fail, stopTyping, summary, systemRow } from './turn-io.ts';
import { Turn, TurnState, type TurnEnd, type TurnRuntime } from './turn-state.ts';
import { takeStep } from './turn-step.ts';

/**
 * The approvals the last turn left held are rejected as this one starts, and each call that asked says so: its card to the
 * person, and a note to the model, whose result of the call stays as it was. Answers the calls.
 */
const withdrawApprovals = Effect.fnUntraced(function* (
	{ config, store }: TurnRuntime,
	id: string,
	turn: string
) {
	const { on_turn_start } = config,
		withdrawn: string[] = [];
	// approvals are held for a person: an envoy's chat and a system agent's task hold none to reject
	if (on_turn_start === undefined || !inApp(yield* store.conversation(id))) return withdrawn;
	const rejected = yield* Port.attempt('agent.onTurnStart', () => on_turn_start(id)).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'facility', error.message, error))
	);
	if (rejected.length === 0) return withdrawn;
	for (const row of yield* store.transcript(id)) {
		const approval = transcriptRow(row, true, false)?.tool?.approval;
		if (row.role !== 'tool' || approval === undefined || !rejected.includes(approval)) continue;
		const { name } = row.content,
			text = `[${name}] ${CLOSED.unanswered}`;
		yield* store.changed(
			approvalResultSql(row.id, j({ declined: true, reason: CLOSED.unanswered }))
		);
		yield* store.insert({
			conversation: id,
			turn,
			role: 'system',
			content: { text },
			text,
			meta: { tag: 'note' }
		});
		withdrawn.push(name);
	}
	return withdrawn;
});

/**
 * A turn that stopped mid-work (its generation closed, its process died) goes on from its transcript and answers; its
 * input was already consumed, so only a turn that had replied or was waiting on a card settles. Answers which.
 */
const takeOver = Effect.fnUntraced(function* (forced: boolean) {
	const { agent, id, state } = yield* Turn;
	const { store } = agent;
	yield* Effect.logWarning(`Agents: conversation ${id} goes on from a turn that stopped mid-work`);
	for (const row of yield* store.unfinished(id))
		if (row.role === 'tool') state.guard.unanswered(row.content.name, row.content.args);
	const rows = yield* store.transcript(id),
		last = rows.at(-1),
		tag = last?.meta?.tag;
	const goesOn = forced || (tag !== 'reply' && tag !== 'failed' && last?.state !== 'confirm');
	// cut mid-work, the transcript ends in the model's own rows: name the open request, or the resumed step
	// reads it as finished work to summarise
	const request = rows.findLast((row) => row.role === 'user' && row.state === 'consumed');
	if (goesOn && request !== undefined && (last?.role === 'assistant' || last?.role === 'tool'))
		yield* systemRow(NUDGE.resumed(request.text ?? ''));
	return goesOn;
});

/** A turn that breaks (a failure or a defect, never an interruption: a durable turn hands that turn on) answers its sender. */
const broke = (cause: Cause.Cause<unknown>) =>
	Cause.hasInterruptsOnly(cause)
		? Effect.interrupt
		: Effect.gen(function* () {
				const { agent, id } = yield* Turn;
				yield* Effect.logWarning(cause);
				const conv = yield* agent.store.maybeConversation(id);
				const error = Cause.squash(cause),
					detail = error instanceof Error ? error.message : String(error);
				if (conv !== null) yield* fail(conv, FIXED.broke, 'internal', detail);
			});

const close = (exit: Exit.Exit<unknown, unknown>, startedAt: number) =>
	Effect.gen(function* () {
		const { agent, id, turn, state } = yield* Turn;
		const { store, stepping } = agent;
		stepping.leave(id);
		yield* stopTyping(false);
		// Only an explicitly stopped turn can finish incomplete rows after an unhandled failure.
		// Any other keeps its durable run and uncertain calls for the turn that goes on from it.
		const stopped = (yield* store.maybeConversation(id))?.status === 'stopped';
		if (Exit.isFailure(exit) && !stopped) return;
		// a reply or a call the turn left unfinished (a stop, a crash) is finished as interrupted before the turn reads idle
		if (state.phase._tag === 'Writing') yield* state.phase.streamer.end(true);
		yield* store.unfinished(id, turn);
		if (state.worked) yield* summary(stopped, startedAt);
		if (Exit.isSuccess(exit) && (yield* store.idle(id, turn, false)) === 1) state.left = 'settled';
	}).pipe(Effect.tapCause(Effect.logWarning));

/** The claimed turn, to its close: every line it logs is its conversation's (`originOfConversation`). */
const attend = Effect.fn('Agents.attend')(function* (
	agent: TurnRuntime,
	id: string,
	turn: string,
	options: DrainOptions,
	takeover: boolean
): Effect.fn.Return<TurnEnd, EngineError, Scope.Scope> {
	const { store } = agent,
		startedAt = yield* Clock.currentTimeMillis;
	const closed = [
		...(yield* store.declinePending(id)).flatMap(({ meta }) =>
			meta?.tag === 'confirm' ? (meta.undone?.not_done ?? []) : []
		),
		...(yield* withdrawApprovals(agent, id, turn))
	];
	const state = new TurnState(options),
		{ guard } = state;
	const { mcp, work } = yield* openTools(agent, id, state);
	// a check's answer counts whichever step its job ends in
	const add: Jobs['add'] = (label, effect, o) =>
		work.add(
			label,
			o?.behavior?.progress_check === true
				? effect.pipe(
						Effect.tap((value) => Effect.sync(() => guard.checked(label, value))),
						Effect.tapError(() => Effect.sync(() => guard.checked(label)))
					)
				: effect,
			o
		);
	const forced = options.force === true;
	yield* Effect.gen(function* () {
		yield* takeStep(takeover ? yield* takeOver(forced) : forced);
		while (state.phase._tag !== 'Ended') yield* takeStep(false);
	}).pipe(
		Effect.catchCause(broke),
		Effect.onExit((exit) => close(exit, startedAt)),
		Effect.provideService(Turn, {
			agent,
			id,
			turn,
			state,
			mcp,
			work: { ...work, add },
			closed,
			onWrite: options.onWrite
		})
	);
	return { ran: state.worked, reply: state.reply, left: state.left };
});

export const makeTurnRunner = (agent: TurnRuntime) =>
	Effect.fn('Agents.drain')(function* (
		id: string,
		turn: string,
		options: DrainOptions = {}
	): Effect.fn.Return<TurnEnd, EngineError, Scope.Scope> {
		const [held] = yield* agent.config.engine.db.read([heldSql(id)]);
		const admitted = (held?.rows.length ?? 0) > 0 ? null : yield* agent.store.claim(id, turn);
		if (admitted === null) return { ran: false, reply: null, left: 'cut' };
		// a system agent's task answers no person, so like any run it waits for the host's memory before it takes some
		if (admitted.conversation.kind === TASK) yield* (yield* RunUnits).next();
		const origin = originOfConversation(admitted.conversation);
		return yield* attend(agent, id, turn, options, admitted.takeover).pipe(
			madeBy({ ...origin, invocation: turn, turn })
		);
	});
