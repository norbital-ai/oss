// The message queue's statements (`queue.ts`), described by `queue.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { chargedPiece } from '../access/rate.ts';
import {
	cancel as cancelMessage,
	type MessageInsert,
	move,
	msg as messagePiece,
	MSG,
	post as postMessage,
	preview
} from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { enqueue } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import { answered, reopened } from './conversation.ts';
import { visitorAs, type As } from './schema.ts';

type Post = Parameters<AgentsShape['post']>[0];

/** One message. */
export const storedSql = (message: string): Sql =>
	sql(`SELECT ${MSG} FROM sys_message m WHERE id = $1`, message);

/** Whether input waits for the conversation. */
export const waitingSql = (conversation: string): Sql =>
	sql(
		`SELECT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'queued')`,
		conversation
	);

/** Queues a person's `message` with the run that answers it; an answer goes only while its question waits for one. */
export const postCommit = (o: Post, message: MessageInsert, now: string): MessageCommit => {
	const chain = new Chain();
	if (o.charged !== undefined) chargedPiece(chain, o.charged);
	const question =
		o.question === undefined
			? undefined
			: messagePiece(
					chain,
					`UPDATE sys_message m SET meta = meta || '{"answered":true}'::jsonb
			WHERE id = ${chain.p(o.question)} AND conversation = ${chain.p(o.conversation)} AND role = 'assistant'
			AND meta->>'tag' = 'reply' AND meta->>'asked' = 'true' AND meta ? 'question' AND NOT (meta ? 'answered')
			AND NOT EXISTS (SELECT 1 FROM sys_message newer WHERE newer.conversation = m.conversation AND newer.seq > m.seq
			AND newer.role = 'user' AND newer.meta->>'tag' IS DISTINCT FROM 'report'
			AND newer.state IS DISTINCT FROM 'cancelled' AND newer.state IS DISTINCT FROM 'scheduled')`
				);
	const source = postMessage(
		chain,
		{
			...message,
			...(o.question === undefined ? {} : { meta: { tag: 'answer', question: o.question } }),
			supersedes: o.supersedes
		},
		question === undefined ? 'true' : `EXISTS (SELECT 1 FROM ${question})`
	);
	answered(chain, o.conversation, now, source, visitorAs(o.as));
	return { chain, source };
};

/** Holds a person's `message` until `at`, with its `run` due then, or with `at` null until the running work finishes. */
export const scheduleCommit = (
	o: Post & { readonly at: string | null },
	message: MessageInsert,
	run: string
): MessageCommit => {
	const chain = new Chain();
	if (o.charged !== undefined) chargedPiece(chain, o.charged);
	const source = postMessage(chain, {
		...message,
		meta: { tag: 'scheduled', ...(o.at === null ? {} : { at: o.at }) }
	});
	if (o.at !== null)
		enqueue(chain, {
			select: `SELECT '${run}'::text AS automation,
					jsonb_build_object('conversation', ${chain.p(o.conversation)}::text, 'message', (SELECT r->>'id' FROM ${source})) AS input,
					${chain.p(o.at)}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth`
		});
	return { chain, source };
};

/** A scheduled message becomes input, and like any follow-up reopens a stopped conversation. */
export const dueCommit = (conversation: string, message: string, now: string): MessageCommit => {
	const chain = new Chain();
	const source = move(chain, 'due', `m.id = ${chain.p(message)}`, 'meta = NULL');
	reopened(chain, conversation, `EXISTS (SELECT 1 FROM ${source})`);
	answered(chain, conversation, now, source);
	return { chain, source };
};

/** The oldest message scheduled for the finish becomes the turn's next input, once nothing else is at work. */
export const finishedCommit = (conversation: string, turn: string): MessageCommit => {
	const chain = new Chain(),
		id = chain.p(conversation);
	const source = move(
		chain,
		'due',
		`m.id = (SELECT id FROM sys_message WHERE conversation = ${id} AND state = 'scheduled' AND meta->>'at' IS NULL ORDER BY seq LIMIT 1)
			AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${id} AND state IN ('queued', 'confirm', 'approved'))
			AND EXISTS (SELECT 1 FROM sys_conversation WHERE id = ${id} AND status = 'running' AND lease_turn = ${chain.p(turn)})
			AND NOT EXISTS (SELECT 1 FROM sys_conversation WHERE parent = ${id} AND status = 'running')`,
		'meta = NULL'
	);
	return { chain, source };
};

/** Edits waiting input in place, its files with it. */
export const editCommit = (
	row: { readonly id: string; readonly conversation: string },
	text: string,
	as: As,
	author: string | null,
	files: readonly Json[]
): MessageCommit => {
	const chain = new Chain(),
		id = chain.p(row.id),
		words = chain.p(text),
		refs = `${chain.p(files)}::jsonb`;
	const source = messagePiece(
		chain,
		`UPDATE sys_message m SET text = ${words}, preview = ${chain.p(preview(text))}, content = content || jsonb_build_object('text', ${words}::text),
			"as" = ${chain.p(as)}::jsonb, author = ${chain.p(author)}
			WHERE id = ${id} AND state IN ('queued', 'scheduled')`,
		undefined,
		refs
	);
	capturePiece(
		chain,
		'revised_inputs',
		'sys_conversation',
		`UPDATE sys_conversation SET inputs =
			(SELECT coalesce(jsonb_agg(f ORDER BY at), '[]'::jsonb) FROM jsonb_array_elements(inputs) WITH ORDINALITY AS x(f, at) WHERE f->>'message' IS DISTINCT FROM ${id})
			|| (SELECT coalesce(jsonb_agg(f || jsonb_build_object('message', ${id}::text)), '[]'::jsonb) FROM jsonb_array_elements(${refs}) f)
			WHERE id = ${chain.p(row.conversation)} AND EXISTS (SELECT 1 FROM ${source})`
	);
	return { chain, source };
};

/** Whether a newer revision took the message's place. */
export const supersededSql = (message: string): Sql =>
	sql(`SELECT EXISTS (SELECT 1 FROM sys_message WHERE supersedes = $1)`, message);

/** Cancels one waiting message, and the queued `run` that would send it. */
export const removeChain = (conversation: string, message: string, run: string): Chain => {
	const chain = new Chain();
	runPiece(
		chain,
		'unscheduled',
		`DELETE FROM sys_run WHERE automation = '${run}' AND state = 'queued' AND input->>'message' = ${chain.p(message)}`
	);
	cancelMessage(chain, conversation, message, true);
	return chain;
};

/** The conversation's queued messages among `ids`. */
export const queuedSql = (conversation: string, ids: readonly string[]): Sql =>
	sql(
		`SELECT ${MSG} FROM sys_message m WHERE conversation = $1 AND state = 'queued' AND id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
		conversation,
		JSON.stringify(ids)
	);

/** Puts the conversation's queued messages in the order of `ids`: they swap their own seq values, so nothing else in the transcript moves. */
export const reorderChain = (conversation: string, ids: readonly string[]): Chain => {
	const chain = new Chain();
	const want = chain.cte(
		'want',
		`SELECT id, ord FROM jsonb_array_elements_text(${chain.p(ids)}::jsonb) WITH ORDINALITY AS t(id, ord)`
	);
	const locked = chain.cte(
		'locked',
		`SELECT m.id, m.seq FROM sys_message m JOIN ${want} w ON w.id = m.id
			WHERE m.conversation = ${chain.p(conversation)} AND m.state = 'queued' ORDER BY m.id FOR UPDATE OF m`
	);
	chain.assert(
		`(SELECT count(*) FROM ${locked}) = ${chain.p(ids.length)}`,
		'conflict',
		{ message: 'The queue changed before it could be reordered. Read the latest conversation.' },
		'true'
	);
	messagePiece(
		chain,
		`WITH slot AS (SELECT seq, row_number() OVER (ORDER BY seq) AS n FROM ${locked})
			UPDATE sys_message m SET seq = slot.seq FROM ${want} JOIN slot ON slot.n = want.ord
			WHERE m.id = want.id AND m.id IN (SELECT id FROM ${locked}) AND m.state = 'queued'`
	);
	return chain;
};
