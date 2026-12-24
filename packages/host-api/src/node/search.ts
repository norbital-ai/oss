import { randomUUIDv7 } from 'node:crypto';
import { Effect, Option, Schedule, Schema } from 'effect';
import { HttpClientRequest, type HttpClient } from 'effect/http';
import type { Json } from 'effect/Schema';
import type { HostTool, Run } from '../index.ts';

/** Default DeepSeek search API endpoint URL (results only, no model). */
export const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';

/** Maximum query length accepted by DeepSeek's search API, operators included. */
export const SEARCH_QUERY_CHARS = 128;

/** Maximum character length of each returned search result excerpt. */
export const SEARCH_EXCERPT_CHARS = 600;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 300;

const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

/** Input schema for the `web_search` tool (`query`, optional `count`, `sites`, `after`, and `before`). */
export const SearchInput = Schema.Struct({
	query: Schema.String.check(Schema.isMinLength(1)).annotate({
		description: `what to search for, the telling words first: sites, dates and query share ${SEARCH_QUERY_CHARS} characters, and the words past them are left off; quoted phrases and -site: work in it`
	}),
	count: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({
			description: 'results, default 8'
		})
	),
	sites: Schema.optionalKey(
		Schema.Array(Schema.String).annotate({ description: 'only these domains, e.g. ["gov.sg"]' })
	),
	after: Schema.optionalKey(IsoDate.annotate({ description: 'published after, YYYY-MM-DD' })),
	before: Schema.optionalKey(IsoDate.annotate({ description: 'published before, YYYY-MM-DD' }))
});

/** Decoded input for {@link deepseek_search} and {@link web_search_tool}. */
export type SearchInput = typeof SearchInput.Type;

/** Schema for one normalized, bounded web search result item returned to the model. */
export const SearchResultItem = Schema.Struct({
	title: Schema.String,
	url: Schema.String,
	site: Schema.optionalKey(Schema.String),
	date: Schema.optionalKey(Schema.String),
	excerpt: Schema.String
});

/** One normalized, bounded web search result item. */
export type SearchResultItem = typeof SearchResultItem.Type;

/** Schema for the normalized output of {@link deepseek_search}. */
export const SearchOutput = Schema.Struct({
	/** The words that were searched, where the query was shortened to fit. */
	searched: Schema.optionalKey(Schema.String),
	results: Schema.Array(SearchResultItem)
});

/** Normalized output of {@link deepseek_search}: deduplicated, bounded result items. */
export type SearchOutput = typeof SearchOutput.Type;

/** A refused or failed DeepSeek web search call; `retryable` marks transient failures (timeouts, 408, 429, 5xx, transport). */
export class SearchFailure extends Schema.TaggedError<SearchFailure>()('SearchFailure', {
	message: Schema.String,
	retryable: Schema.Boolean
}) {}

/** Retry policy for transient {@link SearchFailure} outcomes. */
export type DeepSeekSearchRetry = Readonly<{
	/** Maximum number of retry attempts after the initial request. */
	readonly times: number;
	/** Fixed delay between retries in milliseconds; defaults to `300`. */
	readonly delayMs?: number;
}>;

/** Configuration for {@link deepseek_search}. */
export type DeepSeekSearchOptions = Readonly<{
	/** DeepSeek search API endpoint URL; defaults to {@link DEEPSEEK_SEARCH_URL}. */
	readonly endpoint?: string;
	/** Bearer API credential for DeepSeek search. */
	readonly credential: string;
	/** Optional Effect `HttpClient` for executing requests; falls back to `globalThis.fetch` when omitted. */
	readonly client?: HttpClient.HttpClient;
	/** Per-attempt request timeout in milliseconds; defaults to `10_000`. */
	readonly timeoutMs?: number;
	/** Retry configuration for transient failures (`true` retries once after 300 ms; `false` or omitted disables retries). */
	readonly retry?: boolean | DeepSeekSearchRetry;
	/** Optional hook called once per billable HTTP 200 response containing at least one search result. */
	readonly onBillable?: (callId: string) => Effect.Effect<void, unknown>;
}>;

/** Configuration for {@link web_search_tool}, adding an optional host Effect {@link Run} executor. */
export type WebSearchToolOptions = DeepSeekSearchOptions &
	Readonly<{
		/** Optional host runtime executor for running the search Effect with an `AbortSignal`. */
		readonly run?: Run;
	}>;

const DeepSeekErrorBody = Schema.Struct({
	error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) }))
});

const DeepSeekResults = Schema.Struct({
	results: Schema.Array(
		Schema.Struct({
			title: Schema.optionalKey(Schema.NullOr(Schema.String)),
			url: Schema.String,
			site_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
			date: Schema.optionalKey(Schema.NullOr(Schema.String)),
			snippet: Schema.optionalKey(Schema.NullOr(Schema.String)),
			summary: Schema.optionalKey(Schema.NullOr(Schema.String))
		})
	)
});

const SEARCH_INPUT_JSON_SCHEMA: Json = Schema.decodeUnknownSync(Schema.Json)(
	Schema.toJsonSchemaDocument(SearchInput, { onExcessProperty: 'error' }).schema
);

const SEARCH_OUTPUT_JSON_SCHEMA: Json = Schema.decodeUnknownSync(Schema.Json)(
	Schema.toJsonSchemaDocument(SearchOutput).schema
);

const decodeSearchInputOption = Schema.decodeUnknownOption(SearchInput);
const decodeErrorBody = Schema.decodeUnknownEffect(DeepSeekErrorBody);
const decodeResults = Schema.decodeUnknownEffect(DeepSeekResults);

const describeError = (error: unknown): string => {
	if (error instanceof Error && error.message.length > 0) return error.message;
	if (error !== null && typeof error === 'object') {
		const message = Reflect.get(error, 'message');
		if (typeof message === 'string' && message.length > 0) return message;
	}
	if (typeof error === 'string' && error.length > 0) return error;
	return 'Internal Error';
};

/** The whole words of `query` that `room` holds; a quoted phrase cut in half is left off whole. */
const words_within = (query: string, room: number): string => {
	if (query.length <= room) return query;
	const end = query.lastIndexOf(' ', room),
		kept = query.slice(0, end > 0 ? end : Math.max(0, room));
	return (kept.split('"').length % 2 === 0 ? kept.slice(0, kept.lastIndexOf('"')) : kept).trimEnd();
};
/**
 * Formats a {@link SearchInput} into the DeepSeek query string: its words, as many as fit, then its `site:`, `after:` and
 * `before:` operators.
 */
export const format_search_query = (input: SearchInput): { readonly words: string; readonly query: string } => {
	const operators = [
			...(input.sites ?? []).map((site) => ` site:${site}`),
			...(input.after === undefined ? [] : [` after:${input.after}`]),
			...(input.before === undefined ? [] : [` before:${input.before}`])
		].join(''),
		words = words_within(input.query, SEARCH_QUERY_CHARS - operators.length);
	return { words, query: words + operators };
};

type DeepSeekRequestBody = Readonly<{
	readonly query: string;
	readonly count: number;
	readonly ori_question?: string;
}>;

/** Builds an Effectful DeepSeek web search function returning deduplicated, excerpt-bounded results. */
export const deepseek_search = (
	options: DeepSeekSearchOptions
): ((input: SearchInput, question?: string) => Effect.Effect<SearchOutput, SearchFailure>) => {
	const endpoint = options.endpoint ?? DEEPSEEK_SEARCH_URL;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const retry =
		options.retry === true
			? { times: 1, delayMs: DEFAULT_RETRY_DELAY_MS }
			: options.retry === false || options.retry === undefined
				? undefined
				: { times: options.retry.times, delayMs: options.retry.delayMs ?? DEFAULT_RETRY_DELAY_MS };
	const onBillable = options.onBillable;

	const send = (
		body: DeepSeekRequestBody
	): Effect.Effect<
		{ readonly status: number; readonly json: Effect.Effect<unknown, SearchFailure> },
		SearchFailure
	> => {
		if (options.client !== undefined) {
			const client = options.client;
			return HttpClientRequest.bodyJson(
				HttpClientRequest.post(endpoint, {
					headers: {
						authorization: `Bearer ${options.credential}`,
						'content-type': 'application/json'
					}
				}),
				body
			).pipe(
				Effect.mapError(
					(cause) => new SearchFailure({ message: `search failed: ${cause.message}`, retryable: false })
				),
				Effect.flatMap((request) =>
					client.execute(request).pipe(
						Effect.mapError(
							(cause) =>
								new SearchFailure({ message: `search failed: ${cause.message}`, retryable: true })
						)
					)
				),
				Effect.map((response) => ({
					status: response.status,
					json: response.json.pipe(
						Effect.mapError(
							(cause) =>
								new SearchFailure({
									message: `search answered invalid JSON: ${cause.message}`,
									retryable: false
								})
						)
					)
				}))
			);
		}
		return Effect.tryPromise({
			try: (signal) =>
				fetch(endpoint, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${options.credential}`,
						'content-type': 'application/json'
					},
					body: JSON.stringify(body),
					signal
				}),
			catch: (cause) => new SearchFailure({ message: `search failed: ${String(cause)}`, retryable: true })
		}).pipe(
			Effect.map((response) => ({
				status: response.status,
				json: Effect.tryPromise({
					try: () => response.json(),
					catch: (cause) =>
						new SearchFailure({
							message: `search answered invalid JSON: ${String(cause)}`,
							retryable: false
						})
				})
			}))
		);
	};

	return (input, question) => {
		const attempt = Effect.gen(function* () {
			const { words, query } = format_search_query(input);
			if (words === '')
				return yield* new SearchFailure({
					message: `sites and dates leave no room for the query in ${SEARCH_QUERY_CHARS} characters: name fewer sites`,
					retryable: false
				});
			const count = input.count ?? 8;
			const trimmedQuestion = question?.trim();
			const response = yield* send({
				query,
				count,
				...(trimmedQuestion === undefined || trimmedQuestion === ''
					? {}
					: { ori_question: trimmedQuestion.slice(0, SEARCH_QUERY_CHARS) })
			});
			if (response.status >= 400) {
				const refused = yield* response.json.pipe(
					Effect.flatMap((raw) => decodeErrorBody(raw)),
					Effect.tapError((error) =>
						Effect.logDebug(`search error response body decode failed: ${String(error)}`)
					),
					Effect.orElseSucceed(() => ({ error: undefined }))
				);
				const detail = refused.error?.message;
				return yield* new SearchFailure({
					message:
						detail === undefined || detail === ''
							? `search ${response.status}`
							: `search ${response.status}: ${detail}`,
					retryable: response.status === 408 || response.status === 429 || response.status >= 500
				});
			}
			const payload = yield* response.json;
			const parsed = yield* decodeResults(payload).pipe(
				Effect.mapError(
					() => new SearchFailure({ message: 'search answered an unknown shape', retryable: false })
				)
			);
			if (onBillable !== undefined && parsed.results.length > 0) {
				yield* onBillable(randomUUIDv7()).pipe(
					Effect.mapError(
						(cause) =>
							new SearchFailure({
								message: `search billing failed: ${describeError(cause)}`,
								retryable: false
							})
					)
				);
			}
			const seen = new Set<string>();
			return {
				...(words === input.query ? {} : { searched: words }),
				results: parsed.results
					.filter((result) => !seen.has(result.url) && seen.add(result.url))
					.slice(0, count)
					.map((result) => ({
						title: result.title ?? '',
						url: result.url,
						...(result.site_name ? { site: result.site_name } : {}),
						...(result.date ? { date: result.date.slice(0, 10) } : {}),
						excerpt: (result.summary ?? result.snippet ?? '').slice(0, SEARCH_EXCERPT_CHARS)
					}))
			} satisfies SearchOutput;
		});

		const timed = attempt.pipe(
			Effect.timeoutOrElse({
				duration: timeoutMs,
				orElse: () =>
					Effect.fail(
						new SearchFailure({
							message: `search did not answer in ${Math.round(timeoutMs / 1000)} seconds`,
							retryable: true
						})
					)
			})
		);

		return retry === undefined || retry.times <= 0
			? timed
			: timed.pipe(
					Effect.retry({
						times: retry.times,
						schedule: Schedule.spaced(`${retry.delayMs} millis`),
						while: (failure) => failure.retryable
					})
				);
	};
};

/** Creates a `web_search` {@link HostTool} backed by DeepSeek's search API; refusals return `{ error }` so the model can repair its call. */
export const web_search_tool = (options: WebSearchToolOptions): HostTool => {
	const search = deepseek_search(options);
	const run: Run = options.run ?? ((effect, runOptions) => Effect.runPromise(effect, runOptions));
	return {
		name: 'web_search',
		description:
			"Search the web. Answers the results: each one's title, url, site, date and excerpt.",
		input: SEARCH_INPUT_JSON_SCHEMA,
		output: SEARCH_OUTPUT_JSON_SCHEMA,
		caller: 'script',
		read_only: true,
		behavior: { data: true },
		view: (raw) => ({
			icon: 'lucide:search',
			verb: 'Searched the web',
			target: Option.getOrUndefined(decodeSearchInputOption(raw))?.query ?? ''
		}),
		call: (raw, context, signal) =>
			run(
				Effect.gen(function* () {
					const input = decodeSearchInputOption(raw);
					if (Option.isNone(input))
						return { error: 'web_search: give a query, and dates as YYYY-MM-DD.' };
					return yield* search(input.value, context.question).pipe(
						Effect.catch((failure) => Effect.succeed({ error: failure.message }))
					);
				}),
				{ signal }
			)
	};
};
