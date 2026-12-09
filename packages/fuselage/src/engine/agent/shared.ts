// Shared types, constants, guards, and pure helpers for the agent engine.
import {
	Context,
	Effect,
	Option,
	Predicate,
	PubSub,
	Schema
} from 'effect';
import {
	type AgentPorts,
	type AiModel,
	type HostTool,
	type WorkspacePort
} from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { AgentQuestion } from '../../protocol/schema.ts';
import type { AuditShape } from '../audit.ts';
import type { Authority, Bindings } from '../contracts.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import type { Credentials } from '../integrations/credentials.ts';
import type { EngineManifest } from '../manifest.ts';
import type {
	Ai,
	Bundler,
	Convert,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images
} from '../ports.ts';
import { LEASE_MS } from '../queue.ts';
import type {
	ApprovalsShape,
	AutomationsShape,
	CallablesShape,
	LiveShape,
	ReadsShape
} from '../services.ts';
import { isObj } from './json.ts';
import type { McpHost } from './mcp.ts';
import {
	ambient as isAmbient,
	authorOf,
	clip,
	type As,
	type ConversationRow,
	type MessageRow,
	type Receipt,
	type Usage
} from './schema.ts';
import type { ModelCarry } from './step.ts';
import { expandPermissionScope, type CodeModeScriptLinter } from './code-mode-lint.ts';
import { WriteInput, type AttachmentPort, type Audience, type ToolContext } from './tools.ts';

export type AgentEngine = {
	identity?: import('../identity/session.ts').IdentityHost;
	manifest: EngineManifest;
	db: TenantDbShape;
	live: LiveShape;
	calls: CallablesShape;
	automations: AutomationsShape;
	read: ReadsShape['run'];
	/** The administrator audit trail, where the host keeps one: the `audit` tool. */
	audit?: AuditShape | undefined;
	approvals: ApprovalsShape;
	files?: Files['Service'] | undefined;
	images?: Images['Service'] | undefined;
	/** The host's document converter: the `document` tool, and its ingest port `read_file`. */
	convert?: Convert['Service'] | undefined;
	/** Run ends as they are written (`RunEnds`): a run the agent started is a job that ends with it. */
	runEnds?: PubSub.PubSub<readonly string[]> | undefined;
	/** Fresh guest isolates for `run_js`, and the outbound HTTP a granted script's `http` makes. */
	guest?: GuestIsolates['Service'] | undefined;
	http?: Http['Service'] | undefined;
	/** The host's confined bundler: `run_js` runs a skill's file only where there is one. */
	bundler?: Bundler['Service'] | undefined;
	/** The integration instances' sealed credentials: a host tool's request through the actor's connection. */
	credentials?: Credentials | undefined;
	/** Non-fatal hook checked when a chat turn records AI spend. */
	onAiSpend?: Effect.Effect<void> | undefined;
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
		) => Effect.Effect<{ ran: boolean; reply: MessageRow | null }, EngineError>;
	}
>()('fuselage/AgentDrains') {}

/** The agent's host parts (`AgentPorts`), and what the release binds beside them. */
export type AgentConfig = AgentPorts & {
	engine: AgentEngine;
	ai?: Ai['Service'];
	bindings: Effect.Effect<Bindings>;
	/** A message's authority; default: members from `sys_user`, public senders and policy sets by the manifest. */
	resolve?: (as: As) => Effect.Effect<Authority | null, EngineError>;
	mcp?: McpHost;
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
	typing?: (integration: string, thread: string, on: boolean) => Effect.Effect<void>;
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
	/** Host-provided TypeScript + AST static linter for Code Mode scripts (keeps `typescript` outside the cell bundle). */
	codeModeLinter?: CodeModeScriptLinter;
	/** The host's `AgentPorts.turns`: told how many turns run, it keeps the generation open while any does. */
	turns?: (running: number) => void;
};

/** What the host adds to every agent (its tools, skills, draft source). */
export type AgentHostConfig = Omit<
	AgentConfig,
	'engine' | 'ai' | 'bindings' | 'announce' | 'media'
>;

export const AgentHost = Context.Reference<AgentHostConfig>('fuselage/AgentHost', {
	defaultValue: () => ({})
});

export class Unusable extends Schema.TaggedError<Unusable>()('Unusable', {
	message: Schema.String
}) {}

export const AI_GAUGE_USD = 5;
export const DEFAULT_MODEL = 'default';
export const NO_AI = 'the host provides no ai';

/** A provider's listed models and default, or why it could not list them: an outage is never an empty listing. */
export type ModelListing =
	| { readonly _tag: 'Listed'; readonly models: readonly AiModel[]; readonly default: string }
	| { readonly _tag: 'Unavailable'; readonly reason: string };

/** System 2's listing (`models`) and System 1's (`deciders`), each from its provider; a failure is logged and kept. */
export const modelListings = Effect.fn('Agents.listings')(function* (ai: Ai['Service'] | undefined) {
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
export const CONV_COLS =
	'id, title, owner, envoy, integration, thread, kind, parent, status, model, plan';
export const TurnInput = Schema.Struct({ conversation: Schema.String });

export const AGENT_LIMITS = {
	/** Checkpoints in a row with no model step between them: compaction that frees nothing stops here. */
	compactions: 3,
	/** Steps a turn asks again after the provider went silent or dropped its stream, before it fails. */
	stalls: 3,
	/** Compact at 80% of the window, leaving room for the reply and a compaction that itself fits. */
	compactAt: 0.8,
	window: 200000,
	/** Sub-agents one conversation may have running at once; each is a full agent loop in this host. */
	subagents: 4,
	/** Model steps one turn may take: a turn making distinct successful calls stops here rather than at the spend cap. */
	steps: 150,
	sameFailure: 3,
	failingSteps: 4,
	leaseMs: LEASE_MS.turn,
	heartbeatMs: 60000,
	/** The newest workspace events one step hears; older unheard ones are dropped. */
	eventsHeard: 10
} as const;

/**
 * A reply being written reaches its row at most this often: one UPDATE of the whole text so far per flush (a write is
 * one statement), each published live like any other write, so the panel's transcript grows patch by patch.
 */
export const STREAM_FLUSH_MS = 400;
/** Minimum relative growth of streamed content before another full-row UPDATE (keeps total DB bytes O(N)). */
export const STREAM_GROWTH_RATIO = 0.15;
/** Upper bound on silence between live streaming flushes when tokens arrive slowly below the growth threshold. */
export const STREAM_MAX_SILENCE_MS = 2_000;
/** A chat's typing presence lapses on its own (WhatsApp's after about 10 s): a working turn renews it this often. */
export const TYPING_REFRESH_MS = 10_000;

/** What a resumed turn is told: its open request, and that a call made before the restart is not run again. */
export const NUDGE = {
	/** A request with no words (files only) is named, not quoted as `""`. */
	resumed: (request: string) => {
		const said = request.trim();
		return said === ''
			? "Your turn was interrupted and has resumed. The person's request is still open: their last message above."
			: `Your turn was interrupted and has resumed. The person's request is still open: "${said.length > 2000 ? `${said.slice(0, 2000)}…` : said}".`;
	},
	replayed:
		'Not run: the same call was made before the turn resumed and may have taken effect. Check whether it did; if not, call it again.',
	cutTool:
		'Your last reply was cut off while you were still writing a tool call. Make smaller calls: write or edit a large file in several parts.'
} as const;

/** Fixed replies; internal error text never reaches a sender. */
export const FIXED = {
	failed:
		'I could not finish this request because a service it needs did not answer. Please try again later.',
	broke:
		'Sorry, I could not finish that: something went wrong on my side. Please send it again in a moment.',
	unavailable: 'The assistant is not available to you here.',
	stale: 'I could not act for this message: its sender no longer has access.',
	red: 'I stopped here: the checks kept failing after several attempts, so the change is not finished. Tell me what to try next.',
	stuck:
		'I stopped here: the data this needs kept failing to load, so I have no answer. Try rephrasing, or ask me what data is available.',
	empty: 'I could not put an answer together for this request. Please try again or rephrase it.',
	limit:
		'I stopped here: the assistant reached its spending limit for this month. An administrator can raise it in Settings.',
	unreported:
		'The workspace restarted before this reported back, so whether it finished is unknown. Check before running it again.',
	steps:
		'I stopped here: this request took more steps than one turn allows. Tell me how to continue.',
	overflow:
		'This conversation is too long for the model and could not be compacted further. Start a fresh conversation (or run /compact), then ask again: the work already done stays in the workspace.'
} as const;

/** A confirmation card's second answer (a repeat press, another tab): refused, so its call never runs twice. */
export const ANSWERED = 'This was already answered.';
export const APPROVED =
	'The person approved this call: make it again exactly as it was; it runs once.';

export type Streamer = {
	delta(x: string): void;
	reasoning(x: string): void;
	end(flushFinal?: boolean): Effect.Effect<MessageRow | null, EngineError>;
};

export type TurnCut = { readonly row: MessageRow; readonly note: string | undefined } & ModelCarry;

export type TurnPhase =
	| { readonly _tag: 'Idle' }
	| { readonly _tag: 'Cut'; readonly cut: TurnCut }
	| { readonly _tag: 'Streaming'; readonly streamer: Streamer; readonly cut: TurnCut | null }
	| { readonly _tag: 'Asking'; readonly question: AgentQuestion }
	| { readonly _tag: 'Replied'; readonly row: MessageRow };

export type CompactionState =
	| { readonly _tag: 'Available'; readonly count: number }
	| { readonly _tag: 'Failed'; readonly count: number };

export type TurnState = {
	model: string;
	/** Who the turn serves (`audienceOf`), once its first step resolved its sender. */
	audience: Audience | null;
	steps: number;
	/** Tool calls of this turn that failed. */
	tool_errors: number;
	failing: number;
	/** Each check's red streak (`recordCheckProgress`), by tool. */
	checks: Map<string, number>;
	lastError: string;
	/** Steps of this turn the provider stalled on (silent or dropped), asked again. */
	stalls: number;
	nudgedCut: boolean;
	compaction: CompactionState;
	lastInput: number;
	cached: number;
	as: As | null;
	mode: 'agent' | 'plan' | 'compact';
	force: boolean;
	phase: TurnPhase;
	heard: boolean;
	typingIn: { integration: string; thread: string } | null;
	inputs: string[];
	usage: Usage;
	receipts: ToolContext['receipts'];
	zooms: ToolContext['zooms'];
	files: ToolContext['files'];
	failures: Map<string, number>;
	/** Inner tool families traced on each failing `run_js` key, so progress in one tool only clears failures for that tool. */
	failureTools: Map<string, ReadonlySet<string>>;
	replayed: Set<string>;
	mcpTools: ToolContext['mcpTools'] | null;
	mcpFor: string;
	host_tools: ToolContext['host_tools'];
	hostFor: string;
};

export type TurnGuard = {
	when(current: TurnState): boolean;
	text: string;
	code: 'toolFailures' | 'redChecks';
};

export const TURN_GUARDS: readonly TurnGuard[] = [
	{ when: (s) => s.failing > AGENT_LIMITS.failingSteps, text: FIXED.stuck, code: 'toolFailures' },
	{
		when: (s) => [...s.checks.values()].some((rounds) => rounds > AGENT_LIMITS.failingSteps),
		text: FIXED.red,
		code: 'redChecks'
	}
];

export const turnGuard = (current: TurnState, calls: number, failed: number) => {
	current.failing = calls > 0 && failed === calls ? current.failing + 1 : 0;
	return TURN_GUARDS.find((guard) => guard.when(current));
};

/** Clears repeated-failure counts for one tool when it succeeds, leaving other tools' failures intact. */
export const clearToolFailures = (failures: Map<string, number>, name: string): void => {
	const prefix = `${name}\u0000`;
	for (const key of failures.keys())
		if (key.startsWith(prefix)) failures.delete(key);
};

/**
 * A check's red streak, by tool: a clean run clears it, a red one takes the host's `rounds` (new work that adds new
 * failures is progress, the same failures again are not), and one that could not run adds one.
 */
export const recordCheckProgress = (
	checks: Map<string, number>,
	tool: string,
	rounds: number | undefined
): void => {
	if (rounds === 0) checks.delete(tool);
	else checks.set(tool, rounds ?? (checks.get(tool) ?? 0) + 1);
};

export const j = (v: unknown): Json =>
	v === undefined || v === null ? null : JSON.stringify(v);

const ActCall = Schema.fromJsonString(WriteInput);
const ActRow = Schema.Struct({
	target: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
	set: Schema.optionalKey(Schema.Json)
});

export const writesOf = (args: string | undefined) => {
	const call = Option.getOrUndefined(Schema.decodeUnknownOption(ActCall)(args));
	return Object.entries(call?.acts ?? {}).flatMap(([callable, input]) => {
		const at = callable.lastIndexOf('.');
		if (at < 0) return [];
		const model = callable.slice(0, at),
			verb = callable.slice(at + 1);
		if (!['create', 'update', 'delete', 'import'].includes(verb)) return [];
		const rows =
			verb === 'import' &&
			Predicate.isObject(input) &&
			!Array.isArray(input) &&
			Array.isArray(input['rows'])
				? input['rows']
				: Array.isArray(input)
					? input
					: [];
		return rows.map((row) => {
			const target = Option.getOrUndefined(Schema.decodeUnknownOption(ActRow)(row));
			const fields = verb === 'delete' ? undefined : verb === 'update' ? target?.set : row;
			return {
				model,
				verb,
				...(target?.target === undefined ? {} : { id: target.target.id }),
				...(fields === undefined ? {} : { fields: clip(fields, 300) })
			};
		});
	});
};

const MIB = 1_048_576;
export const memoryOf = (): {
	rssMiB?: number;
	heapUsedMiB?: number;
	heapTotalMiB?: number;
	externalMiB?: number;
} => {
	const usage = globalThis.process?.memoryUsage?.();
	if (usage === undefined) return {};
	const mib = (bytes: number) => Math.round((bytes / MIB) * 10) / 10;
	return {
		rssMiB: mib(usage.rss),
		heapUsedMiB: mib(usage.heapUsed),
		heapTotalMiB: mib(usage.heapTotal),
		externalMiB: mib(usage.external)
	};
};

export const failedResult = (result: Json): result is { readonly [key: string]: Json } =>
	isObj(result) && result['error'] !== undefined && result['error'] !== null;

export const fit = <M extends { content: unknown }>(list: readonly M[], budget: number): M[] => {
	let used = 0;
	const kept: M[] = [];
	for (const message of list.toReversed()) {
		const size =
			typeof message.content === 'string'
				? message.content.length
				: JSON.stringify(message.content).length;
		if (kept.length > 0 && used + size > budget) break;
		kept.unshift(message);
		used += size;
	}
	return kept;
};

const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const plain = (text: string) => text.normalize('NFKC').replace(INVISIBLE, '');
const canonical = (v: Json): Json =>
	typeof v === 'string'
		? plain(v)
		: Array.isArray(v)
			? v.map(canonical)
			: isObj(v)
				? Object.fromEntries(
						Object.entries(v)
							.map(([k, x]): [string, Json] => [plain(k), canonical(x)])
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					)
				: v;

/**
 * What makes two calls the same call: the tool and its input normalised (NFKC, invisible characters dropped, keys in
 * order), so a name dressed in zero-width characters or a reordered object is never a new call to the repeat guards.
 */
export const callKey = (name: string, input: Json): string =>
	`${name}\u0000${JSON.stringify(canonical(input))}`;

export const stepKey = (name: string, args: string | undefined): string =>
	`${name}\u0000${args ?? ''}`;

/**
 * How long a check (`ToolBehavior.progress_check`) has stayed red: its `rounds` while it fails; 0 when it came back
 * clean; undefined when it could not run at all (an `error`) or did not say.
 */
export const checkRounds = (answer: Json): number | undefined => {
	if (!isObj(answer)) return undefined;
	if (typeof answer['failing'] === 'number') {
		if (answer['failing'] === 0) return 0;
		return typeof answer['rounds'] === 'number' ? answer['rounds'] : undefined;
	}
	return answer['error'] === undefined || answer['error'] === null ? 0 : undefined;
};

/**
 * The calls the person approved on a card and the agent has not made since, by `callKey`: each runs once without a
 * second card, until the person's next message.
 */
export const approvedCalls = (rows: readonly MessageRow[]): Set<string> =>
	new Set(
		rows.flatMap((card, at) => {
			if (card.role !== 'tool' || card.meta?.tag !== 'confirm' || card.state !== null) return [];
			const result = card.content.result;
			if (!isObj(result) || result['approved'] !== true) return [];
			const { name, input } = card.meta.call,
				args = clip(input, 8000);
			if (
				rows
					.slice(at + 1)
					.some(
						(later) =>
							later.role === 'user' ||
							(later.role === 'tool' &&
								later.content.name === name &&
								later.content.args === args)
					)
			)
				return [];
			return [callKey(name, input)];
		})
	);

/**
 * Permission scopes the person explicitly allowed for the rest of this session (e.g. `act:invoice.create`,
 * `mcp:github`, `http:send`); never an automation start, which the person confirms every time.
 */
export const approvedSessionScopes = (rows: readonly MessageRow[]): Set<string> => {
	const scopes = new Set<string>();
	for (const card of rows) {
		if (card.role !== 'tool' || card.meta?.tag !== 'confirm' || card.state !== null) continue;
		const approved =
			card.meta.approved === true ||
			(isObj(card.content.result) && card.content.result['approved'] === true);
		if (!approved) continue;
		if (card.meta.session === true && card.meta.scope !== undefined) {
			for (const atomic of expandPermissionScope(card.meta.scope)) scopes.add(atomic);
		}
	}
	return scopes;
};

export const isCatalogueNote = (row: MessageRow) =>
	row.role === 'system' && row.meta?.tag === 'note' && row.meta.catalogue !== undefined;

export const formatExportTranscript = (
	conv: Pick<ConversationRow, 'title'>,
	allRows: readonly MessageRow[]
): string => {
	const rows = allRows.filter(
		(r) => !isAmbient(r) && !isCatalogueNote(r) && r.state !== 'cancelled' && r.state !== 'queued'
	);
	const calls = rows.reduce(
		(n, r) =>
			n +
			(r.copied_from == null && (r.meta?.tag === 'reply' || r.meta?.tag === 'failed')
				? (r.meta.usage?.calls ?? 0)
				: 0),
		0
	);
	const tools = new Map<string, number>();
	for (const r of rows)
		if (r.copied_from == null && r.role === 'tool') {
			const name = r.content.display?.name ?? r.content.name;
			tools.set(name, (tools.get(name) ?? 0) + 1);
		}
	const out = [
		`# ${conv.title ?? 'Conversation'}`,
		'',
		`Model calls: ${calls}. Tool calls: ${[...tools].map(([n, c]) => `${n} ${c}`).join(', ') || 'none'}.`
	];
	for (const r of rows) {
		if (r.role === 'tool') continue;
		const body = r.text ?? '';
		if (r.meta?.tag === 'compact') out.push('', '## Checkpoint', '', body);
		else if (r.role === 'system') out.push('', `> ${body.replaceAll('\n', '\n> ')}`);
		else if (r.role === 'assistant') {
			if (body !== '') out.push('', '### Assistant', '', body);
		} else out.push('', `### ${authorOf(r) ?? 'Person'}`, '', body);
	}
	return out.join('\n') + '\n';
};
