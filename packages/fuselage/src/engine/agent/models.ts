// Which models the host's providers offer, as the pickers list them.
import { Effect } from 'effect';
import type { AiModel } from '@norbital-ai/host-api';
import type { Ai } from '../ports.ts';

export const DEFAULT_MODEL = 'default';
export const NO_AI = 'the host provides no ai';

/** A provider's listed models and default, or why it could not list them: an outage is never an empty listing. */
export type ModelListing =
	| { readonly _tag: 'Listed'; readonly models: readonly AiModel[]; readonly default: string }
	| { readonly _tag: 'Unavailable'; readonly reason: string };

/** System 2's listing (`models`) and System 1's (`deciders`), each from its provider; a failure is logged and kept. */
export const modelListings = Effect.fn('Agents.listings')(function* (
	ai: Ai['Service'] | undefined
) {
	const listed = (listing: Ai['Service']['catalog'] | undefined): Effect.Effect<ModelListing> =>
		listing === undefined
			? Effect.succeed({ _tag: 'Unavailable', reason: NO_AI })
			: listing.pipe(
					Effect.map((l): ModelListing => ({ _tag: 'Listed', ...l })),
					Effect.tapCause(Effect.logWarning),
					Effect.catch((error) =>
						Effect.succeed<ModelListing>({ _tag: 'Unavailable', reason: error.message })
					)
				);
	return { models: yield* listed(ai?.catalog), deciders: yield* listed(ai?.deciders) };
});

/**
 * The model pickers' offer: System 2's listed models and default, else the classes the host maps, and System 1's
 * (`deciders`), else none. A listing that fails is logged and reads as that fallback.
 */
export const modelCatalog = Effect.fn('Agents.models')(function* (ai: Ai['Service'] | undefined) {
	const { models, deciders } = yield* modelListings(ai);
	return {
		...(models._tag === 'Listed'
			? { models: models.models, default: models.default }
			: { models: (ai?.models ?? []).map((id) => ({ id, label: id })), default: DEFAULT_MODEL }),
		deciders:
			deciders._tag === 'Listed'
				? { models: deciders.models, default: deciders.default }
				: { models: [], default: '' }
	};
});
