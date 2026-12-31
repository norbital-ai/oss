// The statements of a script's runs (`automations.ts`), each built whole from its inputs and described against the
// schema by `automations.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { RUN_VIEW_COLUMNS } from '../../runs/rows.ts';

/** The runs `run` scheduled and theirs: `later` when one is still queued for after `at`. */
export const scheduledBySql = (run: string, at: string): Sql => ({
	text: `WITH RECURSIVE tree AS (
			SELECT r.id::text AS id, r.automation, r.state, r.error->>'message' AS error, r.due_at, r.attempts, 1 AS depth
			FROM sys_run r WHERE r.trigger->'by'->>'run' = $1
			UNION ALL
			SELECT r.id::text, r.automation, r.state, r.error->>'message', r.due_at, r.attempts, t.depth + 1
			FROM sys_run r JOIN tree t ON r.trigger->'by'->>'run' = t.id WHERE t.depth < 8
		)
		SELECT id, automation, state, error, due_at::text AS due,
			(state = 'queued' AND attempts = 0 AND due_at > $2::timestamptz) AS later
		FROM tree ORDER BY due_at, id LIMIT 1000`,
	params: [run, at]
});

/** One run as its viewers read it. */
export const runSql = (run: string): Sql => ({
	text: `SELECT ${RUN_VIEW_COLUMNS} FROM sys_run WHERE id = $1`,
	params: [run]
});
