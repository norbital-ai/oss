// One claimed turn: Effect runtime service shell around the pure `TurnState` state machine (`turn-machine.kernel.ts`).
import { Context, type Effect, type FiberSet, type PubSub } from 'effect';
import type { AiRequest } from '@norbital-ai/host-api';
import type { Authority } from '../contracts.ts';
import type { EnvoySpec } from '../envoys/spec.ts';
import type { EngineError } from '../errors.ts';
import type { makeParking } from '../parking.ts';
import type { Drivers, Logs } from '../ports.ts';
import type { TurnResult } from '../services.ts';
import type { AgentConfig, DrainOptions } from './config.ts';
import type { Left } from './lifecycle.kernel.ts';
import type { McpConnections } from './mcp.ts';
import type { AgentStore } from './messages.ts';
import type { Queue as AgentMessageQueue } from './queue.ts';
import type { As, ConversationRow, MessageRow } from './schema.ts';
import type { Jobs, JobLine } from './tools/jobs.ts';
import type { Catalogue, ToolContext, Validators } from './tools/types.ts';
import { TurnState } from './turn-machine.kernel.ts';

export { TurnState, type Streamer } from './turn-machine.kernel.ts';

/** What every turn and confirmed call of one agent engine shares. */
export type AgentRuntime = {
	readonly config: AgentConfig;
	readonly drivers: Drivers['Service'];
	readonly logs: Logs['Service'];
	readonly workspaceSkills: ToolContext['skills'];
	readonly resolve: (as: As) => Effect.Effect<Authority | null, EngineError>;
	readonly store: AgentStore;
	readonly queue: AgentMessageQueue;
	/** Where sub-agents, wakes and jobs run that outlive the turn that started them. */
	readonly detached: FiberSet.FiberSet<unknown, never>;
	readonly watched: Set<string>;
	readonly reading: Set<string>;
	readonly validators: Validators;
	readonly reports: PubSub.PubSub<string>;
	readonly steer: (
		conversation: string,
		as: As | null,
		lines: readonly JobLine[]
	) => Effect.Effect<void>;
	readonly kick: (id: string) => Effect.Effect<void>;
	readonly drain: (id: string, options?: DrainOptions) => Effect.Effect<TurnResult, EngineError>;
	readonly stop: (id: string) => Effect.Effect<void, EngineError>;
};
export type TurnRuntime = AgentRuntime & {
	readonly manifestHash: string;
	readonly stepping: ReturnType<typeof makeParking>;
};

/** A turn's result, and how it left its conversation. */
export type TurnEnd = TurnResult & { readonly left: Left };

/** What a turn's or a confirmed call's tools run on, open until its scope closes. */
export type Attended<A extends AgentRuntime = AgentRuntime> = {
	readonly agent: A;
	/** The conversation, and the turn that holds it. */
	readonly id: string;
	readonly turn: string;
	readonly state: TurnState;
	readonly mcp: Pick<McpConnections, 'tools' | 'call'>;
	readonly work: Jobs;
};
/** The claimed turn, for everything its steps run. */
export class Turn extends Context.Service<
	Turn,
	Attended<TurnRuntime> & {
		/** What the cards that closed unanswered as the turn began would have done. */
		readonly closed: readonly string[];
		readonly onWrite: DrainOptions['onWrite'];
	}
>()('fuselage/Turn') {}

/** Whom a step serves, once its sender is resolved. */
export type Served = {
	readonly conv: ConversationRow;
	readonly sender: As;
	readonly authority: Authority;
	/** The envoy whose conversation this is. */
	readonly envoy: EnvoySpec | undefined;
	/** A public envoy's or an external member's turn: the external brief, and no view of the workspace's source. */
	readonly external: boolean;
	/** The transcript as the step opened. */
	readonly rows: readonly MessageRow[];
};
/** What a step's model calls and tool calls work with. */
export type Step = Served & {
	readonly ctx: ToolContext;
	readonly toolset: Catalogue;
	/** `rows` as the model reads them (`projection`). */
	readonly shown: readonly MessageRow[];
	/** What every request of the step opens with, so the provider's cache serves it. */
	readonly prefix: Omit<AiRequest, 'messages'>;
	/** The model's own context window, never a smaller host budget. */
	readonly window: number;
};
