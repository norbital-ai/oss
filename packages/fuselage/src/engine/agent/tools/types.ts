import { Context, Effect, Schema, type SchemaAST } from 'effect';
import {
	type HostTool,
	type Ingested,
	type PortFailure,
	type SearchAnswer,
	type SearchRequest,
	type StudioRole,
	type ToolBehavior,
	type ToolView,
	type TypingPort,
	type WorkspacePort
} from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import type {
	AgentQuestion,
	NotificationChannels,
	SetNotificationPreferences
} from '../../../protocol/schema.ts';
import { MemoryScope, MemoryText } from '../../../protocol/shell-schemas.ts';
import { SETTINGS_OPS } from '../../../protocol/workspace-client.ts';
import type { Authority, Bindings } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import type { SkillSpec } from '../../manifest.ts';
import type { LogsShape } from '../../ports.ts';
import { NamedReadSchema } from '../../../protocol/read-request.ts';
import type { ToolAnswer } from '../ai.ts';
import type { NotifySubscription } from '../completion-notice.ts';
import type { PreferencesActor } from '../../notifications/preferences.ts';
import type { AgentEngine as Engine } from '../index.ts';
import type { McpConnections, McpTool } from '../mcp.ts';
import type { ModelListing } from '../models.ts';
import type { ConversationRow, FileRef, MessageRow, Receipt } from '../schema.ts';
import type { Jobs } from './jobs.ts';

/** A skill the agent may read and whose scripts it may run: its tree's listing, and each file's bytes by its path. */
export type Skill = SkillSpec & {
	readonly read: (path: string) => Effect.Effect<Uint8Array, EngineError | PortFailure>;
};

/** Reads a message's file through the host: an image's bytes go to the model; text answers as text; anything else is ingested. */
export type AttachmentPort = {
	read(file: Json): Effect.Effect<
		| Json
		| {
				mime: string;
				bytes: Uint8Array;
		  },
		EngineError | PortFailure
	>;
};

/** A file past this is read for its text alone: a long tender's scans would not fit one answer. */
export const TEXT_FIRST_BYTES = 16 * 1024 * 1024;

/** `describe_workspace`'s whole map is at most this many bytes; past it, items are named for a call with `names`. */
export const OVERVIEW_BYTES = 12_000;

export const VERBS = ['create', 'update', 'delete', 'import'] as const;
export const APPROVE = 'approvals.decide';
export const READ_LINES = 2000;
export const HIT_CHARS = 240;
export const LINE_CHARS = 2000;
export const PAGE_BYTES = 50 * 1024;
export const TAIL_LINES = 100;

/** Raw-schema validators by schema object, held by the engine that compiled them. */
export type Validators = WeakMap<object, (value: unknown) => Json | string>;

/**
 * Whom a conversation serves, fixed for its life: an in-app staff member, an in-app external member, a messaging
 * channel's sender, or a system agent's task. Each has one tool list, so a conversation's `tools[]` never changes; a
 * tool its step cannot use answers why.
 */
export type Audience = 'staff' | 'member' | 'channel' | 'system';

export type HostGives = { readonly source: boolean; readonly delegation: boolean };

export type Spec = { confirm?: true };

/** The catalogue note's lines by key: `skill:`, `model:`, `native:`, `automation:`, `sync:` (a file sync) and `mcp:`. */
export type CatalogueIndex = { readonly [key: string]: string };

/** The input's original turn survives takeover. The message identifies the exact running tool, and `made` lists the files it stored for the person, with the pictures it only looked at marked `seen`. */
export const CallOrigin = Context.Reference<
	{ readonly turn: string; readonly message: string; readonly made: FileRef[] } | undefined
>('fuselage/CallOrigin', { defaultValue: () => undefined });

/** The bytes beside the call a script makes, as its JSON names them (`{ $bin }`): those `given` with it, and those it `answered`. */
export const CallBytes = Context.Reference<
	{ readonly given: readonly Uint8Array[]; readonly answered: Uint8Array[] } | undefined
>('fuselage/CallBytes', { defaultValue: () => undefined });

/** A file in the turn's view, after the `call` that opened it; `name` tells the model what the picture shows. */
export type OpenedFile = {
	mime: string;
	bytes: Uint8Array;
	name?: string;
	id?: string;
	call?: string;
	/** An enlarged part of a picture that is in view whole. */
	part?: true;
};

// fuselage-check:allow flat-optional-bag -- mode is turn mode orthogonal to optional host ports and turn metadata
export type ToolContext = {
	engine: Engine;
	conv: ConversationRow;
	/** Live turns check for Stop at each dispatch. Confirmations claim the card separately. */
	beforeCall?: Effect.Effect<void, PortFailure>;
	authority: Authority;
	bindings: Bindings;
	turn: string;
	mode: 'agent' | 'plan';
	/** The person's own IANA zone when their client sent one (their clock). */
	tz?: string | undefined;
	/** The person's latest message (`HostToolContext.question`). */
	question?: string | undefined;
	/** Envoy turns have no confirmation card: a call that needs one is refused there. */
	inApp: boolean;
	/** Whether the person approved this exact call on a card it has not run since; a true answer uses the approval up. */
	approved: (name: string, input: Json) => boolean;
	/** Target seen at review, supplied by the stored card only. */
	reviewedRevision?: string | undefined;
	delegation: boolean;
	/** A sub-agent's turn: it reads and writes as the person does; plans, sub-agents, approvals and settings are its main agent's. */
	child: boolean;
	mcp: Pick<McpConnections, 'tools' | 'call'>;
	/** The host's runtime log (`logs`, `automation_runs { id }`). */
	logs: LogsShape;
	mcpTools: readonly McpTool[];
	host_tools: readonly HostTool[];
	attachments?: AttachmentPort | undefined;
	workspace?: WorkspacePort | undefined;
	/** The author's current working source; absent when this person authors nothing here. */
	draft?: WorkspacePort | undefined;
	/** The host's search over the caller's working tree; nothing back, the engine scans it itself. */
	search?: ((request: SearchRequest) => Promise<SearchAnswer | undefined>) | undefined;
	skills: { readonly [name: string]: Skill };
	/** The active envoys, one of which a sub-agent may be. */
	envoys: readonly { readonly id: string; readonly name: string }[];
	receipts: Receipt[];
	/** Whom the conversation serves: its fixed tool list. */
	audience: Audience;
	/** The ingests this engine is running: a restart leaves none, so one marked running elsewhere was cut short. */
	reading: Set<string>;
	validators: Validators;
	/** The host's ingest port (Norbital Convert): a file as HTML and its images. Absent: no document ingests. */
	ingest?:
		| ((
				file: { sha256: string; name: string; mime: string; key: string; size: number },
				read?: { readonly page?: number; readonly password?: string; readonly entry?: string }
		  ) => Effect.Effect<Ingested | { readonly unsupported: string }, PortFailure>)
		| undefined;
	/** What the last step's calls opened, for the next request alone. */
	files: OpenedFile[];
	/** The steps of this turn that looked closer (`ffmpeg`) at each input. */
	looks: Map<string, Set<string>>;
	jobs: Jobs;
	/** Resolved concrete model ID for OpenCode model-policy tool routing (`workspace_patch` vs `workspace_edit`+`workspace_write`). */
	model?: string | undefined;
	/** The host's typing port for Code Mode linting and pre-code type queries. */
	typeService?: TypingPort | undefined;
	setPlan(body: string): Effect.Effect<void, EngineError>;
	/** A sub-agent's question for its delegating agent: its turn ends on it, and the delegating agent's `task` `tell` resumes it. */
	ask(question: AgentQuestion): boolean;
	/** An instance's history, newest first before `before`. */
	messages(o: {
		limit: number;
		before?: number;
	}): Effect.Effect<readonly MessageRow[], EngineError>;
	/** The whole result of a call, cut in the transcript (`bound`) or not; `undefined` when no call here has it. */
	output(callId: string): Effect.Effect<Json | undefined, EngineError>;
	history(query: string, scope: 'this' | 'mine', limit: number): Effect.Effect<Json, EngineError>;
	/** Ends once input waits for this conversation: a `wait` gives way to it, so the step ends and the next takes it. */
	heard: Effect.Effect<void, EngineError>;
	/** Turns on `member`'s completion notice of this conversation (`notify_me`). */
	notify(member: string): Effect.Effect<NotifySubscription, EngineError>;
	/** Switches a notification channel for `actor` or another member they administer (`settings` op `notifications`); answers the member's channels. */
	preferences(
		actor: PreferencesActor,
		input: typeof SetNotificationPreferences.Type
	): Effect.Effect<NotificationChannels, EngineError>;
	/** The AI models the host lists: what an administrator's Assistant settings may pick (System 1's are `deciders`). */
	aiModels: Effect.Effect<{ readonly models: ModelListing; readonly deciders: ModelListing }>;
	subagent: {
		/** Starts a sub-agent of `agent` on `prompt`: its id, or why not. */
		start(o: {
			description: string;
			prompt: string;
			agent: string;
		}): Effect.Effect<{ id: string } | { error: string }, EngineError>;
		/** Sends a sub-agent `prompt`, which a running one takes at its next step: whether it was already working, or why not. */
		tell(
			task: string,
			prompt: string
		): Effect.Effect<{ running: boolean } | { error: string }, EngineError>;
		read(task: string): Effect.Effect<Json, EngineError>;
		/** This conversation's sub-agents, newest first: each one's id, title and status. */
		list(): Effect.Effect<Json, EngineError>;
		/** Whether an id is one of this conversation's sub-agents. */
		owns(task: string): Effect.Effect<boolean, EngineError>;
		stop(task: string): Effect.Effect<Json, EngineError>;
		/** How many of this conversation's sub-agents are working. */
		running(): Effect.Effect<number, EngineError>;
		/** Whether a sub-agent's report arrived here within `ms`. */
		report(ms: number): Effect.Effect<boolean, EngineError>;
	};
};

/** One catalogue tool as the loop treats it: who calls it, its Studio role and its behavior. */
export type AgentTool = {
	readonly name: string;
	readonly description: string;
	readonly input: Json;
	/** `direct`: the model's own call. `client`: what a member of a script's `ctx` runs, offered to the model by no other name. */
	readonly caller: 'direct' | 'client';
	readonly studio?: StudioRole;
	readonly behavior: ToolBehavior;
};

/** What a contributed tool carries besides its definition. */
export type ToolMeta = Pick<AgentTool, 'studio'> & {
	/** A host tool's `view` (`HostTool.view`): its own code, so its answer is decoded. */
	readonly view?: (input: Json) => unknown;
};

/** This step's offered tools and their decoded calls, run as the current actor. */
export type Catalogue = {
	/** The model's own tool calls (`tools[]`): the audience's direct tools and the host's. A script calls none of them. */
	readonly direct: readonly AgentTool[];
	/** The Code Mode API of this audience and host, for the system prompt: `ctx`, all a script calls. */
	readonly api: string;
	/** The catalogue note's lines by key (`catalogueNote`): skills, models, automations, file syncs and MCP servers. */
	readonly index: CatalogueIndex;
	/** The parts of `ctx` told on demand, by name, with the question whether a request takes each (`partsOf`). */
	readonly parts: { readonly [name: string]: string };
	/** What a first script would look up of these lines, for a request that `changes` something or only asks (`briefing`). */
	readonly briefing: (
		keys: readonly string[],
		changes: boolean
	) => Effect.Effect<readonly string[], EngineError>;
	/** Readies the type checker for this actor's scripts, which a first check would otherwise wait for. */
	readonly warm: Effect.Effect<void, PortFailure>;
	readonly presentation: (
		name: string,
		input: Json
	) => Pick<AgentTool, 'name' | 'studio' | 'behavior'> & {
		readonly input: Json;
		/** How a host tool's call reads in the panel (`HostTool.view`), decoded; none for a native tool. */
		readonly view?: ToolView;
	};
	/** A refused input (closed: an unknown key is a wrong call) or a failure is the model's answer, never the turn's. */
	readonly run: (name: string, input: unknown, callId: string) => Effect.Effect<ToolAnswer>;
};

export type ToolPolicy = {
	readonly audiences?: readonly Audience[];
	readonly child?: false;
	readonly needs?: 'source' | 'delegation';
};

export type ToolDefinition<A> = Pick<
	AgentTool,
	'name' | 'description' | 'input' | 'caller' | 'behavior'
> &
	ToolPolicy & {
		readonly decode: (
			input: unknown,
			options?: SchemaAST.ParseOptions
		) => Effect.Effect<A, Schema.SchemaError>;
	};

export type AddTool = <A>(
	definition: ToolDefinition<A>,
	handler: (input: A, callId: string) => Effect.gen.Return<ToolAnswer, EngineError | PortFailure>,
	meta?: ToolMeta
) => void;

/** What `read` needs: the engine's reads, as `authority` at `bindings`. */
export type ReadToolContext = {
	engine: Pick<Engine, 'manifest' | 'read'>;
	authority: Authority;
	bindings: Bindings;
};

/** JSON tool parameters spell every value kind so model routers retain arrays and records. */
export const ToolJson: Schema.Codec<Json> = Schema.suspend(() =>
	Schema.Union([
		Schema.Null,
		Schema.Boolean,
		Schema.Number.check(Schema.isFinite()),
		Schema.String,
		Schema.Array(ToolJson),
		Schema.Record(Schema.String, ToolJson)
	])
).annotate({ identifier: 'ToolJson' });

/** Decoding that refuses an unknown key anywhere in the input: a misplaced key is a wrong call, not one to drop. */
export const CLOSED: SchemaAST.ParseOptions = { onExcessProperty: 'error' };

/** The same atomic write map a page or server body submits. */
export const WriteInput = Schema.Struct({
	acts: Schema.Record(Schema.String, ToolJson),
	key: Schema.optionalKey(Schema.NonEmptyString)
});

/** One start's input, or a list of them: a job starts one run for each. */
export const RunInput = Schema.Struct({ automation: Schema.String, input: ToolJson });

/**
 * A `settings` call: the person's own `notifications`, or one of the Settings page's operations (`SettingsOp`) with that
 * page's input, which an administrator's Norbius may make on a card: never a secret, an API key, or a spending limit.
 * Member updates are `ctx.update.sys_user`.
 */
export const SettingsInput = Schema.Struct({
	op: Schema.Literals(SETTINGS_OPS),
	input: Schema.optionalKey(ToolJson)
});

/** `MemoryText`, its longest lengths on the text as it is sent: the JSON Schema of a trimmed one does not show them. */
const MemoryTitle = {
	scope: MemoryScope,
	title: Schema.String.check(Schema.isMaxLength(120)).pipe(Schema.decodeTo(MemoryText.title))
};
const MemoryWords = Schema.String.check(Schema.isMaxLength(2000)).pipe(
	Schema.decodeTo(MemoryText.text)
);
/** A date (`YYYY-MM-DD`, the whole day in the workspace's zone) or an instant. */
const MemoryWhen = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/, {
		expected: 'a YYYY-MM-DD date or an ISO instant'
	})
).annotate({ description: 'YYYY-MM-DD or an ISO instant' });
const MemoryRange = Schema.Struct({
	from: Schema.optionalKey(MemoryWhen),
	to: Schema.optionalKey(MemoryWhen)
});
/** Norbius's memory: keep notes (one under an existing title replaces it), drop them by title, or look them up (the newest, asked for nothing). */
export const MemoryInput = Schema.Struct({
	save: Schema.optionalKey(
		Schema.Array(Schema.Struct({ ...MemoryTitle, text: MemoryWords })).check(Schema.isMaxLength(10))
	),
	forget: Schema.optionalKey(
		Schema.Array(Schema.Struct(MemoryTitle)).check(Schema.isMaxLength(10))
	),
	search: Schema.optionalKey(Schema.String),
	created: Schema.optionalKey(MemoryRange),
	updated: Schema.optionalKey(MemoryRange)
});

export const Decide = Schema.Struct({
	revision: Schema.Int,
	request_id: Schema.String,
	decision: Schema.Literals(['approve', 'reject', 'request_changes', 'withdraw']),
	reason: Schema.optionalKey(Schema.String)
});

const ReadOptions = (() => {
	const { order_by: _orderBy, aggregate, ...fields } = NamedReadSchema.fields;
	return Schema.Struct({
		...fields,
		order_by: Schema.optionalKey(ToolJson),
		aggregate: Schema.optionalKey(
			Schema.Struct({ ...aggregate.schema.fields, by: Schema.optionalKey(ToolJson) })
		)
	});
})();
export const ReadInput = Schema.Struct({ model: Schema.String, read: ReadOptions });
