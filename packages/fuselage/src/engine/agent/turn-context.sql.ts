// What a step reads of its conversation, and the plan it writes (`turn-context.ts`), described by
// `turn-context.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { MSG } from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import { setConversationSql } from './conversation.sql.ts';

/** The messages (`m`) a condition picks, each with its files. */
export const messagesSql = (where: string, ...params: Json[]): Sql =>
	sql(`SELECT ${MSG} FROM sys_message m WHERE ${where}`, ...params);

/** When the conversation last heard a workspace event, else when it began. */
export const heardSinceSql = (conversation: string): Sql =>
	sql(
		`SELECT to_json(coalesce(max((meta->>'at')::timestamptz) FILTER (WHERE meta->>'tag' = 'event'), min(created_at)))#>>'{}'
				 FROM sys_message WHERE conversation = $1`,
		conversation
	);

/** The newest row that says whom it acts for: anyone's, or a person's message alone (`role`). */
export const newestSenderSql = (conversation: string, role: 'user' | null): Sql =>
	messagesSql(
		`m.conversation = $1 AND ($2::text IS NULL OR m.role = $2)
		AND m."as" IS NOT NULL AND m."as" <> 'null'::jsonb ORDER BY m.seq DESC LIMIT 1`,
		conversation,
		role
	);

/**
 * What says which language `member` selected, what counts most first: the choice saved on their record, and the page they
 * last wrote from in `conversation` (null: none, as on a channel).
 */
export const languageChoicesSql = (member: string, conversation: string | null): Sql =>
	sql(
		`SELECT jsonb_build_array(
			(SELECT preferences->>'locale' FROM sys_user WHERE id = $1),
			(SELECT content->>'locale' FROM sys_message WHERE conversation = $2 AND role = 'user'
				AND content->>'locale' IS NOT NULL ORDER BY seq DESC LIMIT 1))`,
		member,
		conversation
	);

/** What was said in the conversation, newest first: the last `limit` messages, or those before a sequence number. */
export const saidSql = (conversation: string, before: number | null, limit: number): Sql =>
	messagesSql(
		`conversation = $1 AND deleted_at IS NULL AND refused IS NULL AND coalesce(role, 'user') IN ('user', 'assistant')
				AND coalesce(state, '') <> 'scheduled' AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
		conversation,
		before,
		limit
	);

/** The whole result of a call, or of the notice or job of that name. */
export const outputSql = (conversation: string, call: string): Sql =>
	sql(
		`SELECT coalesce(meta->'full', CASE role WHEN 'tool' THEN content->'result' ELSE to_jsonb(text) END) AS full
					FROM sys_message WHERE conversation = $1 AND ((role = 'tool' AND content->>'id' = $2)
						OR (role = 'system' AND meta->>'tag' = 'note' AND (meta->>'notice' = $2 OR meta->>'job' = $2)))
					ORDER BY seq DESC LIMIT 1`,
		conversation,
		call
	);

/** The messages that hold `text`: this conversation's, and those of the `member`'s own, on one `instance` alone if named. */
export const historySql = (
	text: string,
	conversation: string,
	member: string | null,
	limit: number,
	instance: string | null
): Sql =>
	sql(
		`SELECT m.conversation, m.seq, m.role, coalesce(m.author, m.sender_name, m.sender) AS author,
						CASE WHEN length(m.text) > 500 THEN left(m.text, 500) || '… [the first 500 of ' || length(m.text) || ' characters]' ELSE m.text END AS text,
						m.created_at::text AS at
					FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
					WHERE strpos(lower(m.text), lower($1)) > 0 AND m.role IN ('user', 'assistant') AND m.deleted_at IS NULL
						AND (m.conversation = $2 OR ($3::text IS NOT NULL AND CASE WHEN $5::text IS NULL THEN c.owner = $3 OR m."as"->>'member' = $3
							ELSE c.integration = $5 AND EXISTS (SELECT 1 FROM sys_message p WHERE p.conversation = c.id AND p."as"->'envoy'->>'member' = $3) END))
					ORDER BY m.seq DESC LIMIT $4`,
		text,
		conversation,
		member,
		limit,
		instance
	);

/** The conversation's plan (jsonb). */
export const planSql = (conversation: string, plan: Json): Sql =>
	setConversationSql(conversation, 'plan = $2::jsonb', plan);
