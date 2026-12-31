// Statement cases of `settings.sql.ts` and of `settings.ts`'s shared read, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { saveAccessSql, accessConfigSql } from './settings.sql.ts';
import { ACCESS_DEFAULTS } from './settings.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'the access settings', statement: accessConfigSql() },
	{ name: 'access settings saved', statement: saveAccessSql(ACCESS_DEFAULTS) }
];
