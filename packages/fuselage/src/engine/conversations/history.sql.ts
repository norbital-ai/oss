// The message timeline's statements (`history.ts`), each built whole from its inputs and described against the schema by
// `history.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';
import { filesOf } from './store.ts';

/** One row where the integration instance exists. */
export const instanceExistsSql = (instance: string): Sql =>
	sql('SELECT 1 FROM sys_integration WHERE id = $1', instance);

/** An instance's inbound and outbound messages, newest first, a page of 100 before `seq`. */
export const instanceMessagesSql = (instance: string, before: string | null): Sql =>
	sql(
		`SELECT m.id, m.seq::text AS seq, m.direction, coalesce(m.sent_at, m.created_at)::text AS at, c.thread, c.kind, c.title,
			m.sender, m.sender_name, m.text, jsonb_array_length(${filesOf('m')}) AS files, m.status, m.error,
			CASE WHEN m.direction = 'outbound' AND jsonb_typeof(m.delivery) = 'array' THEN m.delivery ELSE '[]'::jsonb END AS delivery
		FROM sys_message m LEFT JOIN sys_conversation c ON c.id = m.conversation
		WHERE m.integration = $1 AND m.direction IN ('inbound', 'outbound') AND ($2::bigint IS NULL OR m.seq < $2::bigint)
		ORDER BY m.seq DESC LIMIT 100`,
		instance,
		before
	);
