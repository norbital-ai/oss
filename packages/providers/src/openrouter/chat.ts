import { Port, type OpenAiChat } from '@norbital-ai/host-api';
import { open_ai_chat, session_of, type OpenAiChatConfig } from '../openai/index.ts';
import { Array as EffectArray, Effect, Fiber, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

export { session_of };

const OPENROUTER_RECONCILE_MS = 1_500;
const OpenRouterGeneration = Schema.Struct({
	data: Schema.optional(
		Schema.Struct({
			total_cost: Schema.optional(Schema.NullOr(Schema.Number))
		})
	),
	total_cost: Schema.optional(Schema.NullOr(Schema.Number))
});
const decodeOpenRouterGeneration = Schema.decodeUnknownEffect(
	Schema.fromJsonString(OpenRouterGeneration)
);

const reconcileOpenRouterCost =
	(baseUrl: string, credential: string | undefined) =>
	(generationId: string): Effect.Effect<number | undefined, never, HttpClient.HttpClient> =>
		Effect.gen(function* () {
			const queryReq = HttpClientRequest.get(
				`${baseUrl}/generation?id=${encodeURIComponent(generationId)}`,
				{
					headers:
						credential === undefined ? {} : { authorization: `Bearer ${credential}` }
				}
			);
			const fetchCost = Effect.gen(function* () {
				const genRes = yield* HttpClient.execute(queryReq);
				if (genRes.status < 200 || genRes.status >= 300) return undefined;
				const raw = yield* genRes.text;
				const decoded = yield* decodeOpenRouterGeneration(raw);
				const exact = decoded.data?.total_cost ?? decoded.total_cost;
				return typeof exact === 'number' && Number.isFinite(exact) && exact >= 0
					? exact
					: undefined;
			});
			const child = yield* Effect.forkDetach(Effect.interruptible(fetchCost));
			return yield* Fiber.join(child).pipe(
				Port.call('ai.generation', OPENROUTER_RECONCILE_MS),
				Effect.onError(() => Fiber.interrupt(child))
			);
		}).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.catch(() => Effect.succeed(undefined))
		);

type DeepSeekRouting = {
	readonly provider?: {
		readonly only: readonly string[];
		readonly sort: 'latency';
		readonly require_parameters: true;
	};
};

export const is_open_router = (endpoint: string): boolean => {
	try {
		const host = new URL(endpoint).hostname.toLowerCase();
		return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
	} catch {
		return false;
	}
};

/**
 * OpenRouter sorts once and the conversation stays, subject to the account's privacy policy. `only` holds the DeepSeek
 * providers whose prompt cache read 99 to 100% across a conversation (others read 25 to 80%, or serve a stale context, or drop
 * tool arguments), `sort` takes the fastest on the first step, and `session_id` keeps every later step there, where its
 * prefix and cached price are, moving only if that provider fails.
 */
const deep_seek_routing = (model: string): DeepSeekRouting =>
	model.startsWith('deepseek/')
		? {
				provider: {
					only: ['together', 'relace/fast', 'deepinfra/fp8', 'baseten'],
					sort: 'latency',
					require_parameters: true
				}
			}
		: {};

/** Provider routing uses the resolved model, including a catalog id chosen instead of a configured class. */
export const open_router_chat =
	(config: OpenAiChatConfig, options: Parameters<typeof open_ai_chat>[1] = {}): OpenAiChat =>
	(request) => {
		const model = config.models[request.model] ?? request.model;
		const openRouter = is_open_router(config.endpoint);
		const baseUrl = config.endpoint.replace(/\/$/, '');
		const routing = openRouter ? deep_seek_routing(model) : {};
		const configured = config.body?.['provider'];
		const preferences =
			typeof configured === 'object' &&
			configured !== null &&
			!EffectArray.isArray<typeof configured>(configured)
				? configured
				: {};
		const { reasoning_effort, ...restRequest } = request;
		return open_ai_chat(
			{
				...config,
				models: {},
				...(openRouter && config.reconcileCost === undefined
					? { reconcileCost: reconcileOpenRouterCost(baseUrl, config.credential) }
					: {}),
				body: {
					...(openRouter && reasoning_effort !== undefined
						? { reasoning: { effort: reasoning_effort } }
						: {}),
					...config.body,
					...(openRouter && config.body?.['session_id'] === undefined
						? { session_id: session_of(request) }
						: {}),
					...(routing.provider === undefined
						? {}
						: {
								provider: { ...routing.provider, ...preferences }
							})
				}
			},
			options
		)(openRouter ? { ...restRequest, model } : { ...request, model });
	};
