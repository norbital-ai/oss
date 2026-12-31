// Statement cases of `data.sql.ts`: each of the settings pages' reads, described against the reference schema.
import type { EngineManifest } from '../../engine/manifest.ts';
import { settingsReads } from './data.sql.ts';

export const cases = (_m: EngineManifest) =>
	settingsReads('2026-09-25T10:00:00.000Z').map((statement, index) => ({
		name: `settings read ${index + 1}`,
		statement
	}));
