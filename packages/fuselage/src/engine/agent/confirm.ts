// Confirmation card validation, direct execution, and settlement.
import { Clock, Effect, type FiberSet, type PubSub } from 'effect';
import type { PortFailure } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { sessionScoped } from '../../protocol/schema.ts';
import type { Authority } from '../contracts.ts';
import { MSG } from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import type { EngineError } from '../errors.ts';
import { type Logs, Mcp } from '../ports.ts';
import { bound, wholeResult } from './context.ts';
import { isObj } from './json.ts';
import { canonical } from '@norbital-ai/store';
import { clipTraceArgs, executeFrozenHttp, summarizeCrossing } from './run-js.ts';
import { mcpSessions } from './mcp.ts';
import type { AgentStore } from './messages.ts';
import type { Queue as AgentMessageQueue } from './queue.ts';
import {
	AgentRefusal,
	rowsOf,
	storable,
	type As,
	type MessageRow,
	type Receipt
} from './schema.ts';
import {
	ANSWERED,
	FIXED,
	j,
	type AgentConfig,
	type DrainOptions,
	type TurnState
} from './shared.ts';
import {
	catalogue,
	connectionFact,
	jobs,
	type ToolContext,
	type Validators
} from './tools.ts';
import { scriptHttp } from './tools/helpers.ts';
import type { JobLine } from './tools/jobs.ts';
import { isOutward, makeBuildToolContext } from './turn-context.ts';

/** A paused script's approved call answers alone: what the script would have done after it never ran. */
const REST_NOT_RUN =
	'The script stopped at this call to ask the person: only this call ran, and nothing after it in the script did.';

export type ConfirmDeps = {
	readonly config: AgentConfig;
	readonly mcpPort: Mcp['Service'];
	readonly logs: Logs['Service'];
	readonly workspaceSkills: ToolContext['skills'];
	readonly store: AgentStore;
	readonly queue: AgentMessageQueue;
	readonly resolve: (as: As) => Effect.Effect<Authority | null, EngineError>;
	readonly detached: FiberSet.FiberSet<unknown, never>;
	readonly watched: Set<string>;
	readonly reading: Set<string>;
	readonly validators: Validators;
	readonly reports: PubSub.PubSub<string>;
	readonly steer: (
		conversation: string,
		as: As | null,
		lines: readonly JobLine[]
	) => Effect.Effect<void>;
	readonly kick: (id: string) => Effect.Effect<void>;
	readonly drain: (
		id: string,
		options?: DrainOptions
	) => Effect.Effect<{ ran: boolean; reply: MessageRow | null }, EngineError>;
	readonly stop: (id: string) => Effect.Effect<void, EngineError>;
};

export const makeConfirm = (deps: ConfirmDeps) => {
	const {
		config,
		mcpPort,
		logs,
		workspaceSkills,
		store,
		queue,
		resolve,
		detached,
		watched,
		reading,
		validators,
		reports,
		steer,
		kick,
		drain,
		stop
	} = deps;
	const e = config.engine,
		db = e.db;

	return Effect.fn('Agents.confirm')(function* (
		messageId: string,
		approve: boolean,
		by: Authority,
		options?: { readonly session?: boolean }
	) {
		const [answer] = yield* db.read([
			sql(`SELECT ${MSG} FROM sys_message m WHERE id = $1`, messageId)
		]);
		const [r] = yield* rowsOf(answer?.rows ?? []);
		if (r === undefined || r.copied_from != null || r.meta?.tag !== 'confirm')
			return yield* new AgentRefusal({ message: 'nothing awaits confirmation here' });
		if (r.state !== 'confirm') return yield* new AgentRefusal({ message: ANSWERED });
		const isOwner =
			by.actor.kind === 'member' && r.as !== null && 'member' in r.as && r.as.member === by.actor.id;
		const isAdminTask =
			by.actor.kind === 'member' &&
			!by.actor.external &&
			by.admin &&
			r.as !== null &&
			'run' in r.as &&
			r.as.admin === true;
		if (by.agent !== undefined || by.actor.kind !== 'member' || (!isOwner && !isAdminTask))
			return yield* new AgentRefusal({
				message:
					r.as !== null && 'run' in r.as
						? 'only a workspace administrator can confirm a system task write'
						: 'only the person this turn serves can confirm it'
			});
		const allowSession = !isAdminTask && options?.session === true &&
			r.meta.scope !== undefined && sessionScoped(r.meta.scope);
		const as = r.as;
		const confirmation = r.meta;
		const settled = yield* store.withConfirmation(
			r.conversation,
			Effect.gen(function* () {
				const receipts: Receipt[] = [];
				const files: ToolContext['files'] = [];
				const startedAt = yield* Clock.currentTimeMillis;
				let claimed = false;
				const call = confirmation.call;
				const settle = Effect.fnUntraced(function* (
					whole: Json,
					approved = false,
					session = false,
					trace?: readonly import('../../protocol/schema.ts').ScriptTraceEntry[]
				) {
					const shown = bound(whole, wholeResult(call.id));
					const ms = (yield* Clock.currentTimeMillis) - startedAt;
					const base = r.role === 'tool' ? r.content : {};
					const content = storable({
						...base,
						id: call.id,
						name: call.name,
						ms,
						...(trace === undefined || trace.length === 0 ? {} : { trace }),
						result: shown
					});
					const full = shown === whole ? null : storable(whole);
					return yield* store.changed(
						sql(
							`UPDATE sys_message m SET state = NULL, content = $2::jsonb,
							meta = (
								CASE WHEN $4::boolean THEN jsonb_set(meta, '{approved}', 'true'::jsonb, true) ELSE meta END
							) - 'full'
								|| CASE WHEN $5::boolean THEN jsonb_build_object('session', true) ELSE '{}'::jsonb END
								|| CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('full', $3::jsonb) END
							WHERE id = $1 AND state = $6 `,
							messageId,
							j(content),
							j(full),
							approved,
							approved && session,
							claimed ? 'approved' : 'confirm'
						)
					);
				});
				const answer = Effect.gen(function* (): Effect.fn.Return<
					{
						readonly whole: Json;
						readonly trace?: readonly import('../../protocol/schema.ts').ScriptTraceEntry[];
					},
					EngineError | PortFailure | AgentRefusal
				> {
					// a held `connect` answers the connection's state as it stands, whatever the card claimed
					if (call.name === 'connect') {
						if (isObj(call.input) && typeof call.input['setup'] === 'string') {
							// The person may have closed the form or lost access. Only a fresh read can prove success.
							return { whole: approve ? { resumed: true, verified: false } : { declined: true } };
						}
						const fact = yield* connectionFact(e, call.input);
						const out: Json = approve ? fact : { declined: true, ...fact };
						return { whole: out };
					}
					const preTrace =
						r.role === 'tool' && Array.isArray(r.content.trace) ? r.content.trace : [];
					if (!approve)
						return {
							whole: { declined: true },
							...(preTrace.length === 0 ? {} : { trace: preTrace })
						};
					const authority = isAdminTask ? by : yield* resolve(as);
					if (authority === null)
						return { whole: { error: FIXED.stale } };
					// Resolve every held call against the current catalogue and its normal validation.
					return yield* Effect.scoped(
						Effect.gen(function* () {
							const conv = yield* store.conversation(r.conversation);
							const rows = yield* store.transcript(r.conversation);
							const external = yield* isOutward(db, conv, authority);
							const mcp = yield* mcpSessions(e.manifest, config.mcp).pipe(
								Effect.provideService(Mcp, mcpPort)
							);
							const once = yield* jobs({
								detached,
								watched,
								late: (lines) => steer(r.conversation, as, lines),
								record: {
									open: (job, label) => store.openJob(r.conversation, as, job, label),
									close: (record, late) => store.closeJob(r.conversation, record, late)
								}
							});
							const work: typeof once = {
								...once,
								add: (label, effect, o) => once.add(label, effect, { ...o, detach: true })
							};
							const turnState: TurnState = {
								model: conv.model,
								audience: null,
								steps: 0,
								tool_errors: 0,
								failing: 0,
								checks: new Map(),
								lastError: '',
								stalls: 0,
								nudgedCut: false,
								compaction: { _tag: 'Available', count: 0 },
								lastInput: 0,
								cached: 0,
								as,
								mode: 'agent',
								force: false,
								phase: { _tag: 'Idle' },
								heard: false,
								typingIn: null,
								inputs: [],
								usage: { input: 0, output: 0, calls: 0 },
								receipts,
								zooms: new Map(),
								files,
								failures: new Map(),
								failureTools: new Map(),
								replayed: new Set(),
								mcpTools: null,
								mcpFor: '',
								host_tools: [],
								hostFor: ''
							};
							const buildContext = makeBuildToolContext({
								id: r.conversation,
								turn: r.turn ?? r.id,
								config,
								logs,
								store,
								queue,
								current: turnState,
								mcp,
								work,
								workspaceSkills,
								reading,
								validators,
								detached,
								reports,
								kick,
								drain,
								stop
							});
							const { ctx } = yield* buildContext(conv, authority, as, rows, 'agent', external);
							// Match only the exact saved request. Repeat detection normalizes text and cannot authorize a write.
							const target = confirmation.inner ?? call;
							const granted = new Set([canonical([target.name, target.input])]);
							const toolset = yield* catalogue({
								...ctx,
								reviewedRevision: confirmation.revision,
								approved: (name, input) => granted.delete(canonical([name, input]))
							});
							// Preparation is read-only. Stop or another answer can win until this dispatch claim.
							const won = yield* store.changed(sql(
								`UPDATE sys_message m SET state = 'approved' WHERE id = $1 AND state = 'confirm'
								 AND EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.conversation AND c.status <> 'stopped')`,
								messageId
							));
							if (won.length === 0) return yield* new AgentRefusal({ message: ANSWERED });
							claimed = true;
							// Settle the paused call alone, without replaying its surrounding script.
							if (call.name === 'run_js' && confirmation.inner !== undefined) {
								const inner = confirmation.inner;
								const innerStarted = yield* Clock.currentTimeMillis;
								// Deterministic frozen HTTP send settlement (exact URL/method/headers/body displayed on card)
								if (inner.name === 'http') {
									const httpPort = ctx.child ? undefined : scriptHttp(ctx);
									if (httpPort === undefined) {
										return {
											whole: { error: FIXED.stale },
											...(preTrace.length === 0 ? {} : { trace: preTrace })
										};
									}
									const sent = yield* executeFrozenHttp(httpPort, inner.input);
									const innerMs = Math.max(0, (yield* Clock.currentTimeMillis) - innerStarted);
									const clippedArgs = clipTraceArgs(inner.input);
									const mergedTrace = [
										...preTrace,
										{
											seq: preTrace.length + 1,
											tool: 'http',
											...(clippedArgs === undefined ? {} : { args: clippedArgs }),
											ms: innerMs,
											ok: sent.ok,
											summary: sent.summary
										}
									];
									return {
										whole: sent.ok
											? { answer: sent.value, rest: REST_NOT_RUN }
											: { error: sent.error, rest: REST_NOT_RUN },
										trace: mergedTrace
									};
								}
								const executed = yield* toolset.run(inner.name, inner.input, call.id);
								const innerMs = Math.max(0, (yield* Clock.currentTimeMillis) - innerStarted);
								for (const file of files) file.call ??= call.id;
								if ('confirm' in executed)
									return {
										whole: { error: 'This call could not be executed after approval.' },
										...(preTrace.length === 0 ? {} : { trace: preTrace })
									};
								const raw = executed.result;
								const failed = isObj(raw) && typeof raw['error'] === 'string' ? raw['error'] : undefined;
								const clippedArgs = clipTraceArgs(inner.input);
								const summary = summarizeCrossing(inner.name, inner.input, raw, failed);
								const mergedTrace = [
									...preTrace,
									{
										seq: preTrace.length + 1,
										tool: inner.name,
										...(clippedArgs === undefined ? {} : { args: clippedArgs }),
										ms: innerMs,
										ok: failed === undefined,
										...(summary === undefined ? {} : { summary })
									}
								];
								return {
									whole:
										isObj(raw) && failed !== undefined
											? { ...raw, rest: REST_NOT_RUN }
											: { answer: raw, rest: REST_NOT_RUN },
									trace: mergedTrace
								};
							}
							const executed = yield* toolset.run(call.name, call.input, call.id);
							for (const file of files) file.call ??= call.id;
							if ('confirm' in executed)
								return { whole: { error: 'This call could not be executed after approval.' } };
							return {
								whole: executed.result,
								...(executed.trace === undefined ? {} : { trace: executed.trace })
							};
						})
					);
				});
				const outcome = yield* answer.pipe(
					Effect.catch((failure) => Effect.succeed({ whole: { error: failure.message } })),
					// the call can outlive this generation: the card still gets its answer
					Effect.onInterrupt(() =>
						!claimed ? Effect.void : settle({ error: FIXED.unreported }).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						)
					)
				);
				const saved = yield* settle(
					outcome.whole,
					approve,
					allowSession,
					'trace' in outcome ? outcome.trace : undefined
				);
				if (saved.length === 0) return yield* new AgentRefusal({ message: ANSWERED });
				return { receipts, files };
			})
		);
		return yield* drain(r.conversation, {
			force: true,
			receipts: settled.receipts,
			files: settled.files
		});
	});
};
