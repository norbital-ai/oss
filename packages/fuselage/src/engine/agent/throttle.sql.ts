// The smart throttle's statements (`throttle.ts`), each built whole from its inputs and described against the schema by
// `throttle.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { chargedPiece, type Charged } from '../access/rate.ts';
import { type MessageInsert, move, post as postMessage } from '../conversations/store.ts';
import { WINDOW_ROWS } from '../conversations/triage-shared.ts';
import { sql } from '../db/sql.ts';
import { enqueue } from '../runs/queue.ts';
import { runPiece } from '../runs/rows.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import { answered } from './conversation.ts';
import { TAKEOVER_MS, THROTTLE_RUN } from './throttle.ts';

const SAID = `'sender', coalesce(m.author, m.sender_name, m.sender), 'text', coalesce(m.text, ''),
	'at', (extract(epoch FROM coalesce(m.sent_at, m.created_at)) * 1000)::float8`;

const queued = (conversation: string) =>
	`automation = '${THROTTLE_RUN}' AND state = 'queued' AND input->>'conversation' = ${conversation}::text`;
/** The run that ends a hold, claimed: it is about to decide, or has. */
const ending = (conversation: string) =>
	`automation = '${THROTTLE_RUN}' AND state = 'running' AND (input->>'held')::boolean AND input->>'conversation' = ${conversation}::text`;

/** The burst's durable record, unless it has one. */
const backstop = (chain: Chain, conversation: string, now: string) => {
	const id = chain.p(conversation),
		due = chain.p(new Date(Date.parse(now) + TAKEOVER_MS).toISOString());
	enqueue(chain, {
		select: `SELECT '${THROTTLE_RUN}'::text AS automation, jsonb_build_object('conversation', ${id}::text) AS input,
			${due}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE NOT EXISTS (SELECT 1 FROM sys_run WHERE ${queued(id)})`
	});
};

/** Records a burst durably, unless it is already. */
export const backstopChain = (conversation: string, now: string): Chain => {
	const chain = new Chain();
	backstop(chain, conversation, now);
	return chain;
};

/** The burst's run becomes its one recheck at `until`, its hold spent. */
export const holdChain = (conversation: string, until: string): Chain => {
	const chain = new Chain(),
		id = chain.p(conversation);
	runPiece(chain, 'flush', `DELETE FROM sys_run WHERE ${queued(id)}`);
	enqueue(chain, {
		select: `SELECT '${THROTTLE_RUN}'::text AS automation, jsonb_build_object('conversation', ${id}::text, 'held', true) AS input,
			${chain.p(until)}::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth`
	});
	return chain;
};

/** Queues every pending in-app row with the `agent.turn` run behind it, and removes the throttle run. */
export const releaseChain = (conversation: string, now: string): Chain => {
	const chain = new Chain(),
		id = chain.p(conversation);
	runPiece(chain, 'flush', `DELETE FROM sys_run WHERE ${queued(id)}`);
	const admitted = move(chain, 'admit', `m.conversation = ${id}`);
	answered(chain, conversation, now, admitted);
	return chain;
};

/** Removes the throttle run of a conversation where nothing is pending. */
export const overChain = (conversation: string): Chain => {
	const chain = new Chain(),
		id = chain.p(conversation);
	runPiece(
		chain,
		'flush',
		`DELETE FROM sys_run WHERE ${queued(id)} AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${id} AND state = 'pending')`
	);
	return chain;
};

/**
 * What a burst is decided from: its conversation's status, its pending messages, those before them, and its run, which
 * is no longer due (null) once the one that ends a hold was claimed.
 */
export const burstSql = (conversation: string): Sql =>
	sql(
		`SELECT c.status,
				EXISTS (SELECT 1 FROM sys_message m, jsonb_array_elements(c.inputs) f
					WHERE m.conversation = c.id AND m.state = 'pending' AND f->>'message' = m.id) AS files,
				(SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, ${SAID}) ORDER BY m.seq), '[]'::jsonb)
					FROM sys_message m WHERE m.conversation = c.id AND m.state = 'pending') AS pending,
				(SELECT coalesce(jsonb_agg(jsonb_build_object('role', m.role, ${SAID}) ORDER BY m.seq), '[]'::jsonb)
					FROM (SELECT * FROM sys_message WHERE conversation = c.id AND coalesce(state, '') NOT IN ('pending', 'scheduled')
						AND coalesce(role, 'user') IN ('user', 'assistant') AND coalesce(text, '') <> ''
						ORDER BY seq DESC LIMIT ${WINDOW_ROWS}) m) AS earlier,
				coalesce((SELECT jsonb_build_object('held', true, 'due', NULL) FROM sys_run WHERE ${ending('c.id')} LIMIT 1),
					(SELECT jsonb_build_object('held', coalesce((input->>'held')::boolean, false), 'due', (extract(epoch FROM due_at) * 1000)::float8)
					FROM sys_run WHERE ${queued('c.id')} ORDER BY due_at LIMIT 1)) AS run
				FROM sys_conversation c WHERE c.id = $1`,
		conversation
	);

/** Posts a message that may be part of a burst, with the burst's durable record and what the message is charged. */
export const postCommit = (
	message: MessageInsert,
	charged: Charged | undefined,
	now: string
): MessageCommit => {
	const chain = new Chain();
	if (charged !== undefined) chargedPiece(chain, charged);
	const source = postMessage(chain, message);
	backstop(chain, message.conversation, now);
	return { chain, source };
};
