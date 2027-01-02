// Channel triage's statements (`triage.ts`), each built whole from its inputs and described against the schema by
// `triage.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { HandleKind } from '../../decl/runtime/integration.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { unknownSenders } from '../envoys/senders.ts';
import {
	enqueue,
	next_due,
	queue_writes,
	visitorTrigger,
	type WriteTrigger
} from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import { CHANNEL_TRIAGE, filesOf, msg as messagePiece, triageKey } from './store.ts';
import type { Settlement } from './triage.kernel.ts';
import { WINDOW_ROWS } from './triage-shared.ts';

/** The rows that may start work, their channel and its instance: whose work that is. */
export type From = readonly [
	rows: readonly {
		readonly direction: string | null;
		readonly sender: string | null;
		readonly authenticated: string | null;
	}[],
	channel: { readonly kind: 'chat' | 'email'; readonly handle: HandleKind | null },
	instance: string
];

/** SQL: whether people not signed in here sent all of these, so what they start waits behind everyone else's. */
const fromVisitors = (chain: Chain, ...[rows, spec, instance]: From): string =>
	rows.some((row) => row.direction === 'outbound')
		? 'false'
		: unknownSenders(
				chain,
				instance,
				spec.handle,
				rows.flatMap(({ sender, authenticated }) =>
					sender === null || (spec.kind === 'email' && authenticated !== 'true') ? [] : [sender]
				)
			);

/** A conversation and the instance it is on. */
export const conversationSql = (conversation: string): Sql =>
	sql(
		`SELECT c.id, c.integration, c.thread, c.kind, c.status, c.envoy,
		 i.integration AS definition, i.owner, i.active, i.classifier
		 FROM sys_conversation c
		 JOIN sys_integration i ON i.id = c.integration
		 WHERE c.id = $1`,
		conversation
	);

/** A conversation's unsettled messages, oldest first, at most `limit`; `files`: whether each names its files. */
export const unsettledSql = (conversation: string, limit: number, files: boolean): Sql =>
	sql(
		`SELECT m.id, m.direction, m.origin, m.sender, m.sender_name,
		 coalesce(m.text, '') AS text,
		 (extract(epoch FROM coalesce(m.sent_at, m.created_at)) * 1000)::float8 AS at,
		 m.invocation, m.state,
		 m.email->>'subject' AS subject,
		 m.email->>'authenticated' AS authenticated,
		 m.email->'headers' AS headers,
		 ${files ? filesOf('m') : "'[]'::jsonb"} AS files
		 FROM sys_message m
		 WHERE m.conversation = $1
		   AND m.origin IS NOT NULL
		   AND m.addressed IS NULL
		   AND m.role IS NULL
		   AND m.deleted_at IS NULL
		 ORDER BY m.seq ASC
		 LIMIT ${limit}`,
		conversation
	);

/** The settled messages a burst is judged against, newest first. */
export const windowSql = (conversation: string): Sql =>
	sql(
		`SELECT CASE
		   WHEN role = 'assistant' THEN 'assistant'
		   WHEN role IS NULL AND direction = 'outbound' AND origin IS NULL THEN 'assistant'
		   WHEN direction = 'outbound' THEN 'outbound'
		   ELSE 'inbound'
		 END AS role,
		 coalesce(author, sender_name, sender) AS sender,
		 coalesce(text, '') AS text,
		 (extract(epoch FROM coalesce(sent_at, created_at)) * 1000)::float8 AS at,
		 addressed IS NOT DISTINCT FROM false AS filtered
		 FROM sys_message
		 WHERE conversation = $1
		   AND deleted_at IS NULL
		   AND NOT (origin IS NOT NULL AND addressed IS NULL AND role IS NULL)
		   AND coalesce(state, '') NOT IN ('pending', 'scheduled')
		   AND (role IN ('user', 'assistant') OR role IS NULL AND (origin IS NOT NULL OR status = 'sent'))
		   AND coalesce(text, '') <> ''
		 ORDER BY seq DESC
		 LIMIT ${WINDOW_ROWS}`,
		conversation
	);

/** The active Envoys bound to a conversation's channel. */
export const bindingsSql = (conversation: string): Sql =>
	sql(
		`SELECT ec.id::text AS id, ec.envoy::text AS envoy, e.audience, ec.scope, ec.group_messages
		 FROM sys_envoy_channel ec
		 JOIN sys_envoy e ON e.id = ec.envoy
		 JOIN sys_conversation c ON c.integration = ec.integration
		 JOIN sys_integration i ON i.id = ec.integration
		 WHERE c.id = $1 AND i.active AND i.owner IS NULL AND ec.active AND e.active AND cardinality(e.policies) > 0
		 ORDER BY ec.id`,
		conversation
	);

/** The assistant's last message in a conversation, whom it answered, and who wrote since. */
export const lastAnswerSql = (conversation: string): Sql =>
	sql(
		`SELECT coalesce(a.text, '') AS text,
		 coalesce(a.meta->>'asked' = 'true', false) AS asked,
		 (extract(epoch FROM coalesce(a.sent_at, a.created_at)) * 1000)::float8 AS at,
		 p.who AS partner, p.name,
		 (SELECT coalesce(jsonb_agg(coalesce(o.sender, o."as"->>'member')), '[]'::jsonb)
		  FROM sys_message o
		  WHERE o.conversation = $1 AND o.seq > a.seq
		    AND coalesce(o.role, 'user') = 'user'
		    AND o.direction IS DISTINCT FROM 'outbound'
		    AND coalesce(o.state, '') <> 'pending'
		    AND NOT (o.origin IS NOT NULL AND o.addressed IS NULL AND o.role IS NULL)
		    AND coalesce(o.sender, o."as"->>'member') IS NOT NULL) AS since
		 FROM sys_message a
		 LEFT JOIN LATERAL (
		   SELECT coalesce(u.sender, u."as"->>'member') AS who,
		          coalesce(u.author, u.sender_name, u.sender) AS name
		   FROM sys_message u
		   WHERE u.conversation = $1 AND u.delivered_turn = a.turn
		   ORDER BY u.seq DESC LIMIT 1
		 ) p ON true
		 WHERE a.conversation = $1 AND a.role = 'assistant' AND coalesce(a.text, '') <> ''
		 ORDER BY a.seq DESC LIMIT 1`,
		conversation
	);

/** Where a conversation's typing is shown. */
export const typingThreadSql = (conversation: string): Sql =>
	sql('SELECT integration, thread FROM sys_conversation WHERE id = $1', conversation);

/** The Envoy a conversation's messages go to. */
export const envoyCommit = (conversation: string, envoy: string): Commit => {
	const chain = new Chain();
	capturePiece(
		chain,
		'conv_envoy',
		'sys_conversation',
		`UPDATE sys_conversation SET envoy = ${chain.p(envoy)} WHERE id = ${chain.p(conversation)} AND envoy IS DISTINCT FROM ${chain.p(envoy)}`
	);
	return { chain, select: '' };
};

/**
 * Settles the messages of `plan` decided for the history or the listeners alone, tells the listeners, and queues a run
 * for what a full read did not reach.
 */
export const settleCommit = (
	plan: Omit<Settlement, 'envoy'>,
	conversation: string,
	now: string,
	listeners: readonly WriteTrigger[],
	from: From | undefined
): Commit => {
	const chain = new Chain();
	const visitor = () => (from === undefined ? 'false' : fromVisitors(chain, ...from));
	// in an Envoy's chat an aside joins the transcript where it is settled, the tail, oldest first, as a heard message does
	// (`claim`): a turn may have read and written past it meanwhile, and what the model already read never moves
	if (plan.ignored.length > 0)
		messagePiece(
			chain,
			`WITH aside AS MATERIALIZED (
			   SELECT a.id, a.seq, c.envoy IS NOT NULL AS read
			   FROM sys_message a JOIN sys_conversation c ON c.id = a.conversation
			   WHERE a.conversation = ${chain.p(conversation)}
			     AND a.id IN (SELECT jsonb_array_elements_text(${chain.p(plan.ignored)}::jsonb))
			 )
			 UPDATE sys_message m SET state = NULL, addressed = false, seq = settled.seq
			 FROM (SELECT id, CASE WHEN read THEN nextval(pg_get_serial_sequence('sys_message', 'seq')) ELSE seq END AS seq
			       FROM aside ORDER BY aside.seq) settled
			 WHERE m.id = settled.id AND m.role IS NULL AND m.deleted_at IS NULL`
		);
	if (plan.workspace.length > 0)
		messagePiece(
			chain,
			`UPDATE sys_message m SET state = NULL, addressed = true
			 WHERE m.conversation = ${chain.p(conversation)}
			   AND m.id IN (SELECT jsonb_array_elements_text(${chain.p(plan.workspace)}::jsonb))
			   AND m.role IS NULL AND m.deleted_at IS NULL`
		);
	if (plan.tells.length > 0)
		queue_writes(
			chain,
			listeners,
			`${chain.p(now)}::timestamptz`,
			`(SELECT 'sys_message'::text AS c, t.id, 'create'::text AS op, NULL::jsonb AS o, to_jsonb(m) AS n FROM jsonb_array_elements_text(${chain.p(plan.tells)}::jsonb) AS t(id) LEFT JOIN sys_message m ON m.id = t.id)`,
			0,
			{ visitor: visitor() }
		);
	if (plan.continues)
		enqueue(
			chain,
			{
				select: `SELECT '${CHANNEL_TRIAGE}'::text AS automation,
				 jsonb_build_object('conversation', ${chain.p(conversation)}::text) AS input,
				 ${chain.p(now)}::timestamptz AS due_at,
				 ${chain.p(triageKey(conversation))}::text AS key,
				 'schedule'::text AS cause, 0 AS depth, ${visitorTrigger(`${chain.p(now)}::text`, visitor())} AS trigger`
			},
			{ conflict: 'keep' }
		);
	return { chain, select: `${next_due(chain)}::text AS due` };
};

/** Marks `messages` as being decided. */
export const pendingCommit = (conversation: string, messages: readonly string[]): Commit => {
	const chain = new Chain();
	messagePiece(
		chain,
		`UPDATE sys_message m SET state = 'pending'
		 WHERE m.conversation = ${chain.p(conversation)}
		   AND m.id IN (SELECT jsonb_array_elements_text(${chain.p(messages)}::jsonb))
		   AND m.addressed IS NULL AND m.role IS NULL AND m.deleted_at IS NULL`
	);
	return { chain, select: '' };
};

/** Holds a burst whose text has not ended until `until`. */
export const holdCommit = (
	conversation: string,
	now: string,
	until: string,
	from: From
): Commit => {
	const chain = new Chain();
	enqueue(
		chain,
		{
			select: `SELECT '${CHANNEL_TRIAGE}'::text AS automation,
			 jsonb_build_object('conversation', ${chain.p(conversation)}::text, 'held', true, 'first', to_jsonb(${chain.p(now)}::timestamptz)) AS input,
			 ${chain.p(until)}::timestamptz AS due_at,
			 ${chain.p(triageKey(conversation))}::text AS key,
			 'schedule'::text AS cause, 0 AS depth, ${visitorTrigger(`${chain.p(until)}::text`, fromVisitors(chain, ...from))} AS trigger`
		},
		{ conflict: 'replace' }
	);
	return { chain, select: `${next_due(chain)}::text AS due` };
};
