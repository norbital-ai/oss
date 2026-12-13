import { textOf } from '@norbital-ai/host-api';
// The AI port's `sys_2` (the LLM) under the 20 s idle wall: each model request is one facility call. The wall is
// idle time: every token received (answer or reasoning) restarts it, so a model streaming its reasoning is never cut. A
// stream silent for the wall is closed and its partial output kept as a cut step the next request continues; a request
// that yields nothing within it is `timeout` (OD-13). `model` is a class or a catalog id; any other is `unavailable`.
// Chat, compaction, verification and structured inference send the native request through modelCall.
import { item_kind, json_schema, KindSchema } from '@norbital-ai/store/kind';
import {
	Cause,
	Clock,
	Duration,
	Effect,
	Option,
	Predicate,
	Result,
	Schedule,
	Schema,
	Stream,
	type Scope
} from 'effect';
import * as EffectArray from 'effect/Array';
import { model_step, run_calls, type ModelCarry } from './step.ts';
import {
	type AiMessage,
	type AiRequest,
	type AiResponse,
	FacilityFailure,
	Port,
	type PortFailure,
	type ToolBehavior,
	Unavailable
} from '@norbital-ai/host-api';
import { RunUnits, type Ai, type GuestIsolates } from '../ports.ts';
import type { AiEvent } from '@norbital-ai/host-api';
import type { FacilityCall } from '../services.ts';
import { ScriptTraceEntry } from '../../protocol/schema.ts';
import type { Json } from '../../decl/values.ts';

import { LIMITS, type CrossAnswer } from '../contracts.ts';
import { decodeInput } from '../callables/decode.ts';
import type { Kind } from '@norbital-ai/store/kind';
import { bound } from './context.ts';
import { isList, isObj } from './json.ts';
import {
	checkerDts,
	codeModeApi,
	MUTATING_SDK_METHODS,
	type CodeModeScriptLinter
} from './code-mode-lint.ts';
import { runJs } from './run-js.ts';
import { Validator } from '@cfworker/json-schema';
import { compile, context, evaluate } from '@norbital-ai/store/formula';

const MiB = 1024 * 1024;
/**
 * A platform budget checked before the provider's own limit: files and bytes a call, bytes one file. 16 files: the
 * strictest route in use refuses more images a request (DeepInfra serving DeepSeek on OpenRouter: "Too many images in
 * request: 24 > 16"); more files are read in batches.
 */
export const MODEL_FILES = { count: 16, bytes: 20 * MiB, fileBytes: 8 * MiB } as const;
/** What a message may carry (envoy and panel alike): images, text, recordings and any document, parsed or read by a tool, within `MODEL_FILES`. */
export const ATTACHMENT_MIME = /^(image|text|audio|application)\/[\w.+-]+$/;
class ModelIdle extends FacilityFailure {
	declare readonly cutTool?: true;
	constructor(message: string, cutTool?: true) {
		super({ kind: 'timeout', message });
		if (cutTool === true) this.cutTool = true;
	}
}
export const isFacilityError = (v: unknown): v is FacilityFailure | Unavailable =>
	v instanceof FacilityFailure || v instanceof Unavailable;
/** A provider that went silent or dropped its stream (no HTTP status): asking again may answer. */
export const stalled = (e: FacilityFailure | Unavailable): boolean =>
	e instanceof FacilityFailure && (e.kind === 'timeout' || (e.kind === 'upstream' && e.status === undefined));
/** A provider's refusal of the prompt's size triggers compaction. */
export const overflow = (e: FacilityFailure | Unavailable): boolean =>
	e instanceof FacilityFailure &&
	e.kind !== 'timeout' &&
	(e.status === 413 || /context|too long|maximum.*tokens|overflow/i.test(e.message));
const isTransientUpstream = (e: PortFailure): boolean =>
	e instanceof FacilityFailure &&
	e.kind === 'upstream' &&
	(e.status === undefined || e.status === 408 || e.status === 429 || e.status >= 500);
/** A call whose provider failed before it began answering is tried again this often before the step fails. */
const QUIET_RETRIES = 2;
/** Six retries, with the provider's delay as a floor on exponential backoff. */
const TRANSIENT_RETRIES = 6;
const retryBackoff: Schedule.Schedule<Duration.Duration, PortFailure> = Schedule.exponential(
	'1 second'
).pipe(
	Schedule.modifyDelay(({ input, duration }) =>
		Effect.succeed(
			input instanceof FacilityFailure && input.retry_after_ms !== undefined
				? Duration.max(duration, Duration.millis(input.retry_after_ms))
				: duration
		)
	)
);
export const servesModel = (
	ai: Ai['Service'],
	model: string
): Effect.Effect<boolean, FacilityFailure> =>
	ai.models.includes(model)
		? Effect.succeed(true)
		: ai.catalog.pipe(
				Port.call('ai.catalog', LIMITS.callMs.ai),
				Effect.map((catalog) => catalog.models.some((x) => x.id === model)),
				Effect.catchTag('Unavailable', () => Effect.succeed(false))
			);
/** How long a model call may take to its first event (time to first byte on an uncached long prompt). */
const FIRST_EVENT_MS = 60_000;
/** Silence interrupts the upstream pull; every response/progress event restarts the wall. */
export const modelCall = Effect.fn('Ai.modelCall')(function* (
	ai: Ai['Service'] | undefined,
	request: AiRequest,
	options: {
		wallMs?: number | undefined;
		/** Utility calls may retry upstream failures before a response, including their private streamed progress. */
		retryUpstream?: number;
		onDelta?: ((text: string) => void) | undefined;
		onReasoning?: ((text: string) => void) | undefined;
		onRequest?: (request: AiRequest) => Effect.Effect<void>;
	} = {}
) {
	if (options.onRequest !== undefined) yield* options.onRequest(request);
	if (ai === undefined) return yield* new Unavailable({ facility: 'ai', reason: 'the host provides no ai' });
	if (!(yield* servesModel(ai, request.model)))
		return yield* new Unavailable({ facility: 'ai', reason: `no model is mapped to the class '${request.model}'`
		});
	const files = request.files ?? [];
	if (files.length > MODEL_FILES.count || files.reduce((n, f) => n + f.bytes.length, 0) > MODEL_FILES.bytes)
		return yield* new FacilityFailure({
			kind: 'invalid',
			message: `a model call takes at most ${MODEL_FILES.count} files and ${MODEL_FILES.bytes / MiB} MiB`
		});
	const wallMs = options.wallMs ?? LIMITS.callMs.ai,
		// a long prompt no provider has cached takes 20–30 s to its first byte; after that the idle wall holds
		firstMs = options.wallMs ?? FIRST_EVENT_MS;
	let partial = '',
		reasoning = '',
		progressed = false,
		begun = false;
	let response: AiResponse | undefined;
	let upstreamRetries = 0,
		quietRetries = 0;
	let lastStreamStep = yield* Clock.currentTimeMillis;
	const units = yield* RunUnits;
	// Each pull races a native sleep. Business time may be frozen or adjusted independently.
	yield* Stream.transformPull(
		Stream.suspend(() => {
			partial = '';
			reasoning = '';
			progressed = false;
			begun = false;
			response = undefined;
			return ai.infer(request);
		}),
		(pull) => {
			let finished = false;
			const idle = (cause?: FacilityFailure): Effect.Effect<readonly [AiEvent], FacilityFailure> =>
				Effect.suspend(() => {
					finished = true;
					if (partial === '')
						return Effect.fail(
							progressed
								? new ModelIdle(`the model was still writing a tool call at ${wallMs} ms`, true)
								: (cause ??
										new ModelIdle(`the model yielded nothing within ${begun ? wallMs : firstMs} ms`))
						);
					const cut: AiResponse = {
						content: partial,
						tool_calls: [],
						finish: 'cut',
						...(reasoning === '' ? {} : { reasoning }),
						usage: { input: 0, output: 0 }
					};
					return Effect.succeed<readonly [AiEvent]>([{ _tag: 'Response', response: cut }]);
				});
			return Effect.succeed(
				Effect.suspend(() =>
					finished
						? Cause.done()
						: pull.pipe(
								Effect.catchTag('FacilityFailure', (cause) =>
									cause.kind === 'timeout' ? idle(cause) : Effect.fail(cause)
								),
								Effect.timeoutOrElse({ duration: begun ? wallMs : firstMs, orElse: () => idle() })
							)
				)
			);
		}
	).pipe(
		Stream.runForEach((event) =>
			Effect.gen(function* () {
				begun = true;
				switch (event._tag) {
					case 'Delta':
						partial += event.text;
						options.onDelta?.(event.text);
						break;
					case 'Progress':
						progressed = true;
						if (event.reasoning !== undefined) {
							reasoning += event.reasoning;
							options.onReasoning?.(event.reasoning);
						}
						break;
					case 'Response':
						response = event.response;
						return;
				}
				// Long concurrent reasoning/tool streams rotate their CPU unit periodically so streamed tokens never overrun 3 s.
				const now = yield* Clock.currentTimeMillis;
				if (now - lastStreamStep >= 2_000) {
					lastStreamStep = now;
					yield* units.next();
				}
			})
		),
		// Capacity retries require no output. Utility calls carry their own upstream retry allowance.
		Effect.retry({
			schedule: retryBackoff,
			times: TRANSIENT_RETRIES,
			while: (error) => {
				if (error instanceof FacilityFailure && error.kind === 'rate_limited')
					return partial === '' && !progressed && response === undefined;
				if (!isTransientUpstream(error)) return false;
				// a provider that failed before it began answering (a dropped connection, a 5xx) showed nobody anything
				if (!begun && quietRetries < QUIET_RETRIES) {
					quietRetries++;
					return true;
				}
				if (upstreamRetries >= (options.retryUpstream ?? 0)) return false;
				upstreamRetries++;
				return true;
			}
		})
	);
	if (response === undefined)
		return yield* new FacilityFailure({
			kind: 'upstream',
			message: 'the model stream ended without a response'
		});
	return {
		...response,
		usage: {
			...response.usage,
			prompt: {
				system: request.system?.length ?? 0,
				messages: JSON.stringify(request.messages).length,
				tools:
					request.tools === undefined || request.tools.length === 0
						? 0
						: JSON.stringify(request.tools).length
			}
		}
	};
});

/**
 * A tool's answer: its whole result (the transcript bounds it where it enters, `bound`), or `confirm`, an in-app call the
 * person must approve first; it executes later under key `(turn, callId)`, with `input` in place of the call's own when given.
 */
export const ToolAnswer = Schema.Union([
	Schema.Struct({
		result: Schema.Json,
		trace: Schema.optionalKey(Schema.Array(ScriptTraceEntry))
	}),
	Schema.Struct({
		confirm: Schema.Literal(true),
		input: Schema.optionalKey(Schema.Json),
		inner: Schema.optionalKey(Schema.Struct({ name: Schema.String, input: Schema.Json })),
		revision: Schema.optionalKey(Schema.String),
		scope: Schema.optionalKey(Schema.String),
		trace: Schema.optionalKey(Schema.Array(ScriptTraceEntry))
	})
]);
export type ToolAnswer = typeof ToolAnswer.Type;
/** A tool `ctx.ai.sys_2.infer` offers the model (a host tool its automation's policies name); a throw is a failed result. */
export type InferTool = {
	name: string;
	description: string;
	input: Json;
	behavior: ToolBehavior;
	call(input: Json): Effect.Effect<Json, PortFailure>;
};
const RUN_JS = 'run_js',
	SUBMIT = 'submit',
	REFUSE = 'refuse';
/** The turn's own tools: steps of a conversation with a person, never an inference's. */
const TURN_TOOLS: ReadonlySet<string> = new Set([RUN_JS, 'task', 'ask', 'wait', 'update_plan', 'connect', 'walkthrough']);
/** Consecutive empty (reasoning-only) replies, and invalid/non-submitting replies, tolerated before `invalid`. */
const PAUSES = 3,
	FAILURES = 3;
/** Default tool-turn budget per batch when `steps` is omitted, preventing runaway automation inferences. */
export const DEFAULT_STEPS = 40;
/** The most tool turns an author's `steps` may grant one inference. */
const MAX_STEPS = 1000;

const RunJsInferInput = Schema.Struct({ code: Schema.NonEmptyString });
const SubmitInput = Schema.Struct({ value: Schema.optionalKey(Schema.Json) });
const RefuseInput = Schema.Struct({ message: Schema.NonEmptyString });
const decodeRunJsInferInput = Schema.decodeUnknownOption(RunJsInferInput);
const decodeSubmitInput = Schema.decodeUnknownOption(SubmitInput);
const decodeRefuseInput = Schema.decodeUnknownOption(RefuseInput);
const decodeJson = Schema.decodeUnknownOption(Schema.Json);
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** Extracts the raw JSON value returned by a Code Mode `run_js` call (stripping trailing `Warnings:`/`Logs:` sections). */
const extractScriptValue = (result: Json): Json | undefined => {
	if (isObj(result) && typeof result['error'] === 'string') return undefined;
	if (typeof result !== 'string') return result;
	const logsIdx = result.indexOf('\n\nLogs:\n');
	const beforeLogs = logsIdx === -1 ? result : result.slice(0, logsIdx);
	const warnIdx = beforeLogs.indexOf('\n\nWarnings:\n');
	const head = (warnIdx === -1 ? beforeLogs : beforeLogs.slice(0, warnIdx)).trim();
	if (head === '' || head.startsWith('Logs:\n')) return undefined;
	const decoded = decodeJsonText(head);
	return Option.isSome(decoded) ? decoded.value : head;
};

/**
 * Without the author's `steps`, an inference gets a default tool-turn budget (`DEFAULT_STEPS`) per batch and still
 * enforces the stall window — no model token, reply or tool result for STALL_MS (one liveness clock) — and the stall
 * guards. Explicit `steps` overrides the default up to `MAX_STEPS`.
 */
export const STALL_MS = 5 * 60_000;
/** Turns that may finish the answer once tools end: a submission the output or rules refuse is repaired, not lost. */
const FINAL_TURNS = 3;
/** A rule the answer must hold beside its shape: CEL over the answer's top-level properties, and what to say when it fails. */
type Rule = { expression: string; message: string };
/** `output` as a JSON Schema (draft 2020-12) for the structure and CEL `rules` for the logic, instead of a declared kind. */
type SchemaOutput = { json_schema: Json; rules?: readonly Rule[] };

const Rules = Schema.Array(Schema.Struct({ expression: Schema.String, message: Schema.String }));
const isPlainTextKind = (k: Kind): boolean => k.kind === 'text' && k.many !== true;
const StructuredKind = KindSchema.check(Schema.makeFilter((k) => !isPlainTextKind(k)));
const TextKind = KindSchema.check(Schema.makeFilter(isPlainTextKind));
const StructuredOutput = Schema.Union([
	Schema.StructWithRest(
		Schema.Struct({ json_schema: Schema.Json, rules: Schema.optionalKey(Rules) }),
		[
			Schema.Record(
				Schema.String.check(Schema.makeFilter((key) => key !== 'json_schema' && key !== 'rules')),
				Schema.Never
			)
		]
	),
	StructuredKind
]);
const InferArgsCommon = {
	model: Schema.optionalKey(Schema.String),
	system: Schema.optionalKey(Schema.String),
	prompt: Schema.optionalKey(Schema.String),
	files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
	label: Schema.optionalKey(Schema.String)
};
const InferModeSingle = {
	mode: Schema.Literal('single'),
	tools: Schema.optionalKey(Schema.Never),
	steps: Schema.optionalKey(Schema.Never),
	initial: Schema.optionalKey(Schema.Never)
};
const InferModeMulti = {
	mode: Schema.Literal('multi'),
	tools: Schema.optionalKey(Schema.Array(Schema.String)),
	steps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_STEPS })))
};
/** `ai.sys_2.infer`'s arguments; `mode` explicitly chooses `'single'` (1-shot) or `'multi'` (multi-turn tool loop). */
export const InferArgs = Schema.Union([
	Schema.Struct({
		...InferArgsCommon,
		...InferModeSingle,
		output: StructuredOutput,
		rules: Schema.optionalKey(Rules)
	}),
	Schema.Struct({
		...InferArgsCommon,
		...InferModeSingle,
		output: Schema.optionalKey(TextKind),
		rules: Schema.optionalKey(Schema.Never)
	}),
	Schema.Struct({
		...InferArgsCommon,
		...InferModeMulti,
		output: StructuredOutput,
		rules: Schema.optionalKey(Rules),
		initial: Schema.optionalKey(Schema.Json)
	}),
	Schema.Struct({
		...InferArgsCommon,
		...InferModeMulti,
		output: Schema.optionalKey(TextKind),
		rules: Schema.optionalKey(Schema.Never),
		initial: Schema.optionalKey(Schema.Never)
	})
]);
export const inferArgsOf = Schema.decodeUnknownOption(InferArgs);
/** Keywords whose error repeats its children's. */
const CONTAINERS = new Set([
	'properties',
	'items',
	'prefixItems',
	'additionalProperties',
	'allOf',
	'$ref',
	'dependentSchemas'
]);
/** A checker for a schema output: the schema's own violations as JSON Pointers into the answer. */
function schemaChecker(
	output: SchemaOutput
): Effect.Effect<(value: Json) => string[], FacilityFailure> {
	const schema = output.json_schema;
	if (typeof schema !== 'boolean' && !Predicate.isObject(schema))
		return Effect.fail(FacilityFailure.invalid('json_schema must be an object or boolean'));
	return Effect.try({
		try: () => new Validator(schema, '2020-12', false),
		catch: (error) => FacilityFailure.invalid(error instanceof Error ? error.message : String(error))
	}).pipe(
		Effect.map((validator) => (value: Json): string[] => [
			...new Set(
				validator
					.validate(value)
					// a container's error repeats its children's; the leaves name what to edit
					.errors.filter((e) => !CONTAINERS.has(e.keyword))
					.map((e) => `${e.instanceLocation.replace(/^#/, '') || '/'}: ${e.error}`)
			)
		])
	);
}
/**
 * A checker for `rules` over the answer's top-level `properties`: every rule that evaluates to false. A rule that cannot
 * evaluate (it reads a part the answer does not hold) does not apply. A rule that does not compile is the caller's fault,
 * returned as a string before any model call.
 */
function ruleChecker(
	properties: readonly string[],
	rules: readonly Rule[]
): string | ((value: Json) => Effect.Effect<string[]>) {
	const scope = context(
		Object.fromEntries(properties.map((p) => [p, { kind: 'json', optional: true } as const])),
		{ numbers: 'float' }
	);
	const programs: {
		rule: Rule;
		program: Exclude<ReturnType<typeof compile>, { error: string }>;
	}[] = [];
	for (const rule of rules) {
		const program = compile(scope, rule.expression, 'bool');
		if ('error' in program) return `rule "${rule.message}" (${rule.expression}): ${program.error}`;
		programs.push({ rule, program });
	}
	return (value) =>
		Effect.gen(function* () {
			const held = Predicate.isObject(value) ? value : {};
			const scopeValues = Object.fromEntries(properties.map((p) => [p, held[p] ?? null]));
			const broken: string[] = [];
			for (const { rule, program } of programs) {
				const outcome = Result.try({
					try: () => evaluate(program, scopeValues),
					catch: (cause) => cause
				});
				if (Result.isFailure(outcome)) {
					yield* Effect.logWarning('CEL rule evaluation failed; skipping rule', {
						expression: rule.expression,
						message: rule.message,
						error: outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)
					});
					continue;
				}
				if (outcome.success === false)
					broken.push(`rule broken: ${rule.message} (${rule.expression})`);
			}
			return broken;
		});
}

/**
 * `ctx.ai.sys_2.infer` for automations: a prompt, optional files and an `output`, continued across cut steps while it
 * progresses (`STALL_MS` of silence ends it). Files are FileRefs the host loads. Callers explicitly choose `mode`:
 * - `mode: 'single'` (`SingleInfer`): single-shot native `response_format: json_schema` (or plain text) with zero
 *   tools; forbids `tools`, `steps`, `initial`, `validate`, `> MODEL_FILES.count` (16) files, or total loaded file
 *   bytes exceeding `MODEL_FILES.bytes` (20 MiB). Never batches.
 * - `mode: 'multi'`: multi-turn tool loop using `CodeModeInfer` (confined read-only `run_js` with admitted read-only
 *   tools plus `submit` / `refuse`, when `options.guest` is bound and `tools`, `initial`, or multiple file batches are
 *   used) or `DirectInfer` (direct read-only tools plus `submit` / `refuse`). More files or bytes than `MODEL_FILES`
 *   are read in batches, carrying state across batches via `input.draft` (in `CodeModeInfer`) or inline prompt JSON
 *   (in `DirectInfer`), with only the last submission checked.
 * Every submission is checked against `output` and every CEL rule (the schema's and the request's own `rules`); one
 * that does not match gets every offending field (and broken rule) back and the loop goes on until one matches.
 * `steps` bounds tool turns per batch (default `DEFAULT_STEPS = 40`): once spent, up to `FINAL_TURNS` (3) turns offer
 * only `submit` / `refuse` (none for a text answer); without a valid answer the call fails `invalid`. An empty
 * (reasoning-only) reply is asked to continue, at most 3 times running.
 */
const NUMERAL = /^-?\d+(\.\d+)?$/;
/** A model's quoted scalar (`"true"`, `"95"`) read as the kind's own value; anything else is left for the decode to refuse. */
function unquoted(kind: Kind, value: Json): Json {
	if (value === null) return value;
	if (kind.many === true)
		return EffectArray.isArray<typeof value>(value)
			? value.map((item) => unquoted(item_kind(kind), item))
			: value;
	switch (kind.kind) {
		case 'bool': {
			const t = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
			return t === 'true' ? true : t === 'false' ? false : value;
		}
		case 'int':
		case 'number':
		case 'count':
			return typeof value === 'string' && NUMERAL.test(value.trim()) ? Number(value.trim()) : value;
		case 'json':
			return kind.shape === undefined ? value : unquoted(kind.shape, value);
		case 'record':
		case 'object':
		case 'union': {
			if (!Predicate.isObject(value) || Array.isArray(value)) return value;
			const tag = kind.kind === 'union' && 'arms' in kind ? value[kind.by] : undefined;
			const fields =
				kind.kind === 'object'
					? kind.fields
					: kind.kind === 'union' && 'arms' in kind && typeof tag === 'string'
						? kind.arms[tag]
						: undefined;
			const of = kind.kind === 'record' ? kind.of : kind.kind === 'object' ? kind.rest : undefined;
			if (fields === undefined && of === undefined) return value;
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => {
					const k = fields?.[key] ?? of;
					return [key, k === undefined ? item : unquoted(k, item)];
				})
			);
		}
		default:
			return value;
	}
}

/** Progress events emitted by `infer_facility` as it plans and invokes tools. */
export type InferProgress =
	| { readonly kind: 'thinking'; readonly turn: number }
	| { readonly kind: 'tool_start'; readonly id: string; readonly name: string; readonly input: Json }
	| {
			readonly kind: 'tool_end';
			readonly id: string;
			readonly name: string;
			readonly ok: boolean;
			readonly result: Json;
	  };

type InferMode =
	| { readonly _tag: 'SingleInfer' }
	| { readonly _tag: 'DirectInfer' }
	| {
			readonly _tag: 'CodeModeInfer';
			readonly guest: GuestIsolates['Service'];
			readonly linter?: CodeModeScriptLinter | undefined;
	  };

/** Per-tool execution metadata recorded alongside an `infer_facility` transcript row (never sent to the model). */
export type InferMessageMeta = {
	readonly ms?: number;
	readonly trace?: readonly ScriptTraceEntry[];
};

export function infer_facility(
	ai: Ai['Service'] | undefined,
	options: {
		load?: (fileId: string) => Effect.Effect<{ mime: string; bytes: Uint8Array }, PortFailure>;
		/** Guest isolate runner for `CodeModeInfer` (automation `ctx.ai.sys_2.infer` in `mode: 'multi'` with tools, `initial`, or multiple file batches). */
		guest?: GuestIsolates['Service'];
		/** Optional TypeScript + AST static linter for `CodeModeInfer` scripts. */
		linter?: CodeModeScriptLinter;
		wallMs?: number;
		/** Lower reasoning effort for fast structured utility inferences (e.g. `filter.describe`). */
		reasoningEffort?: 'low' | 'medium' | 'high';
		/** Optional domain validation/normalization after schema and rules pass on `submit`; failures feed back to the model. */
		validate?: (value: Json) => Effect.Effect<CrossAnswer, PortFailure>;
		/** Each answer-changing call (`run_js`, `submit`) as the model makes it: the host's record of progress. */
		onDraft?: (name: string, input: Json) => Effect.Effect<void>;
		/** Live progress milestones (model turn start, tool call start/end) for streaming caller feedback. */
		onProgress?: (event: InferProgress) => Effect.Effect<void>;
		/** Each message of the transcript as it is written: the host keeps the inference's whole conversation. */
		onMessage?: (
			message: AiMessage,
			index: number,
			behavior: ToolBehavior,
			meta?: InferMessageMeta
		) => Effect.Effect<void>;
	} = {}
) {
	return Effect.fn('Ai.inferFacility')(function* (
		call: FacilityCall,
		tools: readonly InferTool[] = []
	): Effect.fn.Return<CrossAnswer, PortFailure, Scope.Scope> {
		const signal = yield* Effect.abortSignal;
		if (call._tag !== 'ai.sys_2.infer')
			return {
				ok: false,
				error: { kind: 'unavailable', facility: call._tag, reason: 'not an agent facility' }
			};
		const a = yield* Schema.decodeUnknownEffect(InferArgs)(call.args[0] ?? {}).pipe(
			Effect.mapError((error) => new FacilityFailure({ kind: 'invalid', message: error.message }))
		);
		const invalid = (message: string): CrossAnswer => ({
			ok: false,
			error: { kind: 'invalid', message }
		});
		const refs = a.files ?? [];
		if (refs.length > 0 && options.load === undefined)
			return {
				ok: false,
				error: { kind: 'unavailable', facility: 'files', reason: 'the host provides no file reads' }
			};
		const schemaOut = a.output !== undefined && 'json_schema' in a.output ? a.output : undefined;
		const out =
			a.output !== undefined && !('json_schema' in a.output) && !isPlainTextKind(a.output)
				? a.output
				: undefined;
		const structured = schemaOut !== undefined || out !== undefined;
		if (!structured && refs.length > MODEL_FILES.count)
			return invalid(
				`a text answer reads at most ${MODEL_FILES.count} files; ask for a structured output to read more`
			);
		// Fail-closed Gate 2: reject any write, source edit or turn tool from ever entering `ai.infer`.
		const forbiddenTool = tools.find(
			(t) => MUTATING_SDK_METHODS.has(t.name) || TURN_TOOLS.has(t.name) || t.behavior.source_edit === true
		);
		if (forbiddenTool !== undefined)
			return invalid(
				`tool '${forbiddenTool.name}' cannot run inside ai.infer: only read-only tools are permitted`
			);
		const check = schemaOut === undefined ? undefined : yield* schemaChecker(schemaOut);
		const root = Predicate.isObject(schemaOut?.json_schema) ? schemaOut.json_schema : {};
		const rules = [...(schemaOut?.rules ?? []), ...(a.rules ?? [])];
		const ruled = ruleChecker(
			Object.keys(
				out?.kind === 'object'
					? out.fields
					: Predicate.isObject(root['properties'])
						? root['properties']
						: {}
			),
			rules
		);
		if (typeof ruled === 'string') return invalid(ruled);

		// Explicit mode dispatch:
		// - `mode: 'single'`: single-shot native `response_format: json_schema` (or plain text); forbids tools, initial, >16 files, >20 MiB total files, and validate.
		// - `mode: 'multi'`: multi-turn tool loop (`CodeModeInfer` when guest is bound for tools/initial/multi-batch files, else direct tools + `submit`/`refuse`).
		if (a.mode === 'single') {
			if (tools.length > 0)
				return invalid("tools are not permitted in mode 'single'; use mode 'multi'");
			if (refs.length > MODEL_FILES.count)
				return invalid(
					`mode 'single' reads at most ${MODEL_FILES.count} files; use mode 'multi' to read larger file sets in batches`
				);
			if (options.validate !== undefined)
				return invalid("validate requires mode 'multi'");
		}
		type LoadedFile = { mime: string; bytes: Uint8Array };
		let firstBatch: LoadedFile[] = [];
		let pendingFile: LoadedFile | undefined = undefined;
		let nextRef = 0;
		const loadNextBatch = Effect.fnUntraced(function* (
			loader: NonNullable<typeof options.load>
		): Effect.fn.Return<LoadedFile[], PortFailure> {
			const batchFiles: LoadedFile[] = [];
			let batchBytes = 0;
			if (pendingFile !== undefined) {
				batchFiles.push(pendingFile);
				batchBytes = pendingFile.bytes.length;
				pendingFile = undefined;
			}
			while (
				nextRef < refs.length &&
				batchFiles.length < MODEL_FILES.count &&
				batchBytes <= MODEL_FILES.bytes
			) {
				const ref = refs[nextRef];
				if (ref === undefined) break;
				const file = yield* loader(ref.id);
				nextRef++;
				if (batchFiles.length > 0 && batchBytes + file.bytes.length > MODEL_FILES.bytes) {
					pendingFile = file;
					break;
				}
				batchFiles.push(file);
				batchBytes += file.bytes.length;
			}
			return batchFiles;
		});
		if (refs.length > 0) {
			const loader = options.load;
			if (loader === undefined)
				return {
					ok: false,
					error: { kind: 'unavailable', facility: 'files', reason: 'the host provides no file reads' }
				};
			if (a.mode === 'single') {
				let totalBytes = 0;
				for (const ref of refs) {
					const file = yield* loader(ref.id);
					if (totalBytes + file.bytes.length > MODEL_FILES.bytes)
						return invalid(
							`mode 'single' reads at most ${MODEL_FILES.count} files and ${MODEL_FILES.bytes / MiB} MiB; use mode 'multi' to read larger file sets in batches`
						);
					firstBatch.push(file);
					totalBytes += file.bytes.length;
				}
				nextRef = refs.length;
			} else {
				firstBatch = yield* loadNextBatch(loader);
				const firstBatchBytes = firstBatch.reduce((sum, file) => sum + file.bytes.length, 0);
				if (!structured && (firstBatch.length < refs.length || firstBatchBytes > MODEL_FILES.bytes))
					return invalid(
						`a text answer reads at most ${MODEL_FILES.count} files and ${MODEL_FILES.bytes / MiB} MiB; ask for a structured output to read more`
					);
			}
		}
		const multiBatch = firstBatch.length < refs.length;
		const mode: InferMode =
			a.mode === 'single'
				? { _tag: 'SingleInfer' }
				: options.guest !== undefined &&
					  (tools.length > 0 || a.initial !== undefined || multiBatch)
					? {
							_tag: 'CodeModeInfer',
							guest: options.guest,
							...(options.linter === undefined ? {} : { linter: options.linter })
						}
					: { _tag: 'DirectInfer' };

		let draft: Json = a.initial !== undefined ? structuredClone(a.initial) : null;
		let hasDraft = a.initial !== undefined;
		const onMessage = options.onMessage;
		let messageIndex = 0;
		const clock = yield* Clock.Clock;
		let progressed = clock.currentTimeMillisUnsafe();
		const beat = () => {
			progressed = clock.currentTimeMillisUnsafe();
		};
		const shape = out !== undefined ? json_schema(out) : schemaOut?.json_schema;
		const rulesText =
			rules.length === 0
				? ''
				: `\n\nThe answer must also hold these rules (CEL over the top-level properties):\n${rules.map((r) => `- ${r.message}: ${r.expression}`).join('\n')}`;
		const object = (properties: { [name: string]: Json }, required: readonly string[] = []): Json => ({
			type: 'object',
			additionalProperties: false,
			required: [...required],
			properties
		});
		const refuseTool: Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'> = {
			name: REFUSE,
			behavior: {},
			description:
				'Refuse the request and pass a clear error message back to the caller when the request cannot be fulfilled as asked. Do not guess or fabricate an answer.',
			input: object({ message: { type: 'string' } }, ['message'])
		};
		const submitTool: Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'> = {
			name: SUBMIT,
			behavior: {},
			description:
				mode._tag === 'CodeModeInfer'
					? 'Submit the final answer. Pass `{ value }` explicitly, or omit `value` to submit the latest JSON value returned by `run_js`.'
					: 'Submit the complete structured answer matching the required JSON Schema.',
			input: object({ value: shape ?? {} }, mode._tag === 'CodeModeInfer' ? [] : ['value'])
		};

		// CodeModeInfer's API and checker (fail-closed Gate 4: ONLY the admitted read-only tools, no http, no files)
		const sdk =
			mode._tag === 'CodeModeInfer'
				? {
						api: codeModeApi(tools, { http: false }),
						checkerDts: checkerDts(tools, undefined, { http: false, files: false })
					}
				: undefined;
		const runJsInferTool: Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'> = {
			name: RUN_JS,
			behavior: { data: true },
			description: [
				'Run read-only JavaScript/TypeScript in a confined Code Mode V8 runtime to query tools, compute aggregates, or transform `input.draft`.',
				'Write plain JavaScript/TypeScript (no code fence). Prefer an explicit `return` with compact JSON.',
				'Available tools are read-only and called via `await tools.<name>(input)`. No mutations, no network/HTTP, no timers, no imports.',
				'The current draft (including `initial` or prior file batches) is available as `input.draft`. Returning a JSON value updates the draft for `submit`.'
			].join('\n'),
			input: object({ code: { type: 'string' } }, ['code'])
		};

		// Single-shot mode uses native `response_format: json_schema` (when structured) and zero tools;
		// multi-turn mode always runs the `submit`/`refuse` tool loop.
		const useNativeJsonSchema =
			mode._tag === 'SingleInfer' && structured && shape !== undefined;

		const finishing: readonly Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'>[] =
			mode._tag === 'SingleInfer'
				? []
				: structured
					? [submitTool, refuseTool]
					: [refuseTool];
		const workingTools: readonly Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'>[] =
			mode._tag === 'SingleInfer'
				? []
				: mode._tag === 'CodeModeInfer'
					? [runJsInferTool, ...finishing]
					: [...tools, ...finishing];

		const twice = workingTools.find(
			(tool, index) => workingTools.findIndex((other) => other.name === tool.name) !== index
		);
		if (twice !== undefined)
			return invalid(`two tools are named '${twice.name}': each offered name is one tool`);
		const offered = workingTools.map(({ name, description, input }) => ({
			name,
			description,
			input
		}));
		const finishingOffers = finishing.map(({ name, description, input }) => ({
			name,
			description,
			input
		}));
		const behaviorOf = new Map(
			workingTools.map((tool): [string, ToolBehavior] => [tool.name, tool.behavior])
		);
		const toolByName = new Map(tools.map((t) => [t.name, t] as const));

		/** Validates `raw` against `output` (JSON Schema or Kind) and CEL `rules`. */
		const decoded = Effect.fnUntraced(function* (raw: Json): Effect.fn.Return<CrossAnswer> {
			let problems: string[];
			let value = raw;
			if (check !== undefined) problems = check(value);
			else {
				if (out === undefined) return invalid('the structured output is not configured');
				const v = unquoted(out, raw);
				value = v;
				problems = decodeInput({ output: out }, { output: v }).problems.map(
					(p) => `${p.path.replace(/^output\.?/, '/') || '/'}: ${p.message}`
				);
			}
			problems.push(...(yield* ruled(value)));
			return problems.length === 0
				? { ok: true, value }
				: invalid(
						`the answer does not match the output: ${problems.join('; ')}. ${useNativeJsonSchema ? 'Fix these fields and return the corrected JSON value' : 'Fix these fields and return or submit the corrected value'}`
					);
		});

		const recorded = new WeakMap<AiMessage[], number>();
		const toolMeta = new Map<string, InferMessageMeta>();
		const record = (messages: AiMessage[]) =>
			Effect.suspend(() => {
				const from = recorded.get(messages) ?? 0;
				recorded.set(messages, messages.length);
				return onMessage === undefined
					? Effect.void
					: Effect.forEach(
							messages.slice(from),
							(message) => {
								const behavior =
									message.role === 'tool' &&
									isObj(message.content) &&
									typeof message.content['name'] === 'string'
										? (behaviorOf.get(message.content['name']) ?? {})
										: {};
								const meta =
									message.role === 'tool' &&
									isObj(message.content) &&
									typeof message.content['id'] === 'string'
										? toolMeta.get(message.content['id'])
										: undefined;
								return onMessage(message, messageIndex++, behavior, meta);
							},
							{ discard: true }
						);
			});
		const read = (files: { mime: string; bytes: Uint8Array }[], prompt: string, final: boolean) => {
			const messages: AiMessage[] = [{ role: 'user', content: prompt }];
			return batch(files, messages, final).pipe(Effect.ensuring(record(messages)));
		};
		const validated = (raw: Json): Effect.Effect<CrossAnswer, PortFailure> =>
			Effect.gen(function* () {
				const base = yield* decoded(raw);
				if (!base.ok || options.validate === undefined) return base;
				return yield* options.validate(base.value);
			});
		type BatchPhase =
			| { readonly _tag: 'Working'; readonly turns: number }
			| { readonly _tag: 'Draining'; readonly finals: number }
			| { readonly _tag: 'Done' };

		const schemaBlock = structured
			? `\n\nRequired JSON Schema:\n\`\`\`json\n${JSON.stringify(shape)}\n\`\`\`${rulesText}`
			: '';
		const sdkBlock =
			sdk === undefined || tools.length === 0
				? ''
				: `\n\n[Code Mode — Read-Only Tools]\n\`\`\`ts\n${sdk.api}\n\`\`\``;
		const modeInstructions = !structured
			? sdkBlock !== ''
				? `Use \`${RUN_JS}\` to call read-only tools.`
				: mode._tag === 'SingleInfer'
					? ''
					: `Use available tools if needed, or call \`${REFUSE}\` if the request cannot be fulfilled.`
			: mode._tag === 'CodeModeInfer'
				? `Use \`${RUN_JS}\` to query read-only tools, compute, or transform \`input.draft\`, then call \`${SUBMIT}\` (with \`{ value }\` or omitting \`value\` to submit the last JSON returned by \`${RUN_JS}\`). Call \`${REFUSE}\` if the request cannot be fulfilled.`
				: mode._tag === 'SingleInfer'
					? 'Return ONLY a JSON value matching the required schema.'
					: `Use available tools if needed, then call \`${SUBMIT}\` with \`{ value }\` (or return the JSON directly). If the request cannot be fulfilled, call \`${REFUSE}\` with a clear explanation.`;
		const systemPrompt = [a.system, `${modeInstructions}${sdkBlock}${schemaBlock}`.trim()]
			.filter((part): part is string => typeof part === 'string' && part.length > 0)
			.join('\n\n');

		const batch = Effect.fn('Ai.inferBatch')(function* (
			files: { mime: string; bytes: Uint8Array }[],
			messages: AiMessage[],
			final: boolean
		): Effect.fn.Return<CrossAnswer, PortFailure> {
			const settle = (value: Json): Effect.Effect<CrossAnswer, PortFailure> =>
				final ? validated(value) : Effect.succeed({ ok: true, value });
			const stepLimit = a.steps ?? DEFAULT_STEPS;
			let carry: ModelCarry | undefined,
				pauses = 0,
				failures = 0,
				idles = 0,
				phase: BatchPhase = { _tag: 'Working', turns: 0 },
				last: CrossAnswer | undefined;
			for (;;) {
				if (phase._tag === 'Done') {
					const held = structured && hasDraft ? yield* settle(draft) : undefined;
					if (held?.ok === true) return held;
					const why = held ?? last;
					return invalid(
						`the tool budget (${stepLimit} steps) was spent without a valid answer${why !== undefined && !why.ok && why.error.kind === 'invalid' ? `: ${why.error.message}` : ''}`
					);
				}
				yield* record(messages);
				yield* (yield* RunUnits).next();
				if (options.onProgress !== undefined)
					yield* options.onProgress({
						kind: 'thinking',
						turn: phase._tag === 'Working' ? phase.turns + 1 : stepLimit + 1
					});
				const offeredTools: typeof offered = phase._tag === 'Working' ? offered : finishingOffers;
				const stepped = yield* model_step(
					modelCall(
						ai,
						{
							model: a.model ?? 'default',
							...(systemPrompt === '' ? {} : { system: systemPrompt }),
							messages: [...messages],
							...(offeredTools.length === 0 ? {} : { tools: offeredTools }),
							...(useNativeJsonSchema && shape !== undefined ? { output: shape } : {}),
							...(files.length === 0 ? {} : { files }),
							...(carry?.continuation === undefined ? {} : { continuation: carry.continuation }),
							...(options.reasoningEffort === undefined
								? {}
								: { reasoning_effort: options.reasoningEffort })
						},
						{
							...(options.wallMs === undefined ? {} : { wallMs: options.wallMs }),
							retryUpstream: TRANSIENT_RETRIES,
							onDelta: beat,
							onReasoning: beat
						}
					),
					carry
				).pipe(Effect.catch((e) => Effect.succeed(e)));
				beat();
				if (signal.aborted)
					return last !== undefined && !last.ok
						? last
						: { ok: false, error: { kind: 'timeout', message: 'the inference was ended before it answered' } };
				if (stepped instanceof ModelIdle) {
					if (++idles <= PAUSES) {
						if (stepped.cutTool === true)
							messages.push({
								role: 'user',
								content: 'Your last reply went silent while writing a tool call. Return a smaller, focused call.'
							});
						continue;
					}
					const held = structured && hasDraft ? yield* settle(draft) : undefined;
					if (held?.ok === true) return held;
				}
				if (isFacilityError(stepped))
					return {
						ok: false,
						error:
							stepped instanceof Unavailable
								? { kind: 'unavailable', facility: stepped.facility, reason: stepped.reason }
								: {
										kind: stepped.kind,
										message: stepped.message,
										...(stepped.status === undefined ? {} : { status: stepped.status })
									}
					};
				const { response: r, content: whole, calls } = stepped;
				idles = 0;
				if (r.finish === 'cut') {
					carry = stepped.carry;
					messages.push({ role: 'assistant', content: stepped.segment.text });
					continue;
				}
				if (phase._tag === 'Draining') {
					phase =
						calls.length === 0 || phase.finals + 1 >= FINAL_TURNS
							? { _tag: 'Done' }
							: { _tag: 'Draining', finals: phase.finals + 1 };
				}
				carry = undefined;
				if (r.tool_calls.length > 0) {
					messages.push({
						role: 'assistant',
						content: {
							text: typeof r.content === 'string' ? r.content : '',
							toolCalls: calls
						}
					});
					const completed = yield* run_calls<CrossAnswer, PortFailure, never>(
						calls,
						Effect.fn('Ai.inferCall')(function* (c, callInvalid, stopped) {
							const callStarted = clock.currentTimeMillisUnsafe();
							let result: Json,
								submitted: CrossAnswer | undefined,
								callTrace: readonly ScriptTraceEntry[] | undefined;
							if (!stopped && options.onProgress !== undefined)
								yield* options.onProgress({
									kind: 'tool_start',
									id: c.id,
									name: c.name,
									input: c.input
								});
							if (
								!stopped &&
								callInvalid === undefined &&
								(c.name === RUN_JS || c.name === SUBMIT) &&
								structured &&
								options.onDraft !== undefined
							)
								yield* options.onDraft(c.name, c.input);
							if (stopped)
								result = {
									skipped: 'An earlier call submitted this step; no later operation ran.'
								};
							else if (callInvalid !== undefined) result = callInvalid;
							else if (c.name === RUN_JS && mode._tag === 'CodeModeInfer') {
								const parsed = Option.getOrUndefined(decodeRunJsInferInput(c.input));
								if (parsed === undefined) {
									result = { error: `${RUN_JS} takes { code } with non-empty JS/TS code` };
								} else {
									// Fail-closed Gates 2, 3, 4, 5: virgin isolate, zero HTTP, allowConfirm: false, read-only tools only.
									const invokeReadOnly = (name: string, input: unknown): Effect.Effect<ToolAnswer> => {
										const t = toolByName.get(name);
										if (t === undefined || MUTATING_SDK_METHODS.has(name)) {
											return Effect.succeed<ToolAnswer>({
												result: {
													error: `Tool '${name}' is not available in ai.infer (read-only tools only).`
												}
											});
										}
										const jsonInput = Option.getOrElse(
											decodeJson(input ?? {}),
											(): Json => ({})
										);
										return t.call(jsonInput).pipe(
											Effect.map((value): ToolAnswer => ({ result: value })),
											Effect.catch((e) =>
												Effect.succeed<ToolAnswer>({ result: { error: e.message } })
											)
										);
									};
									const outcome = yield* runJs({
										code: parsed.code,
										input: { draft },
										guest: mode.guest,
										http: undefined,
										tool: invokeReadOnly,
										invocation: c.id,
										keep: undefined,
										sdkDts: sdk?.checkerDts ?? '',
										linter: mode.linter,
										allowConfirm: false
									}).pipe(
										Effect.catch((e) =>
											Effect.succeed({
												kind: 'done' as const,
												trace: [],
												value: { error: e instanceof Error ? e.message : String(e) } satisfies Json
											})
										)
									);
									if (outcome.trace.length > 0) callTrace = outcome.trace;
									if (outcome.kind === 'confirm') {
										// Fail-closed safety net: ai.infer must never pause for confirmation
										result = { error: 'Confirmation-gated actions are forbidden inside ai.infer.' };
									} else {
										result = outcome.value;
										const nextDraft = extractScriptValue(outcome.value);
										if (nextDraft !== undefined) {
											draft = nextDraft;
											hasDraft = true;
										}
									}
								}
							} else if (c.name === SUBMIT && structured) {
								const parsed = Option.getOrUndefined(decodeSubmitInput(c.input));
								const candidate =
									parsed?.value !== undefined ? parsed.value : hasDraft ? draft : undefined;
								if (candidate === undefined) {
									result = {
										error: `${SUBMIT} requires { value } (or run_js returning a JSON value first)`
									};
								} else {
									draft = candidate;
									hasDraft = true;
									last = yield* settle(candidate);
									if (last.ok) {
										submitted = last;
										result = { submitted: true };
									} else {
										result = {
											error: last.error.kind === 'invalid' ? last.error.message : 'invalid'
										};
									}
								}
							} else if (c.name === REFUSE) {
								const parsed = Option.getOrUndefined(decodeRefuseInput(c.input));
								const message = parsed?.message.trim() ?? '';
								if (message === '') {
									result = { error: `${REFUSE} takes { message } with a non-empty explanation` };
								} else {
									submitted = { ok: false, error: { kind: 'invalid', message } };
									last = submitted;
									result = { refused: true, message };
								}
							} else {
								const tool =
									phase._tag === 'Working' && mode._tag === 'DirectInfer'
										? toolByName.get(c.name)
										: undefined;
								result =
									tool === undefined
										? { error: `there is no tool '${c.name}'` }
										: yield* tool
												.call(c.input)
												.pipe(Effect.catch((e) => Effect.succeed({ error: e.message })));
							}
							const ms = Math.max(0, clock.currentTimeMillisUnsafe() - callStarted);
							toolMeta.set(c.id, { ms, ...(callTrace === undefined ? {} : { trace: callTrace }) });
							messages.push({
								role: 'tool',
								content: { id: c.id, name: c.name, result: bound(result, 'Narrow the call.') }
							});
							if (!stopped && options.onProgress !== undefined) {
								const hasError =
									isObj(result) &&
									(typeof result['error'] === 'string' ||
										(isList(result['errors']) && result['errors'].length > 0) ||
										result['refused'] === true);
								yield* options.onProgress({
									kind: 'tool_end',
									id: c.id,
									name: c.name,
									ok: !hasError,
									result
								});
							}
							beat();
							return submitted === undefined ? Option.none() : Option.some(submitted);
						})
					);
					if (Option.isSome(completed)) return completed.value;
					if (phase._tag === 'Working') {
						if (phase.turns + 1 >= stepLimit) {
							phase = { _tag: 'Draining', finals: 0 };
							const budget = `Your tool budget of ${stepLimit} steps is spent`;
							messages.push({
								role: 'user',
								content: structured
									? `${budget}: no more exploration. Call ${SUBMIT} with your final answer now.`
									: `${budget}: no more tools. Give your answer now from what you have found.`
							});
						} else {
							phase = { _tag: 'Working', turns: phase.turns + 1 };
						}
					}
					continue;
				}
				if (typeof whole === 'string' && whole.trim() === '') {
					if (++pauses > PAUSES) return invalid(`the model answered nothing ${PAUSES + 1} times running`);
					messages.push({ role: 'user', content: 'Continue, and give your answer.' });
					continue;
				}
				pauses = 0;
				if (!structured) {
					messages.push({ role: 'assistant', content: textOf(r.content) });
					return { ok: true, value: textOf(whole) };
				}
				const parsed =
					typeof whole === 'string' ? Option.getOrUndefined(decodeJsonText(whole)) : whole;
				if (isObj(parsed) && typeof parsed['$refuse'] === 'string' && parsed['$refuse'].trim() !== '') {
					return invalid(parsed['$refuse'].trim());
				}
				let feedback: string | undefined;
				if (parsed !== undefined) {
					draft = parsed;
					hasDraft = true;
					last = yield* settle(parsed);
					if (last.ok) {
						messages.push({ role: 'assistant', content: textOf(r.content) });
						return last;
					}
					feedback =
						last.error.kind === 'invalid'
							? last.error.message
							: 'That answer does not match the output';
				}
				if (++failures > FAILURES)
					return last ?? invalid(`the model did not produce a valid structured answer`);
				messages.push(
					{ role: 'assistant', content: textOf(r.content) },
					{
						role: 'user',
						content:
							feedback === undefined
								? useNativeJsonSchema
									? 'Return ONLY valid JSON matching the required schema.'
									: `Return valid JSON or call ${SUBMIT} with { value } matching the required schema.`
								: useNativeJsonSchema
									? `${feedback}. Return ONLY the corrected JSON value matching the required schema.`
									: `${feedback}. Return or ${SUBMIT} the corrected JSON value.`
					}
				);
			}
		});

		const ask = (lead: string, priorDraftInLead = false) => {
			const draftNote =
				structured && hasDraft
					? mode._tag === 'CodeModeInfer'
						? 'An initial draft is available in `run_js` as `input.draft`.'
						: priorDraftInLead
							? ''
							: `Initial draft JSON:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``
					: '';
			return [a.prompt ?? '', lead.trim(), draftNote].filter((part) => part.length > 0).join('\n\n');
		};

		const answering = Effect.gen(function* (): Effect.fn.Return<CrossAnswer, PortFailure> {
			if (refs.length === 0) return yield* read([], ask(''), true);
			if (mode._tag === 'SingleInfer') {
				const files = firstBatch;
				firstBatch = [];
				return yield* read(files, ask(''), true);
			}
			const loader = options.load;
			if (loader === undefined)
				return {
					ok: false,
					error: { kind: 'unavailable', facility: 'files', reason: 'the host provides no file reads' }
				};
			let from = 0;
			while (from < refs.length) {
				let batchFiles: LoadedFile[];
				if (from === 0) {
					batchFiles = firstBatch;
					firstBatch = [];
				} else {
					batchFiles = yield* loadNextBatch(loader);
				}
				if (batchFiles.length === 0) break;
				const to = from + batchFiles.length;
				const final = to >= refs.length;
				const priorNote =
					from === 0
						? ''
						: mode._tag === 'CodeModeInfer'
							? ' Prior batches are in `input.draft`: preserve and merge with what these files add.'
							: ` Prior batches produced this draft JSON — preserve and merge with what these files add:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``;
				const lead = !multiBatch
					? ''
					: `You are reading ${refs.length} source files in batches; these are files ${from + 1}–${to}.${priorNote} ${final ? `These are the last files: call \`${SUBMIT}\` when complete.` : `Merge these files into the draft and call \`${SUBMIT}\` to advance to the next batch.`}\n\n`;
				const answer = yield* read(batchFiles, ask(lead, from > 0), final);
				batchFiles = [];
				if (!answer.ok || final) return answer;
				draft = answer.value;
				hasDraft = true;
				from = to;
			}
			return invalid('no files were read');
		});
		const stalled = Effect.gen(function* (): Effect.fn.Return<CrossAnswer, PortFailure> {
			yield* Effect.suspend(() => {
				const quiet = clock.currentTimeMillisUnsafe() - progressed;
				return quiet >= STALL_MS
					? Effect.succeed(true)
					: Effect.sleep(STALL_MS - quiet).pipe(Effect.as(false));
			}).pipe(Effect.repeat({ until: (done) => done }));
			const held = structured && hasDraft ? yield* validated(draft) : undefined;
			return held?.ok === true
				? held
				: {
						ok: false,
						error: {
							kind: 'timeout',
							message: `the inference made no progress for ${STALL_MS / 60_000} minutes`
						}
					};
		});
		return yield* Effect.raceFirst(answering, stalled);
	}, Effect.scoped);
}
