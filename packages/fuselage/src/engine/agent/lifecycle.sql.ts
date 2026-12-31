// The statements between a conversation's turns (`lifecycle.ts`), described by `lifecycle.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { NoticeI18n } from '../../protocol/schema.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { noticePiece, OWN_RECIPIENT } from '../notifications/queue.ts';
import { Chain } from '../write/sql.ts';
import { FIXED } from './replies.ts';
import { messagesSql } from './turn-context.sql.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

const PENDING_CARD = `role = 'tool' AND state = 'confirm' ORDER BY seq DESC`;
const FIRST_REQUEST = `role = 'user' ORDER BY seq`;
const LAST_ANSWER = `role = 'assistant' AND meta->>'tag' IN ('reply', 'failed') ORDER BY seq DESC`;

/** The first row each clause finds in a conversation. */
const firstOf = (conversation: string, ...clauses: string[]): Sql => {
	const picks = clauses.map(
		(clause) => `(SELECT id FROM sys_message WHERE conversation = $1 AND ${clause} LIMIT 1)`
	);
	return messagesSql(`m.id IN (${picks.join(', ')})`, conversation);
};

/** What a sub-agent's report is told from: its first request, and the card it waits on. */
export const reportedSql = (child: string): Sql => firstOf(child, FIRST_REQUEST, PENDING_CARD);

/** What a completion notice is told from: the card the conversation waits on, and its last answer. */
export const answeredSql = (conversation: string): Sql =>
	firstOf(conversation, PENDING_CARD, LAST_ANSWER);

/** Closes each interrupted confirmation that nothing answered since, once. */
export const unreportedSql = (): Sql =>
	sql(
		`UPDATE sys_message m SET state = NULL, content = content ||
					jsonb_build_object('resumed', true, 'result', jsonb_build_object('error', $1::text))
				WHERE m.role = 'tool' AND m.copied_from IS NULL AND m.meta->>'tag' = 'confirm' AND NOT m.content ? 'resumed'
				AND (m.state = 'approved' OR (m.state IS NULL AND m.content->'result'->>'error' = $1))
				AND NOT EXISTS (SELECT 1 FROM sys_message a WHERE a.conversation = m.conversation AND a.seq > m.seq AND a.role = 'assistant')`,
		FIXED.unreported
	);

/** Consumes the completion notices of a settled conversation, once nothing it started still works. */
export const consumeNoticesSql = (conversation: string, now: string): Sql =>
	sql(
		`DELETE FROM fus_conversation_notify n
USING sys_conversation c
WHERE n.conversation = c.id
	AND c.id = $1
	AND c.status = 'idle'
	AND c.integration IS NULL
	AND c.parent IS NULL
	AND NOT EXISTS (SELECT 1 FROM sys_message j WHERE j.conversation IS NULL AND j.state = 'job' AND j.content->>'conversation' = c.id)
	AND NOT EXISTS (
		WITH RECURSIVE up AS (
			SELECT r.id::text AS id, r.trigger FROM sys_run r
			WHERE r.state = 'running' OR (r.state = 'queued' AND (r.attempts > 0 OR r.due_at <= $2::timestamptz))
			UNION
			SELECT p.id::text, p.trigger FROM sys_run p JOIN up ON p.id::text = up.trigger->'by'->>'run'
		)
		SELECT 1 FROM up WHERE up.trigger->'agent'->>'conversation' = c.id
	)
RETURNING n.member, c.title`,
		conversation,
		now
	);

/** Sends each recipient the completion notice, once, and the conversation's row says it changed. */
export const noticeChain = (
	conversation: string,
	now: string,
	notice: {
		readonly title: string;
		readonly body: string;
		readonly i18n: NoticeI18n;
		readonly link: { readonly path: string; readonly label: string };
		readonly recipients: readonly { readonly id: string; readonly once: string }[];
	}
): Chain => {
	const { title, body, i18n, link, recipients } = notice,
		chain = new Chain();
	noticePiece(
		chain,
		'agent_done',
		`INSERT INTO sys_notification (id, recipient, member, title, body, link, once, attachments, at)
SELECT u.once, ${OWN_RECIPIENT} || jsonb_build_object('i18n', ${chain.p(i18n)}::jsonb),
	u.id, ${chain.p(title)}, ${chain.p(body)}, ${chain.p(link)}::jsonb, u.once, '[]'::jsonb, ${chain.p(now)}::timestamptz
FROM jsonb_to_recordset(${chain.p(recipients)}::jsonb) AS u(id text, once text)
ON CONFLICT (once) DO NOTHING`
	);
	capturePiece(
		chain,
		'agent_done_conv',
		'sys_conversation',
		`UPDATE sys_conversation SET updated_at = ${chain.p(now)}::timestamptz WHERE id = ${chain.p(conversation)}`
	);
	return chain;
};

/** Releases the conversations of failed turn runs. */
export const releaseSql = (conversations: readonly string[]): Sql =>
	sql(
		`UPDATE sys_conversation AS c SET status = 'idle', lease_turn = NULL, revision = revision + 1, updated_at = now()
				WHERE c.status = 'running' AND c.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		JSON.stringify(conversations)
	);

/** The ended runs among `ids` a conversation has yet to hear of, and the turn runs that failed for good. */
export const endedRunsSql = (ids: readonly string[]): Sql =>
	sql(
		`SELECT r.id::text AS id, r.automation, r.state, r.error->>'message' AS error,
				coalesce(r.trigger->'agent'->>'conversation', r.input->>'conversation') AS conversation
				FROM sys_run r WHERE r.id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) AND r.state NOT IN ('queued', 'running')
				AND ((r.trigger->'agent'->>'conversation' IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = r.trigger->'agent'->>'conversation' AND m.meta->>'run' = r.id::text))
				OR (r.automation = '${TURN_RUN}' AND r.state = 'failed'))`,
		JSON.stringify(ids)
	);

/** A conversation no turn runs is idle, if the lease it was read with still holds. */
export const settleSql = (id: string, lease: string | null): Sql =>
	sql(
		`UPDATE sys_conversation AS c SET status = 'idle', lease_turn = NULL
					WHERE id = $1 AND status = 'running' AND lease_turn IS NOT DISTINCT FROM $2::text`,
		id,
		lease
	);

/** Another run stands behind the conversation's running turn. */
export const standInChain = (id: string, now: string): Chain => {
	const chain = new Chain();
	enqueueTurn(chain, id, now);
	return chain;
};
