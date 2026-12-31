// Statement cases of `limits.sql.ts`, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { openWindowsSql, saveChargesSql } from './limits.sql.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'open windows', statement: openWindowsSql() },
	{
		name: 'charges saved',
		statement: saveChargesSql({
			charges: [{ rule: 'read:600/min:actor', bucket: 'member', limit: 600, windowMs: 60_000 }],
			now: Date.parse('2026-09-25T10:00:00.000Z')
		})
	}
];
