// The retention settings' statements (`retention.ts`), described against the schema by `retention.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { RETENTION_KEY, RETENTION_PASS_KEY, type Retention } from './retention.ts';

/** The settings and the last pass's day, in one read. */
export const retentionStateSql = (): Sql => ({
	text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${RETENTION_KEY}'), '{}') AS settings,
				(SELECT value FROM sys_config WHERE key = '${RETENTION_PASS_KEY}') AS pass`,
	params: []
});

/** The settings an administrator saved. */
export const saveRetentionSql = (s: Retention): Sql => ({
	text: `INSERT INTO sys_config (key, value) VALUES ('${RETENTION_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
	params: [JSON.stringify(s)]
});
