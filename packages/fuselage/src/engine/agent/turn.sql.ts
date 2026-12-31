// The statements around a turn's claim (`turn.ts`), described by `turn.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { sql } from '../db/sql.ts';

/**
 * A card (native confirm or held Studio approval) waits for the person: only their own message — or, for Studio,
 * the host's decision/merge notice — starts the next turn; never a sibling's answer, background job or sub-agent.
 */
const HELD = `SELECT 1 FROM sys_message m
	WHERE m.conversation = $1 AND m.role = 'tool' AND (
		(
			m.state = 'confirm'
			AND NOT EXISTS (
				SELECT 1 FROM sys_message u
				WHERE u.conversation = $1 AND u.role = 'user' AND u.state = 'queued'
				AND u.meta->>'tag' IS DISTINCT FROM 'report'
			)
		)
		OR (
			m.copied_from IS NULL
			AND (
				jsonb_typeof(m.content->'result'->'approval'->'id') = 'string'
				OR jsonb_typeof(m.content->'approval_id') = 'string'
			)
			AND NOT (m.content ? 'approval_result')
			AND NOT EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = $1 AND c.parent IS NOT NULL)
			AND NOT EXISTS (
				SELECT 1 FROM sys_message after
				WHERE after.conversation = $1 AND after.seq > m.seq
				AND after.state IS DISTINCT FROM 'cancelled'
				AND (
					after.role = 'assistant'
					OR (after.role = 'user' AND after.state = 'consumed' AND after.meta->>'tag' IS DISTINCT FROM 'report')
					OR (after.role = 'system' AND after.state = 'consumed' AND after.meta->>'notice' IS NOT NULL)
				)
			)
			AND NOT EXISTS (
				SELECT 1 FROM sys_message w
				WHERE w.conversation = $1 AND w.state = 'queued'
				AND (
					(w.role = 'user' AND w.meta->>'tag' IS DISTINCT FROM 'report')
					OR (w.role = 'system' AND w.meta->>'notice' IS NOT NULL)
				)
			)
		)
	) LIMIT 1`;

/** Whether a card holds the conversation. */
export const heldSql = (conversation: string): Sql => sql(HELD, conversation);

/** A call's held approval came to `result` (jsonb). */
export const approvalResultSql = (message: string, result: Json): Sql =>
	sql(
		`UPDATE sys_message m SET content = content || jsonb_build_object('approval_result', $2::jsonb) WHERE id = $1`,
		message,
		result
	);
