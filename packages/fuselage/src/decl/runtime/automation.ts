// An automation's source path supplies its name. The run body infers its input, output, and narrowed `ctx.trigger` from its literal.
import { Schema } from 'effect';
import type { Actor } from '../access/actor.ts';
import { attached, type AgentUse, type Body } from '../body.ts';
import type {
	BodyReturn,
	CallerQuery,
	Clock,
	Eff,
	Refuse,
	ScopedCallerQuery,
	ScopedWriter,
	StaticMsg,
	Writer
} from '../ctx.ts';
import type { Checked, Exact, Simplify, ValidOutput, OutputKind, ValueOf } from '../fields.ts';
import type {
	DateField,
	FieldName,
	InstantField,
	ModelName,
	PolicyName,
	ReadableName,
	ZoneField,
	ZonePath
} from '../names.ts';
import type {
	CallStarterPolicyName,
	JobStarterPolicyName,
	PolicyBound,
	SystemPolicyName,
	WritersOf
} from '../policy-types.ts';
import type {
	CheckGrain,
	CheckPeriod,
	CheckTimeOfDay,
	DateOffset,
	Duration,
	Grain,
	Id,
	InstantOffset,
	NonEmpty,
	Period,
	TimeOfDay,
	Zone
} from '../values.ts';
import type { StaticWhere } from '../where.ts';
import type {
	Ai,
	Browser,
	Convert,
	CronTrigger,
	Files,
	Geo,
	Notify,
	Request,
	RunTrigger,
	Schedule,
	ScheduleTrigger,
	RunLogs,
	Send,
	TimeTrigger,
	Unschedule,
	Web,
	WriteTrigger,
	Written
} from './facilities.ts';
import type {
	AutomationInputFields,
	AutomationInputOf,
	ValidAutomationInputs
} from './automation-input.ts';
import type { SyncControl } from './sync.ts';

type Macro = '@yearly' | '@annually' | '@monthly' | '@weekly' | '@daily' | '@hourly';
type Fields<S, N extends unknown[] = [0]> = S extends `${string} ${infer R}`
	? Fields<R, [...N, 0]>
	: N['length'];
/** Five space-separated fields or a macro (tsc checks the count; the build parses the fields). */
export type Cron<S> = S extends Macro
	? S
	: Fields<S> extends 5
		? S
		: 'error: a cron is 5 fields or a macro';
export const DeclaredDuration = Schema.TemplateLiteral([
	Schema.BigInt,
	Schema.Literals(['s', 'min', 'h', 'd'])
]);
export const DeclaredDateOffset = Schema.TemplateLiteral([
	Schema.BigInt,
	Schema.Literals(['d', 'w', 'mo', 'y'])
]);
export const DeclaredInstantOffset = Schema.TemplateLiteral([
	Schema.BigInt,
	Schema.Literals(['s', 'min', 'h', 'd'])
]);
export const DeclaredOffset = Schema.Union([DeclaredDateOffset, DeclaredInstantOffset]);
export const DeclaredPeriod = Schema.TemplateLiteral([
	Schema.BigInt,
	Schema.Literals(['d', 'w', 'mo', 'y'])
]);
export const DeclaredGrain = Schema.TemplateLiteral([
	Schema.BigInt,
	Schema.Literals(['s', 'min', 'h'])
]);
const CronZoneSpec = Schema.Union([
	Schema.String,
	Schema.Struct({ model: Schema.String, field: Schema.String })
]);
/** A calendar schedule: fixed zone (workspace default) or one fire per distinct zone held by `{ model, field }`. */
export const CronTriggerSpec = Schema.Struct({
	cron: Schema.String,
	zone: Schema.optionalKey(CronZoneSpec),
	rest: Schema.optionalKey(DeclaredDuration)
});
/** An instant a row asks for: a date/instant field (or period bound) with optional offsets, recurrence, local time, zone, grain and local `where`. */
export const TimeTriggerSpec = Schema.Struct({
	model: Schema.String,
	at: Schema.String,
	offset: Schema.optionalKey(Schema.Union([DeclaredOffset, Schema.NonEmptyArray(DeclaredOffset)])),
	every: Schema.optionalKey(DeclaredPeriod),
	time: Schema.optionalKey(Schema.String),
	zone: Schema.optionalKey(Schema.String),
	grain: Schema.optionalKey(DeclaredGrain),
	where: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
});
/** A committed write to a model, optionally filtered by `verbs`, `changed` fields, local `where`, and `enters`. */
export const WriteTriggerSpec = Schema.Struct({
	model: Schema.String,
	verbs: Schema.optionalKey(Schema.NonEmptyArray(Schema.Literals(['create', 'update', 'delete']))),
	changed: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
	where: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
	enters: Schema.optionalKey(Schema.Literal(true))
});
// TimeTriggerSpec precedes WriteTriggerSpec so `{ model, at, ... }` decodes as a time trigger.
export const TriggerSpec = Schema.Union([CronTriggerSpec, TimeTriggerSpec, WriteTriggerSpec]);
export type Trigger = typeof TriggerSpec.Type;
type WriteVerb = 'create' | 'update' | 'delete';
type Offsets<O extends string> = O | NonEmpty<O>;
type Without<K extends string> = { readonly [P in K]?: never };
type WriteKeys = 'verbs' | 'changed' | 'enters';
type TimeKeys = 'at' | 'offset' | 'time' | 'every' | 'grain';
type CronKeys = 'cron' | 'rest';

type CronZoneModel = {
	[M in ReadableName]: [ZoneField<M>] extends [never]
		? never
		: { readonly model: M; readonly field: ZoneField<M> };
}[ReadableName];
type ValidCronTrigger<T> = T extends { cron: infer S }
	? Without<WriteKeys | TimeKeys | 'model' | 'where' | 'batch'> & {
			readonly cron: Cron<S>;
			readonly zone?: Zone | CronZoneModel;
			readonly rest?: Duration;
		}
	: never;
type ValidDateTrigger<M extends ReadableName, T = {}> = Without<WriteKeys | CronKeys | 'batch'> & {
	readonly model: M;
	readonly at: DateField<M>;
	readonly offset?: Offsets<DateOffset>;
	readonly every?: T extends { every: infer E } ? CheckPeriod<E> : Period;
	readonly time?: T extends { time: infer TM } ? CheckTimeOfDay<TM> : TimeOfDay;
	readonly zone?: Zone | ZonePath<M>;
	readonly grain?: T extends { grain: infer G } ? CheckGrain<G> : Grain;
	readonly where?: StaticWhere<M>;
};
type ValidInstantTrigger<M extends ReadableName, T = {}> = Without<
	WriteKeys | CronKeys | 'batch'
> & {
	readonly model: M;
	readonly at: InstantField<M>;
	readonly offset?: Offsets<InstantOffset>;
	readonly every?: never;
	readonly time?: never;
	readonly zone?: never;
	readonly grain?: T extends { grain: infer G } ? CheckGrain<G> : Grain;
	readonly where?: StaticWhere<M>;
};
type ValidTimeTrigger<T> = T extends {
	model: infer M extends ReadableName;
	at: infer A extends string;
}
	? A extends DateField<M>
		? ValidDateTrigger<M, T>
		: A extends InstantField<M>
			? ValidInstantTrigger<M, T>
			: ValidDateTrigger<M, T> | ValidInstantTrigger<M, T>
	: { readonly model: ReadableName; readonly at: string };
type ValidWriteTriggerFor<M extends ReadableName, T = {}> = Without<
	TimeKeys | CronKeys | 'zone' | 'batch'
> & {
	readonly model: M;
	readonly verbs?: NonEmpty<WriteVerb>;
	readonly changed?: NonEmpty<FieldName<M>>;
	readonly where?: StaticWhere<M>;
	readonly enters?: T extends { where: object } ? true : 'error: enters requires where';
};
type ValidWriteTrigger<T> = T extends { model: infer M extends ReadableName }
	? ValidWriteTriggerFor<M, T>
	: { readonly model: ReadableName };

type ValidTrigger<T> = T extends { cron: unknown }
	? ValidCronTrigger<T>
	: T extends { at: unknown }
		? ValidTimeTrigger<T>
		: T extends { model: unknown }
			? ValidWriteTrigger<T>
			: { readonly cron: string } | { readonly model: ReadableName };

type Attempts = 2 | 3 | 4 | 5 | 6 | 7 | 8;
type Max =
	| 1
	| 2
	| 3
	| 4
	| 5
	| 6
	| 7
	| 8
	| 9
	| 10
	| 11
	| 12
	| 13
	| 14
	| 15
	| 16
	| 17
	| 18
	| 19
	| 20
	| 21
	| 22
	| 23
	| 24
	| 25
	| 26
	| 27
	| 28
	| 29
	| 30
	| 31
	| 32
	| 33
	| 34
	| 35
	| 36
	| 37
	| 38
	| 39
	| 40
	| 41
	| 42
	| 43
	| 44
	| 45
	| 46
	| 47
	| 48
	| 49
	| 50
	| 51
	| 52
	| 53
	| 54
	| 55
	| 56
	| 57
	| 58
	| 59
	| 60
	| 61
	| 62
	| 63
	| 64;
type SystemOrAny = [SystemPolicyName] extends [never] ? PolicyName : SystemPolicyName;
type CallStarterOrAny = [CallStarterPolicyName] extends [never]
	? PolicyName
	: CallStarterPolicyName;
type JobStarterOrAny = [JobStarterPolicyName] extends [never] ? PolicyName : JobStarterPolicyName;

/** Shared metadata on both `job` and `call` automations. */
type AutomationSpecBase = {
	description: StaticMsg;
	/** The typed input a start or schedule passes. */
	input?: AutomationInputFields;
	/** The typed result returned by a call or recorded on a job. */
	output?: OutputKind;
	/**
	 * The system policies every run holds, whoever or whatever starts it: a run executes as the reserved system identity, and
	 * who triggered it (`ctx.trigger`) never changes its authority.
	 */
	policies: NonEmpty<string>;
	/** Optional non-system policies allowed to start/call this automation manually (via `ctx.run`, Command Center, or Agent). */
	starters?: NonEmpty<string>;
	/** Whether the agent may start it: `confirm` (default; the person confirms each start) or `never`. */
	agent?: AgentUse;
};
/**
 * An automation literal's data: what the manifest holds (the `run` body is not data).
 *
 * `mode?: 'job'` (the default) queues a durable run and supports triggers (`on`), top-level `batch`, `retry` and `concurrency`.
 * `mode: 'call'` is the page RPC: a page's `run` executes it in the request and answers its declared output; the only
 * automation a public page's visitor may start.
 */
export type AutomationSpec =
	| (AutomationSpecBase & {
			mode?: 'job';
			/**
			 * Automatic starts receive an empty input. Every declared field must be optional or have a default.
			 * What starts it besides an explicit start or `ctx.schedule`:
			 * - Write trigger `{ model, verbs?, changed?, where?, enters? }` (with optional top-level `batch` to coalesce bursts).
			 * - Time trigger `{ model, at, offset?, every?, time?, zone?, grain?, where? }` armed/disarmed inside writes (`fus_timer`).
			 * - Calendar trigger `{ cron, zone?, rest? }` in a fixed zone or per distinct zone of `{ model, field }`. A time the
			 *   clock skips runs once that day, as long after the change; one that comes twice runs once, at its first, unless the
			 *   hour field starts with `*`.
			 */
			on?: readonly Trigger[];
			/**
			 * Fixed batch window for write triggers (e.g. `'2s'`, or `'0s'` for immediate queue deduplication across models).
			 * Only allowed when `on` contains at least one write trigger.
			 */
			batch?: Duration;
			/**
			 * Retries of a failed run, only for a transient failure: a refusal or a bug is final.
			 */
			retry?: { attempts: Attempts; backoff?: Duration };
			/**
			 * At most `max` runs of this automation at once (1 to 64); absent, one.
			 */
			concurrency?: { max: Max };
	  })
	| (AutomationSpecBase & {
			mode: 'call';
			on?: never;
			batch?: never;
			retry?: never;
			concurrency?: never;
	  });
type IsWriteTrigger<T> = T extends { cron: unknown }
	? false
	: T extends { at: unknown }
		? false
		: T extends { model: unknown }
			? true
			: false;
type HasWriteTrigger<S> = S extends { on: readonly (infer T)[] }
	? true extends IsWriteTrigger<T>
		? true
		: false
	: false;
type AutomationFor<S, Body> = S extends { mode: 'call' }
	? {
			mode: 'call';
			description: StaticMsg;
			input?: S extends { input: infer I } ? ValidAutomationInputs<I> : AutomationInputFields;
			output?: S extends { output: infer O } ? ValidOutput<O> : OutputKind;
			policies: NonEmpty<SystemOrAny>;
			starters?: NonEmpty<CallStarterOrAny>;
			agent?: AgentUse;
			run: Body;
		}
	: {
			mode?: 'job';
			description: StaticMsg;
			input?: S extends { input: infer I } ? ValidAutomationInputs<I> : AutomationInputFields;
			output?: S extends { output: infer O } ? ValidOutput<O> : OutputKind;
			on?: S extends { on: infer O extends readonly Trigger[] }
				? S extends { input: infer I }
					? {} extends AutomationInputOf<I, false>
						? { [K in keyof O]: ValidTrigger<O[K]> }
						: readonly []
					: { [K in keyof O]: ValidTrigger<O[K]> }
				: never;
			batch?: HasWriteTrigger<S> extends true
				? Duration
				: { readonly error: 'batch requires at least one write trigger in on' };
			policies: NonEmpty<SystemOrAny>;
			starters?: NonEmpty<JobStarterOrAny>;
			retry?: { attempts: Attempts; backoff?: Duration };
			concurrency?: { max: Max };
			agent?: AgentUse;
			run: Body;
		};

// ── the run's input and ctx ──
/** What `run` receives: the declared input (a triggered run without one receives `{}`). */
export type RunInput<S> = Simplify<S extends { input: infer I } ? AutomationInputOf<I> : {}>;

type StarterPolicyOf<S> = S extends { readonly starters: readonly (infer St extends PolicyName)[] }
	? St
	: PolicyName;

/**
 * `run`'s ctx: reads (`ctx.query`), writes (`ctx.create`, `ctx.update`, `ctx.delete`, `ctx.transaction`), timers (`ctx.schedule` / `ctx.unschedule`), and facilities as
 * its `policies`. `actor` is the reserved system identity; `trigger` records who or what started the run and, for a
 * job, its run `id`.
 */
export type AutomationCtx<S = AutomationSpec> = RunCtx<Extract<Actor, { kind: 'system' }>, true> & {
	readonly trigger: TriggerOf<S> &
		(S extends { mode: 'call' } ? {} : { readonly id: Id<'sys_run'> });
	/**
	 * The member who asked for the run, with the policies they hold as it starts (narrowed to `starters` when declared).
	 * `null` when no member asked (cron, write/time trigger, visitor, API key, group envoy).
	 */
	readonly starter: {
		readonly id: Id<'sys_user'>;
		readonly policies: readonly StarterPolicyOf<S>[];
	} | null;
};

type OffsetOf<T> = T extends { offset: infer O }
	? O extends readonly (infer E extends string)[]
		? E
		: O extends string
			? O
			: '0'
	: '0';
type DeclaredTriggerOf<T> = T extends { cron: unknown }
	? CronTrigger
	: T extends { model: infer M extends string; at: infer F extends string }
		? TimeTrigger<M, F, OffsetOf<T>>
		: never;
/** What a job's write listeners can carry: each listener's model with its verbs. */
type WrittenOf<T> = T extends { cron: unknown } | { at: unknown }
	? never
	: T extends { model: infer M extends string }
		? Written<M, T extends { verbs: readonly (infer V extends WriteVerb)[] } ? V : WriteVerb>
		: never;
/** The triggers a run of `S` can carry: a call is person-triggered; a job narrows cron/time/write to what `on` declares. */
type TriggerOf<S> = S extends { mode: 'call' }
	? Extract<RunTrigger, { kind: 'person' }>
	: | Extract<RunTrigger, { kind: 'person' }>
		| ScheduleTrigger
		| Extract<RunTrigger, { cause: 'effect' }>
		| (S extends { on: readonly (infer T)[] }
				? | DeclaredTriggerOf<T>
					| ([WrittenOf<T>] extends [never] ? never : WriteTrigger<WrittenOf<T>>)
				: never);

type RunCtx<A, Tools extends boolean> = Omit<Clock, 'actor'> &
	CallerQuery &
	Writer & { invocation_id: string } & {
		actor: A;
		/** 1 on the first attempt. */
		attempt: number;
		progress(update: { ratio?: number | null; text?: string | null }): Eff<void>;
		/** Stops the current body with an authored refusal; `row` and `field` name the input list row and field. */
		refuse: Refuse<{ field?: string; row?: number }>;
		schedule: Schedule;
		unschedule: Unschedule;
		notify: Notify;
		send: Send;
		request: Request;
		sync_control: SyncControl;
		logs: RunLogs;
		web: Web;
		files: Files;
		/** This run's own browser tab; it closes when the run's scope ends. */
		browser: Browser;
		/** Markdown or HTML to a declared document format (optional host capability; absent → `unavailable`). */
		convert: Convert;
		ai: Ai<Tools>;
		geo: Geo;
	};
/**
 * A model `effect`'s ctx (`create.effect`, `update.effect`, `delete.effect`): an automation run's facilities,
 * statically narrowed to the intersection of grants held by every policy that can invoke verb `V` on model `M`
 * (`WritersOf<M, V>`). Admin-only models (`WritersOf<M, V> = never`) retain full access.
 */
export type EffectCtx<
	M = ModelName,
	V extends 'create' | 'update' | 'delete' = 'create' | 'update' | 'delete'
> = Omit<
	RunCtx<Actor, false>,
	'query' | 'history' | 'create' | 'update' | 'delete' | 'import' | 'erase' | 'transaction'
> &
	ScopedCallerQuery<WritersOf<M & ModelName, V> & PolicyBound> &
	ScopedWriter<WritersOf<M & ModelName, V> & PolicyBound>;
type JobLiteral<
	I extends AutomationInputFields,
	O extends OutputKind | undefined,
	T extends readonly Trigger[] = readonly Trigger[],
	St extends readonly PolicyName[] = readonly PolicyName[]
> = Omit<Extract<AutomationSpec, { mode?: 'job' }>, 'input' | 'output' | 'on' | 'starters'> & {
	input?: I;
	output?: O;
	on?: T;
	starters?: St;
	run: (
		input: RunInput<{ input: I }>,
		ctx: AutomationCtx<{ mode: 'job'; on: T; input: I; starters: St }>
	) => BodyReturn<O extends OutputKind ? ValueOf<O> : void>;
};
type CallLiteral<
	I extends AutomationInputFields,
	O extends OutputKind | undefined,
	St extends readonly PolicyName[] = readonly PolicyName[]
> = Omit<Extract<AutomationSpec, { mode: 'call' }>, 'input' | 'output' | 'starters'> & {
	input?: I;
	output?: O;
	starters?: St;
	run: (
		input: RunInput<{ input: I }>,
		ctx: AutomationCtx<{ mode: 'call'; input: I; starters: St }>
	) => BodyReturn<O extends OutputKind ? ValueOf<O> : void>;
};
type AutomationLiteral<
	I extends AutomationInputFields,
	O extends OutputKind | undefined,
	T extends readonly Trigger[] = readonly Trigger[],
	St extends readonly PolicyName[] = readonly PolicyName[]
> = JobLiteral<I, O, T, St> | CallLiteral<I, O, St>;
type LiteralFor<
	S,
	I extends AutomationInputFields,
	O extends OutputKind | undefined,
	T extends readonly Trigger[],
	St extends readonly PolicyName[]
> = S extends { mode: 'call' } ? CallLiteral<I, O, St> : JobLiteral<I, O, T, St>;
/** The literal and the body the guest calls. The file supplies its name. */
export type Automation<S> = {
	readonly spec: S;
	readonly body: Body;
};

/**
 * `src/automation/+<a>.automation.ts`: a job on triggers (`on`: writes, row instants, or calendars), or a call
 * (a page's request/response), executed by the reserved system identity with the declared `policies`.
 * @param spec The automation's declaration (`description`, `policies`, optional `mode`, `input`, `output`, `on`, `batch`, `retry`, `concurrency`) and `run` generator body.
 * @example
 * export default automation({
 * 	description: 'Remind open follow-up tasks around their due date',
 * 	policies: ['sales_rep'],
 * 	on: [{ model: 'tasks', at: 'due_on', offset: ['-1d', '0d', '3d'], time: '09:00', zone: 'owner.time_zone', where: { status: { eq: 'open' } } }],
 * 	run: function* (_, ctx) {
 * 		if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
 * 			void ctx.trigger.records;
 * 		}
 * 	}
 * });
 * @returns The declared automation and its attached generator body.
 */
export function automation<
	const I extends AutomationInputFields = {},
	const O extends OutputKind | undefined = undefined,
	const T extends readonly Trigger[] = readonly [],
	const St extends readonly PolicyName[] = readonly PolicyName[],
	const S extends AutomationLiteral<I, O, T, St> = AutomationLiteral<I, O, T, St>
>(
	spec: (
		| { mode?: 'job'; input?: I; output?: O; on?: T; starters?: St }
		| { mode: 'call'; input?: I; output?: O; starters?: St }
	) &
		S &
		NoInfer<
			Checked<
				LiteralFor<S, I, O, T, St>,
				S,
				Exact<S, AutomationFor<S, LiteralFor<S, I, O, T, St>['run']>>
			>
		>
): Automation<S> {
	const literal: AutomationLiteral<I, O, T, St> = spec;
	return {
		spec,
		body: literal.mode === 'call' ? attached(literal.run, 1) : attached(literal.run, 1)
	};
}
