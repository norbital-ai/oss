// The work hints' statement (`learning.ts`), built whole from its inputs and described against the schema by
// `learning.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { LIMITS } from '../contracts.ts';
import { sql } from '../db/sql.ts';

/** What the recent replies in a member's own chats learned under `scope`. */
export const recentWorkSql = (owner: string | null, scope: string): Sql =>
	sql(
		`SELECT m.learned FROM (
			SELECT id FROM sys_conversation
			WHERE owner = $1 AND parent IS NULL AND integration IS NULL AND envoy IS NULL
				AND archived_at IS NULL AND run IS NULL AND updated_at > now() - interval '${LIMITS.workHintDays} days'
			ORDER BY updated_at DESC, id DESC LIMIT 8
		) c CROSS JOIN LATERAL (
			SELECT meta->'learned' AS learned, created_at, seq, role, deleted_at, copied_from
			FROM sys_message WHERE conversation = c.id ORDER BY seq DESC LIMIT 16
		) m WHERE m.role = 'assistant' AND m.deleted_at IS NULL AND m.copied_from IS NULL
			AND m.created_at > now() - interval '${LIMITS.workHintDays} days' AND m.created_at <= now()
			AND m.learned->>'scope' = $2 ORDER BY m.created_at DESC, m.seq DESC LIMIT 8`,
		owner,
		scope
	);
