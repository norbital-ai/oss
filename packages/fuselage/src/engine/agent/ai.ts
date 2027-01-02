// One call to the AI port's `sys_2` (the LLM) under the 20 s idle wall: each model request is one facility call. The wall
// is idle time: every token received (answer or reasoning) restarts it, so a model streaming its reasoning is never cut. A
// stream silent for the wall is closed and its partial output kept as a cut step the next request continues; a request
// that yields nothing within it is `timeout` (OD-13). `model` is a class or a catalog id; any other is `unavailable`.
// Chat, compaction and verification send the native request through `modelCall`, structured inference (`infer.ts`)
// through `modelAnswer`.
import {
	type AiEvent,
	type AiRequest,
	type AiResponse,
	FacilityFailure,
	Port,
	type PortFailure,
	type ToolBehavior,
	Unavailable
} from '@norbital-ai/host-api';
import { Cause, Clock, Duration, Effect, Schedule, Schema, Stream } from 'effect';
import type { Json } from '../../decl/values.ts';
import { ScriptTraceEntry } from '../../protocol/schema.ts';
import { LIMITS } from '../contracts.ts';
import type { Ai } from '../ports.ts';
import { requestEvidence, type RequestEvidence } from './request.ts';

const MiB = 1024 * 1024;
/**
 * A platform budget checked before the provider's own limit: files and bytes a call, bytes one file. 16 files: the
 * strictest route in use refuses more images a request (DeepInfra serving DeepSeek on OpenRouter: "Too many images in
 * request: 24 > 16"); more files are read in batches.
 */
export const MODEL_FILES = { count: 16, bytes: 20 * MiB, fileBytes: 8 * MiB } as const;
/** A stored file, or one part of it, as a model reads it: an image or text. */
export type ModelFile = {
	readonly name: string;
	readonly mime: string;
	readonly bytes: Uint8Array;
};
/** `MODEL_FILES` in a refusal's words. */
export const MODEL_FILES_TEXT = `${MODEL_FILES.count} files and ${MODEL_FILES.bytes / MiB} MiB`;
/** The model went silent past its wall with no answer text; `cutTool`: while it was writing a tool call. */
export class ModelIdle extends FacilityFailure {
	declare readonly cutTool?: true;
	constructor(message: string, cutTool?: true) {
		super({ kind: 'timeout', message });
		if (cutTool === true) this.cutTool = true;
	}
}
/** A provider that went silent or dropped its stream (no HTTP status): asking again may answer. */
export const stalled = (e: FacilityFailure | Unavailable): boolean =>
	e instanceof FacilityFailure &&
	(e.kind === 'timeout' || (e.kind === 'upstream' && e.status === undefined));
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
export const TRANSIENT_RETRIES = 6;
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
/** How long a model call may take to its first event: a long prompt no provider has cached takes 20–30 s to its first byte. */
const FIRST_EVENT_MS = 60_000;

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

/**
 * Where one attempt at a call stands: nothing received (`Waiting`), progress alone (`Working`: reasoning, or a tool call
 * being written), answer text (`Answering`), or the response, the provider's or the one a wall cut. A retry starts again
 * at `Waiting`.
 */
type Attempt =
	| {
			readonly _tag: 'Waiting' | 'Working' | 'Answering';
			readonly text: string;
			readonly reasoning: string;
	  }
	| { readonly _tag: 'Answered'; readonly response: AiResponse };
const WAITING: Attempt = { _tag: 'Waiting', text: '', reasoning: '' };
const received = (attempt: Attempt, event: AiEvent): Attempt => {
	if (event._tag === 'Response') return { _tag: 'Answered', response: event.response };
	if (attempt._tag === 'Answered' || (event._tag === 'Delta' && event.text === '')) return attempt;
	return event._tag === 'Delta'
		? { ...attempt, _tag: 'Answering', text: attempt.text + event.text }
		: {
				...attempt,
				_tag: attempt._tag === 'Answering' ? 'Answering' : 'Working',
				reasoning: attempt.reasoning + (event.reasoning ?? '')
			};
};

type ModelCallOptions = {
	wallMs?: number | undefined;
	/** Utility calls may retry upstream failures before a response, including their private streamed progress. */
	retryUpstream?: number;
	onDelta?: ((text: string) => void) | undefined;
	onReasoning?: ((text: string) => void) | undefined;
};
/** The native response to one request. Silence interrupts the upstream pull; every event restarts the wall. */
export const modelAnswer = Effect.fn('Ai.modelCall')(function* (
	ai: Ai['Service'] | undefined,
	request: AiRequest,
	options: ModelCallOptions = {}
) {
	if (ai === undefined)
		return yield* new Unavailable({ facility: 'ai', reason: 'the host provides no ai' });
	if (!(yield* servesModel(ai, request.model)))
		return yield* new Unavailable({
			facility: 'ai',
			reason: `no model is mapped to the class '${request.model}'`
		});
	const files = request.files ?? [];
	if (
		files.length > MODEL_FILES.count ||
		files.reduce((n, f) => n + f.bytes.length, 0) > MODEL_FILES.bytes
	)
		return yield* FacilityFailure.invalid(`a model call takes at most ${MODEL_FILES_TEXT}`);
	const wallMs = options.wallMs ?? LIMITS.callMs.ai,
		firstMs = options.wallMs ?? FIRST_EVENT_MS;
	const call: { attempt: Attempt } = { attempt: WAITING },
		retries = { quiet: 0, upstream: 0 };
	/** The wall's end: text received so far is the answer, cut; with none the attempt fails, as `cause` when the provider's own wall ended it. */
	const silent = (cause?: FacilityFailure) =>
		Effect.suspend((): Effect.Effect<never, FacilityFailure | Cause.Done> => {
			const { attempt } = call;
			switch (attempt._tag) {
				case 'Waiting':
					return Effect.fail(
						cause ?? new ModelIdle(`the model yielded nothing within ${firstMs} ms`)
					);
				case 'Working':
					return Effect.fail(
						new ModelIdle(`the model was still writing a tool call at ${wallMs} ms`, true)
					);
				case 'Answering':
					call.attempt = {
						_tag: 'Answered',
						response: {
							content: attempt.text,
							tool_calls: [],
							finish: 'cut',
							...(attempt.reasoning === '' ? {} : { reasoning: attempt.reasoning }),
							usage: { input: 0, output: 0 }
						}
					};
					return Cause.done();
				case 'Answered':
					return Cause.done();
			}
		});
	// Each pull races a native sleep: the first event's wall is not the later ones', and business time may be frozen.
	yield* Stream.transformPull(
		Stream.suspend(() => {
			call.attempt = WAITING;
			return ai.infer(request);
		}),
		(pull) =>
			Effect.succeed(
				Effect.suspend(() =>
					pull.pipe(
						Effect.catchTag('FacilityFailure', (cause) =>
							cause.kind === 'timeout' ? silent(cause) : Effect.fail(cause)
						),
						Effect.timeoutOrElse({
							duration: call.attempt._tag === 'Waiting' ? firstMs : wallMs,
							orElse: () => silent()
						})
					)
				)
			)
	).pipe(
		Stream.runForEachArray((events) =>
			Effect.sync(() => {
				for (const event of events) {
					call.attempt = received(call.attempt, event);
					if (event._tag === 'Delta') options.onDelta?.(event.text);
					else if (event._tag === 'Progress' && event.reasoning !== undefined)
						options.onReasoning?.(event.reasoning);
				}
			})
		),
		Effect.retry({
			schedule: retryBackoff,
			times: TRANSIENT_RETRIES,
			while: (error) => {
				const quiet = call.attempt._tag === 'Waiting';
				// a capacity retry requires that no output was received
				if (error instanceof FacilityFailure && error.kind === 'rate_limited') return quiet;
				if (!isTransientUpstream(error)) return false;
				// a provider that failed before it began answering (a dropped connection, a 5xx) showed nobody anything
				if (quiet && retries.quiet < QUIET_RETRIES) {
					retries.quiet++;
					return true;
				}
				return retries.upstream++ < (options.retryUpstream ?? 0);
			}
		})
	);
	const { attempt } = call;
	return attempt._tag === 'Answered'
		? attempt.response
		: yield* new FacilityFailure({
				kind: 'upstream',
				message: 'the model stream ended without a response'
			});
});
/** `modelAnswer` to a request fingerprinted once: `onRequest` hears its evidence, `usage.prompt` counts what it sent. */
export const modelCall = Effect.fnUntraced(function* (
	ai: Ai['Service'] | undefined,
	request: AiRequest,
	{
		onRequest,
		...options
	}: ModelCallOptions & { onRequest?: (evidence: RequestEvidence) => Effect.Effect<void> } = {}
) {
	const evidence = requestEvidence(request),
		{ messages, system, tools } = evidence;
	if (onRequest !== undefined) yield* onRequest(evidence);
	const response: AiResponse = yield* modelAnswer(ai, request, options);
	const prompt = {
		system: system?.characters ?? 0,
		messages: messages.characters,
		tools: tools === null || tools.items.length === 0 ? 0 : tools.characters
	};
	return { ...response, usage: { ...response.usage, prompt } };
});

/**
 * A tool's answer: its whole result (the transcript bounds it where it enters, `bound`), or `confirm`, an in-app call the
 * person must approve first; it executes later under key `(turn, callId)`, with `input` in place of the call's own when given.
 */
export const ToolAnswer = Schema.Union([
	Schema.Struct({
		result: Schema.Json,
		/** What the agent is told of the result beside it: a script's answer and a confirmed call's both hold it, under the call that left it (`leftBy`). */
		more: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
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
