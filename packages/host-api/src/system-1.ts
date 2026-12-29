// System 1 adapters a host binds as its `sys_1` (`System1Port`): a decisions API over HTTP (OpenRouter's wire or OpenAI's)
// and a chat model's structured output, with the checks both sides share: the inline-image budget and the answer's fit
// to the offered criteria. Provider refusals and HTTP errors fail as facility failures.
import { Effect, Predicate, Schema, Stream } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import {
	type AiEvent,
	DECISION_LIMITS,
	type DecisionAnswer,
	type DecisionRequest,
	DecisionResult,
	type OpenAiChat
} from './ai.ts';
import { FacilityFailure, type Unavailable } from './errors.ts';
import { model_schema } from './json-schema.ts';
import { Port, provide_http, type HttpOptions } from './port.ts';

import type { Json } from '@norbital-ai/store';
type Question = DecisionRequest['questions'][string];
type Entry = Question['instructions'];
const isList = (v: Json): v is readonly Json[] => Array.isArray(v);
const isObj = (v: Json): v is { readonly [k: string]: Json } =>
	v !== null && typeof v === 'object' && !isList(v);
const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const DecisionImage = Schema.Struct({
	type: Schema.Literal('image_url'),
	image_url: Schema.Struct({
		url: Schema.String
	})
});
/** Inline images only: stored references are resolved by their owner, never by a provider fetching an arbitrary URL. */
const imageData = (image: typeof DecisionImage.Type) =>
	image.image_url.url.slice(image.image_url.url.indexOf(',') + 1);
/** A request's inline images, at most 16 and 20 MiB: the state's text naming each `image-<n>`, and the images. */
export const decision_images = (state: DecisionRequest['state']) =>
	Effect.gen(function* () {
		const found: Json[] = [];
		const text = walkJson(state, (value) => {
			if (!isObj(value) || value['type'] !== 'image_url') return undefined;
			found.push(value);
			return `image-${found.length}`;
		});
		const images = yield* Schema.decodeUnknownEffect(Schema.Array(DecisionImage))(found).pipe(
			Effect.mapError((error) => FacilityFailure.invalid(error.message))
		);
		if (
			images.length > DECISION_LIMITS.max_images ||
			images.reduce((n, image) => {
				const data = imageData(image);
				return (
					n +
					Math.floor((data.length * 3) / 4) -
					(data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
				);
			}, 0) > DECISION_LIMITS.max_image_bytes
		)
			return yield* Effect.fail(
				new FacilityFailure({
					kind: 'too_large',
					message: 'System 1 images exceed the 16-image / 20 MiB budget'
				})
			);
		// Check the budget before scanning payloads. A whole-image backtracking regex can exhaust the JS stack.
		for (const image of images) {
			const url = image.image_url.url,
				data = imageData(image);
			const body = data.slice(
				0,
				data.length - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
			);
			if (
				!['data:image/png;base64', 'data:image/jpeg;base64'].includes(
					url.slice(0, url.indexOf(','))
				) ||
				body.length === 0 ||
				/[^A-Za-z0-9+/]/.test(body)
			)
				return yield* FacilityFailure.invalid(
					'System 1 images must be inline PNG or JPEG base64 data'
				);
		}
		return { text, images };
	});
/**
 * System 1 as an Effect: one bounded decision call, failing as a facility failure or `unavailable`; a host adapts it to
 * its `System1Port`. `model` is a catalogue id the workspace chose; absent, the adapter's own.
 */
export type System1 = {
	readonly ask: (
		request: DecisionRequest,
		model?: string
	) => Effect.Effect<DecisionResult, FacilityFailure | Unavailable>;
	readonly maxChoices?: number | undefined;
};
/** System 1's wall: one decision call, at most 3 s (`DECISION_LIMITS.call_ms`). */
export const DECISION_CALL_MS = DECISION_LIMITS.call_ms;
const walkJson = (v: Json, leaf: (x: Json) => Json | undefined): Json => {
	const r = leaf(v);
	if (r !== undefined) return r;
	if (isList(v)) return v.map((x) => walkJson(x, leaf));
	return isObj(v)
		? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walkJson(x, leaf)]))
		: v;
};

/** A provider's HTTP refusal as the facility failure it maps to; `undefined` is an ordinary failure. Hosts share it. */
export function refusal_of(status: number, body: string): FacilityFailure | undefined {
	if (status < 400 || status >= 500) return undefined;
	const message = body.slice(0, 500) || `the provider refused the request (${status})`;
	if (
		status === 413 ||
		/context.{0,20}(length|window|limit)|too (long|large)|maximum.{0,20}(tokens|context)/i.test(
			body
		)
	)
		return new FacilityFailure({ kind: 'too_large', message, status });
	if (status === 429) return new FacilityFailure({ kind: 'rate_limited', message, status });
	if (status === 415 || /unsupported|not supported|does not support/i.test(body))
		return new FacilityFailure({ kind: 'unsupported', message, status });
	return new FacilityFailure({ kind: 'invalid', message, status });
}

const normalized = (keys: readonly string[], raw: unknown): { [k: string]: number } => {
	const entries = keys.map((key) => {
		const value = Predicate.isObject(raw) ? Number(raw[key]) : 0;
		return [key, Number.isFinite(value) && value > 0 ? value : 0] as const;
	});
	const sum = entries.reduce((total, [, value]) => total + value, 0);
	return Object.fromEntries(
		entries.map(([key, value]) => [key, sum === 0 ? 1 / entries.length : value / sum])
	);
};
const argmax = (p: { readonly [k: string]: number }): [string, number] =>
	Object.entries(p).reduce((a, b) => (b[1] > a[1] ? b : a));
/** A provider's stated distribution as the port's answer: the most probable option or level, its probability the confidence. */
const Distribution = Schema.Union([
	Schema.Struct({ noul: Probability }),
	Schema.Struct({ probabilities: Schema.Record(Schema.String, Probability) })
]);
function responseOf(question: Question, raw: typeof Distribution.Type): DecisionAnswer {
	if (question.type === 'noul' && 'noul' in raw) return { type: 'noul', noul: raw.noul };
	if (!('probabilities' in raw))
		throw FacilityFailure.invalid('the structured answer does not match its question');
	if (question.type === 'choice') {
		const probabilities = normalized(Object.keys(question.criteria), raw.probabilities),
			[choice, confidence] = argmax(probabilities);
		return { type: 'choice', choice, confidence, probabilities };
	}
	if (question.type === 'score') {
		const probabilities = normalized(
				question.criteria.map((_, index) => String(index)),
				raw.probabilities
			),
			[level, confidence] = argmax(probabilities);
		return {
			type: 'score',
			score: Object.entries(probabilities).reduce(
				(score, [index, probability]) => score + Number(index) * probability,
				0
			),
			level: Number(level),
			confidence,
			probabilities,
			legend: Object.fromEntries(question.criteria.map((label, index) => [String(index), label]))
		};
	}
	throw FacilityFailure.invalid('the structured answer does not match its question');
}

const DeclaredAnswer = {
	noul: Schema.Struct({ noul: Probability }),
	choice: Schema.Struct({
		choice: Schema.String,
		confidence: Schema.Number,
		probabilities: Schema.Record(Schema.String, Schema.Number)
	}),
	score: Schema.Struct({
		score: Schema.Number,
		confidence: Schema.Number,
		probabilities: Schema.Record(Schema.String, Schema.Number),
		legend: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
	})
};
const decodeProviderAnswers = Effect.fn('Decisions.decodeProviderAnswers')(function* (
	request: DecisionRequest,
	raw: Readonly<Record<string, unknown>>,
	format: 'declared' | 'distribution',
	metadata: Omit<DecisionResult, 'answers'>
) {
	const answers: Record<string, DecisionAnswer> = {};
	for (const [id, question] of Object.entries(request.questions)) {
		if (format === 'distribution') {
			const value = yield* Schema.decodeUnknownEffect(Distribution)(raw[id]).pipe(
				Effect.mapError(Port.failure('sys_1'))
			);
			answers[id] = yield* Effect.try({
				try: () => responseOf(question, value),
				catch: Port.failure('sys_1')
			});
			continue;
		}
		const decoded = yield* Schema.decodeUnknownEffect(DeclaredAnswer[question.type])(raw[id]).pipe(
			Effect.mapError(Port.failure('sys_1'))
		);
		if ('noul' in decoded) answers[id] = { type: 'noul', noul: decoded.noul };
		else if ('choice' in decoded) answers[id] = { type: 'choice', ...decoded };
		else if (question.type === 'score') {
			const best = Object.entries(decoded.probabilities).sort((a, b) => b[1] - a[1])[0];
			const level =
				best === undefined
					? -1
					: /^\d+$/.test(best[0])
						? Number(best[0])
						: question.criteria.indexOf(best[0]);
			answers[id] = {
				type: 'score',
				score: decoded.score,
				confidence: decoded.confidence,
				probabilities: decoded.probabilities,
				level,
				legend: Object.fromEntries(question.criteria.map((entry, index) => [String(index), entry]))
			};
		}
	}
	return yield* Schema.decodeUnknownEffect(answer_criteria(request))({ ...metadata, answers }).pipe(
		Effect.mapError(Port.failure('sys_1'))
	);
});

/** `DecisionResult` that answers each question of `request` within its offered criteria. */
export const answer_criteria = (request: DecisionRequest) =>
	DecisionResult.check(
		Schema.makeFilter(
			(result) =>
				Object.entries(request.questions).every(([id, question]) => {
					const answer = result.answers[id];
					if (answer === undefined || answer.type !== question.type) return false;
					if (question.type === 'choice' && answer.type === 'choice')
						return Object.hasOwn(question.criteria, answer.choice);
					if (question.type === 'score' && answer.type === 'score')
						return answer.level >= 0 && answer.level < question.criteria.length;
					return true;
				}),
			{ message: 'sys_1 answered outside the offered criteria' }
		)
	);

/** Wire format spoken by an HTTP Decisions API endpoint: OpenRouter's, or OpenAI's `/v1/decisions`. */
export type DecisionsApiFormat = 'openrouter' | 'openai';
/** Configuration for `decisions_system_1`: endpoint URL, wire format, default model, bearer key, and optional timeout wall. */
export type DecisionsApiConfig = {
	/** OpenRouter's by default; OpenAI's native `/v1/decisions` uses its own. */
	format?: DecisionsApiFormat;
	url: string;
	model: string;
	api_key: string;
	timeout_ms?: number | undefined;
};
const OpenAiDecisionResponse = Schema.Struct({
	model: Schema.String,
	answers: Schema.Array(
		Schema.Union([
			Schema.Struct({
				name: Schema.String,
				type: Schema.Literal('predicate'),
				probability: Probability
			}),
			Schema.Struct({
				name: Schema.String,
				type: Schema.Literal('choice'),
				choice: Schema.String,
				confidence: Probability,
				probabilities: Schema.Array(
					Schema.Struct({ value: Schema.String, probability: Probability })
				)
			}),
			Schema.Struct({
				name: Schema.String,
				type: Schema.Literal('score'),
				score: Schema.Finite,
				confidence: Probability,
				probabilities: Schema.Array(
					Schema.Struct({ value: Schema.Int, label: Schema.String, probability: Probability })
				)
			}),
			Schema.Struct({ name: Schema.String, type: Schema.Literal('refusal') })
		])
	),
	usage: Schema.Struct({ input_tokens: Schema.Number, output_tokens: Schema.Number })
});
const entryText = (entry: Entry): string =>
	typeof entry === 'string' ? entry : JSON.stringify(entry ?? null);
/**
 * The request as OpenRouter's Decisions API takes it for every model it lists: each question under a number, since a
 * provider may refuse the characters of its own name, with instructions, and each image as a top-level item of the
 * state, the one place all of them read it.
 */
const openRouterDecisionRequest = (
	request: DecisionRequest,
	model: string,
	{ text, images }: Effect.Success<ReturnType<typeof decision_images>>
): Json => ({
	model,
	state:
		images.length === 0
			? request.state
			: [text, ...images.flatMap((image, n) => [`image-${n + 1}`, image])],
	questions: Object.fromEntries(
		Object.values(request.questions).map((question, n) => [
			`q${n}`,
			{ ...question, instructions: question.instructions ?? 'Answer from the state.' }
		])
	)
});
/** Only the adapter knows OpenAI's predicate/choices/levels spelling. */
function openAiDecisionRequest(
	request: DecisionRequest,
	model: string,
	media: Effect.Success<ReturnType<typeof decision_images>>
): Json {
	return {
		model,
		input:
			media.images.length === 0
				? typeof request.state === 'string'
					? request.state
					: JSON.stringify(request.state)
				: [
						{
							role: 'user',
							content: [
								{ type: 'input_text', text: JSON.stringify(media.text) },
								...media.images.flatMap((image, n) => [
									{ type: 'input_text', text: `image-${n + 1}` },
									{ type: 'input_image', image_url: image.image_url.url }
								])
							]
						}
					],
		questions: Object.entries(request.questions).map(([name, question]) => {
			const instructions = entryText(question.instructions);
			switch (question.type) {
				case 'noul':
					return {
						name,
						type: 'predicate',
						instructions:
							question.criteria == null
								? instructions
								: JSON.stringify({
										instructions: question.instructions ?? null,
										criteria: question.criteria
									})
					};
				case 'choice':
					return {
						name,
						type: 'choice',
						instructions,
						choices: Object.entries(question.criteria).map(([value, description]) => ({
							value,
							description: entryText(description)
						}))
					};
				case 'score':
					return {
						name,
						type: 'score',
						instructions,
						levels: question.criteria.map((description, index) => ({
							label: String(index),
							description: entryText(description)
						}))
					};
			}
		})
	};
}
function openAiDecisionWire(response: typeof OpenAiDecisionResponse.Type) {
	return {
		provider: response.model,
		usage: response.usage,
		answers: Object.fromEntries(
			response.answers.map((answer) => {
				if (answer.type === 'refusal')
					throw new FacilityFailure({
						kind: 'invalid',
						message: `System 1 refused question '${answer.name}'`
					});
				if (answer.type === 'predicate') return [answer.name, { noul: answer.probability }];
				const probabilities = Object.fromEntries(
					answer.probabilities.map(({ value, probability }) => [String(value), probability])
				);
				return [
					answer.name,
					answer.type === 'choice'
						? { choice: answer.choice, confidence: answer.confidence, probabilities }
						: { score: answer.score, confidence: answer.confidence, probabilities }
				];
			})
		)
	};
}
/** The answer of a question that offers one option or level, which no provider is asked. */
const onlyAnswer = (question: Question): DecisionAnswer | undefined => {
	if (question.type === 'noul') return undefined;
	const [only, ...others] =
		question.type === 'choice'
			? Object.keys(question.criteria)
			: question.criteria.map((_, at) => String(at));
	return only === undefined || others.length > 0
		? undefined
		: responseOf(question, { probabilities: { [only]: 1 } });
};
/**
 * System 1 over an HTTP decisions API (OpenRouter's or OpenAI's format), bearer-authenticated. Provider refusals and
 * HTTP errors fail as facility failures; the call is bounded by `timeout_ms` (default 3 s).
 */
export function decisions_system_1(config: DecisionsApiConfig, options: HttpOptions = {}): System1 {
	const Response = Schema.Struct({
		id: Schema.optionalKey(Schema.String),
		model: Schema.optionalKey(Schema.String),
		answers: Schema.Record(Schema.String, Schema.Json),
		usage: Schema.optionalKey(
			Schema.Struct({
				cost: Schema.optionalKey(Schema.Number),
				input_tokens: Schema.optionalKey(Schema.Number),
				output_tokens: Schema.optionalKey(Schema.Number)
			})
		),
		provider: Schema.optionalKey(Schema.String)
	});
	return {
		maxChoices: DECISION_LIMITS.max_choices,
		ask: Effect.fn('Decisions.httpAsk')(
			function* (request, chosen?: string) {
				const model = chosen ?? config.model;
				const media = yield* decision_images(request.state);
				const known: Record<string, DecisionAnswer> = {},
					questions: Record<string, Question> = {};
				for (const [id, question] of Object.entries(request.questions)) {
					const only = onlyAnswer(question);
					if (only === undefined) questions[id] = question;
					else known[id] = only;
				}
				if (Object.keys(questions).length === 0)
					return { answers: known, cost_usd: 0, provider: model, model };
				const asked: DecisionRequest = { state: request.state, questions };
				if (
					config.format === 'openai' &&
					Object.keys(questions).length > DECISION_LIMITS.openai_max_questions
				)
					return yield* FacilityFailure.invalid('OpenAI Decisions accepts at most 400 questions');
				const payload = (
					config.format === 'openai' ? openAiDecisionRequest : openRouterDecisionRequest
				)(asked, model, media);
				const body = yield* HttpClientRequest.bodyJson(
					HttpClientRequest.post(config.url, {
						headers: {
							authorization: `Bearer ${config.api_key}`,
							'content-type': 'application/json'
						}
					}),
					payload
				).pipe(Effect.mapError(Port.failure('sys_1')));
				const response = yield* HttpClient.execute(body).pipe(
					Effect.mapError(Port.failure('sys_1'))
				);
				if (response.status >= 400) {
					const text = yield* response.text.pipe(Effect.mapError(Port.failure('sys_1')));
					const refusal = refusal_of(response.status, text);
					return yield* Effect.fail(
						refusal ??
							new FacilityFailure({
								kind: 'upstream',
								message: `decisions: ${response.status} ${text.slice(0, 200)}`
							})
					);
				}
				const wire = yield* (
					config.format === 'openai'
						? HttpClientResponse.schemaBodyJson(OpenAiDecisionResponse)(response).pipe(
								Effect.flatMap((native) =>
									Effect.try({
										try: () => openAiDecisionWire(native),
										catch: Port.failure('sys_1')
									})
								),
								Effect.flatMap(Schema.decodeUnknownEffect(Response))
							)
						: HttpClientResponse.schemaBodyJson(Response)(response).pipe(
								Effect.map((native) => ({
									...native,
									answers: Object.fromEntries(
										Object.keys(questions).flatMap((id, n) => {
											const answer = native.answers[`q${n}`];
											return answer === undefined ? [] : [[id, answer] as const];
										})
									)
								}))
							)
				).pipe(Effect.mapError(Port.failure('sys_1')));
				const { answers, ...rest } = yield* decodeProviderAnswers(asked, wire.answers, 'declared', {
					cost_usd: wire.usage?.cost ?? 0,
					provider: wire.provider ?? model,
					model: wire.model ?? model,
					...(wire.id === undefined ? {} : { call: wire.id }),
					tokens: { input: wire.usage?.input_tokens ?? 0, output: wire.usage?.output_tokens ?? 0 }
				});
				return { ...rest, answers: { ...answers, ...known } };
			},
			(effect) =>
				effect.pipe(
					provide_http(options),
					Port.call(
						'decisions',
						config.timeout_ms ?? DECISION_CALL_MS,
						'decisions did not answer within its wall'
					)
				)
		)
	};
}
/** System 1 over a chat model's structured output: each question becomes a probability object in one JSON-schema answer. */
export function structured_system_1(infer: OpenAiChat, configured: string): System1 {
	return {
		ask: Effect.fn('Decisions.structuredAsk')(function* (request, chosen?: string) {
			const model = chosen ?? configured;
			const media = yield* decision_images(request.state);
			const entries = Object.entries(request.questions);
			const fields = Object.fromEntries(
				entries.map(([id, question]) => [
					id,
					question.type === 'noul'
						? Schema.Struct({ noul: Probability })
						: Schema.Struct({
								probabilities: Schema.Struct(
									Object.fromEntries(
										(question.type === 'choice'
											? Object.keys(question.criteria)
											: question.criteria.map((_, index) => String(index))
										).map((key) => [key, Probability])
									)
								)
							})
				])
			);
			const responseSchema = Schema.Struct(fields);
			const output = yield* Effect.try({
				try: () => model_schema(responseSchema, true),
				catch: Port.failure('sys_1')
			}).pipe(
				Effect.flatMap((schema) =>
					Schema.decodeUnknownEffect(Schema.Json)(schema).pipe(
						Effect.mapError(Port.failure('sys_1'))
					)
				)
			);
			const events = yield* Stream.runCollect(
				infer({
					model,
					system:
						'Answer each question independently from the state alone. Return JSON probabilities for every option or level.',
					messages: [
						{
							role: 'user',
							content:
								media.images.length === 0
									? JSON.stringify(request)
									: [
											{ type: 'text', text: JSON.stringify({ ...request, state: media.text }) },
											...media.images.flatMap((image, n) => [
												{ type: 'text', text: `image-${n + 1}` },
												image
											])
										]
						}
					],
					output
				})
			);
			const response = events.findLast(
				(event): event is Extract<AiEvent, { _tag: 'Response' }> => event._tag === 'Response'
			)?.response;
			if (response === undefined)
				return yield* Effect.fail(
					new FacilityFailure({
						kind: 'upstream',
						message: 'the model stream ended without a response'
					})
				);
			const decoded = yield* Schema.decodeUnknownEffect(responseSchema)(response.content).pipe(
				Effect.mapError(Port.failure('sys_1'))
			);
			return yield* decodeProviderAnswers(request, decoded, 'distribution', {
				cost_usd: response.usage.cost ?? 0,
				provider: response.usage.provider ?? model,
				model,
				...(response.usage.call === undefined ? {} : { call: response.usage.call }),
				tokens: { input: response.usage.input, output: response.usage.output }
			});
		})
	};
}
