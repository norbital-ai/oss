import { Context, Effect, Schema, type SchemaAST } from 'effect';
import {
	filterWord,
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
import { LayerRequestSchema, READ_LIMIT } from '../../../protocol/read-request.ts';
import type { ToolAnswer } from '../ai.ts';
import type { NotifyChannel, NotifySubscription } from '../completion-notice.ts';
import type { AgentEngine as Engine } from '../index.ts';
import type { McpConnections, McpTool } from '../mcp.ts';
import type { ModelListing } from '../models.ts';
import type { ConversationRow, FileRef, MessageRow, Receipt } from '../schema.ts';
import { isObj } from '../json.ts';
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
	/** A sub-agent's turn: no plan of its own and no sub-agents (one level deep). */
	child: boolean;
	mcp: McpConnections;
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
	search?: ((request: SearchRequest) => Promise<SearchAnswer | undefined>) | undefined;
	geocoder?: Geo['Service'] | undefined;
	skills: { readonly [name: string]: Skill };
	agents: readonly string[];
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
	inlineMs?: number | undefined;
	/** Resolved concrete model ID for OpenCode model-policy tool routing (`workspace_patch` vs `workspace_edit`+`workspace_write`). */
	model?: string | undefined;
	/** The host's unified TypeScript 7 typing port for Code Mode linting and pre-code type queries. */
	typeService?: TypingPort | undefined;
	setPlan(body: string): Effect.Effect<void, EngineError>;
	/** A sub-agent's question for its delegating agent: its turn ends on it, and the delegating agent's `task` with its `task_id` resumes it. */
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
	/** `any`: a look-up the model calls itself, or a script does on its way. */
	readonly caller: HostTool['caller'] | 'any';
	readonly studio?: StudioRole;
	readonly behavior: ToolBehavior;
};

/** What a contributed tool carries besides its definition. */
export type ToolMeta = Pick<AgentTool, 'studio'> & {
	/** A host tool's `view` (`HostTool.view`): its own code, so its answer is decoded. */
	readonly view?: (input: Json) => unknown;
	/** An MCP server's tool: named in the catalogue note, never in the Code Mode API. */
	readonly mcp?: true;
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
	'name' | 'description' | 'input' | 'output' | 'caller' | 'behavior'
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
 * A `settings` call: the person's own `notifications`, or one of the Settings page's operations (`SettingsOp`) with that
 * page's input, which an administrator's Norbius may make on a card: never a secret, an API key, or a spending limit.
 * Member updates use `act` `sys_user.update`.
 */
export const SettingsInput = Schema.Struct({
	op: Schema.Literals([
		'notifications',
		'inviteMany',
		'revokeInvitation',
		'resendInvitation',
		'setSignup',
		'set_agent',
		'set_retention',
		'set_access'
	]),
	input: ToolJson
});

/** Norbius's memory: keep notes (one under an existing title replaces it), drop them by title, or look them up (the newest, asked for nothing). */
const MemoryTitle = Schema.Struct({ scope: MemoryScope, title: MemoryText.title });
/** A date (`YYYY-MM-DD`, the whole day in the workspace's zone) or an instant. */
const MemoryWhen = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/)
);
const MemoryRange = Schema.Struct({
	from: Schema.optionalKey(MemoryWhen),
	to: Schema.optionalKey(MemoryWhen)
});
export const MemoryInput = Schema.Union([
	Schema.Struct({
		save: Schema.Array(Schema.Struct({ scope: MemoryScope, ...MemoryText })).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(10)
		)
	}),
	Schema.Struct({
		forget: Schema.Array(MemoryTitle).check(Schema.isMinLength(1), Schema.isMaxLength(10))
	}),
	Schema.Struct({
		search: Schema.optionalKey(Schema.NonEmptyString),
		created: Schema.optionalKey(MemoryRange),
		updated: Schema.optionalKey(MemoryRange)
	})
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
/** An order in words, `-due`, `due desc` or `['due', 'desc']`, as the key it names. */
const orderMeant = (asked: Json): Json => {
	if (Array.isArray(asked))
		return asked.flatMap((one: Json, i): readonly Json[] => {
			const way = asked[i + 1];
			if (i > 0 && (one === 'asc' || one === 'desc')) return [];
			return [
				typeof one === 'string' && (way === 'asc' || way === 'desc') ? { [one]: way } : orderMeant(one)
			];
		});
	const [, less, field = '', way] =
		typeof asked === 'string' ? (/^(-?)([\w.]+)(?:\s+(asc|desc))?$/i.exec(asked.trim()) ?? []) : [];
	return less === undefined || (less === '' && way === undefined)
		? asked
		: { [field]: less === '-' || way?.toLowerCase() === 'desc' ? 'desc' : 'asc' };
};
/** A read as it is meant: what it leaves empty (`after: null`, `fields: {}`) is not asked, but for
 * what a comparison names (`{ not: null }`), and no page is larger than one can be. */
export const readMeant = (input: unknown): unknown => {
	if (!isObj(input) || !isObj(input['request'])) return input;
	const node = (asked: Json): Json =>
		!isObj(asked)
			? asked
			: Object.fromEntries(
					Object.entries(asked).flatMap(([key, value]): readonly (readonly [string, Json])[] => {
						if (
							(value === null && filterWord(key) === undefined) ||
							(key === 'fields' && isObj(value) && Object.keys(value).length === 0)
						)
							return [];
						if (key === 'limit' && typeof value === 'number')
							return [[key, Math.max(1, Math.min(value, READ_LIMIT))]];
						if (key === 'order_by') return [[key, orderMeant(value)]];
						if (key === 'fields' && Array.isArray(value))
							return [[key, value.filter((one: Json) => one !== null)]];
						return [[key, Object.hasOwn(ReadOptions.fields, key) ? value : node(value)]];
					})
				);
	return {
		...input,
		request: Object.fromEntries(
			Object.entries(input['request']).map(([name, asked]) => [name, node(asked)])
		)
	};
};
