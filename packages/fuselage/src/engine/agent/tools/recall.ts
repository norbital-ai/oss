// What an agent looks back at: this person's messages, their notes, and the messages of a connection.
import { Effect, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { confirmed_send } from '../../conversations/status.ts';
import { lower_read } from '../../query/engine.ts';
import { filesOf } from '../context.ts';
import { given, isList, isObj } from '../json.ts';
import { forget, memoryOwner, remember, searchMemory } from '../memory.ts';
import { historyTool, memoryTool, readMessagesTool } from './definitions.ts';
import { err, type Handling, type InputOf, ok, readOutputs } from './helpers.ts';
import { readAs } from './read.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindHistory(x: ToolContext, add: AddTool): void {
	add(historyTool, function* ({ query, scope, limit }) {
		return ok(yield* x.history(query, scope ?? 'this', Math.max(1, Math.min(limit ?? 20, 50))));
	});
}

type MemoryCall = InputOf<typeof memoryTool>;
type MemoryChange = Extract<MemoryCall, { readonly save: unknown } | { readonly forget: unknown }>;

const lookUp = Effect.fnUntraced(function* (
	x: ToolContext,
	owner: string,
	asked: Exclude<MemoryCall, MemoryChange>
) {
	const { notes, ...rest } = yield* searchMemory(x.engine, owner, asked, x.bindings.tz);
	return ok({
		notes: notes.map(({ scope, title, text, at, created, status, superseded_by }) => ({
			scope,
			title,
			text,
			at,
			created,
			...(status === 'current' ? {} : given({ status, superseded_by: superseded_by?.title }))
		})),
		...rest
	});
});

/** Keeps or drops notes: the workspace's are an administrator's to change, and every change waits for its card. */
const changeNotes = Effect.fnUntraced(function* (x: ToolContext, asked: MemoryChange): Handling {
	const { engine: e, authority: a } = x;
	if (x.mode !== 'agent') return err('Plan mode changes nothing: put it in the plan.');
	const named = 'save' in asked ? asked.save : asked.forget;
	if (!a.admin && named.some((note) => note.scope === 'workspace'))
		return err(
			"Only an administrator changes the workspace's memory. Offer a personal note instead."
		);
	if (!x.approved('memory', asked)) return { confirm: true, input: asked };
	if ('save' in asked) return ok(yield* remember(e, a, asked.save));
	return ok(
		yield* forget(e, a, (note) =>
			asked.forget.some(({ scope, title }) => scope === note.scope && title === note.title)
		)
	);
});

export function bindMemory(x: ToolContext, add: AddTool): void {
	const owner = x.inApp && !x.child ? memoryOwner(x.authority) : null;
	if (owner === null) return;
	add(memoryTool, function* (asked) {
		return 'save' in asked || 'forget' in asked
			? yield* changeNotes(x, asked)
			: yield* lookUp(x, owner, asked);
	});
}

const Text = Schema.optionalKey(Schema.NullOr(Schema.String));
/** A message as `read_messages` lists it, of this conversation or through the caller's own read of `sys_message`. */
const Listed = Schema.Struct({
	id: Schema.String,
	seq: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	conversation: Text,
	integration: Text,
	direction: Text,
	role: Text,
	author: Text,
	sender: Text,
	sender_name: Text,
	provider_id: Text,
	status: Text,
	sent_at: Text,
	created_at: Text,
	text: Text,
	email: Schema.optionalKey(Schema.Json),
	addressed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	delivery: Schema.optionalKey(Schema.Json),
	error: Text
});
const decodePage = Schema.decodeUnknownEffect(
	Schema.Struct({ sys_message: Schema.Struct({ rows: Schema.Array(Listed) }) })
);

type Message = typeof Listed.Type;

/** What a message of another conversation says beside its own words: where it was said, its subject and its delivery. */
const elsewhere = ({ conversation, integration, direction, email, delivery, error }: Message) => {
	const subject = isObj(email) ? email['subject'] : undefined;
	return {
		place: {
			conversation: conversation ?? null,
			integration: integration ?? null,
			direction: direction ?? null
		},
		subject: typeof subject === 'string' ? { subject } : {},
		outcome: given({
			delivery: isList(delivery) && delivery.length > 0 ? delivery : undefined,
			error: error ?? undefined
		})
	};
};

/** `r` for the model, with what `elsewhere` adds to one of another conversation. */
const listed = (
	r: Message,
	files: Json,
	{ place, subject, outcome }: Partial<ReturnType<typeof elsewhere>> = {}
): Json => ({
	id: r.id,
	seq: r.seq ?? null,
	...place,
	from: r.role === 'assistant' ? 'you' : (r.author ?? r.sender_name ?? r.sender ?? null),
	sender: r.sender ?? null,
	message: r.provider_id ?? null,
	...subject,
	status: r.status ?? null,
	sent: r.direction === 'outbound' && !confirmed_send(r.status) ? null : (r.sent_at ?? null),
	created: r.created_at ?? null,
	text: r.text ?? null,
	files,
	addressed: r.addressed !== false,
	...outcome
});

const ConversationInputs = Schema.Struct({ id: Schema.String, inputs: Schema.Json });

/** The files the messages of `conversations` carry, each still naming its message, by that message's id. */
const filesByMessage = Effect.fnUntraced(function* (
	x: ToolContext,
	conversations: ReadonlySet<string>
) {
	const rows =
		conversations.size === 0
			? []
			: yield* x.engine.db.rows(ConversationInputs, {
					text: 'SELECT id, inputs FROM sys_conversation WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
					params: [JSON.stringify([...conversations])]
				});
	const inputs = rows.flatMap((row) => (isList(row.inputs) ? row.inputs.filter(isObj) : []));
	return Map.groupBy(inputs, ({ message }) => message);
});

type Asked = InputOf<typeof readMessagesTool>;

const like = (text: string) => ({ like: `%${text.trim()}%` });

/** The connections a search reads: the one asked for, else any, unless a conversation is named. */
const integrationFilter = ({ conversation, integration }: Asked) => {
	if (integration !== undefined) return { eq: integration };
	return conversation === undefined ? { is_null: false } : undefined;
};
const messageFilter = (asked: Asked) => {
	const { conversation, sender, query, before } = asked;
	return {
		deleted_at: { is_null: true },
		...given({
			conversation: conversation === undefined ? undefined : { eq: conversation },
			integration: integrationFilter(asked),
			or: sender?.trim() ? [{ sender: like(sender) }, { sender_name: like(sender) }] : undefined,
			text: query?.trim() ? like(query) : undefined,
			seq: before === undefined ? undefined : { lt: before }
		})
	};
};

/** The newest messages of other conversations that `asked` matches, as the caller reads `sys_message`. */
const searchMessages = Effect.fnUntraced(function* (
	x: ToolContext,
	output: string,
	asked: Asked,
	limit: number
) {
	const ir = yield* lower_read(x.engine.manifest, 'query', [
		{
			sys_message: {
				...(output === 'default' ? {} : { output }),
				where: messageFilter(asked),
				fields: Object.keys(Listed.fields).filter((field) => field !== 'id'),
				order_by: { seq: 'desc' },
				limit
			}
		}
	]);
	const { rows } = (yield* decodePage(yield* readAs(x)(ir)).pipe(
		Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message))
	)).sys_message;
	const files = yield* filesByMessage(x, new Set(rows.flatMap((r) => r.conversation ?? [])));
	const carried = (id: string) =>
		(files.get(id) ?? []).map(({ message: _message, ...file }) => file);
	return ok({ messages: rows.map((r) => listed(r, carried(r.id), elsewhere(r))) });
});

export function bindReadMessages(x: ToolContext, add: AddTool): void {
	const [output] = readOutputs(x.engine.manifest, x.authority, 'sys_message'),
		connected = x.conv.integration !== null;
	if (!connected && output === undefined) return;
	add(readMessagesTool, function* (asked) {
		const { conversation, integration, sender, query, before } = asked,
			limit = Math.max(1, Math.min(asked.limit ?? 50, 50)),
			here = [conversation, integration, sender, query].every((named) => named === undefined);
		if (connected && here) {
			const rows = yield* x.messages({ limit, ...given({ before }) });
			return ok({ messages: rows.map((r) => listed(r, filesOf(r))) });
		}
		return output === undefined
			? err('Your policies do not grant reading messages from other connections.')
			: yield* searchMessages(x, output, asked, limit);
	});
}
