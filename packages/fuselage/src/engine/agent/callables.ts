import { Clock, Context, Effect, Option, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { Authority } from '../contracts.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { type EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { Agents, Manifest, Turns, Wake } from '../services.ts';
import { MemoryRef, SaveMemory } from '../../protocol/shell-schemas.ts';
import { Audit } from '../audit.ts';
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
import { Conversation, isStaff, memberAs, sharedConversations, TASK, transcriptRow } from './schema.ts';
import { MessageQueue } from './queue.ts';
import { SmartThrottle } from './throttle.ts';

/** Native agent and conversation callables, each with its decoded input contract. */
export type AgentCallables = {
	readonly [name: string]: {
		readonly input: Schema.Codec<unknown, Json>;
		readonly run: (input: unknown, authority: Authority) => Effect.Effect<Json, EngineError>;
	};
};

export class AgentBackground extends Context.Service<
	AgentBackground,
	{ readonly start: (effect: Effect.Effect<unknown, EngineError>) => Effect.Effect<void> }
>()('fuselage/AgentBackground') {}

/** What a caller who may not see a conversation is told: the same as when it does not exist. */
const hidden = () => FuselageError.make('not_found', 'admission', 'Not found or no access.');
/** One query decides access and returns the conversation image. */
export const conversationFor = Effect.fn('Agents.conversationFor')(function* (
	authority: Authority,
	id: string
) {
	const db = yield* TenantDb;
	const member = authority.actor.kind === 'member' ? authority.actor.id : null;
	const row = yield* db.one(Conversation, {
		text: `SELECT c.id, c.title, c.owner, c.envoy, c.integration, c.thread, c.kind, c.parent, c.status, c.model, c.plan, c.run
  FROM sys_conversation c WHERE c.id = $1 AND
  ((c.integration IS NULL AND c.owner IS NOT NULL AND ($2 OR c.owner = $3)) OR
   ${sharedConversations({ member: '$3', admin: '$2', staff: '$4' })})`,
		params: [id, authority.admin, member, isStaff(authority)]
	});
	if (Option.isNone(row))
		return yield* hidden();
	return row.value;
});

const Conv = Schema.Struct({ conversation: Schema.String });
const Msg = Schema.Struct({ message: Schema.String });
const Post = Schema.Struct({
	conversation: Schema.String,
	text: Schema.String,
	attachments: Schema.optionalKey(Schema.Array(Schema.Json)),
	question: Schema.optionalKey(Schema.String),
	mode: Schema.optionalKey(Schema.Literals(['agent', 'plan', 'compact'])),
	now: Schema.optionalKey(Schema.Boolean),
	schedule: Schema.optionalKey(Schema.String),
	tz: Schema.optionalKey(Schema.String)
});
const committed = (value: Json): Json => value;

/** Acquire once in the handler's generation scope; callable runners close over all services. */
export const agentCallables = Effect.gen(function* () {
	const agents = yield* Agents,
		db = yield* TenantDb,
		manifest = yield* Manifest,
		turns = yield* Turns,
		queue = yield* MessageQueue,
		throttle = yield* SmartThrottle,
		audit = yield* Audit,
		wake = yield* Wake;
	const started = yield* AgentBackground;
	const memory = { db, announce: wake.at };
	const withAudit = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(Audit, audit));
	const context = yield* Effect.context<TenantDb | Manifest>();
	const readable = (authority: Authority, id: string) =>
		conversationFor(authority, id).pipe(Effect.provide(context));
	const own = Effect.fn('Agents.own')(function* (authority: Authority, id: string) {
		const row = yield* readable(authority, id);
		if (row.integration !== null || row.owner === null)
			return yield* hidden();
		return row;
	});
	const member = (authority: Authority) =>
		authority.actor.kind === 'member' &&
		(authority.actor.external ? manifest.agent.external : manifest.agent.internal) !== undefined
			? authority.actor.id
			: null;
	const message = Effect.fn('Agents.messageFor')(function* (authority: Authority, id: string) {
		const conversation = yield* db.one(
			Schema.Struct({ conversation: Schema.String }).annotate({ identifier: 'sys_message' }),
			{ text: 'SELECT conversation FROM sys_message WHERE id = $1', params: [id] }
		);
		if (Option.isNone(conversation))
			return yield* hidden();
		yield* own(authority, conversation.value.conversation);
		return conversation.value.conversation;
	});
	const background = <A>(effect: Effect.Effect<A, EngineError>) => started.start(effect);
	const entry = <S extends Schema.Codec<unknown, Json>>(
		input: S,
		run: (input: S['Type'], authority: Authority) => Effect.Effect<Json, EngineError>
	) => ({
		input,
		run: (value: unknown, authority: Authority) =>
			Effect.suspend(() =>
				Schema.is(Schema.toType(input))(value)
					? run(value, authority)
					: Effect.fail(FuselageError.make('invalid', 'decode', 'the callable input was not decoded'))
			)
	});
	const control = (run: (id: string) => Effect.Effect<void, EngineError>) =>
		entry(
			Conv,
			Effect.fn('Agents.control')(function* (input, authority) {
				yield* own(authority, input.conversation);
				yield* run(input.conversation);
				return committed({ id: input.conversation });
			})
		);
	const table: AgentCallables = {
		'sys_conversation.start': entry(
			Schema.Struct({
				title: Schema.optionalKey(Schema.String),
				model: Schema.optionalKey(Schema.String)
			}),
			Effect.fn('Agents.startCallable')(function* (input, authority) {
				const who = member(authority);
				if (who === null)
					return yield* FuselageError.make('forbidden', 'admission', 'The assistant is not available to you here.');
				return committed({ id: yield* agents.start({ owner: who, ...input }) });
			})
		),
		'sys_message.post': entry(
			Post,
			Effect.fn('Agents.postCallable')(function* (input, authority) {
				const who = member(authority),
					conv = yield* own(authority, input.conversation);
				if (who === null || conv.owner !== who)
					return yield* hidden();
				if (input.text.trim() === '' && (input.attachments?.length ?? 0) === 0)
					return yield* FuselageError.make('invalid', 'decode', 'a post needs text or an attachment');
				if (input.question !== undefined && input.schedule !== undefined)
					return yield* FuselageError.make('invalid', 'decode', 'An answer cannot be scheduled.');
				const files = yield* agents.attachments(who, input.attachments ?? []);
				const post = {
					conversation: input.conversation,
					as: memberAs(who, authority),
					text: input.text,
					...(input.question === undefined ? {} : { question: input.question }),
					author: authority.preview === undefined
						? authority.actor.kind === 'member' ? (authority.actor.email ?? who) : who
						: `${authority.preview.by} (acting as ${who})`,
					files,
					...(input.tz === undefined ? {} : { tz: input.tz })
				};
				if (input.schedule !== undefined) {
					const at = input.schedule === 'finish' ? null : input.schedule;
					if (at !== null && !(Date.parse(at) > (yield* Clock.currentTimeMillis)))
						return yield* FuselageError.make('invalid', 'decode', 'Pick a time in the future.');
					// with no turn running there is nothing to finish: it goes now
					if (at !== null || conv.status === 'running') {
						const row = yield* queue.schedule({
							...post,
							at,
							...(input.mode === undefined ? {} : { mode: input.mode })
						});
						return committed({ id: row.id });
					}
				}
				// a message that arrives while the turn runs steers: queued at once, claimed at its next step, never held
				if (
					input.mode !== 'compact' &&
					input.question === undefined &&
					input.now !== true &&
					conv.status !== 'running' &&
					throttle.inApp()
				) {
					const row = yield* throttle.post({
						...post,
						mode: input.mode === 'plan' ? 'plan' : 'agent'
					});
					return committed({ id: row.id });
				}
				yield* turns.release(input.conversation);
				const row = yield* agents.post({
					...post,
					...(input.mode === undefined ? {} : { mode: input.mode })
				});
				yield* background(agents.kick(input.conversation));
				return committed({ id: row.id });
			})
		),
		'sys_conversation.respond_now': control((id) =>
			turns.release(id).pipe(Effect.andThen(background(agents.kick(id))))
		),
		'sys_conversation.stop': control(agents.stop),
		'sys_conversation.archive': entry(Conv, Effect.fn('Agents.archiveCallable')(function* (input, authority) {
			yield* own(authority, input.conversation);
			yield* agents.archive(input.conversation, true, authority);
			return committed({ id: input.conversation });
		})),
		'sys_conversation.unarchive': entry(Conv, Effect.fn('Agents.unarchiveCallable')(function* (input, authority) {
			yield* own(authority, input.conversation);
			yield* agents.archive(input.conversation, false, authority);
			return committed({ id: input.conversation });
		})),
		'sys_conversation.delete': entry(Conv, Effect.fn('Agents.deleteCallable')(function* (input, authority) {
			yield* own(authority, input.conversation);
			yield* agents.remove(input.conversation, authority);
			return committed({ id: input.conversation });
		})),
		'sys_conversation.resume': control((id) =>
			turns.release(id).pipe(Effect.andThen(background(agents.resume(id))))
		),
		'sys_conversation.set_model': entry(
			Schema.Struct({ conversation: Schema.String, model: Schema.String }),
			Effect.fn('Agents.modelCallable')(function* (input, authority) {
				yield* own(authority, input.conversation);
				yield* agents.set_model(input.conversation, input.model);
				return committed({ id: input.conversation, model: input.model });
			})
		),
		'sys_conversation.set_notify': entry(
			Schema.Struct({ conversation: Schema.String, notify: Schema.Boolean }),
			Effect.fn('Agents.notifyCallable')(function* (input, authority) {
				yield* own(authority, input.conversation);
				if (authority.actor.kind !== 'member' || authority.actor.external)
					return yield* Effect.fail(
						FuselageError.make(
							'forbidden',
							'admission',
							'Only staff members may subscribe to completion notifications.'
						)
					);
				const result = yield* agents.set_notify(input.conversation, authority.actor.id, input.notify);
				return committed(result);
			})
		),
		'sys_message.revise': entry(
			Schema.Struct({ message: Schema.String, text: Schema.String, attachments: Schema.optionalKey(Schema.Array(Schema.Json)) }),
			Effect.fn('Agents.reviseCallable')(function* (input, authority) {
				const conversation = yield* message(authority, input.message);
				const who = member(authority);
				if (who === null)
					return yield* FuselageError.make('forbidden', 'admission', 'Only a member can revise a message.');
				const files = input.attachments === undefined ? undefined : yield* agents.attachments(who, input.attachments);
				const id = yield* agents.revise(input.message, input.text, authority, files);
				yield* background(agents.drain(conversation));
				return committed({ id: Option.getOrNull(id) });
			})
		),
		'sys_message.restart': entry(
			Msg,
			Effect.fn('Agents.restartCallable')(function* (input, authority) {
				yield* message(authority, input.message);
				if (member(authority) === null)
					return yield* FuselageError.make('forbidden', 'admission', 'The assistant is not available to you here.');
				const result = yield* agents.restart(input.message, authority);
				const draft = transcriptRow(result.message, isStaff(authority), false);
				if (draft === null)
					return yield* FuselageError.make('corrupt', 'decode', 'The restart input could not be read.');
				return committed({ conversation: result.conversation, message: draft, mode: result.message.mode });
			})
		),
		'sys_message.dequeue': entry(
			Msg,
			Effect.fn('Agents.dequeueCallable')(function* (input, authority) {
				yield* message(authority, input.message);
				yield* agents.dequeue(input.message, authority);
				return committed({ id: input.message });
			})
		),
		'sys_message.reorder': entry(
			Schema.Struct({ conversation: Schema.String, messages: Schema.Array(Schema.String) }),
			Effect.fn('Agents.reorderCallable')(function* (input, authority) {
				yield* own(authority, input.conversation);
				yield* agents.reorder(input.conversation, input.messages, authority);
				return committed({ id: input.conversation });
			})
		),
		'sys_message.execute_plan': entry(
			Conv,
			Effect.fn('Agents.executeCallable')(function* (input, authority) {
				const conv = yield* own(authority, input.conversation),
					who = member(authority);
				if (who === null || conv.owner !== who)
					return yield* hidden();
				yield* background(agents.execute_plan(input.conversation, memberAs(who, authority)));
				return committed({ id: input.conversation });
			})
		),
		'sys_message.discard_plan': control(agents.discard_plan),
		'sys_memory.list': entry(
			Schema.Struct({}),
			Effect.fn('Agents.memoryCallable')(function* (_input, authority) {
				const owner = memoryOwner(authority);
				if (owner === null) return yield* hidden();
				return committed({ notes: yield* listMemory(db, owner) });
			})
		),
		'sys_memory.owners': entry(
			Schema.Struct({}),
			Effect.fn('Agents.memoryOwnersCallable')(function* (_input, authority) {
				return committed(yield* memoryOwners(db, authority));
			})
		),
		'sys_memory.notes': entry(
			Schema.Struct({ owner: Schema.NullOr(Schema.String) }),
			Effect.fn('Agents.memoryNotesCallable')(function* (input, authority) {
				return committed(yield* ownerNotes(db, authority, input.owner));
			})
		),
		'sys_memory.save': entry(
			SaveMemory,
			Effect.fn('Agents.saveMemoryCallable')(function* (input, authority) {
				return committed(yield* withAudit(saveMemory(memory, authority, input)));
			})
		),
		'sys_memory.restore': entry(
			MemoryRef,
			Effect.fn('Agents.restoreMemoryCallable')(function* (input, authority) {
				return committed(yield* withAudit(restoreMemory(memory, authority, input)));
			})
		),
		'sys_memory.forget': entry(
			Schema.Struct({ id: Schema.String }),
			Effect.fn('Agents.forgetMemoryCallable')(function* (input, authority) {
				return committed(yield* withAudit(forgetNote(memory, authority, input.id)));
			})
		),
		'sys_memory.upkeep': entry(
			Schema.Struct({}),
			Effect.fn('Agents.memoryUpkeepCallable')(function* (_input, authority) {
				if (!authority.admin || memoryOwner(authority) === null) return yield* hidden();
				return committed(yield* memoryUpkeep(db));
			})
		),
		'sys_memory.set_upkeep': entry(
			Schema.Struct({ on: Schema.Boolean }),
			Effect.fn('Agents.setMemoryUpkeepCallable')(function* (input, authority) {
				return committed(yield* withAudit(setMemoryUpkeep(memory, authority, input.on)));
			})
		),
		'sys_message.confirm': entry(
			Schema.Struct({
				message: Schema.String,
				approve: Schema.Boolean,
				session: Schema.optionalKey(Schema.Boolean)
			}),
			Effect.fn('Agents.confirmCallable')(function* (input, authority) {
				const found = yield* db.one(
					Schema.Struct({ conversation: Schema.String }).annotate({ identifier: 'sys_message' }),
					{ text: 'SELECT conversation FROM sys_message WHERE id = $1', params: [input.message] }
				);
				if (Option.isNone(found)) return yield* hidden();
				const conv = yield* readable(authority, found.value.conversation);
				const adminTask =
					conv.kind === TASK &&
					authority.admin &&
					authority.actor.kind === 'member' &&
					!authority.actor.external;
				if (!adminTask && (conv.integration !== null || conv.owner === null)) return yield* hidden();
				yield* background(
					agents.confirm(
						input.message,
						input.approve,
						authority,
						input.session === true ? { session: true } : undefined
					)
				);
				return committed({ id: input.message });
			})
		)
	};
	return table;
});
