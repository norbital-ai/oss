import { Effect, Option, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { AiModel } from '@norbital-ai/host-api';
import { jsonApi } from '../transport.ts';
import { is_open_router } from './chat.ts';
import type { Endpoint } from './embeddings.ts';

const Model = Schema.Struct({
	id: Schema.NonEmptyString,
	name: Schema.optionalKey(Schema.String),
	context_length: Schema.optionalKey(Schema.Number),
	architecture: Schema.optionalKey(
		Schema.Struct({
			input_modalities: Schema.optionalKey(Schema.Array(Schema.String)),
			output_modalities: Schema.optionalKey(Schema.Array(Schema.String))
		})
	),
	supported_parameters: Schema.optionalKey(Schema.Array(Schema.String)),
	/** USD per token as decimal strings; a router answers `-1` (its price varies by the model it picks). */
	pricing: Schema.optionalKey(
		Schema.Struct({
			prompt: Schema.optionalKey(Schema.String),
			completion: Schema.optionalKey(Schema.String),
			input_cache_read: Schema.optionalKey(Schema.String)
		})
	)
});
type Model = typeof Model.Type;
export type ModelCatalogue = {
	readonly chat: readonly Model[];
	readonly embeddings: readonly Model[];
	readonly unread: boolean;
	/** The routing slugs of the providers that stop, and stop billing, when a stream is cancelled; empty off OpenRouter. */
	readonly cancellable: readonly string[];
	/** The agent-capable chat models a `cancellable` provider serves; every agent-capable one off OpenRouter. */
	readonly stoppable: ReadonlySet<string>;
};
const Listing = Schema.Struct({ data: Schema.Array(Model) });
const Endpoints = Schema.Struct({
	data: Schema.Struct({
		endpoints: Schema.Array(Schema.Struct({ tag: Schema.optionalKey(Schema.String) }))
	})
});
const Providers = Schema.Struct({
	data: Schema.Array(Schema.Struct({ name: Schema.String, slug: Schema.String }))
});
/** OpenRouter publishes which providers cancel nowhere but this page: no routing filter or listing carries it. */
const CANCELLATION_PAGE = 'https://openrouter.ai/docs/api_reference/streaming.md';

/**
 * The page's "Supported" names, as the routing slugs of the providers OpenRouter lists, matched by name or slug on
 * letters and digits. A name OpenRouter no longer lists is dropped; a page without the heading yields none.
 */
const cancellable_providers = (
	page: string,
	providers: readonly { readonly name: string; readonly slug: string }[]
): readonly string[] => {
	const start = page.indexOf('**Supported**'),
		end = page.indexOf('**Not Currently Supported**', start);
	if (start < 0 || end < 0) return [];
	const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
	const names = new Set(
		page
			.slice(start, end)
			.split('\n')
			.flatMap((line) => /^[>\s]*\*\s+(.+)$/.exec(line)?.[1]?.split(',').map(key) ?? [])
			.filter((name) => name !== '')
	);
	return providers
		.filter((provider) => names.has(key(provider.name)) || names.has(key(provider.slug)))
		.map((provider) => provider.slug);
};

const usable = (model: Model) => {
	const input = model.architecture?.input_modalities ?? [];
	return (
		!/:(free|batch)$/.test(model.id) &&
		input.includes('text') &&
		input.includes('image') &&
		(model.architecture?.output_modalities ?? []).includes('text')
	);
};
const takes = (model: Model, ...parameters: readonly string[]) =>
	parameters.every((p) => (model.supported_parameters ?? []).includes(p));
const agentic = (model: Model) =>
	usable(model) &&
	takes(model, 'tools', 'tool_choice') &&
	model.context_length !== undefined &&
	Number.isSafeInteger(model.context_length) &&
	model.context_length > 0;

/**
 * Both provider lists are read once; an unavailable listing remains explicit for the modality check. On OpenRouter the
 * providers that cancel are read from its page, and each agent-capable model's endpoints against them: a model whose
 * endpoints do not answer is not stoppable, and an unreadable page leaves none stoppable and the listing unread.
 */
export const models = Effect.fn('OpenRouter.models')(function* (endpoint: Endpoint) {
	const call = jsonApi(
		endpoint.base_url,
		endpoint.api_key === undefined ? {} : { authorization: `Bearer ${endpoint.api_key}` }
	);
	const [chat, embeddings] = yield* Effect.all(
		['/models', '/embeddings/models'].map((path) =>
			call(Listing, 'GET', path).pipe(
				Effect.timeout('10 seconds'),
				Effect.tapCause(Effect.logWarning),
				Effect.option
			)
		),
		{ concurrency: 'unbounded' }
	);
	const listed = chat !== undefined && Option.isSome(chat) ? chat.value.data : [];
	const openRouter = is_open_router(endpoint.base_url);
	const [providers, page] = openRouter
		? yield* Effect.all(
				[
					call(Providers, 'GET', '/providers').pipe(
						Effect.timeout('10 seconds'),
						Effect.tapCause(Effect.logWarning),
						Effect.option
					),
					HttpClient.get(CANCELLATION_PAGE).pipe(
						Effect.flatMap(HttpClientResponse.filterStatusOk),
						Effect.flatMap((response) => response.text),
						Effect.timeout('10 seconds'),
						Effect.tapCause(Effect.logWarning),
						Effect.option
					)
				] as const,
				{ concurrency: 'unbounded' }
			)
		: [Option.none(), Option.none()];
	const cancellable =
		Option.isSome(providers) && Option.isSome(page)
			? cancellable_providers(page.value, providers.value.data)
			: [];
	const serves = new Set(cancellable);
	const stoppable = openRouter
		? yield* Effect.forEach(
				serves.size === 0 ? [] : listed.filter(agentic),
				(model) =>
					call(Endpoints, 'GET', `/models/${model.id}/endpoints`).pipe(
						Effect.timeout('10 seconds'),
						Effect.tapCause(Effect.logWarning),
						Effect.option,
						Effect.map((read) =>
							Option.isSome(read) &&
							read.value.data.endpoints.some((e) => serves.has(e.tag?.split('/')[0] ?? ''))
								? [model.id]
								: []
						)
					),
				{ concurrency: 16 }
			)
		: [listed.filter(agentic).map((model) => model.id)];
	return {
		chat: listed,
		embeddings: embeddings !== undefined && Option.isSome(embeddings) ? embeddings.value.data : [],
		unread:
			chat === undefined ||
			embeddings === undefined ||
			Option.isNone(chat) ||
			Option.isNone(embeddings) ||
			(openRouter && serves.size === 0),
		cancellable,
		stoppable: new Set(stoppable.flat())
	} satisfies ModelCatalogue;
});

const perMillion = (perToken: string | undefined) => {
	const n = Number(perToken);
	return perToken === undefined || !Number.isFinite(n) || n < 0
		? undefined
		: Number((n * 1_000_000).toPrecision(12));
};
/** A listed model as the panel shows it: OpenRouter's `Vendor: Name` splits into provider and label, its price per million tokens. */
const listed = (model: Model): AiModel => {
	const slash = model.id.indexOf('/'),
		name = model.name ?? (slash < 0 ? model.id : model.id.slice(slash + 1)),
		colon = name.indexOf(': '),
		input = perMillion(model.pricing?.prompt),
		output = perMillion(model.pricing?.completion),
		cached = perMillion(model.pricing?.input_cache_read);
	return {
		id: model.id,
		label: colon < 0 ? name : name.slice(colon + 2),
		...(colon >= 0
			? { provider: name.slice(0, colon) }
			: slash < 0
				? {}
				: { provider: model.id.slice(0, slash) }),
		...(model.context_length === undefined ? {} : { context: model.context_length }),
		...(input === undefined || output === undefined
			? {}
			: { price: { input, output, ...(cached === undefined ? {} : { cached }) } })
	};
};
/**
 * What a listing can run, by system: `sys_2` (the agent) takes text and images, answers text, calls tools, has a known
 * window and is served by a provider that stops when its reply is stopped; `sys_1` (structured decisions) takes text and
 * images and answers to a JSON schema. A model whose listing reports none of that is not offered; nor are `:free`
 * variants (their prompts may be logged) or `:batch` ones (no stream).
 */
export const ai_models = (catalogue: ModelCatalogue) => ({
	sys_1: catalogue.chat
		.filter((model) => usable(model) && takes(model, 'structured_outputs'))
		.map(listed),
	sys_2: catalogue.chat
		.filter((model) => agentic(model) && catalogue.stoppable.has(model.id))
		.map(listed)
});
