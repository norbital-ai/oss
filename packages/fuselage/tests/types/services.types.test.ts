import type {
	AiRequest,
	AiResponse,
	CronEntry,
	CronFired,
	DeliveryReport,
	DriverEvent,
	ImportStart,
	PortFailure,
	Sql
} from '@norbital-ai/host-api';
// Type corpus for the engine service contracts: each pinned member's parameters and answer, exactly. Never run,
// only checked (`tsrs -p tests/tsconfig.json`): a Shape that drifts from its pin is a type error on its line.
import type { Effect, Option, Stream } from 'effect';
import type { Json } from '../../src/decl/values.ts';
import type { Frame } from '../../src/protocol/schema.ts';
import type { ReadIR } from '../../src/protocol/reads.ts';
import type {
	Authority,
	Bindings,
	Captured,
	CrossAnswer,
	GuestOutcome,
	Invocation,
	Outcome,
	Reader
} from '../../src/engine/contracts.ts';
import type { EngineError } from '../../src/engine/errors.ts';
import type { FuselageError } from '../../src/protocol/errors.ts';
import type { Holder } from '../../src/engine/access/authority.ts';
import type { Printed } from '../../src/engine/query/reader.ts';
import type { Verb } from '../../src/engine/write/act.ts';
import type { DeadlineTimer } from '@norbital-ai/host-api';
import type { AiEvent, OpenAiChat } from '@norbital-ai/host-api';
import type { SyncsShape } from '../../src/engine/sync/index.ts';
import type {
	ActMode,
	ActRequest,
	ActResult,
	AgentsShape,
	ApprovalsShape,
	Bridge,
	ParsedCallable,
	CallablesShape,
	CallResult,
	ConversationsShape,
	CrossCall,
	FacilitiesShape,
	FacilityCall,
	GuestShape,
	IdentityShape,
	LiveShape,
	LiveView,
	OutboundShape,
	ReadsShape,
	RetrySpec,
	RunHandler,
	RunHandlersShape,
	RunRest,
	RunsShape,
	TurnResult,
	TurnsShape,
	TurnVia,
	WakeShape
} from '../../src/engine/services.ts';

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
declare const is: <T extends true>() => T;
type Args<F> = F extends (...args: infer A) => unknown ? A : never;
type Answer<F> = F extends (...args: never[]) => infer R ? R : never;

// ── reads ──
is<
	Eq<
		Args<ReadsShape['run']>,
		[
			batch: readonly ReadIR[],
			reader: Reader,
			bindings: Bindings,
			from?: 'Client' | 'Server' | undefined
		]
	>
>();
is<Eq<Answer<ReadsShape['run']>, Effect.Effect<readonly Json[], EngineError>>>();
// a compiled read is no statement: no database is handed one, so its rows are parsed by `read_composed` alone, once
is<Eq<Printed extends Sql ? true : false, false>>();

// ── writes: one planner request, its mode a sink; the batch path commits and owns key, expiry and retry ──
is<Eq<keyof ActMode, 'sink' | 'pending' | 'carriedBy' | 'sync'>>();
is<
	Eq<
		keyof ActRequest,
		| 'model'
		| 'verb'
		| 'input'
		| 'mode'
		| 'key'
		| 'authority'
		| 'bindings'
		| 'invocationId'
		| 'observed'
		| 'on_conflict'
		| 'restored'
		| 'readGuards'
	>
>();
is<
	Eq<
		ActResult,
		{
			readonly readGuardsConsumed?: true;
			readonly outcome: Outcome;
			readonly captured: readonly Captured[];
			readonly v: number;
		}
	>
>();

// ── callables ──
is<Eq<ParsedCallable['_tag'], 'Verb' | 'Automation'>>();
is<Eq<'action' extends keyof CallablesShape ? true : false, false>>();
is<
	Eq<
		Extract<ParsedCallable, { _tag: 'Verb' }>,
		{ readonly _tag: 'Verb'; readonly model: string; readonly verb: Verb }
	>
>();
is<Eq<Answer<CallablesShape['acts']>, Effect.Effect<CallResult, EngineError>>>();
// there are no declared queries: callables only write and start
is<Eq<'query' extends keyof CallablesShape ? true : false, false>>();
// ── identity ──
is<Eq<Args<IdentityShape['authority']>, [holder: Holder, key?: string | undefined]>>();

// ── live: publish stays synchronous; a connection is a stream ──
is<Eq<LiveShape['publish'], (captured: readonly Captured[]) => number>>();
is<Eq<LiveShape['lost'], Effect.Effect<void>>>();
is<Eq<Answer<LiveShape['connect']>, Stream.Stream<Frame>>>();
is<Eq<Args<LiveShape['register']>, [conn: string, view: string, read: LiveView]>>();
is<Eq<Answer<LiveShape['register']>, Effect.Effect<void, EngineError>>>();
is<Eq<Answer<LiveShape['authorityOf']>, Effect.Effect<Option.Option<Authority>>>>();

// ── runs, handlers, the bottom services ──
is<
	Eq<
		WakeShape,
		{
			readonly at: (at: string) => Effect.Effect<void>;
			readonly settle: (at: string | null) => Effect.Effect<void>;
		}
	>
>();
is<Eq<Args<TurnsShape['drain']>, [conversation: string, via: TurnVia]>>();
is<Eq<TurnVia, 'Agent' | 'Envoy'>>();
is<
	Eq<
		RunHandler,
		(
			input: Json,
			run: {
				readonly id: string;
				readonly starter: Holder | null;
				readonly cause?: string;
				readonly attempts?: number;
			}
		) => Effect.Effect<Json, EngineError>
	>
>();
is<
	Eq<
		Args<RunHandlersShape['register']>,
		[
			handlers: { readonly [name: string]: RunHandler },
			retries?: { readonly [name: string]: RetrySpec } | undefined,
			rests?: { readonly [name: string]: RunRest } | undefined,
			idempotent?: readonly string[] | undefined
		]
	>
>();
is<Eq<Answer<RunHandlersShape['handler']>, Effect.Effect<Option.Option<RunHandler>>>>();
is<Eq<RunsShape['tick'], Effect.Effect<void, EngineError>>>();
is<Eq<RunsShape['crons'], Effect.Effect<readonly CronEntry[]>>>();
is<Eq<RunsShape['fire'], (id: string, slot: string) => Effect.Effect<CronFired, EngineError>>>();
is<Eq<WakeShape['at'], (notLaterThan: string) => Effect.Effect<void>>>();

// ── syncs, outbound ──
is<Eq<keyof OutboundShape, 'deliver' | 'resume' | 'reference' | 'delivered' | 'activate'>>();
is<
	Eq<
		Args<OutboundShape['delivered']>,
		[instance: string, providerId: string, report: DeliveryReport]
	>
>();
is<Eq<Answer<OutboundShape['delivered']>, Effect.Effect<void, EngineError>>>();
is<Eq<Args<SyncsShape['invalidate']>, [instance: string, sync: string, partition: string]>>();
is<Eq<keyof ApprovalsShape, 'decide' | 'view' | 'list'>>();
is<
	Eq<
		Args<ConversationsShape['receive']>,
		[
			instance: string,
			event: Exclude<DriverEvent, { kind: 'invalidate' }>,
			expectedImportStart?: ImportStart | null | undefined
		]
	>
>();
is<Eq<Answer<AgentsShape['drain']>, Effect.Effect<TurnResult, EngineError>>>();

// ── guest crossings ──
is<Eq<Args<GuestShape['invoke']>, [invocation: Invocation, bridge: Bridge]>>();
is<Eq<Answer<GuestShape['invoke']>, Effect.Effect<GuestOutcome>>>();
is<
	Eq<
		Bridge,
		{ readonly cross: (calls: readonly CrossCall[]) => Effect.Effect<readonly CrossAnswer[]> }
	>
>();
is<
	Eq<
		Exclude<CrossCall['_tag'], FacilityCall['_tag']>,
		| 'read'
		| 'act'
		| 'schedule'
		| 'unschedule'
		| 'notify'
		| 'send'
		| 'request'
		| 'sync_control'
		| 'logs.list'
		| 'progress'
		| 'scan.checkpoint'
		| 'file.emit'
	>
>();
is<
	Eq<
		FacilityCall['_tag'] extends `${'web' | 'files' | 'convert' | 'ai' | 'geo' | 'browser'}.${string}`
			? true
			: false,
		true
	>
>();
is<Eq<Extract<CrossCall, { _tag: 'act' }>['outputs'], readonly string[]>>();

// ── facilities ──
is<Eq<keyof FacilitiesShape, 'dispatch' | 'modelFiles'>>();
is<Eq<Answer<FacilitiesShape['dispatch']>, Effect.Effect<CrossAnswer>>>();

// ── native deadline and streaming AI signatures ──
is<Eq<DeadlineTimer<string>['armedFor'], Effect.Effect<number | undefined>>>();
is<Eq<Answer<DeadlineTimer<string>['announce']>, Effect.Effect<boolean>>>();
// AI is a native stream; cancellation belongs to its consuming fiber.
declare const chat: OpenAiChat;
declare const request: AiRequest;
export const streamed: Stream.Stream<AiEvent, PortFailure> = chat(request);
// @ts-expect-error cancellation is native; chat exposes no Promise overload
chat(request, AbortSignal.timeout(1));
// @ts-expect-error an AI stream has no Promise facet
const promised: PromiseLike<AiResponse> = chat(request);
void promised;
