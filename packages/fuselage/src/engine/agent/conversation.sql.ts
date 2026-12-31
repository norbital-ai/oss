// The `sys_conversation` row's statements (`conversation.ts`), described by `conversation.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { cancel as cancelMessage, decline } from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { runPiece } from '../runs/rows.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { DEFAULT_MODEL } from './models.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

export const CONVERSATION_COLUMNS =
	'id, title, owner, envoy, integration, thread, kind, parent, status, lease_turn, model, plan, run';

/** The conversation's queued `agent.turn` run (`enqueueTurn`). */
const queuedTurn = (chain: Chain, id: string) =>
	`automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' = ${chain.p(id)}`;

/** Changes the conversation row as one captured piece of `chain`, named for what it does. */
const update = (chain: Chain, name: string, set: string, where: string): string =>
	capturePiece(
		chain,
		name,
		'sys_conversation',
		`UPDATE sys_conversation SET ${set} WHERE ${where}`
	);

const held = (chain: Chain, id: string, turn: string) =>
	`id = ${chain.p(id)} AND lease_turn = ${chain.p(turn)} AND status = 'running'`;

/** A plain statement over `sys_conversation` rows, as one captured piece. */
export const conversationChange = (statement: Sql): Chain => {
	const chain = new Chain();
	capturePiece(chain, 'conversation', 'sys_conversation', chain.embed(statement));
	return chain;
};

/** Sets columns of conversation `$1` (`c`): `set` is SQL, and `params` are its `$2` on. */
export const setConversationSql = (id: string, set: string, ...params: Json[]): Sql =>
	sql(
		`UPDATE sys_conversation AS c SET ${set}, revision = revision + 1, updated_at = now() WHERE id = $1`,
		id,
		...params
	);

/** One conversation. */
export const conversationSql = (id: string): Sql =>
	sql(`SELECT ${CONVERSATION_COLUMNS} FROM sys_conversation WHERE id = $1`, id);

/** A new conversation. */
export const startSql = (id: string, o: Parameters<AgentsShape['start']>[0]): Sql =>
	sql(
		`INSERT INTO sys_conversation (id, title, owner, envoy, integration, thread, parent, model, kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		id,
		o.title ?? null,
		o.owner ?? null,
		o.envoy ?? null,
		o.integration ?? null,
		o.thread ?? null,
		o.parent ?? null,
		o.model ?? DEFAULT_MODEL,
		o.kind ?? null
	);

/** A conversation's sub-agents, newest first. One with input to take is about to run; one whose card is up waits for its answer. */
export const childrenSql = (parent: string): Sql =>
	sql(
		`SELECT c.id AS task_id, c.title, CASE WHEN c.status <> 'idle' THEN c.status
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.state = 'queued') THEN 'running'
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.state = 'confirm') THEN 'waits for the person'
					ELSE 'idle' END AS status
				FROM sys_conversation c WHERE c.parent = $1 ORDER BY c.created_at DESC`,
		parent
	);

/** A turn takes a conversation that is not stopped, with the run that goes on from it if this process dies. */
export const claimChain = (id: string, turn: string, at: string): Chain => {
	const chain = new Chain();
	const claimed = update(
		chain,
		'claimed',
		`status = 'running', lease_turn = ${chain.p(turn)}, updated_at = ${chain.p(at)}::timestamptz`,
		`id = ${chain.p(id)} AND status <> 'stopped'`
	);
	enqueueTurn(chain, id, at, `EXISTS (SELECT 1 FROM ${claimed})`);
	return chain;
};

/** Whether the turn holds the conversation. */
export const activeSql = (id: string, turn: string): Sql =>
	sql(
		`SELECT EXISTS (SELECT 1 FROM sys_conversation WHERE id = $1 AND lease_turn = $2 AND status = 'running')`,
		id,
		turn
	);

/** The turn lets go of its conversation, and the queued run that goes on from it is due `at`. */
export const releaseChain = (id: string, turn: string, at: string): Chain => {
	const chain = new Chain();
	const released = update(chain, 'released', 'lease_turn = NULL', held(chain, id, turn));
	runPiece(
		chain,
		'moved',
		`UPDATE sys_run SET due_at = ${chain.p(at)}::timestamptz WHERE ${queuedTurn(chain, id)} AND EXISTS (SELECT 1 FROM ${released})`
	);
	return chain;
};

/** The turn settles its conversation, whose queued run goes: `onlyEmpty`, only while no input waits. */
export const idleChain = (id: string, turn: string, onlyEmpty: boolean): Chain => {
	const chain = new Chain();
	const waiting = onlyEmpty
		? `AND NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${chain.p(id)} AND state = 'queued')`
		: '';
	const settled = update(
		chain,
		'settled',
		`status = 'idle', lease_turn = NULL`,
		`${held(chain, id, turn)} ${waiting}`
	);
	runPiece(
		chain,
		'unqueued',
		`DELETE FROM sys_run WHERE ${queuedTurn(chain, id)} AND EXISTS (SELECT 1 FROM ${settled})`
	);
	return chain;
};

/** Stops a conversation, and leaves nothing of it waiting. */
export const stopChain = (id: string): Chain => {
	const chain = new Chain();
	update(
		chain,
		'stopped',
		`status = 'stopped', lease_turn = NULL, revision = revision + 1, updated_at = now()`,
		`id = ${chain.p(id)}`
	);
	chain.cte(
		'unsubscribed',
		`DELETE FROM fus_conversation_notify WHERE conversation = ${chain.p(id)}`
	);
	runPiece(chain, 'unqueued', `DELETE FROM sys_run WHERE ${queuedTurn(chain, id)}`);
	cancelMessage(chain, id, null);
	decline(chain, id, 'Stopped before approval.');
	return chain;
};

/** A stopped conversation takes input again. */
export const resumeSql = (id: string): Sql =>
	sql(
		`UPDATE sys_conversation SET status = 'idle', revision = revision + 1, updated_at = now() WHERE id = $1 AND status = 'stopped'`,
		id
	);

/**
 * What a person's message does to its conversation: a stopped one runs again (the stopped turn's cancelled inputs stay
 * cancelled), an archived one is back on the list, and an untitled one is named by it. Its own statement: posting a file
 * writes the same row, and one statement cannot write a row twice.
 */
export const opened = (conversation: string, text: string): Chain => {
	const chain = new Chain();
	capturePiece(
		chain,
		'opened',
		'sys_conversation',
		`UPDATE sys_conversation SET status = CASE WHEN status = 'stopped' THEN 'idle' ELSE status END,
		title = coalesce(title, left(${chain.p(text)}, 80)), archived_at = NULL WHERE id = ${chain.p(conversation)} AND (status = 'stopped' OR title IS NULL OR archived_at IS NOT NULL)`
	);
	return chain;
};
