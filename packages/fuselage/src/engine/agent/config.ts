// What an agent engine is built from: the engine's own services, and what a host adds to every agent.
import { Context, type Effect, type PubSub } from 'effect';
import type {
	AgentPorts,
	HostTool,
	TaskEnd,
	TypingPort,
	WorkspacePort
} from '@norbital-ai/host-api';
import type { AuditShape } from '../audit.ts';
import type { Authority, Bindings } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import type { IdentityHost } from '../identity/session.ts';
import type { Credentials } from '../integrations/credentials.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Ai, Bundler, Convert, Files, Geo, GuestIsolates, Http, Images } from '../ports.ts';
import type {
	ApprovalsShape,
	AutomationsShape,
	CallablesShape,
	LiveShape,
	ReadsShape,
	RunsShape,
	TurnResult
} from '../services.ts';
import type { As, MessageRow, Receipt } from './schema.ts';
import type { AttachmentPort, ToolContext } from './tools.ts';

export type AgentEngine = {
	identity?: IdentityHost | undefined;
	manifest: EngineManifest;
	db: TenantDbShape;
	live: LiveShape;
	/** The workspace's AI under its administrator's caps: what a memory lookup embeds its question with. */
	ai: Ai['Service'];
	/** Wakes the host for work queued at `at`, as a memory change queues its embedding and upkeep runs. */
	announce: (at: string) => Effect.Effect<void>;
	calls: CallablesShape;
	automations: AutomationsShape;
	read: ReadsShape['run'];
	/** The administrator audit trail, where the host keeps one: the `audit` tool. */
	audit?: AuditShape | undefined;
	approvals: ApprovalsShape;
	files?: Files['Service'] | undefined;
	images?: Images['Service'] | undefined;
	/** The host's converter: the `convert` and `ffmpeg` tools, and its ingest port `read_file`. */
	convert?: Convert['Service'] | undefined;
	/** Run ends as they are written (`RunEnds`): a run the agent started is a job that ends with it. */
	runEnds?: PubSub.PubSub<readonly string[]> | undefined;
	/** Stops a run (`ctx.runs.stop`), once the queue is up. */
	stopRun?: RunsShape['stop'] | undefined;
	/** Fresh guest isolates for `run_js`, and the outbound HTTP a granted script's `http` makes. */
	guest?: GuestIsolates['Service'] | undefined;
	http?: Http['Service'] | undefined;
	/** The host's confined bundler: `run_js` runs a skill's file only where there is one. */
	bundler?: Bundler['Service'] | undefined;
	/** The integration instances' sealed credentials: a host tool's request through the actor's connection. */
	credentials?: Credentials | undefined;
	/** Non-fatal hook checked when a chat turn records AI spend. */
	onAiSpend?: Effect.Effect<void> | undefined;
	bulletinEnded?: ((end: TaskEnd) => Effect.Effect<boolean, EngineError>) | undefined;
};

export type DrainOptions = {
	force?: boolean | undefined;
	receipts?: readonly Receipt[] | undefined;
	files?: ToolContext['files'] | undefined;
	onWrite?: ((row: MessageRow) => Effect.Effect<unknown, EngineError>) | undefined;
};

export class AgentDrains extends Context.Service<
	AgentDrains,
	{
		readonly drain: (
			conversation: string,
			options?: DrainOptions
		) => Effect.Effect<TurnResult, EngineError>;
	}
>()('fuselage/AgentDrains') {}

/** The agent's host parts (`AgentPorts`), and what the release binds beside them. */
export type AgentConfig = AgentPorts & {
	engine: AgentEngine;
	ai?: Ai['Service'];
	bindings: Effect.Effect<Bindings>;
	/** A message's authority; default: members from `sys_user`, public senders and policy sets by the manifest. */
	resolve?: (as: As) => Effect.Effect<Authority | null, EngineError>;
	attachments?: AttachmentPort;
	media: { files: Files['Service']; images: Images['Service'] };
	geocoder?: Geo['Service'];
	/** The published source used when there is no authoring tree; a host reads it from the artifact (`workspace_files`). */
	workspace?: WorkspacePort;
	/** The isolated fleet browser, admitted under the actor's tool capabilities independently of web UI authoring. */
	browser_tools?: readonly HostTool[];
	/**
	 * A linked chat shows the assistant typing (`on`) from the turn's first step until its first reply, refreshed every
	 * TYPING_REFRESH_MS; a turn that ends without one stops it. Absent where nothing is linked (an in-app conversation).
	 */
	typing?: ((integration: string, thread: string, on: boolean) => Effect.Effect<void>) | undefined;
	/** The workspace's skill files (the artifact's `skills/<name>/`, `skill_files`): a file run reads its tree here. */
	skill_files?: (skill: string, path: string) => Promise<Uint8Array>;
	/** A host call that has not answered by then becomes a background job (default 30 s). */
	host_inline_ms?: number;
	/** The deadlines port's `announce` for this scope: a recovery run's due time. */
	announce?: (at: string) => Effect.Effect<void>;
	/** Context windows by model class; default 200,000 tokens. */
	windows?: {
		readonly [modelClass: string]: number;
	};
	wall_ms?: number;
	/** The host's unified TypeScript 7 typing port for Code Mode linting and pre-code type queries. */
	typeService?: TypingPort;
	/** The host's `AgentPorts.turns`: told how many turns run, it keeps the generation open while any does. */
	turns?: (running: number) => void;
};

/** What the host adds to every agent (its tools, skills, draft source). */
export type AgentHostConfig = Omit<
	AgentConfig,
	'engine' | 'ai' | 'bindings' | 'announce' | 'media'
> & { readonly nativeFeedback?: boolean };
