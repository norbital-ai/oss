// The agent's store: a conversation's transcript as `sys_message` rows, and the durable records of its running jobs.
import { Effect, Schema } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { MessageInsert } from '../conversations/store.ts';
import type { Chain } from '../write/sql.ts';
import { inserted } from './commit.ts';
import { makeNotices } from './completion-notice.ts';
import { type ConversationDeps, makeConversations } from './conversation.ts';
import {
	cancelQueuedCommit,
	diedJobsCommit,
	discardSql,
	dropJobSql,
	insertCommit,
	lateJobCommit,
	messageChange,
	openJobSql,
	orphanedJobsSql,
	tellJobCommit,
	transcriptPageSql,
	wholeTranscriptSql
} from './messages.sql.ts';
import { rowsOf, type As, type MessageRow, type Meta } from './schema.ts';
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
		const { chain, source } = messageChange(statement);
		return messageStatement(chain, source);
	};

	const cancelQueued = (conversation: string) => {
		const { chain, source } = cancelQueuedCommit(conversation);
		return messageStatement(chain, source);
	};

	const discard = (row: MessageRow) => changed(discardSql(row.id));

	/** Conversation `id`'s rows in order: all of them, or the last `limit` before a sequence number. */
	const transcript = Effect.fn('Agents.transcript')(function* (
		id: string,
		page?: { readonly before: number; readonly limit: number }
	) {
		if (page === undefined) {
			const [all] = yield* db.read([wholeTranscriptSql(id)]);
			return yield* rowsOf(all?.rows ?? []);
		}
		const [last] = yield* db.read([transcriptPageSql(id, page)]);
		return yield* rowsOf((last?.rows ?? []).toReversed());
	});

	const insert = Effect.fn('Agents.insert')(function* (row: InsertMessageRow) {
		const { chain, source } = insertCommit(row);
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

	/**
	 * Records a job under no conversation, saying what it will say if its host dies: `jobsDied` then delivers it, or
	 * `runJobsDied` the ends of the `runs` it followed.
	 */
	const openJob = (
		conversation: string,
		as: As | null,
		job: string,
		label: string,
		runs: readonly string[]
	) =>
		db
			.returning(
				Schema.Struct({ id: Schema.String }),
				openJobSql(conversation, as, job, label, runs)
			)
			.pipe(Effect.map(([row]) => row?.id));
	const dropJob = (record: string) => Effect.asVoid(db.write(dropJobSql(record)));

	/** A finished job's line, as a row of the `turn` that took it. */
	const tellJob = Effect.fn('Agents.tellJob')(function* (
		conversation: string,
		turn: string,
		{ text, meta, record }: JobLine
	) {
		const row = { conversation, turn, role: 'system' as const, content: { text }, text, meta };
		if (record === undefined) return yield* Effect.asVoid(insert(row));
		const { chain, source } = tellJobCommit(record, row);
		yield* messageStatement(chain, source);
	});
	/** A finished job's line that no step will take, as input its conversation has yet to hear. */
	const queueJob = Effect.fn('Agents.queueJob')(function* (
		conversation: string,
		as: As | null,
		line: JobLine
	) {
		if (line.record === undefined)
			return yield* Effect.asVoid(queuedNote(conversation, as, line.text, line.meta));
		const { chain, source } = lateJobCommit(line.record, line);
		yield* messageStatement(chain, source);
	});

	const jobsDied = Effect.gen(function* () {
		const { chain, source } = diedJobsCommit();
		const rows = yield* messageStatement(chain, source);
		yield* db.write(orphanedJobsSql());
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
		dropJob,
		tellJob,
		queueJob,
		jobsDied
	};
};

export type AgentStore = ReturnType<typeof makeAgentStore>;
