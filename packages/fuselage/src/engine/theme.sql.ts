// The workspace theme's statements (`theme.ts`), each built whole from its inputs and described against the schema by
// `theme.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from './db/sql.ts';
import { THEME_KEY } from './theme.ts';

/** The stored theme. */
export const themeSql = (): Sql => sql(`SELECT value FROM sys_config WHERE key = '${THEME_KEY}'`);
/** Back to Fuselage's defaults. */
export const clearThemeSql = (): Sql => sql(`DELETE FROM sys_config WHERE key = '${THEME_KEY}'`);
/** Stores a theme, as JSON text. */
export const saveThemeSql = (theme: string): Sql =>
	sql(
		`INSERT INTO sys_config (key, value) VALUES ('${THEME_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		theme
	);
