// The sub-agents' statement (`delegation.ts`), described by `delegation.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** Whether a sub-agent's report waits in the conversation. */
export const reportWaitsSql = (conversation: string): Sql =>
	sql(
		`SELECT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'queued' AND meta->>'tag' = 'report')`,
		conversation
	);
