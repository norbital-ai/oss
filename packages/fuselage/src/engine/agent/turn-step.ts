// One step of a turn: it takes the input that waits, gathers what the model reads, asks it once, and acts on what it
// says. Nothing a step gathers outlives it but the turn's own state (`TurnState`).
import { FacilityFailure, Unavailable } from '@norbital-ai/host-api';
import { Effect, Result } from 'effect';
import type { AgentSettings } from '../../protocol/shell-schemas.ts';
import type { Authority } from '../contracts.ts';
import { claim as claimMessage } from '../conversations/store.ts';
import type { EngineManifest } from '../manifest.ts';
import { Chain } from '../write/sql.ts';
import { ModelIdle, overflow, stalled } from './ai.ts';
import {
	envoyName,
	filesOf,
	projection,
	senderAsides,
	state as conversationState,
	system,
	withStateNote
} from './context.ts';
import { route } from './ingest.ts';
import { given } from './json.ts';
import { learnedWork, recentWork, workScope } from './learning.ts';
import { AGENT_LIMITS } from './limits.ts';
import { lookUp } from './lookup.ts';
import { listMemory, memoryOwner, memoryText } from './memory.ts';
import { FIXED, NUDGE } from './replies.ts';
import { inApp, TASK, type ConversationRow, type MessageRow } from './schema.ts';
import {
	agentSettings,
	allowedModel,
	overLimit,
	overTaskLimit,
	resolveModelClass
} from './settings.ts';
import { model_step } from './step.ts';
import { catalogue, catalogueNote, JOBS, turnFacts } from './tools.ts';
import type { CatalogueIndex } from './tools/types.ts';
import { executeCalls } from './turn-calls.ts';
import {
	audienceOf,
	buildToolContext,
	newestSender,
	servedBy,
	unheardEvents
} from './turn-context.ts';
import {
	fail,
	finalReply,
	halt,
	makeStreamer,
	reply,
	rewrite,
	settle,
	startTyping,
	systemRow
} from './turn-io.ts';
import { compact, observed, verifyPlan } from './turn-model.ts';
import { Turn, type Attended, type Served, type Step, type TurnState } from './turn-state.ts';

/** The conversation once this step holds its input; none when the turn lost it, or has nothing to answer. */
const admit = Effect.fnUntraced(function* (force: boolean) {
	const { agent, id, turn, state } = yield* Turn;
	const { stepping, store } = agent;
	// a planned close: the turn holds here, between steps, until its generation closes; its interruption hands it to
	// the next generation (`release`). ponytail: a parent in `wait` on a held sub-agent only ends at the host's cap
	stepping.leave(id);
	if (stepping.parked) yield* Effect.never;
	stepping.enter(id);
	// an administrator's runtime settings narrow the model and cap the month's spend (settings.ts)
	const settings = yield* agentSettings(agent.config.engine.db);
	const stored = yield* store.conversation(id);
	if (stored.status !== 'running' || stored.lease_turn !== turn) {
		state.end();
		return undefined;
	}
	const conv = { ...stored, model: allowedModel(settings, stored.model) };
	// `delivered_turn` marks each row new input at most once
	// one sender's inputs per step, oldest first; a later sender's steer is claimed at the next step under its own authority
	const chain = new Chain();
	const claimed = yield* store.messageStatement(chain, claimMessage(chain, id, turn));
	const heard = state.hear(
		claimed.toSorted((a, b) => a.seq - b.seq),
		conv.plan?.status === 'draft' && conv.parent === null
	);
	if (!heard && !force && state.steps === 0) {
		yield* settle;
		return undefined;
	}
	return { conv, settings };
});

/** The turn says that it failed, and goes on only for input that waits. */
const giveUp = Effect.fnUntraced(function* (...failure: Parameters<typeof fail>) {
	yield* fail(...failure);
	yield* settle;
});

/** The brief for whom a turn serves; a task's own prompt carries its rules. */
const briefOf = (
	{ internal, external }: EngineManifest['agent'],
	{ kind }: ConversationRow,
	outward: boolean
) => {
	if (kind === TASK) return undefined;
	return outward ? external : internal;
};
/** The limit a turn has reached, as its failure says it. */
const limitOf = Effect.fnUntraced(function* (
	conv: ConversationRow,
	settings: AgentSettings,
	{ policies }: Authority
) {
	const { agent, id, state } = yield* Turn;
	const { db } = agent.config.engine,
		inFlight = state.usage.cost ?? 0;
	const over =
		(yield* overLimit(db, settings, conv.owner, policies, inFlight)) ??
		(conv.kind === TASK ? yield* overTaskLimit(db, settings, id, inFlight) : null);
	if (over !== null) return { text: FIXED.limit, code: 'spendLimit' };
	return state.steps >= AGENT_LIMITS.steps ? { text: FIXED.steps, code: 'stepCap' } : undefined;
});

/** Whom the step serves and the transcript it goes on from; none when the turn may not serve them, or no further. */
const serve = Effect.fnUntraced(function* (conv: ConversationRow, settings: AgentSettings) {
	const { agent, id, state, work } = yield* Turn;
	const { config, store } = agent,
		{ db, manifest } = config.engine;
	// each job that finished since the last step says so once, at the end of the context (the cached
	// prefix is unchanged)
	for (const line of work.take()) yield* systemRow(line.text, line.meta);
	state.as ??= (yield* newestSender(db, id, null))[0]?.as ?? null;
	const sender = state.as,
		authority = sender && (yield* agent.resolve(sender));
	state.audience = audienceOf(conv, authority);
	if (sender === null || authority === null) return yield* giveUp(conv, FIXED.stale, 'noAuthority');
	const { envoy, external } = yield* servedBy(db, conv, authority);
	const brief = briefOf(manifest.agent, conv, external);
	if (inApp(conv) && brief === undefined) return yield* giveUp(conv, FIXED.unavailable, 'noAgent');
	// workspace events since the conversation last heard one (or began): each once, never a turn of their own
	for (const { at, title, body } of yield* unheardEvents(db, config, conv, authority)) {
		const lines = [`Workspace event (${at}): ${title}`, body].filter((line) => line !== undefined);
		yield* systemRow(lines.join('\n'), { tag: 'event', at });
	}
	const rows = [...(yield* store.modelRows(id, conv))];
	const chatter = 'envoy' in sender ? sender.envoy.sender : undefined;
	for (const { text, message } of senderAsides(rows, conv, chatter))
		rows.push(yield* systemRow(text, { tag: 'aside', message }));
	const limit = yield* limitOf(conv, settings, authority);
	if (limit !== undefined) return yield* halt(conv, limit.text, limit.code);
	const served: Served = { conv, sender, authority, envoy, external, rows };
	return { served, brief };
});

/** A different worker can stop a turn during inference or between two calls in one script. */
const stillOurs = ({ agent, id, turn }: Attended) =>
	agent.store.active(id, turn).pipe(
		Effect.mapError((error) => new FacilityFailure({ kind: 'upstream', message: error.message })),
		Effect.flatMap((owned) =>
			owned ? Effect.void : Effect.fail(FacilityFailure.invalid('This turn stopped.'))
		)
	);
/**
 * The catalogue as of the conversation's start (or its last checkpoint) holds its native MCP tools; a merge since is one
 * appended note of what changed, written when the conversation next runs.
 */
const tellCatalogue = Effect.fnUntraced(function* (
	shown: readonly MessageRow[],
	index: CatalogueIndex
) {
	const before = shown
		.flatMap(({ meta }) => (meta?.tag === 'note' ? (meta.catalogue ?? []) : []))
		.at(-1);
	const changes = catalogueNote(index, before?.index);
	if (changes === undefined) return [];
	const native = before === undefined ? [] : undefined;
	return [yield* systemRow(changes, { tag: 'note', catalogue: given({ index, native }) })];
});

/** The step's tools and the prefix its model calls share; a changed catalogue is told at the transcript's end. */
const equip = Effect.fnUntraced(function* (
	served: Served,
	settings: AgentSettings,
	brief: string | undefined
) {
	const attended = yield* Turn;
	const { ai, windows } = attended.agent.config;
	const { conv, authority, envoy } = served;
	const catalog =
		ai === undefined
			? undefined
			: yield* ai.catalog.pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.orElseSucceed(() => undefined)
				);
	const listed = (model: string | null | undefined) => catalog?.models.find((x) => x.id === model);
	// a conversation on a class (`fast`, `default`, `strong`) resolves its concrete model and window from the catalog
	const model =
		listed(conv.model)?.id ??
		resolveModelClass(conv.model, settings, catalog) ??
		listed(settings.system2)?.id ??
		catalog?.default ??
		conv.model;
	const ctx = yield* buildToolContext(attended, served, model);
	const toolset = yield* catalogue({ ...ctx, beforeCall: stillOurs(attended) });
	const shown = projection(served.rows, conv),
		added = [
			...(yield* tellCatalogue(shown, toolset.index)),
			...(yield* lookUp(served, shown, toolset))
		];
	const step: Step = {
		...served,
		ctx,
		toolset,
		rows: [...served.rows, ...added],
		shown: [...shown, ...added],
		prefix: {
			model: conv.model,
			purpose: 'chat',
			system: system({
				envoy: envoy && envoyName(envoy.name),
				brief,
				task: envoy?.task,
				authors: ctx.draft !== undefined,
				authority,
				api: toolset.api
			}),
			// one list for the conversation: its audience's direct tools and the host's (the rest are the Code Mode API's)
			tools: toolset.direct.map(({ name, description, input }) => ({ name, description, input }))
		},
		window: windows?.[conv.model] ?? listed(model)?.context ?? AGENT_LIMITS.window
	};
	return step;
});

/** What closes the request, after everything the provider caches: the time, the person's own context, and the plan. */
const closingNote = Effect.fnUntraced(function* ({ conv, authority, ctx, toolset }: Step) {
	const { agent, state } = yield* Turn;
	const { engine } = agent.config,
		scope = state.steps === 0 ? workScope(ctx, agent.manifestHash) : undefined,
		owner = ctx.inApp && !ctx.child ? memoryOwner(authority) : null;
	const facts = [
		turnFacts(engine, authority, ctx.bindings, ctx.tz),
		scope === undefined ? undefined : yield* recentWork(ctx, scope, toolset.index),
		owner === null ? undefined : memoryText(yield* listMemory(engine.db, owner))
	];
	return conversationState(conv, ctx.mode, facts.filter((fact) => fact !== undefined).join('\n'));
});

/** The step's one model request, its answer streamed into a row (`partial`) as it is written. */
const ask = Effect.fnUntraced(function* (step: Step, note: string | undefined) {
	const { agent, id, turn, state } = yield* Turn;
	const { insert, messageStatement } = agent.store,
		{ cut, files, lookedUp } = state;
	const request = given({
		messages: withStateNote(step.rows, step.conv, note, { continuing: cut !== null }),
		// each stays where it is for the turn: the provider's cached prefix holds it
		files:
			files.length === 0
				? undefined
				: files.map(({ mime, bytes, name, call }) => given({ mime, bytes, name, call })),
		continuation: cut?.continuation,
		// thinking with a picture in view goes round its doubtful marks for most of a minute and reads them no better
		reasoning_effort: files.length > 0 && lookedUp.effort === 'low' ? 'none' : lookedUp.effort
	});
	state.steps++;
	// the chat shows the assistant is on it while the model writes: a pending reply is silence the sender would read as being ignored
	yield* startTyping(step.conv);
	const live = yield* makeStreamer({ id, turn, insert, messageStatement })(cut);
	state.write(live);
	const answered = yield* model_step(observed('chat', step, request, live), cut ?? undefined).pipe(
		Effect.result
	);
	const partial = yield* live.end();
	state.stopWriting();
	return { answered, partial };
});

/** A failed request leaves no half reply: its row goes, and a continuation's goes back to its cut. */
const takeBack = Effect.fnUntraced(function* (partial: MessageRow) {
	const { agent, state } = yield* Turn;
	if (state.cut === null) return yield* agent.store.discard(partial);
	const { content, text, meta } = state.cut.row;
	yield* rewrite(partial, { content, text, meta });
});
/** The turn shortens its transcript, asks again, or says that the request failed. */
const recover = Effect.fnUntraced(function* (
	step: Step,
	partial: MessageRow | null,
	error: FacilityFailure | Unavailable
) {
	const { state } = yield* Turn;
	if (partial !== null) yield* takeBack(partial);
	const tooLong = overflow(error);
	// past the window: a checkpoint from the newest part, and the turn fails at once when none can be written
	if (tooLong && state.compacts && (yield* compact(step, 'automatic', true))) return;
	if (stalled(error)) {
		const next = state.stall(error instanceof ModelIdle && error.cutTool === true);
		if (next === 'smaller') yield* systemRow(NUDGE.cutTool);
		if (next !== 'fail') return;
	}
	if (error instanceof Unavailable)
		return yield* giveUp(step.conv, FIXED.failed, 'unavailable', error.reason);
	// a provider's context refusal is not a service outage: name the one action that fixes it
	return yield* tooLong
		? giveUp(step.conv, FIXED.overflow, 'overflow', error.message)
		: giveUp(step.conv, FIXED.failed, error.kind, error.message);
});

type Said = Effect.Success<ReturnType<typeof model_step>>;
/** What a response leaves the turn to do. A reply while background work runs is interim: the turn collects the work. */
const nextOf = ({ response, calls }: Said, background: boolean) => {
	if (response.finish === 'cut') return 'continue';
	if (calls.length > 0) return 'call';
	return background ? 'collect' : 'answer';
};

/** A turn never settles on silence: an empty reply is answered visibly, and one of reasoning alone kept (the panel shows it). */
const answerSilence = Effect.fnUntraced(function* (
	{ conv }: Step,
	partial: MessageRow | null,
	reasoning: string
) {
	const { agent } = yield* Turn;
	if (reasoning !== '') yield* reply(partial, { text: '', toolCalls: [], reasoning }, null);
	else if (partial !== null) yield* agent.store.discard(partial);
	yield* giveUp(conv, FIXED.empty, 'emptyReply');
});
/** What an answer teaches the next conversation; a turn with a failed call teaches nothing. */
const lessons = ({ ctx, toolset }: Step, { guard }: TurnState, manifestHash: string) => {
	const scope = guard.failed === 0 ? workScope(ctx, manifestHash) : undefined;
	return scope === undefined ? {} : learnedWork(ctx, scope, toolset.index);
};

/**
 * Opens what the newest input carries, as the model's own first call would: an attachment is there to see, not to go
 * and get. Answers whether it opened any.
 */
const openAttached = Effect.fnUntraced(function* (step: Step) {
	const { turn, state } = yield* Turn;
	const { inputs } = state,
		{ available } = step.toolset,
		has = (tool: string) => available.some(({ name }) => name === tool);
	if (inputs === state.opened) return false;
	state.opened = inputs;
	const reads = step.rows
		.filter((row) => inputs.includes(row.id))
		.flatMap(filesOf)
		.flatMap(({ id, mime = '', name = '' }) => {
			const how = route(mime, name),
				opens = how === 'video' ? has('ffmpeg') : how !== 'unsupported';
			return id !== undefined && opens ? [`tools.read_file({ id: ${JSON.stringify(id)} })`] : [];
		});
	if (reads.length === 0 || !has('read_file')) return false;
	const code =
			reads.length === 1
				? `return await ${reads[0]};`
				: `return await Promise.all([\n\t${reads.join(',\n\t')}\n]);`,
		calls = [{ id: `attached-${turn}-${state.steps}`, name: 'run_js', input: { code } }];
	state.steps++;
	yield* executeCalls(step, yield* reply(null, { text: '', toolCalls: calls }, null), calls);
	return true;
});

/** Keeps what the model said and does what it leaves to do. */
const conclude = Effect.fnUntraced(function* (
	step: Step,
	partial: MessageRow | null,
	said: Said,
	note: string | undefined
) {
	const { agent, state, work } = yield* Turn;
	const { response, text, reasoning, calls, carry } = said,
		{ cut } = state,
		next = nextOf(said, work.running() > 0 || work.ready() > 0);
	state.answered(response.usage.input);
	if (next === 'answer' && text.trim() === '' && cut === null)
		return yield* answerSilence(step, partial, reasoning);
	// The reply is the model's own words: a receipt's record ids live in the row's `meta`, where the transcript
	// shows them as tool cards, and never in the text — an envoy turn is read on a phone by a person the
	// envoy prompt has told it not to hand ids to.
	const content = {
		text,
		toolCalls: calls,
		...given({
			segments: next === 'continue' || cut !== null ? carry.segments : undefined,
			reasoning: reasoning === '' ? undefined : reasoning
		})
	};
	switch (next) {
		case 'continue': {
			const { continuation } = response;
			const row = yield* reply(partial, content, { tag: 'cut', ...given({ continuation }) });
			return state.cutShort({ row, note, ...carry });
		}
		case 'call':
			return yield* executeCalls(step, yield* reply(partial, content, null), calls);
		case 'collect':
			yield* reply(partial, content, null);
			// the finished jobs' messages open the next step
			if (!(yield* work.settled(JOBS.waitMs)))
				yield* systemRow('Background work did not finish in time.');
			return;
		case 'answer': {
			const learned = lessons(step, state, agent.manifestHash);
			yield* verifyPlan(step, yield* finalReply(step, partial, content, learned));
			return yield* settle;
		}
	}
});

/** One step. A turn started for no new input (`force`) still takes its first; the turn goes on until it is `Ended`. */
export const takeStep = Effect.fn('Agents.step')(function* (force: boolean) {
	const { agent, id, turn, state } = yield* Turn;
	const admitted = yield* admit(force);
	if (admitted === undefined) return;
	const serving = yield* serve(admitted.conv, admitted.settings);
	if (serving === undefined) return;
	const step = yield* equip(serving.served, admitted.settings, serving.brief);
	if (state.mode === 'compact') {
		// `/compact`: a checkpoint now, under the agent's own prefix, then the turn ends
		if (state.compaction.count < AGENT_LIMITS.compactions) yield* compact(step, 'manual');
		return yield* settle;
	}
	const { cut } = state;
	if (cut === null && state.compacts && state.lastInput > AGENT_LIMITS.compactAt * step.window) {
		yield* compact(step, 'automatic');
		return;
	}
	if (cut === null && (yield* openAttached(step))) return;
	// a continuation repeats its reply's closing note: a fresh time or plan would change the cached prefix before the
	// partial assistant segments
	const note = cut === null ? yield* closingNote(step) : cut.note;
	const { answered, partial } = yield* ask(step, note);
	if (!(yield* agent.store.active(id, turn))) return state.end();
	if (Result.isFailure(answered)) return yield* recover(step, partial, answered.failure);
	yield* conclude(step, partial, answered.success, note);
});
