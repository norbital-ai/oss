// Conversations and messages: the transcript, the queue and an instance's message history are the same
// `sys_message` rows. Each system model lives under `src/system/data/model/<name>/+model.ts`.
import { Effect, Option, Predicate, Schema, type Types } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import {
	AiAssistantContent,
	AiToolCallSchema,
	AiToolResult,
	STUDIO_ROLES, storedInstant, ToolBehavior, ToolView } from '@norbital-ai/host-api';
import { AgentQuestion, ScriptTraceEntry, Usage as UsageSchema } from '../../protocol/schema.ts';
import type { Json } from '../../decl/values.ts';
import type { AgentRow } from '../../protocol/wire.ts';
import type { Authority, RowData } from '../contracts.ts';

/**
 * Whose authority a message carries: resolved per message, so each steer acts as its own sender.
 * `team`: posted while previewing that team: the turn holds the team's grants, as the request did.
 * `envoy` is a sender on an envoy's instance: `member` the linked member, if any; `dm` whether it is a direct message.
 * `policies` is an automation's declared set; a sub-agent copies its parent's `as`, never wider.
 */
export type As = typeof AsSchema.Type;

/** `verdicts` counts verifier passes: the first incomplete pass may request one correction and one recheck. */
export type Plan = Types.Mutable<typeof PlanSchema.Type>;
const PlanSchema = Schema.Struct({
	revision: Schema.Number,
	body: Schema.String,
	status: Schema.Literals(['draft', 'active', 'verified']),
	checkpoint: Schema.Number,
	verdicts: Schema.Number
});
export const Conversation = Schema.Struct({
	id: Schema.String,
	title: Schema.NullOr(Schema.String),
	owner: Schema.NullOr(Schema.String),
	envoy: Schema.NullOr(Schema.String),
	integration: Schema.NullOr(Schema.String),
	/** The chat thread on that instance (a WhatsApp jid, a mail thread): where typing is shown. */
	thread: Schema.NullOr(Schema.String),
	/** `task`: a system agent's conversation (`Agents.task`); a chat thread's own kind (`dm`) otherwise. */
	kind: Schema.NullOr(Schema.String),
	parent: Schema.NullOr(Schema.String),
	status: Schema.Literals(['idle', 'running', 'stopped']),
	lease_turn: Schema.optionalKey(Schema.NullOr(Schema.String)),
	model: Schema.String,
	plan: Schema.NullOr(PlanSchema),
	/** The automation run whose inference this is (its transcript, read-only). */
	run: Schema.optionalKey(Schema.NullOr(Schema.String))
}).annotate({ identifier: 'sys_conversation' });
export type ConversationRow = typeof Conversation.Type;
/** A system agent's conversation (`Agents.task`), started by an automation or host. */
export const TASK = 'task';
/**
 * Whether a signed-in member directly attends the conversation in the app. An envoy's chat and an automation-started
 * system task have no confirmation card; a host-started admin system task pauses for an administrator's confirmation.
 */
export const inApp = (conv: Pick<ConversationRow, 'envoy' | 'kind'>): boolean =>
	conv.envoy === null && conv.kind !== TASK;
/** What a row is beyond its role; absent on ordinary messages. */
export type Meta = typeof MetaSchema.Type;
/** Every model call of a turn summed (turn steps, compaction, verifier, awaited children): the cost disclosure's data. */
export type Usage = {
	-readonly [K in keyof typeof UsageSchema.Type]: (typeof UsageSchema.Type)[K];
};
export type ToolCall = Types.Mutable<typeof AiToolCallSchema.Type>;
/** One per write outcome of a turn. */
export type Receipt = typeof ReceiptSchema.Type;
const AsSchema = Schema.Union([
	Schema.Struct({
		member: Schema.String,
		team: Schema.optionalKey(Schema.String),
		preview: Schema.optionalKey(Schema.Struct({
			by: Schema.String, team: Schema.NullOr(Schema.String), impersonate: Schema.optionalKey(Schema.Literal(true))
		}))
	}),
	Schema.Struct({
		envoy: Schema.Struct({
			name: Schema.String,
			instance: Schema.String,
			sender: Schema.String,
			member: Schema.NullOr(Schema.String),
			dm: Schema.Boolean
		})
	}),
	Schema.Struct({
		policies: Schema.Array(Schema.String),
		run: Schema.String,
		admin: Schema.optionalKey(Schema.Boolean)
	})
]);
/** Trusted request context travels with queued and scheduled messages and is revalidated on every turn. */
export const memberAs = (member: string, authority: Authority): As => ({
	member,
	...(authority.preview?.team != null ? { team: authority.preview.team } : {}),
	...(authority.preview === undefined ? {} : { preview: authority.preview })
});
const AssistantSegment = Schema.Struct({
	text: Schema.String,
	reasoning: Schema.optionalKey(Schema.String),
	toolCalls: Schema.optionalKey(Schema.Array(AiToolCallSchema))
});
export type AssistantSegment = typeof AssistantSegment.Type;
const ReceiptSchema = Schema.Struct({
	outcome: Schema.Literals(['committed', 'pending_approval']),
	callable: Schema.String,
	records: Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String })),
	request_id: Schema.optionalKey(Schema.String)
});
const MetaSchema = Schema.Union([
	Schema.Struct({
		tag: Schema.Literal('report'),
		conversation: Schema.String,
		asked: Schema.optionalKey(Schema.Literal(true))
	}),
	Schema.Struct({ tag: Schema.Literal('cut'), continuation: Schema.optionalKey(Schema.String) }),
	Schema.Struct({
		tag: Schema.Literal('compact'),
		cutoff: Schema.Number,
		keep: Schema.Array(Schema.String),
		origin: Schema.optionalKey(Schema.Literals(['manual', 'requested', 'automatic']))
	}),
	Schema.Struct({
		tag: Schema.Literal('verdict'),
		complete: Schema.Boolean,
		gaps: Schema.Array(Schema.String)
	}),
	Schema.Struct({
		tag: Schema.Literal('confirm'),
		call: AiToolCallSchema,
		inner: Schema.optionalKey(Schema.Struct({ name: Schema.String, input: Schema.Json })),
		revision: Schema.optionalKey(Schema.String),
		scope: Schema.optionalKey(Schema.String),
		full: Schema.optionalKey(Schema.Json),
		approved: Schema.optionalKey(Schema.Literal(true)),
		session: Schema.optionalKey(Schema.Literal(true)),
		sessionAuthority: Schema.optionalKey(Schema.String)
	}),
	Schema.Struct({
		tag: Schema.Literal('reply'),
		receipts: Schema.Array(ReceiptSchema),
		learned: Schema.optionalKey(Schema.Struct({
			scope: Schema.String,
			keys: Schema.Array(Schema.String)
		})),
		question: Schema.optionalKey(AgentQuestion),
		answered: Schema.optionalKey(Schema.Literal(true)),
		/** A question to the person, or to the sub-agent's delegating agent. */
		asked: Schema.optionalKey(Schema.Literal(true)),
		usage: Schema.optionalKey(UsageSchema)
	}),
	Schema.Struct({
		tag: Schema.Literal('failed'),
		code: Schema.String,
		detail: Schema.optionalKey(Schema.String),
		usage: Schema.optionalKey(UsageSchema)
	}),
	Schema.Struct({ tag: Schema.Literal('output'), full: Schema.Json }),
	Schema.Struct({
		tag: Schema.Literal('note'),
		/** The run whose end this note reports (a run an agent started), so each end is told once. */
		run: Schema.optionalKey(Schema.String),
		/** The host's id for its note (`ActiveWorkspace.notify`), so each is told once. */
		notice: Schema.optionalKey(Schema.String),
		/** The job (not a run) whose end this note reports, when the transcript took its line cut. */
		job: Schema.optionalKey(Schema.String),
		/** A host note's or a job's whole text when the transcript took it cut (`read_output` by its `notice` or `job`). */
		full: Schema.optionalKey(Schema.Json),
		/**
		 * A catalogue note's state (`catalogueNote`): the index it brought the conversation to, and on the first after a
		 * checkpoint the MCP tools the conversation's tool list then froze.
		 */
		catalogue: Schema.optionalKey(
			Schema.Struct({
				index: Schema.Record(Schema.String, Schema.String),
				native: Schema.optionalKey(
					Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, input: Schema.Json }))
				)
			})
		)
	}),
	Schema.Struct({ tag: Schema.Literal('answer'), question: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('aside'), message: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('event'), at: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('scheduled'), at: Schema.optionalKey(Schema.String) })
]);
/** Unnamed keys a content or file object carries stay as written. */
const Rest = [Schema.Record(Schema.String, Schema.Json)] as const;
/** A file a message carries or a step made (a FileRef `{ id, name, mime, bytes }`; no `id` when its bytes never arrived). */
import { ConversationFile as FileRef } from '../../protocol/shell-schemas.ts';
export { FileRef };
/**
 * A tool step retains its protocol name and arguments. A native display projection names the host operation for the
 * panel; its result, declared Studio role and elapsed time stay on the same row.
 */
const ToolResultFields = {
	...AiToolResult.fields,
		behavior: Schema.optionalKey(ToolBehavior),
		args: Schema.optionalKey(Schema.String),
		display: Schema.optionalKey(Schema.Struct({ name: Schema.String, args: Schema.String })),
	studio: Schema.optionalKey(Schema.String),
		view: Schema.optionalKey(ToolView),
		trace: Schema.optionalKey(Schema.Array(ScriptTraceEntry)),
		ms: Schema.optionalKey(Schema.Number)
};
export const StepContent = Schema.StructWithRest(Schema.Struct(ToolResultFields), Rest);
const StoredToolContent = Schema.StructWithRest(Schema.Struct({ ...ToolResultFields, assistant: Schema.String }), Rest);
/**
 * Every other row's content: a message's text and the zone it was sent from, a reply's reasoning and tool calls. An
 * inference's prompt is a bare string; an inbound row the agent never received has none.
 */
export const SaidContent = Schema.Union([
	Schema.Null,
	Schema.String,
	Schema.StructWithRest(
		Schema.Struct({
			...AiAssistantContent.fields,
			tz: Schema.optionalKey(Schema.String),
			segments: Schema.optionalKey(Schema.Array(AssistantSegment).check(Schema.isMinLength(1)))
		}),
		Rest
	)
]);
const MessageFields = {
	id: Schema.String,
	conversation: Schema.String,
	seq: Schema.Number,
	text: Schema.NullOr(Schema.String),
	state: Schema.NullOr(
		Schema.Literals([
			'pending',
			'queued',
			'scheduled',
			'consumed',
			'cancelled',
			'confirm',
			'approved',
			'streaming',
			'running'
		])
	),
	mode: Schema.NullOr(Schema.Literals(['agent', 'plan', 'compact'])),
	as: Schema.NullOr(AsSchema),
	author: Schema.NullOr(Schema.String),
	meta: Schema.NullOr(MetaSchema),
	supersedes: Schema.NullOr(Schema.String),
	copied_from: Schema.optionalKey(Schema.NullOr(Schema.String)),
	turn: Schema.NullOr(Schema.String),
	addressed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	sender: Schema.optionalKey(Schema.NullOr(Schema.String)),
	sender_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	files: Schema.optionalKey(Schema.Array(FileRef)),
	delivered_turn: Schema.optionalKey(Schema.NullOr(Schema.String)),
	direction: Schema.optionalKey(Schema.NullOr(Schema.String)),
	status: Schema.optionalKey(Schema.NullOr(Schema.String)),
	provider_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
	sent_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	created_at: Schema.optionalKey(Schema.String),
	invocation: Schema.optionalKey(Schema.NullOr(Schema.String)),
	email: Schema.optionalKey(Schema.Json),
	deleted_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	read_by: Schema.optionalKey(Schema.NullOr(Schema.String))
};
/** A `sys_message` row, its `content` decoded by `role`: a tool step, or what a person, the agent or the engine said. */
export const Message = Schema.Union([
	Schema.Struct({ ...MessageFields, role: Schema.Literal('tool'), content: StoredToolContent }),
	Schema.Struct({
		...MessageFields,
		role: Schema.NullOr(Schema.Literals(['user', 'assistant', 'system'])),
		content: SaidContent
	})
]).annotate({ identifier: 'sys_message' });
export type MessageRow = typeof Message.Type;
export const ambient = (r: MessageRow): boolean => r.addressed === false;
/** Who wrote a row, for the transcript and `read_messages`. */
export const authorOf = (r: MessageRow): string | null =>
	r.author ?? r.sender_name ?? r.sender ?? null;

/** Decode the complete row image returned by the statement, retaining every typed transcript field. */
const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(Message));
export const rowsOf = (rows: readonly { readonly [c: string]: Json }[]) =>
	decodeMessages(rows.map((x) => x['r'])).pipe(
		Effect.mapError((error) =>
			FuselageError.make('corrupt', 'decode', 'a sys_message row does not match its schema', error)
		)
	);
/** The panel's conversation list: a member's own in-app conversations, most recently active first. */
export const CONVERSATIONS = 100;
/**
 * Whether a `sys_conversation` image belongs to the member's own list — the same set the `conversations` read
 * returns, so a live patch never carries a row a re-read would not. An instance's thread has no owner (`conversations/index.ts`
 * inserts it without one), so channel visibility requires the read's runtime envoy or participant check.
 */
export const listed = (
	r: RowData | null,
	member: string,
	admin = false,
	workspace = false
): boolean =>
	r !== null &&
	((r['parent'] ?? null) === null
		? (r['run'] ?? null) !== null || r['kind'] === TASK
			? admin
			: (r['integration'] ?? null) === null &&
				(r['owner'] === member || (workspace && admin && r['owner'] != null))
		: workspace && admin);
/** SQL visibility of a public envoy's conversation, using the reader's `c` alias. */
export const PUBLIC_ENVOY = `(EXISTS (SELECT 1 FROM sys_envoy e WHERE e.id::text = c.envoy AND e.active AND e.audience = 'public') OR (c.envoy IS NULL AND EXISTS (SELECT 1 FROM sys_envoy_channel ec JOIN sys_envoy e ON e.id = ec.envoy WHERE ec.integration = c.integration AND ec.active AND e.active AND e.audience = 'public')))`;
/**
 * Which conversations other than a member's own a reader may see (`c` the `sys_conversation` row; each value a SQL
 * placeholder): an automation's transcript, a system agent's task, or a delegated sub-agent thread for an administrator,
 * an envoy's channel thread for staff when the envoy is public, or for anyone who posted in it. Opening one
 * (`conversationFor`) and listing them (the `conversations` read) share it.
 */
export const sharedConversations = (p: {
	readonly member: string;
	readonly admin: string;
	readonly staff: string;
}) => `((c.run IS NOT NULL OR c.kind = '${TASK}' OR c.parent IS NOT NULL) AND ${p.admin}) OR
   (c.integration IS NOT NULL AND ${p.member} IS NOT NULL AND ((${p.staff} AND ${PUBLIC_ENVOY}) OR
    EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND ${p.member} IN (m.author, m."as"->>'member', m."as"->'envoy'->>'member'))))`;
export const ConversationListRow = Schema.Struct({
	id: Schema.String,
	owner: Schema.optionalKey(Schema.NullOr(Schema.String)),
	updated_at: Schema.String,
	status: Schema.String,
	model: Schema.String,
	title: Schema.optionalKey(Schema.NullOr(Schema.String)),
	plan: Schema.optionalKey(Schema.Json),
	envoy: Schema.optionalKey(Schema.NullOr(Schema.String)),
	integration: Schema.optionalKey(Schema.NullOr(Schema.String)),
	parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
	run: Schema.optionalKey(Schema.NullOr(Schema.String)),
	task_run: Schema.optionalKey(Schema.NullOr(Schema.String)),
	kind: Schema.optionalKey(Schema.NullOr(Schema.String)),
	thread: Schema.optionalKey(Schema.NullOr(Schema.String)),
	peer: Schema.optionalKey(Schema.NullOr(Schema.String)),
	archived_at: Schema.optionalKey(Schema.NullOr(Schema.String))
});
/** Reads and capture projection decode the same native list row. */
export const conversationRow = (r: typeof ConversationListRow.Type): { [k: string]: Json } => ({
	id: r['id'],
	owner: r['owner'] ?? null,
	title: r['title'] ?? null,
	at: storedInstant(r['updated_at']),
	status: r['status'],
	model: r['model'],
	plan: r['plan'] ?? null,
	// which conversation this is, for the panel's segmented selector: an envoy's thread beside the member's own in-app
	// ones. `integration` (the instance) is null exactly when the conversation is the member's own.
	envoy: r['envoy'] ?? null,
	integration: r['integration'] ?? null,
	parent: r['parent'] ?? null,
	// an automation run's inference transcript: labelled by its title, read-only
	run: r['run'] ?? null,
	// the automation run that spawned a system agent task (`ctx.ai.sys_2.task`)
	task_run: r['task_run'] ?? null,
	// a system agent's conversation (`task`), or an instance thread's own facts: a direct message or a group chat, and
	// the provider's thread (the peer or the group)
	kind: r['integration'] == null && r['kind'] !== TASK ? null : (r['kind'] ?? null),
	thread: r['thread'] ?? null,
	// a DM's member, by name, when the sender is one: the selector reads "Dion (+65 9238 8112)"
	peer: r['peer'] ?? null,
	// archived by its owner: a live list drops it, the archived list shows it
	archived: r['archived_at'] != null
});
/** A tool step's input or result as the panel shows it: at most 600 characters (the row keeps what the model took). */
export const clip = (v: Json | undefined, max = 600): string => {
	const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};
/** A step's declared Studio role (`HostTool.studio`), as the engine recorded it with the step. */
const StudioRoleSchema = Schema.Literals(STUDIO_ROLES);
/** What a Studio result says it shows, for the panel's caption: these facts, at its top level. */
const ABOUT = [
	'environment',
	'release',
	'commit',
	'message',
	'branch',
	'url',
	'viewport',
	'capturedAt'
] as const;
function aboutOf(result: { readonly [k: string]: unknown }): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	for (const k of ABOUT) {
		const v = result[k];
		if (typeof v === 'string' || typeof v === 'number') out[k] = String(v);
		else if (
			Predicate.isObject(v) &&
			typeof v['width'] === 'number' &&
			typeof v['height'] === 'number'
		)
			out[k] = `${v['width']}×${v['height']}`;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

const SourceEdit = Schema.fromJsonString(
	Schema.Struct({
		path: Schema.String,
		content: Schema.optionalKey(Schema.String),
		oldString: Schema.optionalKey(Schema.String),
		newString: Schema.optionalKey(Schema.String)
	})
);
const SourcePatch = Schema.fromJsonString(Schema.Struct({ patchText: Schema.String }));
/** A patch's files as unified hunks: `@@` lines, then lines marked ` `, `-` or `+`; an added file is all `+`. */
function patchChanges(patch: string): Array<{ path: string; diff: string; change: string }> {
	const files: Array<{ path: string; diff: string; change: string }> = [];
	for (const line of patch.split('\n')) {
		const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trimEnd());
		const file = files.at(-1);
		if (header !== null)
			files.push({
				path: header[2] ?? '',
				diff: '',
				change: header[1] === 'Add' ? 'added' : header[1] === 'Delete' ? 'deleted' : 'modified'
			});
		else if (file !== undefined && line.startsWith('*** Move to: '))
			file.path = `${file.path} → ${line.slice('*** Move to: '.length).trim()}`;
		else if (file !== undefined && !line.startsWith('***') && /^[-+ @]/.test(line))
			file.diff = file.diff === '' ? line : `${file.diff}\n${line}`;
	}
	return files.map((file) => ({ ...file, diff: file.diff.slice(0, 8000) }));
}
const marked = (mark: string, text: string) =>
	text
		.split('\n')
		.map((line) => `${mark}${line}`)
		.join('\n');
/**
 * A source edit's files and compact diffs for the panel's Changes tab: a step its tool declares a source edit
 * (`ToolBehavior.source_edit`) reads them off its call, whose answer stays `{ path, diagnostics }` so a diff never
 * enters the model's context.
 */
const decodeSourcePatch = Schema.decodeUnknownOption(SourcePatch);
const decodeSourceEdit = Schema.decodeUnknownOption(SourceEdit);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
function changesOf(
	step: { readonly behavior?: ToolBehavior; readonly args?: string } | null
): ReadonlyArray<{ path: string; diff: string; change?: string }> | undefined {
	if (step?.behavior?.source_edit !== true) return undefined;
	const patch = Option.getOrUndefined(decodeSourcePatch(step.args));
	if (patch !== undefined) return patchChanges(patch.patchText);
	const edit = Option.getOrUndefined(decodeSourceEdit(step.args));
	if (edit?.content !== undefined)
		return [{ path: edit.path, diff: marked('+', edit.content).slice(0, 8000) }];
	if (edit?.oldString !== undefined && edit.newString !== undefined)
		return [
			{
				path: edit.path,
				diff: `${marked('-', edit.oldString)}\n${marked('+', edit.newString)}`.slice(0, 8000)
			}
		];
	return undefined;
}

const isStudio = Schema.is(StudioRoleSchema);
const isFileRef = Schema.is(FileRef);
// A script can return a tool's file list directly. Require the complete CodeModeFile shape on every row.
const scriptFiles = Schema.decodeUnknownOption(
	Schema.Array(Schema.Struct({
		id: Schema.NonEmptyString,
		name: Schema.NonEmptyString,
		mime: Schema.NonEmptyString,
		size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
	})),
	{ onExcessProperty: 'error' }
);
const filesField = (value: unknown): readonly unknown[] | undefined =>
	Predicate.isObject(value) && Array.isArray(value['files']) ? value['files'] : undefined;
/** The runs one `act` write started (`run`) and queued (`runs`); a write of another shape started none. */
const ranOf = Schema.decodeUnknownOption(
	Schema.Struct({
		run: Schema.optionalKey(Schema.String),
		runs: Schema.optionalKey(
			Schema.Array(Schema.Struct({ run: Schema.optionalKey(Schema.String) }))
		)
	})
);
/**
 * What the panel reads of a step's result: its `error`, the run a `wait` `settled`
 * (whose answer may be a file), an `act`'s write (`results` only in transcripts from the retired write list), a
 * `preview` URL and a held `approval`. A result of any other shape shows none of them.
 */
const Outcome = Schema.Struct({
	results: Schema.optionalKey(Schema.Array(Schema.Json)),
	error: Schema.optionalKey(Schema.Json),
	settled: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				result: Schema.optionalKey(Schema.Json),
				studio: Schema.optionalKey(StudioRoleSchema)
			})
		)
	),
	preview: Schema.optionalKey(Schema.String),
	approval: Schema.optionalKey(Schema.Struct({ id: Schema.String }))
});
const outcomeOf = Schema.decodeUnknownOption(Outcome);
const NO_OUTCOME: typeof Outcome.Type = {};

/**
 * A value as PostgreSQL holds it, before anything sees it: text and jsonb have no NUL, and a tool's text can carry one (a
 * binary file read as text), which would otherwise end the turn. Every NUL in a string or key becomes U+FFFD.
 */
export function storable(value: string): string;
export function storable(value: Json): Json;
export function storable(value: Json): Json {
	return JSON.stringify(value).includes('\\u0000') ? scrub(value) : value;
}
const scrub = (value: Json): Json =>
	typeof value === 'string'
		? value.replaceAll('\0', '\ufffd')
		: value === null || typeof value !== 'object'
			? value
			: Array.isArray(value)
				? value.map(scrub)
				: Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replaceAll('\0', '\ufffd'), scrub(v)]));
/** Staff read a failed turn's reason and every instance's thread. */
export const isStaff = (a: Authority) =>
	a.admin || (a.actor.kind === 'member' && !a.actor.external);
/**
 * A transcript row as the panel shows it: text, state, the held call of a confirmation card, a reply's receipts; `null`
 * for a row the panel leaves out (a cancelled input, and outside an instance's thread an ambient row no member posted).
 */
export function transcriptRow(r: MessageRow, staff: boolean, thread: boolean): AgentRow | null {
	if (r.meta?.tag === 'aside') return null;
	if ((!thread && ambient(r) && r.as === null) || r.state === 'cancelled') return null;
	// every message that came in is shown: one admission left unanswered (chatter, an unknown sender, over a limit) is an aside
	const aside = r.role === null && r.direction === 'inbound';
	if (aside && !thread) return null;
	const meta = r.meta,
		step =
			r.role === 'tool'
				? {
						...r.content,
						...r.content.display,
						result: r.content['approval_result'] ?? r.content.result
					}
				: null,
		said = r.role !== 'tool' && typeof r.content === 'object' ? r.content : null,
		stepOutcomeSource =
			step === null
				? undefined
				: typeof step.result === 'string'
					? Option.getOrUndefined(
							decodeJsonString(step.result.split(/\n\n(?:Warnings|Logs):\n/, 1)[0] ?? step.result)
						)
					: step.result,
		outcome =
			stepOutcomeSource === undefined
				? NO_OUTCOME
				: Option.getOrElse(outcomeOf(stepOutcomeSource), () => NO_OUTCOME);
	// Script data can use names like preview or results for unrelated values. Project files independently.
	const answer = outcome.settled?.result,
		list = step?.name === 'run_js' && Array.isArray(stepOutcomeSource)
			? Option.getOrUndefined(scriptFiles(stepOutcomeSource))
			: undefined,
		offered = list ?? filesField(stepOutcomeSource) ??
			filesField(Predicate.isObject(stepOutcomeSource) ? stepOutcomeSource['answer'] : undefined) ??
			(Predicate.isObject(answer) ? [answer, ...Object.values(answer)] : []),
		made = offered.filter(
			(f): f is FileRef => isFileRef(f) && f.id !== undefined && f.mime !== undefined
		),
		files = r.files !== undefined && r.files.length > 0 ? r.files : made;
	// a `task` answers its sub-agent's id; an `act` the runs it started, one write or `results` of them
	const child =
		step?.name === 'task' && typeof step.result === 'string'
			? /^<task id="([^"]+)"/.exec(step.result)?.[1]
			: undefined;
	const runs =
		step?.name === 'act' || step?.name === 'run' || step?.name === 'sync'
			? [
					...new Set(
						[step.result, ...(outcome.results ?? [])]
							.flatMap((o) => Option.toArray(ranOf(o)))
							.flatMap((o) => [o.run, ...(o.runs ?? []).map((x) => x.run)])
							.filter((x): x is string => x !== undefined)
					)
				]
			: [];
	// Only `wait` can relay a host job's trusted role; an ordinary tool's data cannot create a preview.
	const collected = step?.name === 'wait' ? outcome.settled : undefined,
		payload = collected?.studio === undefined ? step?.result : collected.result,
		completed =
			collected?.studio === undefined
				? outcome
				: Option.getOrElse(outcomeOf(payload), () => NO_OUTCOME),
		role = step?.studio ?? collected?.studio,
		studio = isStudio(role) ? role : undefined,
		about =
			step !== null && (studio !== undefined || outcome.preview !== undefined)
				? aboutOf(Predicate.isObject(payload) ? payload : {})
				: undefined,
		// a live change the host holds for the person (`approval.decide`): its id, never clipped
		approval = outcome.approval?.id,
		// a walkthrough launched from chat: its goal, never clipped
		walkthrough =
			step?.name === 'walkthrough' &&
			Predicate.isObject(stepOutcomeSource) &&
			stepOutcomeSource['walkthrough'] === true &&
			typeof stepOutcomeSource['goal'] === 'string'
				? stepOutcomeSource['goal']
				: undefined,
		// a source edit's compact diffs, kept whole for the panel while the result itself may be bounded
		changes = changesOf(step);
	return {
		id: r.id,
		seq: Number(r.seq),
		role: aside ? 'user' : r.role === null && r.direction === 'outbound' ? 'assistant' : r.role,
		text: r.text,
		state: r.state,
		tag: meta?.tag ?? (ambient(r) || aside ? 'ambient' : null),
		...(meta?.tag === 'scheduled' && meta.at !== undefined ? { due: meta.at } : {}),
		...(r.turn === null ? {} : { turn: r.turn }),
		...(r.supersedes === null ? {} : { supersedes: r.supersedes }),
		author: authorOf(r),
		...(r.created_at === undefined ? {} : { at: storedInstant(r.created_at) }),
		...(files.length === 0
			? {}
			: {
					files: files.map((f) => ({
						...(f.id === undefined ? {} : { id: f.id }),
						name: f.name ?? 'file',
						mime: f.mime ?? ''
					}))
				}),
		...(staff && meta?.tag === 'failed' && meta.detail !== undefined
			? { detail: meta.detail }
			: {}), // the reason reaches staff, never a sender
		...(r.copied_from == null && meta?.tag === 'confirm'
			? {
					call: {
						...(meta.inner !== undefined
							? { name: meta.inner.name, input: meta.inner.input }
							: { name: meta.call.name, input: meta.call.input }),
						...(meta.scope === undefined ? {} : { scope: meta.scope }),
						...(step?.trace !== undefined && step.trace.length > 0 ? { pre_trace: step.trace } : {})
					}
				}
			: {}),
		// a confirmation card once settled (state cleared) is a step like any other: its outcome shows outside the fold
		...(step !== null && (meta?.tag !== 'confirm' || r.state === null)
			? {
					tool: {
						name: step.name,
						behavior: step.behavior ?? {},
						failed: completed.error !== undefined && completed.error !== null,
						...(r.copied_from != null || child === undefined ? {} : { child }),
						...(r.copied_from != null || runs.length === 0 ? {} : { runs }),
						...(r.state === 'running' ? { running: true } : {}),
						...(step.args === undefined ? {} : { args: step.args }),
						...(step.result === undefined
							? {}
							: {
									result: clip(step.result, studio === 'logs' || step.behavior?.data === true ? 20000 : 600)
								}),
						...(completed.preview === undefined ? {} : { preview: completed.preview }),
						...(r.copied_from != null || walkthrough === undefined ? {} : { walkthrough }),
						...(r.copied_from != null || approval === undefined ? {} : { approval }),
						...(about === undefined ? {} : { about }),
						...(changes === undefined ? {} : { changes }),
						...(studio === undefined ? {} : { studio }),
						...(step.view === undefined ? {} : { view: step.view }),
						...(step.trace === undefined || step.trace.length === 0 ? {} : { trace: step.trace }),
						...(step.ms === undefined ? {} : { ms: step.ms })
					}
				}
			: {}),
		...(meta?.tag === 'reply' ? { receipts: meta.receipts } : {}),
		...(r.copied_from == null && meta?.tag === 'reply' && meta.asked === true
			? { asked: true as const }
			: {}),
		...(r.copied_from == null && meta?.tag === 'reply' && meta.question !== undefined
			? { question: meta.question }
			: {}),
		...(r.copied_from == null && meta?.tag === 'reply' && meta.answered !== undefined
			? { answered: meta.answered }
			: {}),
		...(meta?.tag === 'answer' ? { answer_to: meta.question } : {}),
		...(r.copied_from == null && meta?.tag === 'report'
			? {
					report: {
						conversation: meta.conversation,
						...(meta.asked === true ? { asked: true as const } : {})
					}
				}
			: {}),
		...(r.role === 'assistant' && said?.reasoning !== undefined && said.reasoning !== ''
			? { reasoning: said.reasoning }
			: {}),
		...(meta?.tag === 'compact'
			? {
					compact: { cutoff: meta.cutoff, keep: [...meta.keep], origin: meta.origin ?? 'automatic' }
				}
			: {}),
		...(r.copied_from == null &&
		(meta?.tag === 'reply' || meta?.tag === 'failed') &&
		meta.usage !== undefined
			? { usage: meta.usage }
			: {})
	}; // cost and context display
}

export class AgentRefusal extends Schema.TaggedError<AgentRefusal>()('AgentRefusal', {
	message: Schema.String
}) {}
