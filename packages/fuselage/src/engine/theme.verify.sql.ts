// Statement cases of `theme.sql.ts`, described against the reference schema.
import type { EngineManifest } from './manifest.ts';
import { clearThemeSql, saveThemeSql, themeSql } from './theme.sql.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'the stored theme', statement: themeSql() },
	{ name: 'the default theme', statement: clearThemeSql() },
	{ name: 'a theme saved', statement: saveThemeSql('{}') }
];
