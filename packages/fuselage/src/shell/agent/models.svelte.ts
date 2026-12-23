import { Effect } from 'effect';
import type { AgentModels } from '../api-types.ts';
import type { PanelActs } from './acts.svelte.ts';
import type { OpenConversation } from './open-conversation.svelte.ts';
import type { AgentProps } from './props.ts';

/** The host's models, and the one the open conversation runs on. */
export class ModelChoice {
	readonly #props: AgentProps;
	readonly #acts: PanelActs;
	readonly #open: OpenConversation;
	#offered = $state.raw<
		Pick<typeof AgentModels.Type, 'models' | 'mcp'> & { default: string | null }
	>({
		models: [],
		default: null,
		mcp: []
	});
	/** Picked for a conversation that does not exist yet; an open one's model is its own. */
	picked = $state<string | null>(null);

	constructor(props: AgentProps, acts: PanelActs, open: OpenConversation) {
		this.#props = props;
		this.#acts = acts;
		this.#open = open;
	}

	readonly read = Effect.suspend(() => this.#props.api.agent.models()).pipe(
		Effect.map((offered) => {
			this.#offered = offered;
		})
	);
	/** Whether there is a choice at all. */
	get several(): boolean {
		return this.#offered.models.length > 1;
	}
	/** The connected MCP servers this member may use. */
	get connectors(): (typeof AgentModels.Type)['mcp'] {
		return this.#offered.mcp;
	}
	/** A conversation on a class (`default`) shows the host's default. */
	readonly chosen = $derived.by(() => {
		const { models, default: standard } = this.#offered;
		return (
			[this.#open.current?.model ?? this.picked ?? standard, standard].find((id) =>
				models.some((model) => model.id === id)
			) ?? null
		);
	});
	/** By label, grouped by provider. */
	readonly options = $derived.by(() =>
		this.#offered.models
			.toSorted(
				(a, b) =>
					(a.provider ?? '').localeCompare(b.provider ?? '') || a.label.localeCompare(b.label)
			)
			.map((model) => ({
				value: model.id,
				label: model.label,
				keywords: model.id,
				...(model.provider === undefined ? {} : { group: model.provider })
			}))
	);
	readonly label = (id: string): string =>
		this.#offered.models.find((model) => model.id === id)?.label ?? id;
	readonly pick = (model: string | null): void => {
		if (model === null) return;
		if (this.#open.id === null) this.picked = model;
		else this.#acts.act(this.#props.api.agent.set_model(this.#open.id, model));
	};
}
