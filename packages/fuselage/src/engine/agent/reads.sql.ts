// The agent panel's and the shell inbox's reads (`reads.ts`), each built whole from its inputs and described against the
// schema by `reads.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { ReadIR } from '../../protocol/reads.ts';
import { transcriptSql } from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import { INBOX_LIMIT } from '../notifications/rows.ts';
import { CONVERSATIONS, sharedConversations } from './conversation-list.ts';

/** A conversation's rows, or those from the row `from` on. */
export const messagesSql = (conversation: string, from: number | undefined): Sql =>
	from === undefined
		? sql(transcriptSql(), conversation)
		: sql(transcriptSql('AND m.seq >= $2 ORDER BY m.seq'), conversation, from);

/** A conversation's status and files, and whether `viewer` is told when it completes. */
export const sessionSql = (conversation: string, viewer: string | null): Sql =>
	sql(
		`SELECT c.status, c.inputs, c.outputs, EXISTS (SELECT 1 FROM fus_conversation_notify n
				WHERE n.conversation = c.id AND n.member = $2::text) AS notify
			FROM sys_conversation c WHERE c.id = $1`,
		conversation,
		viewer
	);

/** The conversations a reader's list holds, most recently active first. */
export const conversationsSql = (
	{
		member,
		id,
		workspace,
		envoy,
		archived
	}: Pick<
		Extract<ReadIR, { readonly kind: 'conversations' }>,
		'member' | 'id' | 'workspace' | 'envoy' | 'archived'
	>,
	admin: boolean,
	staff: boolean
): Sql => {
	const params: (string | boolean)[] = [];
	const nextParam = (value: string | boolean) => {
		params.push(value);
		return `$${params.length}`;
	};
	// an envoy's sessions name neither the reader nor staff, and a statement is sent only the parameters its text uses
	const scope = (): string => {
		if (envoy !== undefined) return `c.envoy = ${nextParam(envoy)} AND ${nextParam(admin)}`;
		const reader = nextParam(member),
			isAdmin = nextParam(admin),
			shared = sharedConversations({
				member: `${reader}::text`,
				admin: isAdmin,
				staff: nextParam(staff)
			});
		return workspace
			? `((c.integration IS NULL AND c.owner IS NOT NULL AND ${isAdmin}) OR ${shared})`
			: `c.parent IS NULL AND (c.owner = ${reader} OR ${shared})`;
	};
	const where = [
		scope(),
		...(id === undefined ? [] : [`c.id = ${nextParam(id)}`]),
		...((workspace || envoy !== undefined) && archived === undefined
			? []
			: [`c.archived_at IS ${archived === true ? 'NOT NULL' : 'NULL'}`])
	];
	return sql(
		`SELECT (to_jsonb(c) - '{inputs,outputs}'::text[]) || jsonb_build_object(
				'peer', CASE WHEN c.kind = 'dm' THEN (SELECT u.name FROM sys_message p
					JOIN sys_user u ON u.id = COALESCE(p."as"->'envoy'->>'member', p."as"->>'member', p.author) WHERE p.conversation = c.id
					ORDER BY p.seq LIMIT 1) ${workspace ? 'ELSE (SELECT u.name FROM sys_user u WHERE u.id = c.owner)' : ''} END,
				'task_run', CASE WHEN c.kind = 'task' THEN (SELECT split_part(m."as"->>'run', ':', 1) FROM sys_message m
					WHERE m.conversation = c.id AND m."as"->>'run' IS NOT NULL ORDER BY m.seq LIMIT 1) END,
				'indicator', CASE
					WHEN c.status = 'running' THEN NULL
					WHEN EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = c.id AND m.copied_from IS NULL AND m.state = 'confirm') THEN 'approval'
					ELSE (
						SELECT CASE
							WHEN m.meta->>'tag' = 'failed' THEN 'error'
							WHEN (m.meta->>'asked')::boolean IS TRUE AND COALESCE((m.meta->>'answered')::boolean, false) IS NOT TRUE THEN 'question'
							WHEN m.meta->>'tag' = 'reply' THEN 'done'
							ELSE NULL
						END
						FROM sys_message m
						WHERE m.conversation = c.id AND m.copied_from IS NULL AND m.role = 'assistant'
							AND m.state IS DISTINCT FROM 'streaming' AND m.meta->>'tag' IN ('reply', 'failed')
						ORDER BY m.seq DESC LIMIT 1
					)
				END
			) AS r FROM sys_conversation c WHERE ${where.join(' AND ')}
			ORDER BY c.updated_at DESC, c.id COLLATE "C" DESC LIMIT ${CONVERSATIONS}`,
		...params
	);
};

/** A member's newest notices. */
export const noticesSql = (member: string): Sql =>
	sql(
		`SELECT to_jsonb(n) AS r FROM (SELECT id, source, title, body, link, recipient->'i18n' AS i18n, at, read_at
				FROM sys_notification WHERE member = $1 ORDER BY at DESC, id COLLATE "C" DESC LIMIT ${INBOX_LIMIT}) n
			ORDER BY n.at DESC, n.id COLLATE "C" DESC`,
		member
	);

/** How many of a member's notices are unread, and the snapshot that count was read at. */
export const unreadSql = (member: string): Sql =>
	sql(
		`SELECT jsonb_build_object('unread', count(*)::int, 'snapshot', pg_current_snapshot()::text) AS state
			FROM sys_notification WHERE member = $1 AND read_at IS NULL`,
		member
	);
