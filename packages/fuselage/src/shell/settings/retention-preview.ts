// Lazy dry-run retention preview (`GET /__fuselage/shell/settings/retention-preview`): pre-bucketed
// counts matching `engine/runs/prune.ts`'s exact predicates across `sys_run` (excluding retained
// sync backfills), completed `sys_outbox`, and read/unread `sys_notification` rows, plus `last_pass_day`.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { RetentionPreview } from '../../protocol/shell-schemas.ts';
import type { TenantDbShape } from '../../engine/db/tenant-db.ts';
import type { EngineError } from '../../engine/errors.ts';
import type { EngineManifest } from '../../engine/manifest.ts';
import { retentionState } from '../../engine/runs/retention.ts';
import { retentionPreviewSql } from './retention-preview.sql.ts';

export const RUN_RETENTION_PRESETS = [30, 90, 180, 365] as const;
export const NOTIFICATION_RETENTION_PRESETS = [7, 30, 90, 180] as const;

const PreviewRow = Schema.Struct({
	preview: RetentionPreview
});

/**
 * Computes preset-bucketed retention impact counts matching `prune.ts` exact predicates.
 * Includes the workspace's current `runs_days` / `notifications_days` if either is non-preset.
 */
export const retentionPreview = Effect.fn('shell.retentionPreview')(function* (
	db: Pick<TenantDbShape, 'one'>,
	m: EngineManifest,
	now: Date
): Effect.fn.Return<RetentionPreview, EngineError> {
	const { settings, pass } = yield* retentionState(db);
	const runBuckets = [...new Set<number>([...RUN_RETENTION_PRESETS, settings.runs_days])].sort(
		(a, b) => a - b
	);
	const notifBuckets = [
		...new Set<number>([...NOTIFICATION_RETENTION_PRESETS, settings.notifications_days])
	].sort((a, b) => a - b);

	const row = yield* db.one(
		PreviewRow,
		retentionPreviewSql(m, now.toISOString(), runBuckets, notifBuckets, pass)
	);
	if (row._tag === 'None')
		return yield* Effect.fail(
			FuselageError.make('corrupt', 'decode', 'The retention preview query returned no row.')
		);
	return row.value.preview;
});
