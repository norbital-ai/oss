// The access settings' write (`settings.ts`), described against the schema by `settings.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { ACCESS_KEY, type AccessSettings } from './settings.ts';

/** The access settings an administrator saved. */
export const saveAccessSql = (s: AccessSettings): Sql => ({
	text: `INSERT INTO sys_config (key, value) VALUES ('${ACCESS_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
	params: [JSON.stringify(s)]
});

/** The access settings as stored, `{}` when none were saved. */
export const accessConfigSql = (): Sql => ({
	text: `SELECT coalesce((SELECT value FROM sys_config WHERE key = '${ACCESS_KEY}'), '{}') AS value`,
	params: []
});
