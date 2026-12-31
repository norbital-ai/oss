// Statement cases of `host-api.sql.ts`: the Host API's own statement, described against the reference schema.
import type { EngineManifest } from '../engine/manifest.ts';
import { unpairSql } from './host-api.sql.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'unpair sessions', statement: unpairSql(['erp']) }
];
