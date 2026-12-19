// Conversation and message persistence, turn leasing, durable job records, and transcript settlement.
import { Deferred, Effect, Option, Schema } from 'effect';
import { type Sql, uuidv7 } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { SetNotificationPreferences } from '../../protocol/schema.ts';
import type { Bindings } from '../contracts.ts';
import {
	cancel as cancelMessage,
	msg as messagePiece,
	MSG,
	post as postMessage
} from '../conversations/store.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { setNotificationPreferences } from '../notifications/preferences.ts';
import { leaseUntil } from '../queue.ts';
import { isDeliverableEmail } from '../runs/mail.ts';
import { next_due } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { isDeliverablePhone } from '../runs/sms.ts';
import type { AgentsShape, LiveShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { projection } from './context.ts';
import {
	AgentRefusal,
	Conversation,
	Message,
	rowsOf,
	storable,
	type As,
	type ConversationRow,
	type MessageRow,
	type Meta
} from './schema.ts';
import {
	AGENT_LIMITS,
	CONV_COLS,
	DEFAULT_MODEL,
	FIXED,
	j
} from './shared.ts';
import type { JobLine } from './tools/jobs.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

export type StoreDeps = {
	readonly db: TenantDbShape;
	readonly publish: LiveShape['publish'];
	readonly bindings: Effect.Effect<Bindings>;
	readonly announce?: ((at: string) => Effect.Effect<void>) | undefined;
	readonly kick: (conversation: string) => Effect.Effect<void>;
	/** Whether the host sends text messages: a completion notice then reaches a member's mobile number too. */
	readonly sms: boolean;
};

/** A completion notice's channel (`fus_conversation_notify`). */
export type NotifyChannel = 'email' | 'sms';

/** A completion notice turned on: each channel it reaches with the member's own contact, and why any asked for cannot. */
export type NotifySubscription = {
	readonly reached: readonly { readonly channel: NotifyChannel; readonly destination: string }[];
	readonly missing: readonly string[];
};

const NotifyMemberRow = Schema.Struct({
	email: Schema.NullOr(Schema.String),
	phone: Schema.NullOr(Schema.String),
	channel: Schema.NullOr(Schema.Literals(['email', 'sms']))
});

export type InsertMessageRow = {
	conversation: string;
	role: MessageRow['role'];
	content: Json;
	text?: string | null;
	state?: MessageRow['state'];
	mode?: MessageRow['mode'];
	as?: As | null;
	author?: string | null;
	meta?: Meta | null;
	supersedes?: string | null;
	turn?: string | null;
	files?: readonly Json[];
	addressed?: false;
};

const OWNER = "id = $1 AND lease_turn = $2 AND status = 'running'";
const UNTURN = `DELETE FROM sys_run WHERE automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' = $1`;
const JOB_RECORD = `m.conversation IS NULL AND m.state = 'job'`;

/** Whose a claimed conversation is (`originOfConversation`). */
const Claimed = Schema.Struct({
	id: Schema.String,
	owner: Schema.NullOr(Schema.String),
	envoy: Schema.NullOr(Schema.String),
	integration: Schema.NullOr(Schema.String)
});

export const makeAgentStore = (deps: StoreDeps) => {
	const { db, publish, bindings, announce, kick, sms } = deps;

	const messageStatement = Effect.fn('Agents.messageStatement')(function* (
		chain: Chain,
		source: string
	) {
		const result = yield* nativeCommit(
			db.write,
			publish,
			chain,
			Schema.Struct({ ...CapturedResult.fields, messages: Schema.Array(Message) }).annotate({
				identifier: 'sys_message'
			}),
			`(SELECT coalesce(jsonb_agg(r), '[]'::jsonb) FROM ${source}) AS messages`
		);
		return result.messages;
	});

	const changed = Effect.fn('Agents.changed')(function* (statement: Sql) {
		const chain = new Chain();
		chain.params.push(...statement.params);
		const source = messagePiece(chain, statement.text);
		return yield* messageStatement(chain, source);
	});

	const cancelQueued = (conversation: string) => {
		const chain = new Chain();
		return messageStatement(chain, cancelMessage(chain, conversation, null));
	};

	const convChanged = Effect.fn('Agents.conversationChanged')(function* (statement: Sql) {
		const chain = new Chain();
		chain.params.push(...statement.params);
		const source = capturePiece(chain, 'conversation', 'sys_conversation', statement.text, {
			returning: 'to_jsonb(c) AS r'
		});
		const result = yield* nativeCommit(
			db.write,
			publish,
			chain,
			Schema.Struct({
				...CapturedResult.fields,
				rows: Schema.Array(Schema.Record(Schema.String, Schema.Json))
			}),
			`(SELECT coalesce(jsonb_agg(r), '[]'::jsonb) FROM ${source}) AS rows`
		);
		return result.rows;
	});

	const discard = (row: MessageRow) =>
		changed(sql('DELETE FROM sys_message m WHERE id = $1', row.id));

	const unfinished = (conversation: string, of?: string) =>
		changed(
			sql(
				`UPDATE sys_message m SET state = NULL, meta = CASE WHEN role = 'assistant' THEN coalesce(meta, '{"tag":"cut"}'::jsonb) ELSE meta END,
				content = CASE WHEN role = 'tool' THEN content || jsonb_build_object('result', jsonb_strip_nulls(jsonb_build_object(
					'error', 'The turn ended before this call finished.',
					'files', (SELECT jsonb_agg(f - 'message') FROM sys_conversation c, jsonb_array_elements(c.outputs) f
						WHERE c.id = m.conversation AND f->>'message' = m.id)
				))) ELSE content END
				WHERE conversation = $1 AND state IN ('streaming', 'running') ${of === undefined ? '' : 'AND turn = $2'}`,
				...(of === undefined ? [conversation] : [conversation, of])
			)
		).pipe(Effect.tapCause(Effect.logWarning));

	const conversation = Effect.fn('Agents.conversation')(function* (id: string) {
		const row = yield* db.one(
			Conversation,
			sql(`SELECT ${CONV_COLS} FROM sys_conversation WHERE id = $1`, id)
		);
		if (Option.isNone(row)) return yield* new AgentRefusal({ message: `no conversation '${id}'` });
		return row.value;
	});

	const maybeConversation = (id: string) =>
		conversation(id).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.catchTag('AgentRefusal', () => Effect.succeed(null))
		);

	const transcript = Effect.fn('Agents.transcript')(function* (
		id: string,
		page?: { from: number } | { before: number; limit: number }
	) {
		const [result] = yield* db.read([
			page === undefined
				? sql(`SELECT ${MSG} FROM sys_message m WHERE conversation = $1 ORDER BY seq`, id)
				: 'from' in page
					? sql(
							`SELECT ${MSG} FROM sys_message m WHERE conversation = $1 AND seq >= $2 ORDER BY seq`,
							id,
							page.from
						)
					: sql(
							`SELECT x.r FROM (SELECT ${MSG}, m.seq FROM sys_message m WHERE conversation = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3) x ORDER BY x.seq`,
							id,
							page.before,
							page.limit
						)
		]);
		return yield* rowsOf(result?.rows ?? []);
	});

	const insert = Effect.fn('Agents.insert')(function* (row: InsertMessageRow) {
		const chain = new Chain();
		const source = postMessage(chain, {
			...row,
			content: storable(row.content),
			...(row.text === undefined || row.text === null ? {} : { text: storable(row.text) }),
			state: row.state ?? null,
			mode: row.mode ?? null,
			as: row.as ?? null,
			meta: row.meta === undefined || row.meta === null ? null : storable(row.meta),
			files: row.files === undefined ? [] : [...row.files]
		});
		const [message] = yield* messageStatement(chain, source);
		if (message === undefined)
			return yield* FuselageError.make('corrupt', 'commit', 'the message insert returned no row');
		return message;
	});

	const setConv = (id: string, set: string, ...params: Json[]) =>
		convChanged(
			sql(
				`UPDATE sys_conversation AS c SET ${set}, revision = revision + 1, updated_at = now() WHERE id = $1`,
				id,
				...params
			)
		);

	const start = Effect.fn('Agents.start')(function* (o: Parameters<AgentsShape['start']>[0]) {
		const id = o.id ?? uuidv7();
		yield* convChanged(
			sql(
				`INSERT INTO sys_conversation AS c (id, title, owner, envoy, integration, thread, parent, model, kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
				id,
				o.title ?? null,
				o.owner ?? null,
				o.envoy ?? null,
				o.integration ?? null,
				o.thread ?? null,
				o.parent ?? null,
				o.model ?? DEFAULT_MODEL,
				o.kind ?? null
			)
		);
		return id;
	});

	const ambient = (o: {
		conversation: string;
		text: string;
		author: string;
		files?: readonly Json[];
	}) =>
		insert({
			conversation: o.conversation,
			role: 'user',
			content: { text: o.text },
			text: o.text,
			author: o.author,
			addressed: false,
			...(o.files === undefined ? {} : { files: o.files })
		});

	const runningChildren = Effect.fn('Agents.runningChildren')(function* (parent: string) {
		return yield* db.value(
			Schema.Number,
			sql(
				`SELECT count(*)::int AS n FROM sys_conversation WHERE parent = $1 AND status = 'running'`,
				parent
			)
		);
	});

	const ownChild = Effect.fn('Agents.ownChild')(function* (parent: string, child: string) {
		return (yield* maybeConversation(child))?.parent === parent;
	});

	/** The conversation a turn claimed, as its claim left it; null when another holds it. */
	const claim = Effect.fn('Agents.claim')(function* (id: string, turn: string) {
		const now = (yield* bindings).now,
			due = leaseUntil(now, AGENT_LIMITS.leaseMs),
			chain = new Chain();
		capturePiece(
			chain,
			'c',
			'sys_conversation',
			`UPDATE sys_conversation SET status = 'running', lease_turn = ${chain.p(turn)}, updated_at = ${chain.p(now)}::timestamptz, lease_until = ${chain.p(due)}::timestamptz
			WHERE id = ${chain.p(id)} AND (status = 'idle' OR (status = 'running' AND lease_until < ${chain.p(now)}::timestamptz))`
		);
		enqueueTurn(chain, id, due, 'EXISTS (SELECT 1 FROM c)');
		const result = yield* nativeCommit(
			db.write,
			publish,
			chain,
			Schema.Struct({
				...CapturedResult.fields,
				claimed: Schema.Number,
				next_due: Schema.NullOr(Schema.String),
				taken: Schema.Boolean
			}),
			`(SELECT count(*)::int FROM c) AS claimed, ${next_due(chain)}::text AS next_due,
			EXISTS (SELECT 1 FROM sys_conversation WHERE id = ${chain.p(id)} AND status = 'running') AS taken`
		);
		if (result.next_due !== null) yield* announce?.(result.next_due) ?? Effect.void;
		const row = result.captured.find(({ model }) => model === 'sys_conversation')?.new;
		if (result.claimed !== 1 || row == null) return null;
		return {
			takeover: result.taken,
			conversation: yield* Schema.decodeUnknownEffect(Claimed)(row).pipe(
				Effect.mapError((error) => FuselageError.make('corrupt', 'decode', error.message, error))
			)
		};
	});

	const active = (id: string, turn: string) =>
		db.value(Schema.Boolean, sql(`SELECT EXISTS (SELECT 1 FROM sys_conversation WHERE ${OWNER})`, id, turn));

	const heartbeat = Effect.fn('Agents.heartbeat')(function* (id: string, turn: string) {
		yield* convChanged(sql(
			`UPDATE sys_conversation c SET lease_until = $3::timestamptz WHERE ${OWNER}`,
			id, turn, leaseUntil((yield* bindings).now, AGENT_LIMITS.leaseMs)
		));
	});

	const release = (id: string, turn: string) =>
		Effect.gen(function* () {
			const now = (yield* bindings).now,
				chain = new Chain();
			chain.params.push(id, turn, now);
			capturePiece(
				chain,
				'released',
				'sys_conversation',
				`UPDATE sys_conversation SET lease_until = $3::timestamptz, lease_turn = NULL WHERE ${OWNER}`
			);
			runPiece(
				chain,
				'moved',
				`UPDATE sys_run SET due_at = $3::timestamptz
			WHERE automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' = $1 AND EXISTS (SELECT 1 FROM released)`
			);
			const result = yield* nativeCommit(
				db.write,
				publish,
				chain,
				Schema.Struct({ ...CapturedResult.fields, moved: Schema.Number }),
				'(SELECT count(*)::int FROM moved) AS moved'
			);
			if (result.moved > 0) yield* announce?.(now) ?? Effect.void;
		}).pipe(Effect.timeout(2000), Effect.tapCause(Effect.logWarning), Effect.ignore);

	const idle = Effect.fn('Agents.idle')(function* (id: string, turn: string, onlyEmpty: boolean) {
		const chain = new Chain();
		chain.params.push(id, turn);
		capturePiece(
			chain,
			'settled',
			'sys_conversation',
			`UPDATE sys_conversation SET status = 'idle', lease_until = NULL, lease_turn = NULL
			WHERE ${OWNER}${onlyEmpty ? " AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'queued')" : ''}`
		);
		runPiece(chain, 'unqueued', `${UNTURN} AND EXISTS (SELECT 1 FROM settled)`);
		const result = yield* nativeCommit(
			db.write,
			publish,
			chain,
			Schema.Struct({ ...CapturedResult.fields, changed: Schema.Number }),
			'(SELECT count(*)::int FROM settled) AS changed'
		);
		return result.changed;
	});

	const queuedNote = (
		conversationId: string,
		as: As | null,
		text: string,
		meta: Extract<Meta, { readonly tag: 'note' }> = { tag: 'note' }
	) =>
		insert({
			conversation: conversationId,
			role: 'system',
			content: { text },
			text,
			state: 'queued',
			mode: 'agent',
			as,
			meta
		});

	const openJob = (conversationId: string, as: As | null, job: string, label: string) =>
		db
			.returning(
				Schema.Struct({ id: Schema.String }),
				sql(
					`INSERT INTO sys_message AS m (id, role, content, text, preview, state, mode, "as", meta)
			VALUES (uuidv7()::text, 'system', $1::jsonb, $2, $2, 'job', 'agent', $3::jsonb, '{"tag":"note"}'::jsonb) RETURNING id`,
					j({ conversation: conversationId }),
					`[job ${job} died] ${label}: its host stopped before it finished`,
					j(as)
				)
			)
			.pipe(Effect.map(([row]) => row?.id));

	const closeJob = (conversationId: string, record: string, late: JobLine | undefined) =>
		late === undefined
			? db
					.returning(
						Schema.Struct({ id: Schema.String }),
						sql(`DELETE FROM sys_message m WHERE id = $1 AND ${JOB_RECORD} RETURNING id`, record)
					)
					.pipe(Effect.map((rows) => rows.length > 0))
			: changed(
					sql(
						`UPDATE sys_message m SET conversation = content->>'conversation', content = jsonb_build_object('text', $2::text), text = $2, preview = $2, state = 'queued', meta = $3::jsonb
					WHERE id = $1 AND ${JOB_RECORD}`,
						record,
						late.text,
						j(storable(late.meta))
					)
				).pipe(
					Effect.tap((rows) => (rows.length === 0 ? Effect.void : kick(conversationId))),
					Effect.as(false)
				);

	const jobsDied = Effect.gen(function* () {
		const rows = yield* changed(
			sql(
				`UPDATE sys_message m SET conversation = content->>'conversation', content = jsonb_build_object('text', text), state = 'queued'
			WHERE ${JOB_RECORD} AND EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.content->>'conversation')`
			)
		);
		yield* db.write(
			sql(
				`DELETE FROM sys_message m WHERE ${JOB_RECORD} AND NOT EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.content->>'conversation')`
			)
		);
		for (const id of new Set(rows.map((r) => r.conversation))) yield* kick(id);
	}).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);

	/**
	 * Turns on `member`'s completion notice of `conversation` (the bell, `notify_me`), to their own email address and
	 * mobile number on file alone: `via` (none: their preferred channel, else the other) when they have a deliverable
	 * contact for it. A notice already on is replaced; with no channel reached nothing changes.
	 */
	const subscribe = Effect.fn('Agents.subscribe')(function* (
		conversation: string,
		member: string,
		via: NotifyChannel | undefined
	) {
		const row = Option.getOrUndefined(
			yield* db.one(NotifyMemberRow, {
				text: `SELECT u.email, u.phone, p.channel
FROM sys_user u
LEFT JOIN fus_notification_preferences p ON p.member = u.id
WHERE u.id = $1 AND u.active`,
				params: [member]
			})
		);
		if (row === undefined)
			return yield* new AgentRefusal({ message: 'No active member found for notification.' });
		const contacts: { readonly [channel in NotifyChannel]: string | null } = {
			email: row.email !== null && isDeliverableEmail(row.email) ? row.email : null,
			sms: sms && row.phone !== null && isDeliverablePhone(row.phone) ? row.phone.trim() : null
		};
		const preferred = row.channel ?? 'email';
		const channel: NotifyChannel =
			via ?? (contacts[preferred] !== null ? preferred : preferred === 'email' ? 'sms' : 'email');
		const destination = contacts[channel];
		const reached = destination === null ? [] : [{ channel, destination }];
		const missing =
			destination !== null
				? []
				: channel === 'email'
					? ['email: they have no email address on file that can receive mail']
					: sms
						? [
								'sms: they have no mobile number on file that can receive text messages; an administrator adds it under People'
							]
						: ['sms: this workspace sends no text messages'];
		const [first] = reached;
		if (first !== undefined) {
			yield* db.write({
				text: `INSERT INTO fus_conversation_notify (conversation, member, channel, created_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (conversation, member) DO UPDATE SET channel = excluded.channel, created_at = now()`,
				params: [conversation, member, first.channel]
			});
			yield* convChanged(
				sql('UPDATE sys_conversation AS c SET updated_at = now() WHERE id = $1', conversation)
			);
		}
		return { reached, missing } satisfies NotifySubscription;
	});

	/** Sets `member`'s own notice preferences (the `settings` tool's `notifications`), as their account page does. */
	const preferences = Effect.fn('Agents.preferences')(function* (
		member: string,
		input: typeof SetNotificationPreferences.Type
	) {
		return yield* setNotificationPreferences(db, sms, member, input, (yield* bindings).now);
	});

	const confirmations = new Map<string, Set<Deferred.Deferred<void>>>();
	const withConfirmation = <A, E, R>(conversationId: string, work: Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.gen(function* () {
				const done = yield* Deferred.make<void>();
				const active = confirmations.get(conversationId) ?? new Set<Deferred.Deferred<void>>();
				active.add(done);
				confirmations.set(conversationId, active);
				return done;
			}),
			() => work,
			(done) =>
				Effect.sync(() => {
					const active = confirmations.get(conversationId);
					active?.delete(done);
					if (active?.size === 0) confirmations.delete(conversationId);
					Deferred.doneUnsafe(done, Effect.void);
				})
		);

	const decline = (chain: Chain, id: string, reason: string, turn?: string) =>
		messagePiece(chain,
			`UPDATE sys_message m SET state = NULL, content = content || jsonb_build_object('result', ${chain.p(j({ declined: true, reason }))}::jsonb, 'resumed', true)
			 WHERE conversation = ${chain.p(id)} AND role = 'tool' AND state = 'confirm' AND meta->>'tag' = 'confirm'
			 ${turn === undefined ? '' : `AND turn = ${chain.p(turn)}`}`
		);

	const declinePending = (id: string, turn?: string) => {
		const chain = new Chain();
		return messageStatement(chain, decline(chain, id,
			turn === undefined ? 'A new turn started before approval.' : 'Stopped before approval.', turn));
	};

	// Compete with dispatch on the card itself. An already claimed action still owes its receipt.
	const stop = Effect.fn('Agents.stopConversation')(function* (id: string) {
		const chain = new Chain();
		chain.params.push(id);
		capturePiece(chain, 'stopped', 'sys_conversation',
			`UPDATE sys_conversation SET status = 'stopped', lease_until = NULL, lease_turn = NULL, revision = revision + 1, updated_at = now() WHERE id = $1`
		);
		chain.cte('unsubscribed', 'DELETE FROM fus_conversation_notify WHERE conversation = $1');
		runPiece(chain, 'unqueued', UNTURN);
		cancelMessage(chain, id, null);
		decline(chain, id, 'Stopped before approval.');
		const { captured } = yield* nativeCommit(db.write, publish, chain, CapturedResult);
		return captured.some((row) => row.model === 'sys_conversation' && row.old?.['status'] === 'running');
	});

	const modelRows = Effect.fn('Agents.modelRows')(function* (
		id: string,
		conv: Pick<ConversationRow, 'plan'>
	) {
		for (;;) {
			const rows = yield* transcript(id);
			const inFlight = (row: MessageRow) =>
				(row.role === 'tool' && row.state === 'running') ||
				(row.role === 'assistant' && row.state === 'streaming');
			if (rows.some(inFlight)) {
				yield* unfinished(id);
				if ((yield* transcript(id)).some(inFlight))
					return yield* FuselageError.make(
						'corrupt',
						'admission',
						'The previous step could not be settled.'
					);
				continue;
			}
			if (
				rows.some(
					(row) =>
						row.role === 'tool' &&
						(row.state === 'confirm' || row.state === 'approved') &&
						row.meta?.tag !== 'confirm'
				)
			)
				return yield* FuselageError.make(
					'corrupt',
					'admission',
					'An unsettled confirmation has no saved call.'
				);
			if (rows.some((row) => row.role === 'tool' && row.state === 'confirm')) {
				yield* declinePending(id);
				continue;
			}
			if (!rows.some((row) => row.role === 'tool' && row.state === 'approved')) {
				const missing = projection(rows, conv).flatMap((row) =>
					row.role === 'assistant' && row.content !== null && typeof row.content === 'object'
						? (row.content.toolCalls ?? [])
								.filter(
									(call) =>
										!rows.some(
											(tool) =>
												tool.role === 'tool' &&
												tool.content.assistant === row.id &&
												tool.content.id === call.id
										)
								)
								.map((call) => ({ row, call }))
						: []
				);
				if (missing.length === 0) return rows;
				for (const { row, call } of missing)
					yield* insert({
						conversation: id,
						role: 'tool',
						content: {
							id: call.id,
							name: call.name,
							assistant: row.id,
							result: { error: FIXED.unreported }
						},
						turn: row.turn
					});
				continue;
			}
			const active = [...(confirmations.get(id) ?? [])];
			if (active.length > 0)
				yield* Effect.forEach(active, Deferred.await, {
					concurrency: 'unbounded',
					discard: true
				});
			else
				yield* changed(
					sql(
						`UPDATE sys_message m SET state = NULL, content = content || jsonb_build_object('result', $2::jsonb)
				 WHERE conversation = $1 AND role = 'tool' AND state = 'approved' AND meta->>'tag' = 'confirm'`,
						id,
						j({ error: FIXED.unreported })
					)
				);
		}
	});

	return {
		messageStatement,
		changed,
		cancelQueued,
		stop,
		convChanged,
		discard,
		unfinished,
		conversation,
		maybeConversation,
		transcript,
		insert,
		setConv,
		start,
		ambient,
		runningChildren,
		ownChild,
		claim,
		active,
		heartbeat,
		release,
		idle,
		queuedNote,
		openJob,
		closeJob,
		jobsDied,
		subscribe,
		preferences,
		withConfirmation,
		declinePending,
		modelRows
	};
};

export type AgentStore = ReturnType<typeof makeAgentStore>;
