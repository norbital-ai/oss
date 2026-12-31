// Statement cases of `audit-retention.sql.ts`, described against the reference schema.
import { acknowledgeSql, drainErasesSql, erasesWaitSql, expireSql } from './audit-retention.sql.ts';
import type { EngineManifest } from './manifest.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'a receipt acknowledged', statement: acknowledgeSql('operation') },
	{ name: 'a receipt expired', statement: expireSql('operation') },
	{ name: 'erasures waiting', statement: erasesWaitSql() },
	{ name: 'erased history purged', statement: drainErasesSql() }
];
