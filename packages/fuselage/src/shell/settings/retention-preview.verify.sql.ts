// Statement cases of `retention-preview.sql.ts`: the retention preview's one statement, described against the reference
// schema.
import type { EngineManifest } from '../../engine/manifest.ts';
import { retentionPreviewSql } from './retention-preview.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
/** The reference with a write sync on its orders: a declaration the schema does not hold. */
const synced = (m: EngineManifest): EngineManifest => ({
	...m,
	exposures: Object.fromEntries(
		Object.entries(m.exposures).map(([model, spec]) => [
			model,
			model === 'orders'
				? { ...spec, syncs: { erp: { with: 'erp', read: true, write: true } } }
				: spec
		])
	)
});

export const cases = (m: EngineManifest) => [
	{
		name: 'the preset windows',
		statement: retentionPreviewSql(m, NOW, [30, 90, 180, 365], [7, 30, 90, 180], null)
	},
	{
		name: 'a window of its own beside the presets',
		statement: retentionPreviewSql(
			m,
			NOW,
			[30, 45, 90, 180, 365],
			[7, 14, 30, 90, 180],
			'2026-09-24'
		)
	},
	{
		name: 'the backfills a write sync keeps',
		statement: retentionPreviewSql(synced(m), NOW, [30, 90, 180, 365], [7, 30, 90, 180], null)
	}
];
