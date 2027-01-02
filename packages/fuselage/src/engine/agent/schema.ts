// Conversations and messages: the transcript, the queue and an instance's message history are the same
// `sys_message` rows. Each system model lives under `src/system/data/model/<name>/+model.ts`.
import { Effect, Schema, type Types } from 'effect';
import {
	AiAssistantContent,
	AiToolCallSchema,
	AiToolResult,
	ToolBehavior,
	ToolView
} from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import {
	AgentQuestion,
	AgentRow,
	ScriptTraceEntry,
	Usage as UsageSchema
} from '../../protocol/schema.ts';
import { ConversationFile as FileRef } from '../../protocol/shell-schemas.ts';
import type { Authority } from '../contracts.ts';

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
		preview: Schema.optionalKey(
			Schema.Struct({
				by: Schema.String,
				team: Schema.NullOr(Schema.String),
				impersonate: Schema.optionalKey(Schema.Literal(true))
			})
		)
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
		admin: Schema.optionalKey(Schema.Boolean),
		/** Someone not signed in caused the run that started it. */
		visitor: Schema.optionalKey(Schema.Literal(true))
	})
]);
/** Whether a message comes from someone not signed in: an envoy's correspondent no member is, or a task one caused. */
export const visitorAs = (as: As): boolean =>
	'envoy' in as ? as.envoy.member === null : 'policies' in as && as.visitor === true;
/** Trusted request context travels with queued and scheduled messages and is revalidated on every turn. */
export const memberAs = (member: string, authority: Authority): As => ({
	member,
	...(authority.preview?.team != null ? { team: authority.preview.team } : {}),
	...(authority.preview === undefined ? {} : { preview: authority.preview })
});
/** How a member's message is signed: by their email, and by whoever is acting as them. */
export const signature = (member: string, authority: Authority): string => {
	const { actor, preview } = authority;
	if (preview !== undefined) return `${preview.by} (acting as ${member})`;
	return actor.kind === 'member' ? (actor.email ?? member) : member;
};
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
		asked: Schema.optionalKey(Schema.Literal(true)),
		held: Schema.optionalKey(Schema.Literal(true))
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
		/** The held write map's callables in the order written, which `jsonb` does not keep: a row may link to one before it. */
		acts: Schema.optionalKey(Schema.Array(Schema.String)),
		/**
		 * What the model reads if the card closes unapproved: the changes that were then never made, its own and those its
		 * script had after it, and what the script had already done before it.
		 */
		undone: Schema.optionalKey(
			Schema.Struct({
				not_done: Schema.Array(Schema.String),
				done_before: Schema.optionalKey(Schema.Array(Schema.String))
			})
		),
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
		learned: Schema.optionalKey(
			Schema.Struct({
				scope: Schema.String,
				keys: Schema.Array(Schema.String)
			})
		),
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
		/** A catalogue note's state (`catalogueNote`): the index it brought the conversation to. */
		catalogue: Schema.optionalKey(
			Schema.Struct({ index: Schema.Record(Schema.String, Schema.String) })
		),
		/** What a look-up note tells (`lookUp`), by catalogue key and `write:<model>`: each is told once. */
		told: Schema.optionalKey(Schema.Array(Schema.String))
	}),
	Schema.Struct({ tag: Schema.Literal('answer'), question: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('aside'), message: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('event'), at: Schema.String }),
	Schema.Struct({ tag: Schema.Literal('scheduled'), at: Schema.optionalKey(Schema.String) })
]);
/** Unnamed keys a content or file object carries stay as written. */
const Rest = [Schema.Record(Schema.String, Schema.Json)] as const;
/** A file a message carries or a step made (a FileRef `{ id, name, mime, bytes }`; no `id` when its bytes never arrived). */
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
	/** The files it stored for the person, whatever a script answered of them; `seen` marks a picture it only looked at. */
	made: Schema.optionalKey(Schema.Array(FileRef)),
	/** The pictures it brought into view, by the id the view knows each by: they leave it with the turn (`picturesSeen`). */
	seen: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
	ms: Schema.optionalKey(Schema.Number)
};
export const StepContent = Schema.StructWithRest(Schema.Struct(ToolResultFields), Rest);
const StoredToolContent = Schema.StructWithRest(
	Schema.Struct({ ...ToolResultFields, assistant: Schema.String }),
	Rest
);
/**
 * Every other row's content: a message's text, the zone it was sent from and the language its page shows, a reply's reasoning and tool calls. An
 * inference's prompt is a bare string; an inbound row the agent never received has none.
 */
export const SaidContent = Schema.Union([
	Schema.Null,
	Schema.String,
	Schema.StructWithRest(
		Schema.Struct({
			...AiAssistantContent.fields,
			tz: Schema.optionalKey(Schema.String),
			locale: Schema.optionalKey(Schema.String),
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
	state: AgentRow.fields.state,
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
	deleted_at: Schema.optionalKey(Schema.NullOr(Schema.String))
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
/** A tool step's input or result as the panel shows it: at most 600 characters (the row keeps what the model took). */
export const clip = (v: Json | undefined, max = 600): string => {
	const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};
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
				: Object.fromEntries(
						Object.entries(value).map(([k, v]) => [k.replaceAll('\0', '\ufffd'), scrub(v)])
					);
/** Staff read a failed turn's reason and every instance's thread. */
export const isStaff = (a: Authority) =>
	a.admin || (a.actor.kind === 'member' && !a.actor.external);
export class AgentRefusal extends Schema.TaggedError<AgentRefusal>()('AgentRefusal', {
	message: Schema.String
}) {}
/** A utility answer the engine cannot use: the call is made once more, then given up. */
export class Unusable extends Schema.TaggedError<Unusable>()('Unusable', {
	message: Schema.String
}) {}
