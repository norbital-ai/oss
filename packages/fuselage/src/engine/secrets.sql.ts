// The sealed secrets' statements (`secrets.ts`), each built whole from its inputs and described against the schema by
// `secrets.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';

/** The sealed values under a key prefix. */
export const sealedSql = (prefix: string): Sql => ({
	text: 'SELECT key, value FROM sys_config WHERE key LIKE $1',
	params: [`${prefix}%`]
});
/** Which secrets are set under a key prefix. */
export const sealedKeysSql = (prefix: string): Sql => ({
	text: 'SELECT key FROM sys_config WHERE key LIKE $1',
	params: [`${prefix}%`]
});
/** Stores a sealed value. */
export const saveSecretSql = (key: string, envelope: string): Sql => ({
	text: 'INSERT INTO sys_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
	params: [key, envelope]
});
/** Removes a sealed value. */
export const clearSecretSql = (key: string): Sql => ({
	text: 'DELETE FROM sys_config WHERE key = $1',
	params: [key]
});
