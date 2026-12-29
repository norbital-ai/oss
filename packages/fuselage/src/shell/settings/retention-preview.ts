// Lazy dry-run retention preview (`GET /__fuselage/shell/settings/retention-preview`): pre-bucketed
// counts matching `engine/runs/prune.ts`'s exact predicates across `sys_run` (excluding retained
// sync backfills), completed `sys_outbox`, channel-only `sys_notification` (`member IS NULL`),
// and read/unread member `sys_notification` rows, plus `last_pass_day`.
import { Effect, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { RetentionPreview } from '../../protocol/shell-schemas.ts';
import type { TenantDbShape } from '../../engine/db/tenant-db.ts';
import type { EngineError } from '../../engine/errors.ts';
import type { EngineManifest } from '../../engine/manifest.ts';
import { retentionState } from '../../engine/runs/retention.ts';
import { retainedBackfills } from '../../engine/sync/backfill.ts';
import { Chain } from '../../engine/write/sql.ts';

export const RUN_RETENTION_PRESETS = [30, 90, 180, 365] as const;
export const NOTIFICATION_RETENTION_PRESETS = [7, 30, 90, 180] as const;

const PreviewRow = Schema.Struct({
	preview: RetentionPreview
});

const bucketObject = (
	c: Chain,
	buckets: readonly number[],
	predicate: (daysParam: string) => string
): string =>
	`jsonb_build_object(${buckets
		.map(
			(days) => `${c.p(String(days))}::text, count(*) FILTER (WHERE ${predicate(c.p(days))})::int`
		)
		.join(', ')})`;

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

	const c = new Chain();
	c.params.push(now.toISOString());
	const kept = c.cte('retained_backfills', retainedBackfills(m, c));

	const runStats = c.cte(
		'run_stats',
		`SELECT count(*)::int AS total_finished,
			${bucketObject(
				c,
				runBuckets,
				(d) =>
					`finished_at < $1::timestamptz - make_interval(days => ${d}::int) AND NOT EXISTS (SELECT 1 FROM ${kept} retained WHERE retained.id = sys_run.id)`
			)} AS older_than
		FROM sys_run
		WHERE state IN ('succeeded', 'failed', 'stopped', 'skipped')`
	);

	const outboxStats = c.cte(
		'outbox_stats',
		`SELECT ${bucketObject(
			c,
			runBuckets,
			(d) =>
				`greatest(at, acked_at, claimed_at) < $1::timestamptz - make_interval(days => ${d}::int) AND NOT EXISTS (SELECT 1 FROM sys_message s WHERE s.direction = 'outbound' AND s.status IN ('queued', 'sending') AND s.meta->>'sync_write' = sys_outbox.key)`
		)} AS outbox_older_than
		FROM sys_outbox
		WHERE status IN ('acked', 'failed', 'skipped')`
	);

	const notifStats = c.cte(
		'notif_stats',
		`SELECT count(*) FILTER (WHERE member IS NOT NULL AND read_at IS NOT NULL)::int AS total_read,
			count(*) FILTER (WHERE member IS NOT NULL AND read_at IS NULL)::int AS total_unread,
			${bucketObject(
				c,
				notifBuckets,
				(d) =>
					`member IS NOT NULL AND read_at IS NOT NULL AND read_at < $1::timestamptz - make_interval(days => ${d}::int)`
			)} AS older_than,
			${bucketObject(
				c,
				runBuckets,
				(d) => `member IS NULL AND at < $1::timestamptz - make_interval(days => ${d}::int)`
			)} AS channel_notices_older_than
		FROM sys_notification`
	);

	const query = c.sql(
		`jsonb_build_object(
			'last_pass_day', ${c.p(pass)}::text,
			'runs', jsonb_build_object(
				'total_finished', (SELECT total_finished FROM ${runStats}),
				'older_than', (SELECT older_than FROM ${runStats}),
				'outbox_older_than', (SELECT outbox_older_than FROM ${outboxStats}),
				'channel_notices_older_than', (SELECT channel_notices_older_than FROM ${notifStats})
			),
			'notifications', jsonb_build_object(
				'total_read', (SELECT total_read FROM ${notifStats}),
				'total_unread', (SELECT total_unread FROM ${notifStats}),
				'older_than', (SELECT older_than FROM ${notifStats})
			)
		) AS preview`
	);

	const row = yield* db.one(PreviewRow, query);
	if (row._tag === 'None')
		return yield* Effect.fail(
			FuselageError.make('corrupt', 'decode', 'The retention preview query returned no row.')
		);
	return row.value.preview;
});
