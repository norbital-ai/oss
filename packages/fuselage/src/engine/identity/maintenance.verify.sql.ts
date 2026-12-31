// Statement cases of `maintenance.sql.ts`, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { captureIdentitySql, restoreIdentitySql } from './maintenance.sql.ts';

export const cases = (m: EngineManifest) => [
	{ name: 'identity captured', statement: captureIdentitySql() },
	...restoreIdentitySql(m, '{"users":[],"sessions":[]}').map((statement, index) => ({
		name: `identity restored, statement ${index + 1}`,
		statement
	}))
];
