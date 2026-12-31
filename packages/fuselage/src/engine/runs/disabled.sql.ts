// The turned-off automations' statement (`disabled.ts`), described against the schema by `disabled.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { AUTOMATIONS_DISABLED_KEY } from './disabled.ts';

/** The names of the automations turned off, as their setting holds them. */
export const disabledSql = (): Sql => ({
	text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${AUTOMATIONS_DISABLED_KEY}'), '[]') AS value`,
	params: []
});
