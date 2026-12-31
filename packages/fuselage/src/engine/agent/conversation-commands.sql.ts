// The statements of a whole conversation's commands (`conversation-commands.ts`), described by
// `conversation-commands.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { post as postMessage } from '../conversations/store.ts';
import { capturePiece } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { runPiece } from '../runs/rows.ts';
import type { AgentsShape } from '../services.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import { setConversationSql } from './conversation.sql.ts';
import { TURN_RUN } from './turns.ts';

/** SQL: a conversation and its sub-agents. */
const FAMILY = 'IN (SELECT id FROM sys_conversation WHERE id = $1 OR parent = $1)';

/** A host's notice as queued input, once per notice; `text` is what the transcript shows of it. */
export const noticeCommit = (
	o: Parameters<AgentsShape['notify']>[0],
	text: string
): MessageCommit => {
	const chain = new Chain();
	const source = postMessage(
		chain,
		{
			conversation: o.conversation,
			role: 'system',
			content: { text },
			text,
			state: 'queued',
			mode: 'agent',
			as: o.as ?? null,
			meta: { tag: 'note', notice: o.id, ...(text === o.text ? {} : { full: o.text }) }
		},
		`NOT EXISTS (SELECT 1 FROM sys_message WHERE conversation = ${chain.p(o.conversation)} AND meta->>'notice' = ${chain.p(o.id)})`
	);
	return { chain, source };
};

/** The conversation's model. */
export const modelSql = (id: string, model: string): Sql =>
	setConversationSql(id, 'model = $2', model);

/** The plan (jsonb) starts at the transcript as it stands. */
export const startPlanSql = (id: string, plan: Json): Sql =>
	setConversationSql(
		id,
		`plan = $2::jsonb || jsonb_build_object('checkpoint',
				(SELECT coalesce(max(m.seq), 0) FROM sys_message m WHERE m.conversation = c.id))`,
		plan
	);

/** The conversation has no plan. */
export const discardPlanSql = (id: string): Sql => setConversationSql(id, 'plan = NULL');

/** The conversation is archived, or back on the list. */
export const archiveSql = (id: string, archived: boolean): Sql =>
	setConversationSql(id, `archived_at = ${archived ? 'now()' : 'NULL'}`);

/** A conversation and its sub-agents. */
export const familySql = (id: string): Sql =>
	sql('SELECT id FROM sys_conversation WHERE id = $1 OR parent = $1', id);

/** Deletes the messages of a conversation and its sub-agents. */
export const removeMessagesSql = (id: string): Sql =>
	sql(`DELETE FROM sys_message m WHERE conversation ${FAMILY}`, id);

/** Deletes a conversation and its sub-agents, with their queued turns. */
export const removeChain = (id: string): Chain => {
	const chain = new Chain();
	chain.params.push(id);
	runPiece(
		chain,
		'unqueued',
		`DELETE FROM sys_run WHERE automation = '${TURN_RUN}' AND state = 'queued' AND input->>'conversation' ${FAMILY}`
	);
	capturePiece(
		chain,
		'removed',
		'sys_conversation',
		'DELETE FROM sys_conversation WHERE id = $1 OR parent = $1'
	);
	return chain;
};
