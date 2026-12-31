// The agent's store: a conversation's transcript as `sys_message` rows, and the durable records of its running jobs.
import { Effect, Schema } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import {
	cancel as cancelMessage,
	type MessageInsert,
	move,
	msg as messagePiece,
	post as postMessage,
	transcriptSql
} from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import { Chain } from '../write/sql.ts';
import { inserted } from './commit.ts';
import { makeNotices } from './completion-notice.ts';
import { type ConversationDeps, makeConversations } from './conversation.ts';
import { j } from './json.ts';
import { rowsOf, storable, type As, type MessageRow, type Meta } from './schema.ts';
import type { EngineManifest } from '../manifest.ts';
import { makeSettlement } from './settlement.ts';
import type { JobLine } from './tools/jobs.ts';

export type StoreDeps = ConversationDeps & {
	readonly kick: (conversation: string) => Effect.Effect<void>;
	readonly manifest: EngineManifest;
	/** Whether the host sends text messages: SMS is then a channel a member's notices may go out on. */
	readonly sms: boolean;
};

export type InsertMessageRow = Omit<MessageInsert, 'meta' | 'files'> & {
	readonly meta?: Meta | null | undefined;
	readonly files?: readonly Json[] | undefined;
};

export const makeAgentStore = (deps: StoreDeps) => {
	const { db, commit, kick } = deps;
	const conversations = makeConversations(deps);

	const messageStatement = (chain: Chain, source: string) =>
		commit(chain, source).pipe(Effect.map(({ messages }) => messages));

	const changed = (statement: Sql) => {
		const chain = new Chain();
		return messageStatement(chain, messagePiece(chain, chain.embed(statement)));
	};

	const cancelQueued = (conversation: string) => {
		const chain = new Chain();
		return messageStatement(chain, cancelMessage(chain, conversation, null));
	};

	const discard = (row: MessageRow) =>
		changed(sql('DELETE FROM sys_message m WHERE id = $1', row.id));

	/** Conversation `id`'s rows in order: all of them, or the last `limit` before a sequence number. */
	const transcript = Effect.fn('Agents.transcript')(function* (
		id: string,
		page?: { readonly before: number; readonly limit: number }
	) {
		if (page === undefined) {
			const [all] = yield* db.read([sql(transcriptSql(), id)]);
			return yield* rowsOf(all?.rows ?? []);
		}
		const [last] = yield* db.read([
			sql(transcriptSql('AND m.seq < $2 ORDER BY m.seq DESC LIMIT $3'), id, page.before, page.limit)
		]);
		return yield* rowsOf((last?.rows ?? []).toReversed());
	});

	const insert = Effect.fn('Agents.insert')(function* (row: InsertMessageRow) {
		const chain = new Chain();
		const source = postMessage(chain, {
			...row,
			content: storable(row.content),
			text: row.text == null ? null : storable(row.text),
			state: row.state ?? null,
			mode: row.mode ?? null,
			meta: row.meta == null ? null : storable(row.meta)
		});
		return yield* inserted(commit, chain, source);
	});

	const queuedNote = (
		conversation: string,
		as: As | null,
		text: string,
		meta: Extract<Meta, { readonly tag: 'note' }> = { tag: 'note' }
	) =>
		insert({
			conversation,
			role: 'system',
			content: { text },
			text,
			state: 'queued',
			mode: 'agent',
			as,
			meta
		});

	/** Records a job under no conversation, saying what it will say if its host dies: `jobsDied` then delivers it. */
	const openJob = (conversation: string, as: As | null, job: string, label: string) =>
		db
			.returning(
				Schema.Struct({ id: Schema.String }),
				sql(
					`INSERT INTO sys_message AS m (id, role, content, text, preview, state, mode, "as", meta)
			VALUES (uuidv7()::text, 'system', $1::jsonb, $2, $2, 'job', 'agent', $3::jsonb, '{"tag":"note"}'::jsonb) RETURNING id`,
					j({ conversation }),
					`[job ${job} died] ${label}: its host stopped before it finished`,
					j(as)
				)
			)
			.pipe(Effect.map(([row]) => row?.id));

	/** A job's record becomes its conversation's input. */
	const reportJobs = (chain: Chain, where: string, text: string, set = '') =>
		messageStatement(
			chain,
			move(
				chain,
				'report',
				`m.conversation IS NULL AND ${where}`,
				`conversation = m.content->>'conversation', content = jsonb_build_object('text', ${text})${set}`
			)
		);

	/** Ends a job's record: its `late` answer is delivered; one the turn already took is dropped, `true` if it was there. */
	const closeJob = Effect.fn('Agents.closeJob')(function* (
		conversation: string,
		record: string,
		late: JobLine | undefined
	) {
		if (late === undefined) {
			const dropped = yield* db.returning(
				Schema.Struct({ id: Schema.String }),
				sql(
					`DELETE FROM sys_message m WHERE id = $1 AND m.conversation IS NULL AND m.state = 'job' RETURNING id`,
					record
				)
			);
			return dropped.length > 0;
		}
		const chain = new Chain(),
			text = `${chain.p(late.text)}::text`;
		const rows = yield* reportJobs(
			chain,
			`m.id = ${chain.p(record)}`,
			text,
			`, text = ${text}, preview = ${text}, meta = ${chain.p(storable(late.meta))}::jsonb`
		);
		if (rows.length > 0) yield* kick(conversation);
		return false;
	});

	const jobsDied = Effect.gen(function* () {
		const spoken = `EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.content->>'conversation')`;
		const rows = yield* reportJobs(new Chain(), spoken, 'm.text');
		yield* db.write(
			sql(
				`DELETE FROM sys_message m WHERE m.conversation IS NULL AND m.state = 'job' AND NOT ${spoken}`
			)
		);
		for (const id of new Set(rows.map((r) => r.conversation))) yield* kick(id);
	}).pipe(Effect.ignoreCause({ log: 'Warn' }));

	return {
		...conversations,
		...makeNotices(deps, conversations.convChanged),
		...makeSettlement({ messageStatement, transcript, insert }),
		messageStatement,
		changed,
		cancelQueued,
		discard,
		transcript,
		insert,
		queuedNote,
		openJob,
		closeJob,
		jobsDied
	};
};

export type AgentStore = ReturnType<typeof makeAgentStore>;
