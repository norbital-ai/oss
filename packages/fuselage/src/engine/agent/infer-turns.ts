// The conversation one batch of an inference holds with its model: turns that work with tools, then a few that may only
// finish, until an answer passes the output's check, the model refuses or the budget is spent.
import {
	type AiMessage,
	FacilityFailure,
	type PortFailure,
	textOf,
	type ToolBehavior,
	type TypingPort
} from '@norbital-ai/host-api';
import { Clock, Effect, Option, Result, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import type { CrossAnswer } from '../contracts.ts';
import type { Ai, GuestIsolates } from '../ports.ts';
import {
	type InferTool,
	type ModelFile,
	modelAnswer,
	ModelIdle,
	type ToolAnswer,
	TRANSIENT_RETRIES
} from './ai.ts';
import { bound } from './context.ts';
import type { InferArgs } from './infer-args.ts';
import { type InferMode, type InferOffer, REFUSE, RUN_JS, SUBMIT } from './infer-offer.ts';
import type { InferOutput } from './infer-output.ts';
import { given, isList, isObj } from './json.ts';
import { runJs } from './run-js.ts';
import type { ToolCall } from './schema.ts';
import { model_step, run_calls, type ModelCarry } from './step.ts';

/** Consecutive empty (reasoning-only) or silent replies, and unusable written answers, tolerated before the inference ends. */
const PAUSES = 3,
	FAILURES = 3;
/** Default tool-turn budget per batch when `steps` is omitted, preventing runaway automation inferences. */
export const DEFAULT_STEPS = 40;
/** Turns that may finish the answer once tools end: a submission the output or rules refuse is repaired, not lost. */
const FINAL_TURNS = 3;

/** Progress events emitted by `infer_facility` as it plans and invokes tools. */
export type InferProgress =
	| { readonly kind: 'thinking'; readonly turn: number }
	| {
			readonly kind: 'tool_start';
			readonly id: string;
			readonly name: string;
			readonly input: Json;
	  }
	| {
			readonly kind: 'tool_end';
			readonly id: string;
			readonly name: string;
			readonly ok: boolean;
			readonly result: Json;
	  };
/** Per-tool execution metadata recorded alongside an `infer_facility` transcript row (never sent to the model). */
export type InferMessageMeta = {
	readonly ms?: number;
	readonly trace?: readonly ScriptTraceEntry[];
};
export type InferOptions = {
	/** A stored file as the parts a model reads. */
	load?: (fileId: string) => Effect.Effect<readonly ModelFile[], PortFailure>;
	/** Guest isolate runner for `CodeModeInfer` (automation `ctx.ai.sys_2.infer` in `mode: 'multi'` with tools, `initial`, or multiple file batches). */
	guest?: GuestIsolates['Service'];
	/** Optional unified TypeScript 7 typing port for `CodeModeInfer` scripts. */
	typeService?: TypingPort;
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
};

/** One inference: what it was asked, and what its batches share. */
export type Inference = {
	readonly ai: Ai['Service'] | undefined;
	readonly args: InferArgs;
	readonly options: InferOptions;
	readonly tools: readonly InferTool[];
	readonly mode: InferMode;
	readonly output: InferOutput;
	readonly offer: InferOffer;
	/** The latest JSON value a script returned or the model submitted, the caller's `initial` at first. */
	draft: Json | undefined;
	/** Messages written so far. */
	written: number;
	/** When a model token, reply or tool result last arrived. */
	heardAt: number;
};
const invalid = (message: string) => Effect.fail(FacilityFailure.invalid(message));
const refusal = (answer: CrossAnswer | undefined): string | undefined =>
	answer?.ok === false && answer.error.kind === 'invalid' ? answer.error.message : undefined;

/** `value` against the output, its rules and the caller's `validate`: the answer, or every problem in one message. */
export const checked = Effect.fnUntraced(function* (
	{ mode, options, output }: Inference,
	value: Json
): Effect.fn.Return<CrossAnswer, PortFailure> {
	if (output._tag === 'Text') return { ok: true, value };
	const read = yield* output.check(value);
	if (read.problems.length > 0) {
		const repair =
			mode._tag === 'SingleInfer'
				? 'return the corrected JSON value'
				: 'return or submit the corrected value';
		return {
			ok: false,
			error: {
				kind: 'invalid',
				message: `the answer does not match the output: ${read.problems.join('; ')}. Fix these fields and ${repair}`
			}
		};
	}
	return options.validate === undefined
		? { ok: true, value: read.value }
		: yield* options.validate(read.value);
});

const decodeScript = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.NonEmptyString }));
const decodeSubmission = Schema.decodeUnknownOption(
	Schema.Struct({ value: Schema.optionalKey(Schema.Json) })
);
const decodeRefusal = Schema.decodeUnknownOption(
	Schema.Struct({ message: Schema.Trim.check(Schema.isNonEmpty()) })
);
const decodeJson = Schema.decodeUnknownOption(Schema.Json);
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** The JSON value a `run_js` call returned, without the `Warnings:` and `Logs:` sections of its text; none for an error. */
const returned = (result: Json): Json | undefined => {
	if (isObj(result) && typeof result['error'] === 'string') return undefined;
	if (typeof result !== 'string') return result;
	const head =
		(result.split('\n\nLogs:\n', 1)[0] ?? '').split('\n\nWarnings:\n', 1)[0]?.trim() ?? '';
	return head === '' || head.startsWith('Logs:\n')
		? undefined
		: Option.getOrElse(decodeJsonText(head), () => head);
};

/** What one tool call did: its result, and the inference's end when it submitted or refused. */
type Called = {
	readonly result: Json;
	readonly trace?: readonly ScriptTraceEntry[];
	readonly ends?: CrossAnswer;
};
const lent = (tool: InferTool, input: Json) =>
	tool.call(input).pipe(
		Effect.catch((e) => Effect.succeed<Json>({ error: e.message })),
		Effect.map((result) => ({ result }))
	);
const lentByName = (
	tools: readonly InferTool[],
	name: string,
	input: unknown
): Effect.Effect<ToolAnswer> => {
	const tool = tools.find((t) => t.name === name);
	return tool === undefined
		? Effect.succeed({
				result: { error: `Tool '${name}' is not available in ai.infer (read-only tools only).` }
			})
		: lent(
				tool,
				Option.getOrElse(decodeJson(input ?? {}), () => ({}))
			);
};
/** A script in a fresh isolate over the admitted tools: no HTTP, no files, nothing that waits for a confirmation. */
const script = Effect.fnUntraced(function* (
	inference: Inference,
	mode: Extract<InferMode, { _tag: 'CodeModeInfer' }>,
	call: ToolCall
): Effect.fn.Return<Called> {
	const parsed = decodeScript(call.input);
	if (Option.isNone(parsed))
		return { result: { error: `${RUN_JS} takes { code } with non-empty TypeScript` } };
	const outcome = yield* runJs({
		code: parsed.value.code,
		input: { draft: inference.draft ?? null },
		guest: mode.guest,
		http: undefined,
		tool: (name, input) => lentByName(inference.tools, name, input),
		invocation: call.id,
		keep: undefined,
		scopeDts: mode.scopeDts,
		typeService: mode.typeService,
		allowConfirm: false
	}).pipe(
		Effect.catch((e) =>
			Effect.succeed({ kind: 'done' as const, trace: [], value: { error: e.message } })
		)
	);
	const result: Json =
		outcome.kind === 'confirm'
			? { error: 'Confirmation-gated actions are forbidden inside ai.infer.' }
			: outcome.value;
	const value = returned(result);
	if (value !== undefined) inference.draft = value;
	return { result, ...(outcome.trace.length === 0 ? {} : { trace: outcome.trace }) };
});
const refuse = (call: ToolCall): Called => {
	const parsed = decodeRefusal(call.input);
	if (Option.isNone(parsed))
		return { result: { error: `${REFUSE} takes { message } with a non-empty explanation` } };
	const { message } = parsed.value;
	return {
		result: { refused: true, message },
		ends: { ok: false, error: { kind: 'invalid', message } }
	};
};

/**
 * Where a batch stands: `Working` with every tool for its budget of tool turns, `Finishing` with the tools that end it,
 * `Spent`.
 */
type Phase =
	{ readonly _tag: 'Working' | 'Finishing'; readonly turns: number } | { readonly _tag: 'Spent' };
/** The phase after a whole reply: only turns that call tools spend the budget, and a finishing turn that calls none is the last. */
const after = (
	{ _tag, turns }: Exclude<Phase, { readonly _tag: 'Spent' }>,
	called: boolean,
	steps: number
): Phase => {
	if (_tag === 'Finishing')
		return called && turns + 1 < FINAL_TURNS ? { _tag, turns: turns + 1 } : { _tag: 'Spent' };
	if (!called) return { _tag, turns };
	return turns + 1 < steps ? { _tag, turns: turns + 1 } : { _tag: 'Finishing', turns: 0 };
};

/** One batch's conversation as it goes. */
type Batch = {
	readonly inference: Inference;
	/** Only the last batch's answer is checked. */
	readonly final: boolean;
	readonly clock: Clock.Clock;
	readonly messages: AiMessage[];
	/** Replies in a row that said nothing or could not be used. */
	readonly strikes: { silent: number; empty: number; unusable: number };
	/** The last answer the output refused. */
	refused: CrossAnswer | undefined;
};
const beat = ({ clock, inference }: Batch) => {
	inference.heardAt = clock.currentTimeMillisUnsafe();
};
const say = (
	{ inference, messages }: Batch,
	message: AiMessage,
	behavior: ToolBehavior = {},
	meta?: InferMessageMeta
) =>
	Effect.suspend(() => {
		messages.push(message);
		return (
			inference.options.onMessage?.(message, inference.written++, behavior, meta) ?? Effect.void
		);
	}).pipe(Effect.uninterruptible);
const progress = ({ options }: Inference, event: InferProgress) =>
	options.onProgress?.(event) ?? Effect.void;

const settle = Effect.fnUntraced(function* (
	batch: Batch,
	value: Json
): Effect.fn.Return<CrossAnswer, PortFailure> {
	batch.inference.draft = value;
	if (!batch.final) return { ok: true, value };
	const answer = yield* checked(batch.inference, value);
	if (!answer.ok) batch.refused = answer;
	return answer;
});
/** The answer the draft already holds, when the model ends without giving one. */
const held = (batch: Batch): Effect.Effect<CrossAnswer | undefined, PortFailure> => {
	const { draft, output } = batch.inference;
	return output._tag === 'Structured' && draft !== undefined
		? settle(batch, draft)
		: Effect.succeed(undefined);
};
const submit = Effect.fnUntraced(function* (
	batch: Batch,
	call: ToolCall
): Effect.fn.Return<Called, PortFailure> {
	const submitted = Option.getOrUndefined(decodeSubmission(call.input))?.value;
	const value = submitted === undefined ? batch.inference.draft : submitted;
	if (value === undefined)
		return {
			result: { error: `${SUBMIT} requires { value } (or run_js returning a JSON value first)` }
		};
	const answer = yield* settle(batch, value);
	return answer.ok
		? { result: { submitted: true }, ends: answer }
		: { result: { error: refusal(answer) ?? 'invalid' } };
});
const called = (
	batch: Batch,
	call: ToolCall,
	working: boolean
): Effect.Effect<Called, PortFailure> => {
	const { inference } = batch,
		{ mode, output, tools } = inference;
	if (call.name === RUN_JS && mode._tag === 'CodeModeInfer') return script(inference, mode, call);
	if (call.name === SUBMIT && output._tag === 'Structured') return submit(batch, call);
	if (call.name === REFUSE) return Effect.succeed(refuse(call));
	const offered: readonly InferTool[] = working && mode._tag === 'DirectInfer' ? tools : [];
	const tool = offered.find((t) => t.name === call.name);
	return tool === undefined
		? Effect.succeed({ result: { error: `there is no tool '${call.name}'` } })
		: lent(tool, call.input);
};
const DRAFTS: ReadonlySet<string> = new Set([RUN_JS, SUBMIT]);
/** A call as it runs: announced, its draft recorded, and its tool called unless its arguments were not JSON. */
const attempted = Effect.fnUntraced(function* (
	batch: Batch,
	call: ToolCall,
	malformed: { readonly error: string } | undefined,
	working: boolean
): Effect.fn.Return<Called, PortFailure> {
	const { id, name, input } = call,
		{ options, output } = batch.inference;
	yield* progress(batch.inference, { kind: 'tool_start', id, name, input });
	if (malformed !== undefined) return { result: malformed };
	if (output._tag === 'Structured' && DRAFTS.has(name))
		yield* options.onDraft?.(name, input) ?? Effect.void;
	return yield* called(batch, call, working);
});
const SKIPPED: Called = {
	result: { skipped: 'An earlier call submitted this step; no later operation ran.' }
};
const reportsFailure = (result: Json): boolean => {
	if (!isObj(result)) return false;
	const { error, errors, refused } = result;
	return typeof error === 'string' || (isList(errors) && errors.length > 0) || refused === true;
};
/** One call answered in the transcript, in order; those after a submission are recorded as skipped. */
const answerCall = (batch: Batch, working: boolean) =>
	Effect.fn('Ai.inferCall')(function* (
		call: ToolCall,
		malformed: { readonly error: string } | undefined,
		stopped: boolean
	): Effect.fn.Return<Option.Option<CrossAnswer>, PortFailure> {
		const { id, name } = call,
			{ clock, inference } = batch,
			started = clock.currentTimeMillisUnsafe();
		const { result, trace, ends } = stopped
			? SKIPPED
			: yield* attempted(batch, call, malformed, working);
		yield* say(
			batch,
			{ role: 'tool', content: { id, name, result: bound(result, 'Narrow the call.') } },
			inference.offer.working.find((tool) => tool.name === name)?.behavior,
			given({ ms: Math.max(0, clock.currentTimeMillisUnsafe() - started), trace })
		);
		if (!stopped)
			yield* progress(inference, {
				kind: 'tool_end',
				id,
				name,
				ok: !reportsFailure(result),
				result
			});
		beat(batch);
		return Option.fromUndefinedOr(ends);
	});

/** What the model is asked after a written answer that is no JSON (none), or one the output refused. */
const askAgain = ({ mode }: Inference, answer: CrossAnswer | undefined): string => {
	const single = mode._tag === 'SingleInfer';
	if (answer === undefined)
		return single
			? 'Return ONLY valid JSON matching the required schema.'
			: `Return valid JSON or call ${SUBMIT} with { value } matching the required schema.`;
	const problem = refusal(answer) ?? 'That answer does not match the output';
	return single
		? `${problem}. Return ONLY the corrected JSON value matching the required schema.`
		: `${problem}. Return or ${SUBMIT} the corrected JSON value.`;
};
/** A reply with no tool call: the answer itself, or none once the model is asked for something else instead. */
const written = Effect.fnUntraced(function* (
	batch: Batch,
	reply: Json,
	content: Json
): Effect.fn.Return<CrossAnswer | undefined, PortFailure> {
	const { inference, strikes } = batch;
	if (typeof content === 'string' && content.trim() === '') {
		if (++strikes.empty > PAUSES)
			return yield* invalid(`the model answered nothing ${PAUSES + 1} times running`);
		yield* say(batch, { role: 'user', content: 'Continue, and give your answer.' });
		return undefined;
	}
	strikes.empty = 0;
	const spoken: AiMessage = { role: 'assistant', content: textOf(reply) };
	if (inference.output._tag === 'Text') {
		yield* say(batch, spoken);
		return { ok: true, value: textOf(content) };
	}
	const value =
		typeof content === 'string' ? Option.getOrUndefined(decodeJsonText(content)) : content;
	const refusing =
		isObj(value) && typeof value['$refuse'] === 'string' ? value['$refuse'].trim() : '';
	if (refusing !== '') return yield* invalid(refusing);
	const answer = value === undefined ? undefined : yield* settle(batch, value);
	if (answer?.ok !== true && ++strikes.unusable > FAILURES)
		return batch.refused ?? (yield* invalid('the model did not produce a valid structured answer'));
	yield* say(batch, spoken);
	if (answer?.ok === true) return answer;
	yield* say(batch, { role: 'user', content: askAgain(inference, answer) });
	return undefined;
});
/** A model that went silent is asked again; past its pauses, the draft is the answer if it is one. */
const unheard = Effect.fnUntraced(function* (
	batch: Batch,
	failure: PortFailure
): Effect.fn.Return<CrossAnswer | undefined, PortFailure> {
	if (!(failure instanceof ModelIdle)) return yield* Effect.fail(failure);
	if (++batch.strikes.silent > PAUSES) {
		const answer = yield* held(batch);
		return answer?.ok === true ? answer : yield* Effect.fail(failure);
	}
	if (failure.cutTool === true)
		yield* say(batch, {
			role: 'user',
			content:
				'Your last reply went silent while writing a tool call. Return a smaller, focused call.'
		});
	return undefined;
});
/** A whole reply: its calls run, or its written answer read. */
const replied = Effect.fnUntraced(function* (
	batch: Batch,
	{ response, content, calls }: Effect.Success<ReturnType<typeof model_step>>,
	working: boolean
): Effect.fn.Return<CrossAnswer | undefined, PortFailure> {
	if (calls.length === 0) return yield* written(batch, response.content, content);
	const text = typeof response.content === 'string' ? response.content : '';
	yield* say(batch, { role: 'assistant', content: { text, toolCalls: calls } });
	return Option.getOrUndefined(yield* run_calls(calls, answerCall(batch, working)));
});
const named = (offered: InferOffer['working']) =>
	offered.length === 0
		? {}
		: { tools: offered.map(({ name, description, input }) => ({ name, description, input })) };

/** One batch to its answer. Only the `final` batch's answer is checked; an earlier one's is the draft the next goes on from. */
export const converse = Effect.fn('Ai.inferBatch')(function* (
	inference: Inference,
	{
		files,
		final,
		prompt
	}: {
		readonly files: readonly ModelFile[];
		readonly prompt: string;
		readonly final: boolean;
	}
): Effect.fn.Return<CrossAnswer, PortFailure> {
	const { ai, args, mode, offer, options, output } = inference;
	const structured = output._tag === 'Structured',
		steps = args.steps ?? DEFAULT_STEPS;
	const batch: Batch = {
		inference,
		final,
		clock: yield* Clock.Clock,
		messages: [],
		strikes: { silent: 0, empty: 0, unusable: 0 },
		refused: undefined
	};
	const request = given({
		model: args.model ?? 'default',
		system: offer.system === '' ? undefined : offer.system,
		output: mode._tag === 'SingleInfer' && structured ? output.shape : undefined,
		files: files.length === 0 ? undefined : files,
		reasoning_effort: options.reasoningEffort
	});
	const offers = { Working: named(offer.working), Finishing: named(offer.finishing) };
	const heard = () => beat(batch);
	const listening = {
		wallMs: options.wallMs,
		retryUpstream: TRANSIENT_RETRIES,
		onDelta: heard,
		onReasoning: heard
	};
	const finish = structured
		? `no more exploration. Call ${SUBMIT} with your final answer now.`
		: 'no more tools. Give your answer now from what you have found.';
	yield* say(batch, { role: 'user', content: prompt });
	let phase: Phase = { _tag: 'Working', turns: 0 },
		carry: ModelCarry | undefined;
	while (phase._tag !== 'Spent') {
		const working: boolean = phase._tag === 'Working';
		yield* progress(inference, { kind: 'thinking', turn: (working ? phase.turns : steps) + 1 });
		const sent = {
			...request,
			messages: [...batch.messages],
			...offers[phase._tag],
			...given({ continuation: carry?.continuation })
		};
		const step = yield* Effect.result(model_step(modelAnswer(ai, sent, listening), carry));
		heard();
		if (Result.isFailure(step)) {
			const answer = yield* unheard(batch, step.failure);
			if (answer !== undefined) return answer;
			continue;
		}
		batch.strikes.silent = 0;
		const { response, calls, segment } = step.success;
		if (response.finish === 'cut') {
			carry = step.success.carry;
			yield* say(batch, { role: 'assistant', content: segment.text });
			continue;
		}
		carry = undefined;
		const answer = yield* replied(batch, step.success, working);
		if (answer !== undefined) return answer;
		phase = after(phase, calls.length > 0, steps);
		if (working && phase._tag === 'Finishing')
			yield* say(batch, {
				role: 'user',
				content: `Your tool budget of ${steps} steps is spent: ${finish}`
			});
	}
	const answer = yield* held(batch);
	if (answer?.ok === true) return answer;
	const why = refusal(answer ?? batch.refused);
	return yield* invalid(
		`the tool budget (${steps} steps) was spent without a valid answer${why === undefined ? '' : `: ${why}`}`
	);
});
