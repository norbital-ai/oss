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
import type { AgentQuestion, SetNotificationPreferences } from '../../../protocol/schema.ts';
import { MemoryScope, MemoryText } from '../../../protocol/shell-schemas.ts';
import type { Authority, Bindings } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import type { SkillSpec } from '../../manifest.ts';
import type { Geo, LogsShape } from '../../ports.ts';
import { LayerRequestSchema } from '../../../protocol/read-request.ts';
import type { ToolAnswer } from '../ai.ts';
import type { AgentEngine as Engine } from '../index.ts';
import type { McpSessions, McpTool } from '../mcp.ts';
import type { NotifyChannel, NotifySubscription } from '../messages.ts';
import type { ConversationRow, MessageRow, Receipt } from '../schema.ts';
import type { ModelListing } from '../shared.ts';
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

export type SourceSearch = (request: SearchRequest) => Promise<SearchAnswer | undefined>;

/** A file past this is read for its text alone: a long tender's scans would not fit one answer. */
export const TEXT_FIRST_BYTES = 16 * 1024 * 1024;

/** `describe_workspace`'s whole map is at most this many bytes; past it, items are named for a call with `names`. */
export const OVERVIEW_BYTES = 12_000;

export const VERBS = ['create', 'update', 'delete', 'import'] as const;
export const APPROVE = 'approvals.decide';
export const AUTOMATION = 'automation';
export const READ_LINES = 2000;
export const WHOLE_ROWS = 5;
export const ZOOMS = 3;
export const HIT_CHARS = 240;
export const LINE_CHARS = 2000;
export const PAGE_BYTES = 50 * 1024;
export const TAIL_LINES = 100;
export const GENERATED = /^migrations\/(?:snapshot|migrations\.lock|physical)\.json$/;
export const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export const REJECTED = {
	unsupported: 'providers take 1 to 64 of A-Z, a-z, 0-9, _ and -',
	native: 'a native tool holds that name',
	shared: 'another contributed tool takes that name too'
} as const;

export class ToolRejected extends Schema.TaggedError<ToolRejected>()('ToolRejected', {
	/** The provider-visible name it would have had. */
	tool: Schema.String,
	reason: Schema.Literals(['unsupported', 'native', 'shared']),
	message: Schema.String
}) {}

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

/** The input's original turn survives takeover. The message identifies the exact running tool. */
export const CallOrigin = Context.Reference<{ readonly turn: string; readonly message: string } | undefined>(
	'fuselage/CallOrigin', { defaultValue: () => undefined }
);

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
	/** A sub-agent's turn: no plan of its own and no sub-agents (one level deep). */
	child: boolean;
	mcp: McpSessions;
	/** The host's runtime log (`logs`, `automation_runs { id }`). */
	logs: LogsShape;
	mcpTools: readonly McpTool[];
	host_tools: readonly HostTool[];
	browser_tools: readonly HostTool[];
	attachments?: AttachmentPort | undefined;
	workspace?: WorkspacePort | undefined;
	/** The author's current working source; absent when this person authors nothing here. */
	draft?: WorkspacePort | undefined;
	/** The host's search over the caller's working tree; nothing back, the engine scans it itself. */
	search?: SourceSearch | undefined;
	geocoder?: Geo['Service'] | undefined;
	skills: { readonly [name: string]: Skill };
	agents: readonly string[];
	receipts: Receipt[];
	/** Whom the conversation serves: its fixed tool list. */
	audience: Audience;
	/** `read_file` crops this turn, by document. */
	zooms: Map<string, number>;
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
	/** What the last step's calls opened, for the next request alone, each after the call that opened it. */
	files: {
		mime: string;
		bytes: Uint8Array;
		call?: string;
		id?: string;
	}[];
	jobs: Jobs;
	inlineMs?: number | undefined;
	/** Resolved concrete model ID for OpenCode model-policy tool routing (`workspace_patch` vs `workspace_edit`+`workspace_write`). */
	model?: string | undefined;
	/** The host's unified TypeScript 7 typing port for Code Mode linting and pre-code type queries. */
	typeService?: TypingPort | undefined;
	setPlan(body: string): Effect.Effect<void, EngineError>;
	/** A sub-agent's question for its delegating agent: its turn ends on it, and the delegating agent's `task` with its `task_id` resumes it. */
	ask(question: AgentQuestion): boolean;
	/** An instance's history, newest first before `before`. */
	messages(o: { limit: number; before?: number }): Effect.Effect<readonly MessageRow[], EngineError>;
	/** The whole result of a call the transcript cut (`bound`); `undefined` when that call's result went in whole. */
	output(callId: string): Effect.Effect<Json | undefined, EngineError>;
	history(query: string, scope: 'this' | 'mine', limit: number): Effect.Effect<Json, EngineError>;
	/** Ends once input waits for this conversation: a `wait` gives way to it, so the step ends and the next takes it. */
	heard: Effect.Effect<void, EngineError>;
	/** Turns on `member`'s completion notice of this conversation (`notify_me`) on `via`. */
	notify(
		member: string,
		via: NotifyChannel | undefined
	): Effect.Effect<NotifySubscription, EngineError>;
	/** Sets `member`'s own notice preferences (`settings` op `notifications`); answers what is now set. */
	preferences(
		member: string,
		input: typeof SetNotificationPreferences.Type
	): Effect.Effect<
		{ readonly channel: NotifyChannel; readonly approvals: boolean; readonly alerts: boolean },
		EngineError
	>;
	/** The AI models the host lists: what an administrator's Assistant settings may pick (System 1's are `deciders`). */
	aiModels: Effect.Effect<{ readonly models: ModelListing; readonly deciders: ModelListing }>;
	subagent: {
		/** Starts a sub-agent of `agent` on `prompt`, or with `task` sends that one `prompt`: its id and whether it was already working, or why not. */
		task(o: {
			description: string;
			prompt: string;
			agent: string;
			task?: string | undefined;
		}): Effect.Effect<{ id: string; running: boolean } | { error: string }, EngineError>;
		read(task: string): Effect.Effect<Json, EngineError>;
		stop(task: string): Effect.Effect<Json, EngineError>;
		/** How many of this conversation's sub-agents are working. */
		running(): Effect.Effect<number, EngineError>;
		/** Whether a sub-agent's report arrived here within `ms`. */
		report(ms: number): Effect.Effect<boolean, EngineError>;
	};
};

/** One catalogue tool as the loop treats it: where the agent calls it (`HostTool.caller`), its Studio role and its behavior. */
export type AgentTool = {
	readonly name: string;
	readonly description: string;
	readonly input: Json;
	/** Its answer's JSON Schema (`HostTool.output`), when it declares one. */
	readonly output?: Json;
	readonly caller: HostTool['caller'];
	readonly studio?: StudioRole;
	readonly behavior: ToolBehavior;
};

export type ToolPresentation = Pick<AgentTool, 'name' | 'studio' | 'behavior'> & {
	readonly input: Json;
	/** How a host tool's call reads in the panel (`HostTool.view`), decoded; none for a native tool. */
	readonly view?: ToolView;
};

export type BoundTool = {
	readonly tool: AgentTool;
	/** A host tool's `view` (`HostTool.view`): its own code, so its answer is decoded. */
	readonly view?: (input: Json) => unknown;
	readonly run: (input: unknown, callId: string) => Effect.Effect<ToolAnswer, Error>;
};

/** This step's offered tools and their decoded calls, run as the current actor. */
export type Catalogue = {
	/** The model's own tool calls (`tools[]`): the audience's direct tools and the host's. */
	readonly direct: readonly AgentTool[];
	/** The Code Mode API of this audience and host, for the system prompt: each script tool's declaration and doc. */
	readonly api: string;
	/** What this step may call, directly or in a script. */
	readonly available: readonly AgentTool[];
	/** The catalogue note's lines by key (`catalogueNote`): skills, models, automations, file syncs and MCP tools. */
	readonly index: CatalogueIndex;
	readonly presentation: (name: string, input: Json) => ToolPresentation;
	/** A refused input (closed: an unknown key is a wrong call) or a failure is the model's answer, never the turn's. */
	readonly run: (name: string, input: unknown, callId: string) => Effect.Effect<ToolAnswer>;
};

export type ToolPolicy = {
	readonly audiences?: readonly Audience[];
	readonly child?: false;
	readonly needs?: 'source' | 'delegation';
};

export type ToolDefinition<A> = Pick<AgentTool, 'name' | 'description' | 'input' | 'output' | 'caller' | 'behavior'> &
	ToolPolicy & {
		readonly decode: (input: unknown, options?: SchemaAST.ParseOptions) => Effect.Effect<A, Schema.SchemaError>;
	};

export type AddTool = <A>(
	definition: ToolDefinition<A>,
	handler: (input: A, callId: string) => Effect.gen.Return<ToolAnswer, EngineError | PortFailure>,
	meta?: Pick<AgentTool, 'studio'> & Pick<BoundTool, 'view'>,
	destination?: Map<string, BoundTool>
) => void;

export type HoldTool = (name: string, input: Json, what: string) => ToolAnswer | undefined;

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

/** The same atomic write map a page or server body submits; a file may supply the whole map. */
export const WriteInput = Schema.Struct({
	acts: Schema.optionalKey(Schema.Record(Schema.String, ToolJson)),
	key: Schema.optionalKey(Schema.NonEmptyString),
	input_file: Schema.optionalKey(
		Schema.String.annotate({
			description: 'a JSON file id containing the act map, instead of acts'
		})
	)
});

export const RunInput = Schema.Struct({
	automation: Schema.String,
	input: Schema.optionalKey(ToolJson),
	key: Schema.optionalKey(Schema.NonEmptyString),
	input_file: Schema.optionalKey(
		Schema.String.annotate({ description: 'a JSON file id, instead of input' })
	)
});

/**
 * The Settings page's operations (`SettingsOp`) an administrator's Norbius may make, each on a card: never a secret, an
 * API key, or a spending limit. Member updates use `act` `sys_user.update`.
 */
export const ADMIN_SETTINGS = [
	'inviteMany',
	'revokeInvitation',
	'resendInvitation',
	'setSignup',
	'set_agent',
	'set_retention',
	'set_access'
] as const;

/** A `settings` call: the person's own `notifications`, or one of `ADMIN_SETTINGS` with the Settings page's input. */
export const SettingsInput = Schema.Struct({
	op: Schema.Literals(['notifications', ...ADMIN_SETTINGS]),
	input: ToolJson
});

export type AdminSetting = (typeof ADMIN_SETTINGS)[number];

/** Norbius's memory: keep notes (one under an existing title replaces it), drop them by title, or look them up. */
const MemoryTitle = Schema.Struct({ scope: MemoryScope, title: MemoryText.title });
/** A date (`YYYY-MM-DD`, the whole day in the workspace's zone) or an instant. */
const MemoryWhen = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/)
);
const MemoryRange = Schema.Struct({ from: Schema.optionalKey(MemoryWhen), to: Schema.optionalKey(MemoryWhen) });
export const MemoryInput = Schema.Union([
	Schema.Struct({
		save: Schema.Array(Schema.Struct({ scope: MemoryScope, ...MemoryText })).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(10)
		)
	}),
	Schema.Struct({ forget: Schema.Array(MemoryTitle).check(Schema.isMinLength(1), Schema.isMaxLength(10)) }),
	Schema.Struct({
		search: Schema.optionalKey(Schema.NonEmptyString),
		created: Schema.optionalKey(MemoryRange),
		updated: Schema.optionalKey(MemoryRange)
	}).check(
		Schema.makeFilter(
			(lookup) =>
				lookup.search !== undefined ||
				lookup.created !== undefined ||
				lookup.updated !== undefined ||
				'Look up by search, created or updated.'
		)
	)
]);

export const Decide = Schema.Struct({
	revision: Schema.Int,
	request_id: Schema.String,
	decision: Schema.Literals(['approve', 'reject', 'request_changes', 'withdraw']),
	reason: Schema.optionalKey(Schema.String)
});

export const ReadOptions = (() => {
	const { order_by: _orderBy, aggregate, ...fields } = LayerRequestSchema.fields;
	return Schema.Struct({
		...fields,
		order_by: Schema.optionalKey(ToolJson),
		aggregate: Schema.optionalKey(
			Schema.Struct({ ...aggregate.schema.fields, by: Schema.optionalKey(ToolJson) })
		)
	});
})();

const ReadNode = Schema.StructWithRest(ReadOptions, [
	Schema.Record(
		Schema.String.check(Schema.makeFilter((name) => !Object.hasOwn(ReadOptions.fields, name))),
		ToolJson
	)
]);

export const ReadInput = Schema.Struct({ request: Schema.Record(Schema.String, ReadNode) });
