// The conversation store's own statement (`store.ts`), built whole from its inputs and described against the schema by
// `store.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** The provider thread of `conversation`, when it is one of `instance`'s. */
export const threadSql = (conversation: string, instance: string): Sql =>
	sql(
		'SELECT thread FROM sys_conversation WHERE id = $1 AND integration = $2',
		conversation,
		instance
	);
