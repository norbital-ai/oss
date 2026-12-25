// The person's answer to a confirmation card: who may give it, the one saved call it runs, and the receipt the card keeps.
import type { PortFailure } from '@norbital-ai/host-api';
import { canonical, sha256_hex } from '@norbital-ai/store';
import { Clock, Effect, type Scope } from 'effect';
import type { Json } from '../../decl/values.ts';
import { sessionScoped, type ActEdits, type ScriptTraceEntry } from '../../protocol/schema.ts';
import { setupRequest, type SystemUiRequest } from '../../protocol/system-ui.ts';
import type { Authority } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import type { EngineError } from '../errors.ts';
import { failedResult } from './calls.ts';
import { crossing, errorIn, summarizeCrossing } from './code-mode-trace.ts';
import { bound, wholeResult } from './context.ts';
import { changedActs, checkEdits, editedCall } from './edits.ts';
import { given, isObj, j } from './json.ts';
import { ANSWERED, FIXED } from './replies.ts';
import {
	AgentRefusal,
	clip,
	memberAs,
	storable,
	type As,
	type FileRef,
	type MessageRow
} from './schema.ts';
import { executeFrozenHttp } from './script-http.ts';
import { catalogue, connectionFact } from './tools.ts';
import { FIXED_NAMES } from './tools/definitions.ts';
import { scriptHttp } from './tools/helpers.ts';
import type { Jobs } from './tools/jobs.ts';
import { CallOrigin, type ToolContext } from './tools/types.ts';
import { sharedConnections } from './tools/describe.ts';
import {
	buildToolContext,
	messagesWhere,
	newestSender,
	openTools,
	servedBy
} from './turn-context.ts';
import { TurnState, type AgentRuntime } from './turn-state.ts';

/** A paused script's approved call answers alone: what the script would have done after it never ran. */
const REST_NOT_RUN =
	'The script stopped at this call to ask the person: only this call ran, and nothing after it in the script did.';
const EDITED =
	'The person approved this write in the record’s form with values that differ from yours. These rows ran in place of yours.';
const STALE = { error: FIXED.stale };
const DECLINED = {
	declined: true,
	reason:
		'The person pressed Decline, so nothing ran. Do not propose it again. Say nothing was saved and ask what they want instead.'
};
const SETUP_CANCELLED = {
	declined: true,
	reason: 'The person cancelled setup. Acknowledge briefly and stop. Do not open more UI.'
};

/** What the card's call came to; `sessionAuthority` when its approval also covers similar calls of the session. */
type Outcome = {
	readonly whole: Json;
	readonly trace?: readonly ScriptTraceEntry[];
	readonly made?: readonly FileRef[];
	readonly sessionAuthority?: string;
};

/** By what right a member answers a card held for `as`: as its own person, or as the administrator of a system task. */
const rightOf = (by: Authority, as: As): 'person' | 'administrator' | undefined => {
	const { actor, admin, agent, preview } = by;
	if (agent !== undefined || actor.kind !== 'member') return undefined;
	if ('member' in as)
		return canonical(as) === canonical(memberAs(actor.id, by)) ? 'person' : undefined;
	const administers = admin && !actor.external && preview === undefined;
	return administers && 'run' in as && as.admin === true ? 'administrator' : undefined;
};
/** A held call with its write map back in the order it was written. */
const asWritten = <C extends { readonly input: Json }>(call: C, order: readonly string[] = []): C => {
	const { input } = call,
		acts = isObj(input) ? input['acts'] : undefined;
	if (!isObj(input) || !isObj(acts)) return call;
	const ordered = order.flatMap((name) => {
		const rows = acts[name];
		return rows === undefined ? [] : [[name, rows] as const];
	});
	return { ...call, input: { ...input, acts: { ...Object.fromEntries(ordered), ...acts } } };
};
/** The card a member may answer: its held call (`target`, a paused script's own `inner` one), and by what right. */
const cardOf = Effect.fnUntraced(function* (row: MessageRow | undefined, by: Authority) {
	if (row?.role !== 'tool' || row.copied_from != null || row.meta?.tag !== 'confirm')
		return yield* new AgentRefusal({ message: 'nothing awaits confirmation here' });
	if (row.state !== 'confirm') return yield* new AgentRefusal({ message: ANSWERED });
	const { as, meta } = row,
		{ call, inner } = meta;
	const right = as === null ? undefined : rightOf(by, as);
	if (as === null || right === undefined || by.actor.kind !== 'member')
		return yield* new AgentRefusal({
			message:
				as !== null && 'run' in as
					? 'only a workspace administrator can confirm a system task write'
					: 'only the person this turn serves can confirm it'
		});
	const target = asWritten(inner ?? call, meta.acts);
	return { row, as, meta, call, inner, target, member: by.actor.id, right };
});
type Card = Effect.Success<ReturnType<typeof cardOf>>;
/** A card as it is answered. */
type Answering = {
	readonly agent: AgentRuntime;
	readonly card: Card;
	/** Whether the answer is meant for similar calls of the session too. */
	readonly session: boolean;
	/** What the person changed of the card's writes before approving them. */
	readonly edits: ActEdits | undefined;
	readonly state: TurnState;
	/** The call approval runs: the card's own, with the person's edits. */
	target: Card['target'];
	/** The card as this answer left it: once `approved` its call may have run, so it always gets a receipt. */
	held: 'confirm' | 'approved';
};

const connectionsAfter = (request: SystemUiRequest) => {
	switch (request.capability) {
		case 'integration.create':
			return sharedConnections({ provider: request.integration });
		case 'integration.manage':
			return sharedConnections({ instance: request.record });
		case 'channel.create':
			return sharedConnections({ envoy: request.record });
		default:
			return undefined;
	}
};
/** A held `connect` answers the connection's state as it stands, whatever the card claimed. */
const connected = Effect.fnUntraced(function* (
	{ config, resolve }: AgentRuntime,
	as: As,
	input: Json
): Effect.fn.Return<Json, EngineError | PortFailure> {
	const { engine } = config;
	const authority = yield* resolve(as);
	if (authority === null || !isObj(input)) return STALE;
	const { setup, record, instance, integration, name, configuration } = input,
		{ actor, admin } = authority;
	if (typeof setup !== 'string') {
		if (typeof instance !== 'string' || typeof integration !== 'string') return STALE;
		return (yield* connectionFact(engine, authority, instance, integration)) ?? STALE;
	}
	if (!admin || actor.kind !== 'member' || actor.external) return STALE;
	const request = setupRequest(setup, record, integration, { name, configuration });
	if (request === undefined) return STALE;
	const query = connectionsAfter(request);
	if (query === undefined) return { resumed: true };
	const [result] = yield* engine.db.read([query]);
	return { resumed: true, workspaceConnections: result?.rows ?? [] };
});

/** Whether the member who answered still holds what the card needs. */
const stillHolds = ({ actor, admin }: Authority, { member, right }: Card): boolean => {
	if (actor.kind !== 'member' || actor.id !== member) return false;
	return right === 'person' || (admin && !actor.external);
};
/** The card's call as the person's edits left it, for its receipt and its step; none when it ran as it was written. */
const editedReceipt = ({ card, target }: Answering) => {
	if (target === card.target) return undefined;
	const { call, inner } = card,
		{ name, input } = target;
	return inner === undefined
		? { meta: { call: { ...call, input } }, content: { display: { name, args: clip(input, 8000) } } }
		: { meta: { inner: { name, input } }, content: {} };
};

/** Preparation is read-only. Stop or another answer can win until this dispatch claim. */
const claim = Effect.fnUntraced(function* (answering: Answering) {
	const edited = editedReceipt(answering);
	const won = yield* answering.agent.store.changed(
		sql(
			`UPDATE sys_message m SET state = 'approved', meta = m.meta || COALESCE($2::jsonb, '{}'::jsonb)
			 WHERE id = $1 AND state = 'confirm'
			 AND EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.conversation AND c.status <> 'stopped')`,
			answering.card.row.id,
			edited === undefined ? null : j(storable(edited.meta))
		)
	);
	if (won.length === 0) return yield* new AgentRefusal({ message: ANSWERED });
	answering.held = 'approved';
});
/** The paused script's trace: its calls before the card, then the card's own, begun at `from`. */
const traceTo = Effect.fnUntraced(function* (
	{ card: { row }, target }: Answering,
	from: number,
	came: { readonly ok: boolean; readonly summary: string | undefined }
) {
	const before = row.content.trace ?? [],
		ms = (yield* Clock.currentTimeMillis) - from;
	return [...before, crossing(before, target, { ms, ...came })];
});
/** The HTTP request a script paused at, sent exactly as the card displayed it. */
const sendSaved = Effect.fnUntraced(function* (
	ctx: ToolContext,
	answering: Answering,
	input: Json
): Effect.fn.Return<Outcome> {
	const http = ctx.child ? undefined : scriptHttp(ctx);
	if (http === undefined) return { whole: STALE };
	const from = yield* Clock.currentTimeMillis;
	const sent = yield* executeFrozenHttp(http, input);
	const said = sent.ok ? { answer: sent.value } : { error: sent.error };
	return { whole: { ...said, rest: REST_NOT_RUN }, trace: yield* traceTo(answering, from, sent) };
});
/** Consent can follow only a successful call under this exact member, preview and grants. */
const consentAfter = (
	{ card, session, state, target }: Answering,
	authority: Authority,
	result: Json
): string | undefined => {
	const { meta, right } = card;
	const asked = session && right === 'person' && meta.scope !== undefined && sessionScoped(meta.scope);
	if (!asked || failedResult(result)) return undefined;
	const wrote = target.name !== 'act' || state.receipts.length > 0;
	return wrote ? sha256_hex(authority.key) : undefined;
};
/** Runs the saved call alone, a script's without replaying what surrounds it. */
const runSaved = Effect.fnUntraced(function* (
	answering: Answering
): Effect.fn.Return<Outcome, EngineError | PortFailure | AgentRefusal, Scope.Scope> {
	const { agent, card, state } = answering,
		{ as, call, inner, member, meta, right, row } = card,
		{ conversation } = row,
		{ db } = agent.config.engine;
	const authority = yield* agent.resolve(right === 'administrator' ? { member } : as);
	if (authority === null || !stillHolds(authority, card)) return { whole: STALE };
	const conv = yield* agent.store.conversation(conversation);
	// Reserved names cannot collide with contributed tools. Dynamic names still need
	// fresh discovery, schema checks and collision detection at the point of use.
	if (FIXED_NAMES.has(card.target.name) || inner?.name === 'http')
		state.mcpTools = { for: authority.key, tools: [] };
	const { mcp, work } = yield* openTools(agent, conversation, state);
	const add: Jobs['add'] = (label, effect, o) => work.add(label, effect, { ...o, detach: true });
	// A saved call gets one exact grant below. Only the latest user prompt supplies context
	// (question and time zone), never previous messages or session grants.
	const rows = yield* newestSender(db, conversation, 'user');
	const ctx = yield* buildToolContext(
		{ agent, id: conversation, turn: row.turn ?? row.id, state, mcp, work: { ...work, add } },
		{ conv, sender: as, authority, rows, ...(yield* servedBy(db, conv, authority)) }
	);
	if (answering.edits !== undefined)
		answering.target = editedCall(card.target, answering.edits);
	const { target } = answering;
	// Match only the exact saved request, or the one the person edited. Repeat detection normalizes text and cannot authorize a write.
	const granted = new Set([canonical([target.name, target.input])]);
	const toolset = yield* catalogue({
		...ctx,
		reviewedRevision: meta.revision,
		approved: (name, input) => granted.delete(canonical([name, input]))
	});
	yield* claim(answering);
	if (inner?.name === 'http') return yield* sendSaved(ctx, answering, inner.input);
	const from = yield* Clock.currentTimeMillis;
	const made = [...(row.content.made ?? [])];
	const executed = yield* toolset
		.run(target.name, target.input, call.id)
		.pipe(Effect.provideService(CallOrigin, { turn: ctx.turn, message: row.id, made }));
	for (const file of state.files) file.call ??= call.id;
	if ('confirm' in executed)
		return { whole: { error: 'This call could not be executed after approval.' } };
	const { result, trace, more } = executed,
		sessionAuthority = consentAfter(answering, authority, result),
		acts = changedActs(card.target, target),
		edited = acts === undefined ? {} : { edited: { note: EDITED, acts } };
	if (inner === undefined) {
		const whole = acts === undefined ? result : { ...edited, ...(isObj(result) ? result : { result }) };
		return given({ whole, trace, made, sessionAuthority });
	}
	const failed = errorIn(result),
		said = isObj(result) && failed !== undefined ? result : given({ answer: result, more }),
		summary = summarizeCrossing(target.name, target.input, result);
	return given({
		whole: { ...edited, ...said, rest: REST_NOT_RUN },
		trace: yield* traceTo(answering, from, { ok: failed === undefined, summary }),
		made,
		sessionAuthority
	});
});
const outcomeOf = (
	answering: Answering,
	approve: boolean
): Effect.Effect<Outcome, EngineError | PortFailure | AgentRefusal> => {
	const { agent, card } = answering,
		connect = card.call.name === 'connect';
	if (!approve) return Effect.succeed({ whole: connect ? SETUP_CANCELLED : DECLINED });
	return connect
		? Effect.map(connected(agent, card.as, card.call.input), (whole) => ({ whole }))
		: Effect.scoped(runSaved(answering));
};

/** Writes the card's receipt; no row when the card moved on under this answer. */
const settle = Effect.fnUntraced(function* (
	answering: Answering,
	startedAt: number,
	{ whole, trace = [], made = [], sessionAuthority }: Outcome,
	approved: boolean
) {
	const { agent, card, held } = answering,
		edited = editedReceipt(answering),
		shown = bound(whole, wholeResult(card.call.id));
	const receipt = storable({
		...card.row.content,
		...edited?.content,
		ms: (yield* Clock.currentTimeMillis) - startedAt,
		...(trace.length === 0 ? {} : { trace }),
		...(made.length === 0 ? {} : { made }),
		result: shown
	});
	return yield* agent.store.changed(
		sql(
			`UPDATE sys_message m SET state = NULL, content = $2::jsonb,
			meta = (
				CASE WHEN $4::boolean THEN jsonb_set(meta, '{approved}', 'true'::jsonb, true) ELSE meta END
			) - 'full'
				|| CASE WHEN $5::text IS NOT NULL THEN jsonb_build_object('session', true, 'sessionAuthority', $5::text) ELSE '{}'::jsonb END
				|| CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('full', $3::jsonb) END
			WHERE id = $1 AND state = $6 `,
			card.row.id,
			j(receipt),
			shown === whole ? null : j(storable(whole)),
			approved,
			sessionAuthority ?? null,
			held
		)
	);
});

export const makeConfirm = (agent: AgentRuntime) =>
	Effect.fn('Agents.confirm')(function* (
		messageId: string,
		approve: boolean,
		by: Authority,
		options?: { readonly session?: boolean; readonly edits?: ActEdits }
	) {
		const { config, store } = agent,
			edits = options?.edits;
		const [row] = yield* messagesWhere(config.engine.db, 'id = $1', messageId);
		const card = yield* cardOf(row, by),
			{ conversation } = card.row,
			state = new TurnState({ as: card.as });
		if (edits !== undefined) yield* checkEdits(config.engine.manifest, card.target, edits);
		const answering: Answering = {
			agent,
			card,
			session: options?.session === true,
			edits,
			state,
			target: card.target,
			held: 'confirm'
		};
		yield* store.withConfirmation(
			conversation,
			Effect.gen(function* () {
				const startedAt = yield* Clock.currentTimeMillis;
				const outcome = yield* outcomeOf(answering, approve).pipe(
					Effect.catch((failure) => Effect.succeed<Outcome>({ whole: { error: failure.message } })),
					// the call can outlive this generation: the card still gets its answer
					Effect.onInterrupt(() =>
						answering.held === 'confirm'
							? Effect.void
							: settle(answering, startedAt, { whole: { error: FIXED.unreported } }, false).pipe(
									Effect.tapCause(Effect.logWarning),
									Effect.ignore
								)
					)
				);
				const saved = yield* settle(answering, startedAt, outcome, approve);
				if (saved.length === 0) return yield* new AgentRefusal({ message: ANSWERED });
			})
		);
		const { receipts, files } = state;
		return yield* agent.drain(conversation, { force: true, receipts, files });
	});
