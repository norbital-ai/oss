// The envoys' statements (`index.ts`), each built whole from its inputs and described against the schema by
// `index.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { chargedPiece, type Charge } from '../access/rate.ts';
import { visitorAs, type As } from '../agent/schema.ts';
import { enqueueTurn } from '../agent/turns.ts';
import { msg as messagePiece } from '../conversations/store.ts';
import type { Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { DELIVER, EPOCH } from '../integrations/outbound.ts';
import { enqueue, next_due } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';

/** A settled batch: the charges saved, the rows that start no turn settled, and the admitted ones queued with their turn. */
export const admitCommit = (batch: {
	readonly conversation: string;
	readonly now: number;
	readonly charges: readonly Charge[];
	readonly settled: readonly {
		readonly id: string;
		readonly addressed: boolean;
		readonly refused: string | null;
	}[];
	readonly admitted: readonly { readonly id: string; readonly as: As }[];
}): Commit => {
	const { charges, now, settled, admitted } = batch;
	const chain = new Chain();
	chargedPiece(chain, { charges, now });
	// an aside joins the transcript where it is settled, the tail, oldest first, as in triage's `settleCommit`; a refused
	// message is never shown to the model and keeps its place
	if (settled.length > 0)
		messagePiece(
			chain,
			`WITH settling AS MATERIALIZED (
				   SELECT v.id, v.addressed, v.refused, a.seq
				   FROM jsonb_to_recordset(${chain.p(settled)}::jsonb) AS v(id text, addressed boolean, refused text)
				   JOIN sys_message a ON a.id = v.id
				 )
				 UPDATE sys_message m SET state = NULL, addressed = settled.addressed, refused = coalesce(settled.refused, m.refused), seq = settled.seq
				 FROM (SELECT id, addressed, refused, CASE WHEN addressed THEN seq ELSE nextval(pg_get_serial_sequence('sys_message', 'seq')) END AS seq
				       FROM settling ORDER BY settling.seq) settled
				 WHERE m.id = settled.id`,
			'm.id'
		);
	if (admitted.length > 0) {
		const entries = admitted.map((entry) => ({ id: entry.id, as: entry.as }));
		const source = messagePiece(
			chain,
			`UPDATE sys_message m SET addressed = true, refused = NULL, role = 'user', state = 'queued', mode = 'agent',
				 "as" = v.as, content = jsonb_build_object('text', coalesce(m.text, '')), author = coalesce(m.sender_name, m.sender)
				 FROM (SELECT e->>'id' AS id, e->'as' AS "as" FROM jsonb_array_elements(${chain.p(entries)}::jsonb) e) v
				 WHERE m.id = v.id AND m.role IS NULL AND m.deleted_at IS NULL`,
			'm.id'
		);
		enqueueTurn(
			chain,
			batch.conversation,
			new Date(now).toISOString(),
			`EXISTS (SELECT 1 FROM ${source})`,
			admitted.every(({ as }) => visitorAs(as))
		);
	}
	return { chain, select: `${next_due(chain)}::text AS due` };
};

/** Where a conversation's replies go: its instance, its thread, and its latest inbound message's sender and subject. */
export const shippingSql = (conversation: string): Sql =>
	sql(
		`SELECT c.integration, c.thread, i.integration AS definition, (SELECT jsonb_build_object('sender', sender, 'subject', email->>'subject')
			FROM sys_message WHERE conversation = c.id AND direction = 'inbound' ORDER BY seq DESC LIMIT 1) AS last
			FROM sys_conversation c JOIN sys_integration i ON i.id = c.integration WHERE c.id = $1 AND i.owner IS NULL`,
		conversation
	);

/** A conversation's finished replies queued on its instance with their delivery run, as mail where `email` says to whom. */
export const shipCommit = (
	conversation: string,
	integration: string,
	now: string,
	email:
		{ readonly to: string; readonly subject: string; readonly thread: string | null } | undefined
): Commit => {
	const message =
		email !== undefined
			? `jsonb_build_object('to', jsonb_build_array($4::text), 'subject', $5::text, 'text', m.text, 'thread', $6::text)`
			: `jsonb_build_object('to', $1::text, 'text', m.text)`;
	const chain = new Chain();
	chain.params.push(
		conversation,
		integration,
		now,
		...(email !== undefined ? [email.to, email.subject, email.thread] : [])
	);
	const source = messagePiece(
		chain,
		`UPDATE sys_message m SET direction = 'outbound', status = 'queued', integration = $2, message = ${message},
            epoch = ${EPOCH}, next_attempt_at = $3::timestamptz
            WHERE m.conversation = $1 AND m.role = 'assistant' AND m.direction IS NULL AND coalesce(m.text, '') <> '' AND m.state IS DISTINCT FROM 'streaming'
            AND ${email !== undefined ? `m.meta->>'tag' IN ('reply', 'failed')` : `(m.meta IS NULL OR m.meta->>'tag' IN ('reply', 'failed'))`}`,
		'm.id'
	);
	enqueue(chain, {
		select: `SELECT '${DELIVER}'::text AS automation, '{}'::jsonb AS input, $3::timestamptz AS due_at, 'schedule'::text AS cause, 0 AS depth WHERE EXISTS (SELECT 1 FROM ${source})`
	});
	return {
		chain,
		select: `(SELECT count(*) FROM ${source})::int AS n, ${next_due(chain)}::text AS due`
	};
};
