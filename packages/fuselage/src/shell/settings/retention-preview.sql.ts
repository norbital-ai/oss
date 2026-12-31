// The retention preview's one statement (`retention-preview.ts`), built whole from its inputs and described against the
// schema by `retention-preview.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { EngineManifest } from '../../engine/manifest.ts';
import { retainedBackfills } from '../../engine/sync/backfill.ts';
import { Chain } from '../../engine/write/sql.ts';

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

/** What a retention pass at `now` would remove for each window (days) of `runBuckets` and `notifBuckets`; `pass` is the last pass's day. */
export const retentionPreviewSql = (
	m: EngineManifest,
	now: string,
	runBuckets: readonly number[],
	notifBuckets: readonly number[],
	pass: string | null
): Sql => {
	const c = new Chain();
	c.params.push(now);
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
		`SELECT count(*) FILTER (WHERE read_at IS NOT NULL)::int AS total_read,
			count(*) FILTER (WHERE read_at IS NULL)::int AS total_unread,
			${bucketObject(
				c,
				notifBuckets,
				(d) =>
					`read_at IS NOT NULL AND read_at < $1::timestamptz - make_interval(days => ${d}::int)`
			)} AS older_than
		FROM sys_notification`
	);

	return c.sql(
		`jsonb_build_object(
			'last_pass_day', ${c.p(pass)}::text,
			'runs', jsonb_build_object(
				'total_finished', (SELECT total_finished FROM ${runStats}),
				'older_than', (SELECT older_than FROM ${runStats}),
				'outbox_older_than', (SELECT outbox_older_than FROM ${outboxStats})
			),
			'notifications', jsonb_build_object(
				'total_read', (SELECT total_read FROM ${notifStats}),
				'total_unread', (SELECT total_unread FROM ${notifStats}),
				'older_than', (SELECT older_than FROM ${notifStats})
			)
		) AS preview`
	);
};
