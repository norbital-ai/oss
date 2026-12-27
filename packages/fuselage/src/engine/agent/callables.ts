import { Clock, Context, Effect, Option, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { ActEdits } from '../../protocol/schema.ts';
import { MemoryRef, SaveMemory } from '../../protocol/shell-schemas.ts';
import { Audit } from '../audit.ts';
import type { Charged } from '../access/rate.ts';
import type { Authority } from '../contracts.ts';
import { sql } from '../db/sql.ts';
import { TenantDb } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { Agents, Manifest, Turns, Wake } from '../services.ts';
import { sharedConversations } from './conversation-list.ts';
import { CONVERSATION_COLUMNS } from './conversation.ts';
import { given } from './json.ts';
import {
	forgetNote,
	listMemory,
	memoryOwner,
	memoryOwners,
	memoryUpkeep,
	ownerNotes,
	restoreMemory,
	saveMemory,
	setMemoryUpkeep
} from './memory.ts';
import { MessageQueue } from './queue.ts';
import { FIXED } from './replies.ts';
import { Conversation, isStaff, memberAs, signature, TASK } from './schema.ts';
import { SmartThrottle } from './throttle.ts';
import { transcriptRow } from './transcript-row.ts';

/** Native agent and conversation callables, each with its decoded input contract. */
export type AgentCallables = {
	readonly [name: string]: {
		readonly input: Schema.Codec<unknown, Json>;
		/** `charged`: what the call already counted against its limits, saved with the message it posts. */
		readonly run: (
			input: unknown,
			authority: Authority,
			charged?: Charged
		) => Effect.Effect<Json, EngineError>;
	};
};

export class AgentBackground extends Context.Service<
	AgentBackground,
	{ readonly start: (effect: Effect.Effect<unknown, EngineError>) => Effect.Effect<void> }
>()('fuselage/AgentBackground') {}

/** What a caller who may not see a conversation is told: the same as when it does not exist. */
const hidden = () => FuselageError.make('not_found', 'admission', 'Not found or no access.');
const refused = (message: string) => FuselageError.make('forbidden', 'admission', message);
const invalid = (message: string) => FuselageError.make('invalid', 'decode', message);

/** One query decides access and returns the conversation image. */
export const conversationFor = Effect.fn('Agents.conversationFor')(function* (
	authority: Authority,
	id: string
) {
	const db = yield* TenantDb;
	const member = authority.actor.kind === 'member' ? authority.actor.id : null;
	const row = yield* db.one(
		Conversation,
		sql(
			`SELECT ${CONVERSATION_COLUMNS} FROM sys_conversation c WHERE c.id = $1 AND
			((c.integration IS NULL AND c.owner IS NOT NULL AND ($2 OR c.owner = $3)) OR
			${sharedConversations({ member: '$3', admin: '$2', staff: '$4' })})`,
			id,
			authority.admin,
			member,
			isStaff(authority)
		)
	);
	if (Option.isNone(row)) return yield* hidden();
	return row.value;
});

const Conv = Schema.Struct({ conversation: Schema.String });
const Msg = Schema.Struct({ message: Schema.String });
const Attachments = Schema.Array(Schema.Json);
const Post = Schema.Struct({
	conversation: Schema.String,
	text: Schema.String,
	attachments: Schema.optionalKey(Attachments),
	question: Schema.optionalKey(Schema.String),
	mode: Schema.optionalKey(Schema.Literals(['agent', 'plan', 'compact'])),
	now: Schema.optionalKey(Schema.Boolean),
	schedule: Schema.optionalKey(Schema.String),
	tz: Schema.optionalKey(Schema.String)
});

const entry = <S extends Schema.Codec<unknown, Json>>(
	input: S,
	run: (
		input: S['Type'],
		authority: Authority,
		charged?: Charged
	) => Effect.Effect<Json, EngineError>
) => ({
	input,
	run: (value: unknown, authority: Authority, charged?: Charged) =>
		Effect.suspend(() =>
			Schema.is(Schema.toType(input))(value)
				? run(value, authority, charged)
				: Effect.fail(invalid('the callable input was not decoded'))
		)
});

/** Acquire once in the handler's generation scope; callable runners close over all services. */
export const agentCallables = Effect.gen(function* () {
	const agents = yield* Agents,
		db = yield* TenantDb,
		manifest = yield* Manifest,
		turns = yield* Turns,
		queue = yield* MessageQueue,
		throttle = yield* SmartThrottle,
		audit = yield* Audit,
		wake = yield* Wake,
		background = yield* AgentBackground;

	const readable = (authority: Authority, id: string) =>
		conversationFor(authority, id).pipe(Effect.provideService(TenantDb, db));
	/** An in-app conversation the caller may act on: their own, or any for an administrator. */
	const own = Effect.fn('Agents.own')(function* (authority: Authority, id: string) {
		const row = yield* readable(authority, id);
		if (row.integration !== null || row.owner === null) return yield* hidden();
		return row;
	});
	/** The member the assistant serves here, if the caller is one. */
	const member = ({ actor }: Authority) =>
		actor.kind === 'member' &&
		(actor.external ? manifest.agent.external : manifest.agent.internal) !== undefined
			? actor.id
			: null;
	/** Only its owner speaks in a conversation, an administrator included. */
	const mine = Effect.fn('Agents.mine')(function* (authority: Authority, id: string) {
		const who = member(authority),
			conversation = yield* own(authority, id);
		if (who === null || conversation.owner !== who) return yield* hidden();
		return { who, running: conversation.status === 'running' };
	});
	const conversationOf = Effect.fn('Agents.conversationOf')(function* (message: string) {
		const found = yield* db.one(
			Conv.annotate({ identifier: 'sys_message' }),
			sql('SELECT conversation FROM sys_message WHERE id = $1', message)
		);
		if (Option.isNone(found)) return yield* hidden();
		return found.value.conversation;
	});
	const ownMessage = Effect.fn('Agents.messageFor')(function* (authority: Authority, id: string) {
		const conversation = yield* conversationOf(id);
		yield* own(authority, conversation);
		return conversation;
	});
	const control = (
		run: (id: string, authority: Authority) => Effect.Effect<unknown, EngineError>
	) =>
		entry(
			Conv,
			Effect.fn('Agents.control')(function* ({ conversation }, authority) {
				yield* own(authority, conversation);
				yield* run(conversation, authority);
				return { id: conversation };
			})
		);

	const post = Effect.fn('Agents.postCallable')(function* (
		input: typeof Post.Type,
		authority: Authority,
		charged?: Charged
	) {
		const { conversation, text, question, schedule, mode, tz } = input;
		const { who, running } = yield* mine(authority, conversation);
		if (text.trim() === '' && (input.attachments?.length ?? 0) === 0)
			return yield* invalid('a post needs text or an attachment');
		if (question !== undefined && schedule !== undefined)
			return yield* invalid('An answer cannot be scheduled.');
		const message = {
			conversation,
			as: memberAs(who, authority),
			author: signature(who, authority),
			text,
			question,
			mode,
			tz,
			charged,
			files: yield* agents.attachments(who, input.attachments ?? [])
		};
		if (schedule !== undefined) {
			const at = schedule === 'finish' ? null : schedule;
			if (at !== null && !(Date.parse(at) > (yield* Clock.currentTimeMillis)))
				return yield* invalid('Pick a time in the future.');
			// with no turn running there is nothing to finish: it goes now
			if (at !== null || running) return { id: (yield* queue.schedule({ ...message, at })).id };
		}
		// a message that arrives while the turn runs steers: queued at once, claimed at its next step, never held
		const held =
			!running &&
			input.now !== true &&
			question === undefined &&
			mode !== 'compact' &&
			(yield* throttle.inApp());
		if (held) return yield* throttle.post({ ...message, mode: mode ?? 'agent' });
		yield* turns.release(conversation);
		const { id } = yield* agents.post(message);
		yield* background.start(agents.kick(conversation));
		return { id };
	});

	const memory = { db, announce: wake.at };
	const audited = Effect.provideService(Audit, audit);
	const table: AgentCallables = {
		'sys_conversation.start': entry(
			Schema.Struct({
				title: Schema.optionalKey(Schema.String),
				model: Schema.optionalKey(Schema.String)
			}),
			Effect.fn('Agents.startCallable')(function* (input, authority) {
				const owner = member(authority);
				if (owner === null) return yield* refused(FIXED.unavailable);
				return { id: yield* agents.start({ owner, ...input }) };
			})
		),
		'sys_message.post': entry(Post, post),
		'sys_conversation.respond_now': control((id) =>
			Effect.andThen(turns.release(id), background.start(agents.kick(id)))
		),
		'sys_conversation.stop': control(agents.stop),
		'sys_conversation.archive': control((id, by) => agents.archive(id, true, by)),
		'sys_conversation.unarchive': control((id, by) => agents.archive(id, false, by)),
		'sys_conversation.delete': control(agents.remove),
		'sys_conversation.resume': control((id) =>
			Effect.andThen(turns.release(id), background.start(agents.resume(id)))
		),
		'sys_conversation.set_model': entry(
			Schema.Struct({ conversation: Schema.String, model: Schema.String }),
			Effect.fn('Agents.modelCallable')(function* ({ conversation, model }, authority) {
				yield* own(authority, conversation);
				yield* agents.set_model(conversation, model);
				return { id: conversation, model };
			})
		),
		'sys_conversation.set_notify': entry(
			Schema.Struct({ conversation: Schema.String, notify: Schema.Boolean }),
			Effect.fn('Agents.notifyCallable')(function* ({ conversation, notify }, authority) {
				yield* own(authority, conversation);
				const { actor } = authority;
				if (actor.kind !== 'member' || actor.external)
					return yield* refused('Only staff members may subscribe to completion notifications.');
				return yield* agents.set_notify(conversation, actor.id, notify);
			})
		),
		'sys_message.revise': entry(
			Schema.Struct({
				message: Schema.String,
				text: Schema.String,
				attachments: Schema.optionalKey(Attachments)
			}),
			Effect.fn('Agents.reviseCallable')(function* ({ message, text, attachments }, authority) {
				const conversation = yield* ownMessage(authority, message),
					who = member(authority);
				if (who === null) return yield* refused('Only a member can revise a message.');
				const files =
					attachments === undefined ? undefined : yield* agents.attachments(who, attachments);
				const id = yield* agents.revise(message, text, authority, files);
				yield* background.start(agents.drain(conversation));
				return { id };
			})
		),
		'sys_message.restart': entry(
			Msg,
			Effect.fn('Agents.restartCallable')(function* (input, authority) {
				yield* ownMessage(authority, input.message);
				if (member(authority) === null) return yield* refused(FIXED.unavailable);
				const { conversation, message } = yield* agents.restart(input.message, authority);
				const draft = transcriptRow(message, isStaff(authority), false);
				if (draft === null)
					return yield* FuselageError.make(
						'corrupt',
						'decode',
						'The restart input could not be read.'
					);
				return { conversation, message: draft, mode: message.mode };
			})
		),
		'sys_message.dequeue': entry(
			Msg,
			Effect.fn('Agents.dequeueCallable')(function* ({ message }, authority) {
				yield* ownMessage(authority, message);
				yield* agents.dequeue(message, authority);
				return { id: message };
			})
		),
		'sys_message.reorder': entry(
			Schema.Struct({ conversation: Schema.String, messages: Schema.Array(Schema.String) }),
			Effect.fn('Agents.reorderCallable')(function* ({ conversation, messages }, authority) {
				yield* own(authority, conversation);
				yield* agents.reorder(conversation, messages, authority);
				return { id: conversation };
			})
		),
		'sys_message.execute_plan': entry(
			Conv,
			Effect.fn('Agents.executeCallable')(function* ({ conversation }, authority) {
				const { who } = yield* mine(authority, conversation);
				yield* background.start(agents.execute_plan(conversation, memberAs(who, authority)));
				return { id: conversation };
			})
		),
		'sys_message.discard_plan': control(agents.discard_plan),
		'sys_message.confirm': entry(
			Schema.Struct({
				message: Schema.String,
				approve: Schema.Boolean,
				session: Schema.optionalKey(Schema.Boolean),
				edits: Schema.optionalKey(ActEdits)
			}),
			Effect.fn('Agents.confirmCallable')(function* (
				{ message, approve, session, edits },
				authority
			) {
				const conv = yield* readable(authority, yield* conversationOf(message));
				const adminTask =
					conv.kind === TASK &&
					authority.admin &&
					authority.actor.kind === 'member' &&
					!authority.actor.external;
				if (!adminTask && (conv.integration !== null || conv.owner === null))
					return yield* hidden();
				yield* background.start(
					agents.confirm(message, approve, authority, {
						session: session === true,
						...given({ edits })
					})
				);
				return { id: message };
			})
		),
		'sys_memory.list': entry(
			Schema.Struct({}),
			Effect.fn('Agents.memoryCallable')(function* (_input, authority) {
				const owner = memoryOwner(authority);
				if (owner === null) return yield* hidden();
				return { notes: yield* listMemory(db, owner) };
			})
		),
		'sys_memory.owners': entry(Schema.Struct({}), (_input, authority) =>
			memoryOwners(db, authority)
		),
		'sys_memory.notes': entry(
			Schema.Struct({ owner: Schema.NullOr(Schema.String) }),
			({ owner }, authority) => ownerNotes(db, authority, owner)
		),
		'sys_memory.save': entry(SaveMemory, (input, authority) =>
			audited(saveMemory(memory, authority, input))
		),
		'sys_memory.restore': entry(MemoryRef, (input, authority) =>
			audited(restoreMemory(memory, authority, input))
		),
		'sys_memory.forget': entry(Schema.Struct({ id: Schema.String }), ({ id }, authority) =>
			audited(forgetNote(memory, authority, id))
		),
		'sys_memory.upkeep': entry(
			Schema.Struct({}),
			Effect.fn('Agents.memoryUpkeepCallable')(function* (_input, authority) {
				if (!authority.admin || memoryOwner(authority) === null) return yield* hidden();
				return yield* memoryUpkeep(db);
			})
		),
		'sys_memory.set_upkeep': entry(Schema.Struct({ on: Schema.Boolean }), ({ on }, authority) =>
			audited(setMemoryUpkeep(memory, authority, on))
		)
	};
	return table;
});
