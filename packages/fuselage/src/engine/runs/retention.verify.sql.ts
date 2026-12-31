// Statement cases of `retention.sql.ts`, described against the reference schema.
import { RETENTION_DEFAULTS } from './retention.ts';
import { retentionStateSql, saveRetentionSql } from './retention.sql.ts';

export const cases = () => [
	{ name: 'the settings and the last pass', statement: retentionStateSql() },
	{ name: 'saved settings', statement: saveRetentionSql(RETENTION_DEFAULTS) }
];
