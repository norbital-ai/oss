// The connection operator's statements over its syncs (`index.ts`), each built whole from its inputs and described
// against the schema by `index.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { msg as messagePiece } from '../conversations/store.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import { deliverRun } from '../integrations/outbound.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueueDrain } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import { failedBackfills, replayBackfills } from './backfill.ts';
import { SYNC_DELIVER } from './outbox.ts';

/**
 * Outbox ids a caller names, as keys: one that is not an outbox id's own text (`id::text`) matches no row, as it never
 * did, and the rest are looked up by key, never by a scan of the outbox.
 */
const byKey = (ids: string) =>
	`ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(${ids}::jsonb) x WHERE x ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')`;

/** An instance's sync health: its outbox counts, its failed initialization, and when it last read, changed and was hinted. */
export const healthSql = (m: EngineManifest, instance: string, now: string): Sql => {
	const c = new Chain(),
		selected = c.p(instance),
		at = c.p(now);
	const failed = c.cte('initialization_failures', failedBackfills(m, c, instance));
	const definitions = c.p(
		JSON.stringify(
			Object.entries(m.integrations).flatMap(([name, definition]) =>
				definition.webhook === undefined ? [] : [name]
			)
		)
	);
	return c.sql(`(SELECT jsonb_build_object(
	'pending', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status IN ('queued','sending')),
	'dead', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status = 'dead'),
	'failed', (SELECT count(*)::int FROM sys_outbox WHERE instance = ${selected} AND status = 'failed'),
	'initialization', (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE jsonb_build_object(
		'failed', count(*)::int, 'message', (SELECT coalesce(error ->> 'message', error ->> 'code')
		FROM ${failed} ORDER BY finished_at DESC NULLS LAST, id LIMIT 1)) END FROM ${failed}),
	'last_read_at', max(last_read_at)::text, 'last_change_at', max(last_change_at)::text,
	'last_hint_at', greatest(max(last_hint_at), (SELECT max(received_at) FROM sys_inbox
		WHERE instance = ${selected} AND body ->> 'kind' = 'webhook'))::text,
	'lag_seconds', extract(epoch FROM (${at}::timestamptz - max(last_read_at)))::float,
	'webhooks_quiet', EXISTS (SELECT 1 FROM sys_integration i WHERE i.id = ${selected} AND i.integration IN
		(SELECT jsonb_array_elements_text(${definitions}::jsonb))) AND coalesce(max(last_change_at) > coalesce(
		greatest(max(last_hint_at), (SELECT max(received_at) FROM sys_inbox WHERE instance = ${selected}
		AND body ->> 'kind' = 'webhook')), min(started_at)) + interval '30 minutes', false)
) FROM sys_sync WHERE instance = ${selected}) AS health`);
};

/** An instance's stopped writes, oldest first. */
export const deadLettersSql = (instance: string): Sql =>
	sql(
		`SELECT id::text, model, record, record_revision AS revision, op, at::text,
			error ->> 'message' AS message,
			CASE WHEN writer IS NULL AND preserve_local AND op='update'
			THEN min(seq) OVER (PARTITION BY sync, model, op, at, error, writer, preserve_local)::text END AS snapshot_group FROM sys_outbox
			WHERE instance = $1 AND status = 'dead' ORDER BY seq LIMIT 250`,
		instance
	);

/** Stopped writes an operator retires, and the messages that waited for them. */
export const retireCommit = (
	instance: string,
	id: string | readonly string[],
	actor: string,
	now: string
): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'retired',
		'sys_outbox',
		`UPDATE sys_outbox SET status = 'skipped',
		error = coalesce(error, '{}'::jsonb) || jsonb_build_object('retired', jsonb_build_object(
			'at', ${c.p(now)}::text, 'by', ${c.p(actor)}::text))
		WHERE instance = ${c.p(instance)} AND id = ANY(${byKey(c.p(typeof id === 'string' ? [id] : id))}) AND status = 'dead'`,
		{ returning: 'sys_outbox.id, sys_outbox.key' }
	);
	c.cte(
		'sends_skipped',
		`SELECT * FROM ${messagePiece(
			c,
			`UPDATE sys_message SET status = 'skipped', error = 'The source write was retired.'
		WHERE meta ->> 'sync_write' IN (SELECT key FROM retired) AND status = 'queued'`,
			'sys_message.id'
		)}`
	);
	deliverRun(c, 'sends_skipped', now);
	// a later change of the record was waiting behind the retired write
	enqueueDrain(c, SYNC_DELIVER, c.p(now), 'EXISTS (SELECT 1 FROM retired)');
	return { chain: c, select: '(SELECT count(*)::int FROM retired) AS retired' };
};

/** Stopped writes sent again: those of `ids`, or every one of the instance with its failed initialization. */
export const replayCommit = (
	m: EngineManifest,
	instance: string,
	ids: readonly string[] | undefined,
	now: string
): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'replayed',
		'sys_outbox',
		`UPDATE sys_outbox SET status = 'sending', attempts = 0,
		claimed_at = ${c.p(now)}::timestamptz - interval '6 minutes', next_attempt_at = ${c.p(now)}::timestamptz,
		error = CASE WHEN error ->> 'code' = 'identity_conflict' THEN error ELSE NULL END
		WHERE instance = ${c.p(instance)} AND status = 'dead'
		${ids === undefined ? '' : `AND id = ANY(${byKey(c.p(ids))})`}`
	);
	enqueueDrain(c, SYNC_DELIVER, c.p(now), 'EXISTS (SELECT 1 FROM replayed)');
	const initialized = ids === undefined ? replayBackfills(m, c, instance, now) : null;
	return {
		chain: c,
		select: `((SELECT count(*)::int FROM replayed) + ${initialized === null ? '0' : `(SELECT count(*)::int FROM ${initialized})`}) AS replayed`
	};
};
