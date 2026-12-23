// A turn from its claim to its close: what may start one, the loop over its steps, what a
// takeover resumes, what a broken turn answers, and how it leaves the conversation. One step is `turn-step.ts`.
import { Port } from '@norbital-ai/host-api';
import { Cause, Clock, Effect, Exit, type Scope } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { sql } from '../db/sql.ts';
import type { EngineError } from '../errors.ts';
import { madeBy, originOfConversation } from '../log.ts';
import { RunUnits } from '../ports.ts';
import type { TurnResult } from '../services.ts';
import type { DrainOptions } from './config.ts';
import { j } from './json.ts';
import { FIXED, NUDGE } from './replies.ts';
import { inApp, TASK } from './schema.ts';
import type { Jobs } from './tools/jobs.ts';
import { transcriptRow } from './transcript-row.ts';
import { openTools } from './turn-context.ts';
import { fail, stopTyping, summary, systemRow } from './turn-io.ts';
import { Turn, TurnState, type TurnRuntime } from './turn-state.ts';
import { takeStep } from './turn-step.ts';

/**
 * A card (native confirm or held Studio approval) waits for the person: only their own message — or, for Studio,
 * the host's decision/merge notice — starts the next turn; never a sibling's answer, background job or sub-agent.
 */
const HELD = `SELECT 1 FROM sys_message m
	WHERE m.conversation = $1 AND m.role = 'tool' AND (
		(
			m.state = 'confirm'
			AND NOT EXISTS (
				SELECT 1 FROM sys_message u
				WHERE u.conversation = $1 AND u.role = 'user' AND u.state = 'queued'
				AND u.meta->>'tag' IS DISTINCT FROM 'report'
			)
		)
		OR (
			m.copied_from IS NULL
			AND (
				jsonb_typeof(m.content->'result'->'approval'->'id') = 'string'
				OR jsonb_typeof(m.content->'approval_id') = 'string'
			)
			AND NOT (m.content ? 'approval_result')
			AND NOT EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = $1 AND c.parent IS NOT NULL)
			AND NOT EXISTS (
				SELECT 1 FROM sys_message after
				WHERE after.conversation = $1 AND after.seq > m.seq
				AND after.state IS DISTINCT FROM 'cancelled'
				AND (
					after.role = 'assistant'
					OR (after.role = 'user' AND after.state = 'consumed' AND after.meta->>'tag' IS DISTINCT FROM 'report')
					OR (after.role = 'system' AND after.state = 'consumed' AND after.meta->>'notice' IS NOT NULL)
				)
			)
			AND NOT EXISTS (
				SELECT 1 FROM sys_message w
				WHERE w.conversation = $1 AND w.state = 'queued'
				AND (
					(w.role = 'user' AND w.meta->>'tag' IS DISTINCT FROM 'report')
					OR (w.role = 'system' AND w.meta->>'notice' IS NOT NULL)
				)
			)
		)
	) LIMIT 1`;

/** The approvals the last turn left held are rejected as this one starts, and each call that asked says so. */
const withdrawApprovals = Effect.fnUntraced(function* ({ config, store }: TurnRuntime, id: string) {
	const { on_turn_start } = config;
	// approvals are held for a person: an envoy's chat and a system agent's task hold none to reject
	if (on_turn_start === undefined || !inApp(yield* store.conversation(id))) return;
	const rejected = yield* Port.attempt('agent.onTurnStart', () => on_turn_start(id)).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'facility', error.message, error))
	);
	if (rejected.length === 0) return;
	for (const row of yield* store.transcript(id)) {
		const approval = transcriptRow(row, true, false)?.tool?.approval;
		if (row.role !== 'tool' || approval === undefined || !rejected.includes(approval)) continue;
		yield* store.changed(
			sql(
				`UPDATE sys_message m SET content = content || jsonb_build_object('approval_result', $2::jsonb) WHERE id = $1`,
				row.id,
				j({ declined: true, reason: 'A new turn started before approval.' })
			)
		);
	}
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
		// a turn that took no step and left no reply (nothing to hear, `/compact`) did nothing to sum up
		if (state.steps > 0 || state.reply !== null) yield* summary(stopped, startedAt);
		if (Exit.isSuccess(exit)) yield* store.idle(id, turn, false);
	}).pipe(Effect.tapCause(Effect.logWarning));

/** The claimed turn, to its close: every line it logs is its conversation's (`originOfConversation`). */
const attend = Effect.fn('Agents.attend')(function* (
	agent: TurnRuntime,
	id: string,
	turn: string,
	options: DrainOptions,
	takeover: boolean
): Effect.fn.Return<TurnResult, EngineError, Scope.Scope> {
	const { store } = agent,
		startedAt = yield* Clock.currentTimeMillis;
	yield* store.declinePending(id);
	yield* withdrawApprovals(agent, id);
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
			onWrite: options.onWrite
		})
	);
	return { ran: true, reply: state.reply };
});

export const makeTurnRunner = (agent: TurnRuntime) =>
	Effect.fn('Agents.drain')(function* (
		id: string,
		turn: string,
		options: DrainOptions = {}
	): Effect.fn.Return<TurnResult, EngineError, Scope.Scope> {
		const [held] = yield* agent.config.engine.db.read([sql(HELD, id)]);
		const admitted = (held?.rows.length ?? 0) > 0 ? null : yield* agent.store.claim(id, turn);
		if (admitted === null) return { ran: false, reply: null };
		// a system agent's task answers no person, so like any run it waits for the host's memory before it takes some
		if (admitted.conversation.kind === TASK) yield* (yield* RunUnits).next();
		const origin = originOfConversation(admitted.conversation);
		return yield* attend(agent, id, turn, options, admitted.takeover).pipe(
			madeBy({ ...origin, invocation: turn, turn })
		);
	});
