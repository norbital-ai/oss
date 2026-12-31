// The statements that find a system agent's conversation (`system-tasks.ts`), described by `system-tasks.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';
import { TASK } from './schema.ts';

/** The conversation `id`, if it is there. */
export const startedSql = (id: string): Sql =>
	sql('SELECT id FROM sys_conversation WHERE id = $1', id);

/** The task conversation `run` posted in. */
export const steeredSql = (run: string): Sql =>
	sql(
		`SELECT m.conversation AS id FROM sys_message m JOIN sys_conversation c ON c.id = m.conversation
						WHERE c.kind = $1 AND m."as"->>'run' = $2 LIMIT 1`,
		TASK,
		run
	);

/** The task conversation of `thread` that still works. */
export const workerSql = (thread: string): Sql =>
	sql(
		`SELECT c.id FROM sys_conversation c WHERE c.kind = $1 AND c.integration IS NULL AND c.thread = $2
				AND (c.status = 'running' OR EXISTS (SELECT 1 FROM sys_message m
					WHERE m.conversation = c.id AND m.state IN ('queued', 'pending', 'streaming', 'running')))
				ORDER BY c.updated_at DESC LIMIT 1`,
		TASK,
		thread
	);
