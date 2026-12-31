// The write sync's statements (`write.ts`), each built whole from its inputs and described against the schema by
// `write.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { SYNC_STATUS, sync_state, sync_visible } from '@norbital-ai/store';
import { msg as messagePiece } from '../conversations/store.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { Instance } from '../integrations/instances.ts';
import { deliverRun } from '../integrations/outbound.ts';
import type { EngineManifest } from '../manifest.ts';
import { claimSql, type ClaimToken, leaseExpiry, leaseInterval, renewClaims } from '../queue.ts';
import { enqueue, enqueueDrain, next_due } from '../runs/queue.ts';
import { Chain, noticeInsert } from '../write/sql.ts';
import { syncs_of } from './index.ts';
import { SYNC_DELIVER } from './outbox.ts';
import { replaceVersionSql } from './version.ts';
import { REFUSED, unchanged, type DeliverySettlement, type Outbox } from './write.ts';

const NOT_SENT = 'Your change could not be sent';
const IDENTITY_CONFLICT = 'The remote identity changed while this delivery was in flight.';
// A prior build may have dispatched up to 500 rows together even if today's sync writes one at a time.
const DELIVERY_BATCH = 500;

const ready = (parameter: string) =>
	`(i.integration NOT IN (SELECT jsonb_array_elements_text(${parameter}::jsonb)) OR i.state = 'connected')`;

/** The delivery run, due at `at`. */
export const drainCommit = (at: string): Commit => {
	const c = new Chain();
	enqueueDrain(c, SYNC_DELIVER, c.p(at));
	return { chain: c, select: '' };
};

/** A batch's outcomes: its outbox rows, the changes they supersede, the id map, and what each writer is told. */
export const settleCommit = (
	m: EngineManifest,
	results: readonly DeliverySettlement[],
	now: string
): Commit => {
	const c = new Chain();
	c.cte(
		'answers',
		`SELECT * FROM jsonb_to_recordset(${c.p(
			results.map((result) => ({
				id: result.row.id,
				attempts: result.row.attempts,
				claimed_at: result.row.claimed_at,
				replica_id: result.row.replica_id,
				observed_id: result.row.remote_id,
				observed_version: result.row.remote_version,
				status: result.status,
				refused_item: result.refusedItem === true,
				next_attempt_at: result.status === 'queued' ? result.at : null,
				error: result.status === 'acked' ? null : { message: result.message },
				result: result.status === 'acked' ? result.result : null,
				remote_id: result.status === 'acked' ? (result.result?.$id ?? null) : null,
				remote_version: result.status === 'acked' ? (result.result?.$version ?? null) : null
			}))
		)}::jsonb) AS s(id uuid, attempts int, claimed_at timestamptz, status text,
		replica_id text, observed_id text, observed_version text,
		next_attempt_at timestamptz, error jsonb, result jsonb, remote_id text, remote_version text, refused_item boolean)`
	);
	c.cte(
		'settlements',
		`SELECT a.*, a.status = 'acked' AND o.op <> 'delete'
		AND a.remote_id IS NOT NULL AND (
			(r.remote_id IS NOT NULL AND a.remote_id <> r.remote_id
				AND (r.id::text IS DISTINCT FROM a.replica_id OR r.remote_id IS DISTINCT FROM a.observed_id
					OR coalesce(o.error ->> 'code' = 'identity_conflict', false)))
			OR EXISTS (SELECT 1 FROM sys_sync_row other WHERE other.sync=o.sync AND other.instance=o.instance
				AND other.remote_id=a.remote_id AND other.record<>o.record)
			OR count(*) FILTER (WHERE a.status='acked' AND o.op <> 'delete')
				OVER (PARTITION BY o.sync, o.instance, a.remote_id) > 1
		) AS identity_conflict
		FROM answers a JOIN sys_outbox o ON o.id = a.id AND o.id = ANY(ARRAY(SELECT id FROM answers))
		LEFT JOIN LATERAL (SELECT r.id, r.remote_id FROM sys_sync_row r
			WHERE r.sync = o.sync AND r.instance = o.instance AND r.record = o.record OFFSET 0) r ON true`
	);
	capturePiece(
		c,
		'settled',
		'sys_outbox',
		`UPDATE sys_outbox o
		SET status = CASE WHEN s.identity_conflict THEN 'dead' ELSE s.status END,
		error = CASE WHEN s.identity_conflict THEN jsonb_build_object('code', 'identity_conflict', 'message', ${c.p(IDENTITY_CONFLICT)}::text) ELSE s.error END,
		next_attempt_at = coalesce(s.next_attempt_at, o.next_attempt_at),
		acked_at = CASE WHEN s.status = 'acked' AND NOT s.identity_conflict THEN ${c.shared('now', now)}::timestamptz ELSE o.acked_at END,
		result = CASE WHEN s.status = 'acked' AND NOT s.identity_conflict THEN s.result
			WHEN s.refused_item THEN jsonb_build_object('retry', uuidv7()) ELSE o.result END
		FROM settlements s WHERE o.id = s.id AND o.id = ANY(ARRAY(SELECT id FROM answers)) AND o.status = 'sending'
		AND o.attempts = s.attempts AND o.claimed_at = s.claimed_at`,
		{ returning: 'o.*' }
	);
	// the outbox rows each delivery supersedes and the replica rows it maps, each looked up by key (`OFFSET 0` keeps a
	// lookup one): a join may hash the whole outbox or id map
	capturePiece(
		c,
		'superseded',
		'sys_outbox',
		`UPDATE sys_outbox older SET status = 'skipped',
		error = '{"message":"A newer change has already been delivered."}'::jsonb
		WHERE older.id = ANY(ARRAY(SELECT o.id FROM settled newer CROSS JOIN LATERAL (SELECT o.id FROM sys_outbox o
			WHERE o.sync = newer.sync AND o.instance = newer.instance AND o.record = newer.record AND o.seq < newer.seq
			AND o.status IN ('queued', 'sending', 'dead') OFFSET 0) o WHERE newer.status = 'acked'))
		AND older.status IN ('queued', 'sending', 'dead')`,
		{ returning: 'older.key, older.error' }
	);
	c.cte(
		'sends_skipped',
		`SELECT * FROM ${messagePiece(
			c,
			`UPDATE sys_message s SET status = 'skipped', error = discarded.error ->> 'message'
		FROM (SELECT key, error FROM superseded UNION ALL SELECT key, error FROM settled WHERE status = 'skipped') discarded
		WHERE s.meta ->> 'sync_write' = discarded.key AND s.status = 'queued'`,
			's.id'
		)}`
	);
	capturePiece(
		c,
		'unmapped',
		'sys_sync_row',
		`DELETE FROM sys_sync_row r USING settled o, settlements s
		WHERE o.id = s.id AND o.status = 'acked' AND o.op = 'delete'
		AND r.sync = o.sync AND r.instance = o.instance AND r.record = o.record
		AND r.id = ANY(ARRAY(SELECT replica_id::uuid FROM settlements)) AND r.id::text = s.replica_id
		AND r.remote_id IS NOT DISTINCT FROM s.observed_id
		AND r.remote_version IS NOT DISTINCT FROM s.observed_version
		AND (r.acked_revision IS NULL OR r.acked_revision <= o.record_revision)`
	);
	const sameIdentity =
		'r.id::text IS NOT DISTINCT FROM s.replica_id AND r.remote_id IS NOT DISTINCT FROM s.observed_id';
	capturePiece(
		c,
		'mapped',
		'sys_sync_row',
		`INSERT INTO sys_sync_row (id, sync, instance, partition, remote_id, record, remote_version, cycle, acked_revision)
		SELECT uuidv7(), o.sync, o.instance, '',
		CASE WHEN ${sameIdentity}
			THEN coalesce(s.remote_id, r.remote_id) ELSE r.remote_id END, o.record,
		CASE WHEN ((${sameIdentity}) OR s.remote_id = r.remote_id)
			AND (${replaceVersionSql(
				's.remote_version',
				'r.remote_version',
				`(${sameIdentity}) AND r.remote_version IS NOT DISTINCT FROM s.observed_version`
			)})
			THEN s.remote_version ELSE r.remote_version END, 0, o.record_revision
		FROM settled o JOIN settlements s USING (id)
		LEFT JOIN LATERAL (SELECT r.id, r.remote_id, r.remote_version FROM sys_sync_row r
			WHERE r.sync = o.sync AND r.instance = o.instance AND r.record = o.record OFFSET 0) r ON true
		WHERE o.status = 'acked' AND o.op <> 'delete' AND (r.id IS NOT NULL OR s.replica_id IS NULL)
		AND ((s.result IS NOT NULL AND s.result <> 'null'::jsonb) OR r.id IS NOT NULL)
		ON CONFLICT (sync, instance, record) DO UPDATE SET remote_id = coalesce(excluded.remote_id, sys_sync_row.remote_id),
		remote_version = coalesce(excluded.remote_version, sys_sync_row.remote_version),
		acked_revision = greatest(excluded.acked_revision, sys_sync_row.acked_revision)`
	);
	c.cte(
		'released',
		"SELECT 1 FROM settled WHERE status = 'acked' UNION ALL SELECT 1 FROM sends_skipped"
	);
	deliverRun(c, 'released', now);
	enqueueDrain(
		c,
		SYNC_DELIVER,
		"(SELECT min(next_attempt_at) FROM settled WHERE status = 'queued')",
		"EXISTS (SELECT 1 FROM settled WHERE status = 'queued')"
	);
	// A write returning `$id` without `$version` leaves remote-owned fields to read back right away.
	const readbacks = [
		...new Map(
			results
				.filter((r) => {
					if (
						r.status !== 'acked' ||
						r.result === null ||
						r.result.$id === undefined ||
						r.result.$version !== undefined
					)
						return false;
					const sync = syncs_of(m).get(r.row.sync);
					return sync !== undefined && sync.read && sync.partitions === undefined;
				})
				.map((r) => [
					`${r.row.sync}\0${r.row.instance}`,
					{ sync: r.row.sync, instance: r.row.instance }
				])
		).values()
	];
	for (const rb of readbacks) {
		const input = { instance: rb.instance, partition: '' };
		enqueue(c, [{ automation: rb.sync, input, due_at: now, cause: 'provider', depth: 0 }], {
			when: `EXISTS (SELECT 1 FROM settled WHERE sync = ${c.p(rb.sync)} AND instance = ${c.p(rb.instance)} AND status = 'acked')
				AND NOT EXISTS (SELECT 1 FROM sys_run WHERE automation = ${c.p(rb.sync)} AND state = 'queued' AND input = ${c.p(input)}::jsonb)`
		});
	}
	const notices = results.flatMap((result) => {
		const r = result.row;
		if (
			r.writer === null ||
			result.status === 'queued' ||
			(result.status !== 'acked' && result.notify === false)
		)
			return [];
		const refused = result.status === 'dead' && result.refused === true;
		const title = refused ? REFUSED : NOT_SENT;
		return [
			{
				id: `sync:${r.id}`,
				to: [{ user: r.writer }],
				// a refusal is about the writer's own record; a change that never got there is the platform's trouble
				source: refused ? 'app' : 'workspace',
				title,
				body: result.status === 'acked' ? IDENTITY_CONFLICT : result.message,
				link: { model: r.model, id: r.record },
				i18n: {
					title: { key: title },
					...(result.status === 'acked'
						? { body: { key: IDENTITY_CONFLICT } }
						: result.i18n
							? { body: result.i18n }
							: {})
				},
				once: `sync:${r.id}`,
				attachments: []
			}
		];
	});
	// Every writer's notice travels as data, and only those of writes that end here are told: an acknowledged one is
	// dead when its remote identity clashes.
	if (notices.length > 0)
		noticeInsert(
			c,
			'sync_failure',
			notices,
			now,
			`EXISTS (SELECT 1 FROM settled
			WHERE 'sync:' || settled.id = sync_failure_to.notice AND settled.status IN ('dead', 'skipped'))`
		);
	return { chain: c, select: `${next_due(c)}::text AS next` };
};

/** Whether every row's record and replica still stand as its write left them. */
export const unchangedSql = (rows: readonly Outbox[]): Sql => {
	const observed = new Chain();
	return { text: `SELECT ${unchanged(observed, rows)} AS current`, params: observed.params };
};

/** The claims a batch still holds, renewed. */
export const renewSql = (held: readonly ClaimToken[], now: string): Sql => {
	const c = new Chain();
	return {
		text: renewClaims(
			'sync',
			c,
			held.map(({ id, attempts, claimed_at }) => ({ id, attempts, claimed_at })),
			now
		),
		params: c.params
	};
};

/**
 * How each held claim stands: still this attempt's (`active`), its connection as the batch read it (`connected`), and
 * whether a newer change of its record was delivered (`superseded`). With `intent`, a batch of `leader.size` rows that
 * may all be sent is marked as one first.
 */
export const admissionSql = (
	held: readonly ClaimToken[],
	leader: { readonly id: string; readonly size: number },
	now: string,
	instance?: Pick<Instance, 'id' | 'integration' | 'owner' | 'configuration'>,
	intent?: { readonly batch: string; readonly digest: string }
): Sql => {
	const c = new Chain();
	// A batch belongs to one instance. Check its routing inputs once, in the statement that
	// records intent. A display rename or health update does not invalidate a request.
	const connection =
		instance === undefined
			? 'true'
			: `(SELECT integration = ${c.p(instance.integration)}
				AND owner::text IS NOT DISTINCT FROM ${c.p(instance.owner)}::text
				AND configuration = ${c.p(instance.configuration)}::jsonb
				FROM sys_integration WHERE id = ${c.p(instance.id)} AND active)`;
	// each held claim by its key: a join may hash the whole outbox
	const claims = c.p(held.map(({ id, attempts, claimed_at }) => ({ id, attempts, claimed_at })));
	const check = `SELECT t.id,
		coalesce(o.status = 'sending' AND o.attempts = t.attempts AND o.claimed_at = t.claimed_at
			AND o.claimed_at >= ${c.p(now)}::timestamptz - ${leaseInterval('sync')}, false) AS active,
		${connection} AS connected,
		EXISTS (SELECT 1 FROM sys_outbox newer WHERE newer.sync = o.sync AND newer.instance = o.instance
			AND newer.record = o.record AND newer.seq > o.seq AND newer.status = 'acked') AS superseded
		FROM jsonb_to_recordset(${claims}::jsonb) AS t(id uuid, attempts int, claimed_at timestamptz)
		JOIN sys_outbox o ON o.id = t.id AND o.id = ANY(ARRAY(SELECT k.id FROM jsonb_to_recordset(${claims}::jsonb) AS k(id uuid)))`;
	// Pin membership before dispatch. Only the first row needs the ordered request digests.
	const text =
		intent === undefined
			? check
			: `WITH checked AS MATERIALIZED (${check} FOR UPDATE OF o),
				saved AS (UPDATE sys_outbox o SET result = coalesce(o.result, '{}'::jsonb) || jsonb_build_object('batch', ${c.p(intent.batch)}::text)
					|| CASE WHEN o.id = ${c.shared('leader', leader.id)}::uuid THEN jsonb_build_object('requests',
						coalesce(o.result->'requests', '[]'::jsonb) || to_jsonb(${c.p(intent.digest)}::text)) ELSE '{}'::jsonb END
				FROM checked t WHERE o.id = t.id
					AND (SELECT count(*) FROM checked WHERE active AND connected AND NOT superseded) = ${c.p(leader.size)}
					AND (o.result->>'batch' IS NULL OR o.id = ${c.shared('leader', leader.id)}::uuid))
				SELECT * FROM checked`;
	return { text, params: c.params };
};

/** When the other rows of a delivery's original batch are due: a claimed one at its lease's end. */
export const restSql = (
	instance: string,
	sync: string,
	batch: string,
	held: readonly string[]
): Sql =>
	sql(
		`SELECT max(CASE WHEN status='sending' THEN ${leaseExpiry('sync', '')} ELSE next_attempt_at END)::text AS at
			FROM sys_outbox WHERE instance=$1 AND sync=$2 AND result->>'batch'=$3 AND status IN ('queued','sending')
			AND id NOT IN (SELECT jsonb_array_elements_text($4::jsonb)::uuid)`,
		instance,
		sync,
		batch,
		JSON.stringify(held)
	);

/** Changes queued in another environment's epoch are never sent from this one. */
export const otherEpochCommit = (epoch: string): Commit => {
	const skipped = new Chain();
	capturePiece(
		skipped,
		'other_epoch',
		'sys_outbox',
		`UPDATE sys_outbox SET status = 'skipped',
		error = '{"message":"Queued in another environment epoch"}'::jsonb
		WHERE status IN ('queued', 'sending') AND coalesce(epoch, '') <> ${skipped.p(epoch)}`
	);
	return { chain: skipped, select: '' };
};

/** The earliest changes due, one a record and connection, at most `left`: claimed, and answered with their replicas. */
export const claimCommit = (databases: string, left: number, now: string): Commit => {
	const claims = new Chain(),
		at = claims.p(now),
		definitions = claims.p(databases);
	const missing = `NOT EXISTS (SELECT 1 FROM sys_sync_row r
		WHERE r.sync = q.sync AND r.instance = q.instance AND r.record = q.record)`;
	capturePiece(
		claims,
		'claimed',
		'sys_outbox',
		claimSql('sync', {
			at,
			// A change settles the ones before it that never landed, so it carries their fields as its own.
			set: `delivery_op = coalesce(q.delivery_op, CASE WHEN q.op = 'delete' THEN 'delete'
				WHEN ${missing} THEN 'create' ELSE 'update' END),
				preserve_local = q.preserve_local OR (q.op <> 'create' AND ${missing})
					OR (q.op = 'create' AND NOT (${missing})),
				changed = (SELECT coalesce(jsonb_agg(DISTINCT f), '[]'::jsonb) FROM (SELECT q.changed UNION ALL SELECT p.changed FROM sys_outbox p
					WHERE p.sync = q.sync AND p.instance = q.instance AND p.record = q.record
					AND p.seq < q.seq AND p.status = 'dead') x(fields), jsonb_array_elements(x.fields) f)`,
			join: 'JOIN sys_integration i ON i.id = q.instance AND i.active',
			where: `${ready(definitions)}
				AND NOT EXISTS (SELECT 1 FROM sys_outbox p WHERE p.sync = q.sync AND p.instance = q.instance AND p.record = q.record
					AND p.seq < q.seq AND p.status IN ('queued', 'sending'))
				AND NOT EXISTS (SELECT 1 FROM sys_outbox p WHERE p.sync = q.sync AND p.instance = q.instance AND p.record = q.record
					AND p.id <> q.id AND p.status = 'sending' AND ${leaseExpiry('sync', 'p')} >= ${at}::timestamptz)`,
			order: 'q.seq',
			limit: Math.min(DELIVERY_BATCH, left)
		}),
		{ returning: 'q.*' }
	);
	return {
		chain: claims,
		select: `(SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row.seq), '[]'::jsonb) FROM (
			SELECT o.seq, o.id::text, o.sync, o.instance::text, o.model, o.record, o.op, o.delivery_op, o.record_revision, o.changed, o.image,
				o.writer::text, o.key, o.result->>'retry' AS retry, o.result->>'batch' AS batch,
				o.result->'requests' AS requests, o.attempts, o.preserve_local, o.claimed_at::text, r.id::text AS replica_id, r.remote_id, r.remote_version, r.acked_revision
			FROM claimed o LEFT JOIN LATERAL (SELECT r.id, r.remote_id, r.remote_version, r.acked_revision FROM sys_sync_row r
				WHERE r.sync = o.sync AND r.instance = o.instance AND r.record = o.record OFFSET 0) r ON true) row) AS rows`
	};
};

/** When the next queued or claimed change is due. */
export const nextSql = (databases: string): Sql =>
	sql(
		`SELECT min(greatest(CASE WHEN o.status = 'sending' THEN ${leaseExpiry('sync', 'o')} ELSE o.next_attempt_at END,
	(SELECT max(${leaseExpiry('sync', 'p')}) FROM sys_outbox p WHERE p.sync = o.sync AND p.instance = o.instance
	AND p.record = o.record AND p.id <> o.id AND p.status = 'sending')))::text AS at
	FROM sys_outbox o JOIN sys_integration i ON i.id = o.instance AND i.active WHERE ${ready('$1')} AND o.status IN ('queued', 'sending')
	AND NOT EXISTS (SELECT 1 FROM sys_outbox p WHERE p.sync = o.sync AND p.instance = o.instance AND p.record = o.record AND p.seq < o.seq AND p.status IN ('queued', 'sending'))`,
		databases
	);

/** The state each record's latest deliveries give, one row a sync and record. */
export const statesSql = (syncs: readonly string[], ids: readonly string[]): Sql =>
	sql(
		`SELECT DISTINCT ON (sync, record) sync, record, status, error FROM (
			SELECT DISTINCT ON (sync, record, instance) sync, record, instance, ${sync_state('status')} AS status, error, seq FROM sys_outbox
			WHERE ${sync_visible('status', 'error')}
				AND sync IN (SELECT jsonb_array_elements_text($1::jsonb)) AND record IN (SELECT jsonb_array_elements_text($2::jsonb))
			ORDER BY sync, record, instance, seq DESC
		) latest ORDER BY sync, record, array_position(ARRAY[${SYNC_STATUS.map((s) => `'${s}'`).join(', ')}], status), seq DESC, instance`,
		JSON.stringify(syncs),
		JSON.stringify(ids)
	);
