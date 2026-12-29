import { FACILITY_KINDS } from '@norbital-ai/host-api';
import { madeByConnection } from '../log.ts';
import { actor_id, actor_ref } from '../access/actor.ts';
import { Cause, Clock, Effect, Exit, Schedule, Schema, Semaphore } from 'effect';
import {
	canonical,
	q,
	sha256_hex,
	sync_state,
	sync_visible,
	SYNC_STATUS,
	SYSTEM_COLUMNS,
	type SyncStatus
} from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { EngineActor, RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { storedField, storedImageSql } from '../db/stored.ts';
import { msg as messagePiece, stableId } from '../conversations/store.ts';
import { catalog_of } from '../access/pred.ts';
import { LocalizedMessagePayload } from '../../protocol/schema.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { is_transient, type EngineError } from '../errors.ts';
import { Chain, GATED, noticeInsert } from '../write/sql.ts';
import { executeCommit } from '../write/commit.ts';
import { rollbackPlan } from '../approvals/rollback.ts';
import { enqueue, enqueueDrain, next_due } from '../runs/queue.ts';
import { iso } from '../runs/time.ts';
import {
	ClaimToken,
	claimSql,
	LEASE_MS,
	leaseExpiry,
	leaseInterval,
	leaseUntil,
	renewClaims
} from '../queue.ts';
import {
	instancesOf,
	integrationBody,
	requestKind,
	retryAfterOf,
	type Instance
} from '../integrations/instances.ts';
import { syncActor, sync_fault, syncs_of, type SyncEngine } from './index.ts';
import { deliverRun } from '../integrations/outbound.ts';
import { enqueueBackfills } from './backfill.ts';
import { enqueueReplicas, SYNC_DELIVER } from './outbox.ts';
import {
	SYNC_MAX_ATTEMPTS,
	decideAdmissionAction,
	decideBatchFailureAction,
	decideTransientFailure,
	matchBatchAcks,
	observeReceipts,
	shouldRollbackOnRefusal,
	verifyReconcileReceipt
} from './outbox.kernel.ts';
import { replaceVersionSql } from './version.ts';

const ATTEMPTS = SYNC_MAX_ATTEMPTS;
const REFUSED = 'Your change was refused';
const NOT_SENT = 'Your change could not be sent';
const IDENTITY_CONFLICT = 'The remote identity changed while this delivery was in flight.';
// A prior build may have dispatched up to 500 rows together even if today's sync writes one at a time.
const DELIVERY_BATCH = 500;
const DELIVERY_CONNECTIONS = 4;
const queues = new WeakMap<Chain, number>();

/**
 * A frozen outbox image as `write` reads its row, through the read codecs (int8 and numeric cells are stored as text):
 * system columns and declared fields only, and `changed` names only declared fields.
 */
function syncChange(m: EngineManifest, model: string, image: RowData, changed: readonly string[]) {
	const declared = Object.keys(m.models[model]?.fields ?? {}),
		fields = catalog_of(m).models.get(model)?.fields;
	const columns = (name: string) => {
		const field = fields?.get(name);
		return field?.arms === undefined
			? [field?.column ?? name]
			: field.arms.map((arm) => `${field.column}__${arm}`);
	};
	const touched = new Set(changed);
	// a reference is a field of its model too, though it is declared among the relationships
	const names = [...new Set([...SYSTEM_COLUMNS, ...declared, ...(fields?.keys() ?? [])])];
	return {
		row: Object.fromEntries(
			names.flatMap((name) => {
				const field = fields?.get(name),
					value = field === undefined ? image[name] : storedField(field, image);
				return value === undefined ? [] : [[name, value]];
			})
		),
		changed: names.filter((name) => columns(name).some((column) => touched.has(column)))
	};
}

/** The transactional outbox: one entry per sync, instance and row, with the committed image frozen for retries. */
export function syncOutboxPiece(
	m: EngineManifest,
	c: Chain,
	now: string,
	written: ReadonlySet<string>,
	actor: EngineActor,
	source = 'allp',
	options: { preserve_local?: boolean; missing_only?: boolean } = {}
): void {
	const index = queues.get(c) ?? 0;
	queues.set(c, index + 1);
	const syncs = [...syncs_of(m).values()].filter((s) => s.write && written.has(s.model));
	if (syncs.length > 0) {
		// A connection changed in this statement uses its committed image, including a new connection or deactivation.
		const connections = c.cte(
			`sync_connections${index}`,
			`
			SELECT i.id::text AS id, i.integration, i.active FROM sys_integration i
			WHERE NOT EXISTS (SELECT 1 FROM ${source} x WHERE x.c = 'sys_integration' AND x.id::text = i.id::text)
			UNION ALL
			SELECT x.id::text AS id, x.n ->> 'integration' AS integration, (x.n ->> 'active')::boolean AS active FROM ${source} x
			WHERE x.c = 'sys_integration' AND x.n IS NOT NULL`
		);
		const origin = actor.kind === 'system' && 'sync' in actor.by ? actor.by : null;
		const selects = syncs.map((s) => {
			const image = storedImageSql(catalog_of(m), [s.model], 'coalesce(x.n, x.o)');
			const own = origin?.sync === s.name ? `i.id = ${c.p(origin.instance)}` : 'false';
			// built only when used: an unused parameter has no type PostgreSQL can determine
			const uncertain =
				() => `EXISTS (SELECT 1 FROM sys_outbox o WHERE o.sync = ${c.p(s.name)} AND o.instance = i.id
				AND o.record = x.id AND o.record_revision < x.revision AND o.status IN ('queued', 'sending', 'dead'))`;
			return `SELECT ${c.p(s.name)}::text AS sync, i.id AS instance, x.c AS model, x.id AS record,
				x.op, x.revision AS record_revision, ${image} AS image,
				${c.p(actor_id(actor))}::text AS writer, (${c.p(options.preserve_local === true)}::boolean OR (${own})) AS preserve_local,
				(SELECT coalesce(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(${image}) k
				 WHERE k NOT IN ('id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by')
				 AND (x.op <> 'update' OR x.o -> k IS DISTINCT FROM x.n -> k)) AS changed
			FROM ${source} x JOIN ${connections} i ON i.integration = ${c.p(s.definition)}
			WHERE x.c = ${c.p(s.model)} AND x.cause IN ('direct', 'cascade') AND ${GATED}
			AND (i.active OR EXISTS (SELECT 1 FROM sys_sync_row r
				WHERE r.sync = ${c.p(s.name)} AND r.instance = i.id AND r.record = x.id)
				OR EXISTS (SELECT 1 FROM sys_outbox o WHERE o.sync = ${c.p(s.name)} AND o.instance = i.id
				AND o.record = x.id AND o.status IN ('queued', 'sending', 'dead')))
			${
				options.missing_only === true
					? `AND x.n IS NOT NULL AND NOT EXISTS (
				SELECT 1 FROM sys_sync_row r WHERE r.sync = ${c.p(s.name)} AND r.instance = i.id AND r.record = x.id)`
					: ''
			}
			AND (NOT (${own}) OR ${options.preserve_local === true ? 'false' : uncertain()})`;
		});
		enqueueReplicas(c, now, selects.join(' UNION ALL '));
	}
	if (written.has('sys_integration')) {
		enqueueBackfills(m, c, now, source);
		enqueueDrain(
			c,
			SYNC_DELIVER,
			c.shared('now', now),
			`EXISTS (SELECT 1 FROM ${source} x WHERE x.c = 'sys_integration' AND x.n ->> 'active' = 'true' AND x.o ->> 'active' IS DISTINCT FROM 'true')`
		);
		// a connection changed by hand is worth reading now: its syncs' rest ends
		capturePiece(
			c,
			`rested_${index}`,
			'sys_sync',
			`UPDATE sys_sync SET health = health - 'failures' - 'retry_at' WHERE instance IN (SELECT x.id::text FROM ${source} x WHERE x.c = 'sys_integration' AND (x.n -> 'configuration' IS DISTINCT FROM x.o -> 'configuration' OR x.n -> 'active' IS DISTINCT FROM x.o -> 'active'))`
		);
	}
}

const Outbox = Schema.Struct({
	id: Schema.String,
	sync: Schema.String,
	instance: Schema.String,
	model: Schema.String,
	record: Schema.String,
	op: Schema.Literals(['create', 'update', 'delete']),
	delivery_op: Schema.Literals(['create', 'update', 'delete']),
	record_revision: Schema.Number,
	preserve_local: Schema.Boolean,
	changed: Schema.Array(Schema.String),
	image: Schema.Record(Schema.String, Schema.Json),
	writer: Schema.NullOr(Schema.String),
	key: Schema.String,
	retry: Schema.NullOr(Schema.String),
	batch: Schema.NullOr(Schema.String),
	requests: Schema.NullOr(Schema.Array(Schema.String)),
	attempts: Schema.Number,
	claimed_at: Schema.String,
	replica_id: Schema.NullOr(Schema.String),
	remote_id: Schema.NullOr(Schema.String),
	remote_version: Schema.NullOr(Schema.String),
	acked_revision: Schema.NullOr(Schema.Number)
});
type Outbox = typeof Outbox.Type;
const replicaUnchanged = (c: Pick<Chain, 'p'>, row: Outbox): string => {
	const replica = `SELECT 1 FROM sys_sync_row WHERE sync = ${c.p(row.sync)} AND instance = ${c.p(row.instance)}
		AND record = ${c.p(row.record)}`;
	return row.replica_id === null
		? `NOT EXISTS (${replica})`
		: `EXISTS (${replica} AND id::text = ${c.p(row.replica_id)}
			AND remote_id IS NOT DISTINCT FROM ${c.p(row.remote_id)}::text
			AND remote_version IS NOT DISTINCT FROM ${c.p(row.remote_version)}::text
			AND acked_revision IS NOT DISTINCT FROM ${c.p(row.acked_revision)}::int)`;
};
const Ack = Schema.NullOr(
	Schema.Struct({
		id: Schema.optionalKey(Schema.String),
		$id: Schema.optionalKey(Schema.String),
		$version: Schema.optionalKey(Schema.String),
		$receipt: Schema.optionalKey(Schema.String),
		/** This change alone was refused, or waits: the batch's others stand. */
		failed: Schema.optionalKey(
			Schema.Struct({
				kind: Schema.Literals(FACILITY_KINDS),
				message: Schema.String,
				i18n: Schema.optionalKey(LocalizedMessagePayload)
			})
		)
	})
);
const BatchWriteResult = Schema.Union([Schema.Undefined, Schema.Null, Schema.Array(Ack)]);

const decodeAcks = Effect.fnUntraced(function* (
	name: string,
	rows: readonly Outbox[],
	value: unknown
) {
	const bad = (detail: string, cause?: unknown) =>
		FuselageError.make('bad_answer', 'guest', `${name}: ${detail}`, cause);
	const acks = yield* Schema.decodeUnknownEffect(BatchWriteResult)(value).pipe(
		Effect.mapError((error) =>
			bad('write returns an array of acknowledgements or nulls, or void.', error)
		)
	);
	const matched = matchBatchAcks(
		rows.map((r) => r.record),
		acks
	);
	if (!matched.ok) {
		if (matched.reason === 'length_mismatch')
			return yield* bad(`write returned ${acks?.length ?? 0} results for ${rows.length} changes.`);
		if (matched.reason === 'missing_key_id')
			return yield* bad('keyed write acknowledgements must each include id.');
		return yield* bad(`write acknowledged unknown or duplicate record id '${matched.id}'.`);
	}
	return matched.matched;
});

/** A connection flushes ordinary answers together; refusals retain their atomic rollback path. */
type DeliverySettlement = { readonly row: Outbox; readonly refusedItem?: boolean } & (
	| { readonly status: 'acked'; readonly result: typeof Ack.Type }
	| { readonly status: 'queued'; readonly at: string; readonly message: string }
	| {
			readonly status: 'dead' | 'skipped';
			readonly message: string;
			readonly notify?: false;
			readonly i18n?: LocalizedMessagePayload | undefined;
			/** The other side answered no; otherwise the change never reached it. */
			readonly refused?: true;
	  }
);

export function makeDeliver(e: SyncEngine) {
	const { db, manifest: m } = e;
	const databases = JSON.stringify(
		e.links.unpaced
			? []
			: Object.entries(m.integrations)
					.filter(([, definition]) => definition.driver === 'sqlserver')
					.map(([name]) => name)
	);
	const ready = (parameter: string) =>
		`(i.integration NOT IN (SELECT jsonb_array_elements_text(${parameter}::jsonb)) OR i.state = 'connected')`;
	const schedule = Effect.fn('Syncs.scheduleWrite')(function* (at: string) {
		const c = new Chain();
		enqueueDrain(c, SYNC_DELIVER, c.p(at));
		yield* nativeCommit(db.write, e.live.publish, c, CapturedResult);
		yield* e.announce(at);
	});
	/** The connections this generation has written to, as the batch that wrote read them: whose log its outcome goes to. */
	const written = new Map<string, Instance>();
	/** What became of a batch, in each connection's log: what arrived as one line a model, what did not as a line each. */
	const tell = Effect.fnUntraced(function* (
		results: readonly DeliverySettlement[],
		undone = false
	) {
		for (const [id, batch] of Map.groupBy(results, ({ row }) => row.instance)) {
			const connection = written.get(id);
			if (connection === undefined) continue;
			// a body answers null for a change it left unsent (a draft not linked yet): settled, but nothing went out
			const arrived = batch.filter((result) => result.status === 'acked' && result.result !== null);
			for (const sent of Map.groupBy(arrived, ({ row }) => `${row.sync} ${row.op}`).values()) {
				const [first] = sent;
				if (first === undefined) continue;
				yield* e
					.log({
						event: 'connection.written',
						attributes: {
							model: first.row.model,
							op: first.row.op,
							count: sent.length,
							records: sent.slice(0, 20).map(({ row }) => row.record)
						}
					})
					.pipe(madeByConnection(connection, { automation: first.row.sync }));
			}
			for (const result of batch)
				if (result.status !== 'acked')
					yield* e
						.log({
							event: 'connection.write_failed',
							severity: result.status === 'dead' ? 'error' : 'warn',
							attributes: {
								model: result.row.model,
								record: result.row.record,
								op: result.row.op,
								attempt: result.row.attempts,
								message: result.message,
								// what happens to it now
								next: undone ? 'undone' : result.status === 'queued' ? 'retry' : 'stopped',
								retry_at: result.status === 'queued' ? result.at : null
							}
						})
						.pipe(madeByConnection(connection, { automation: result.row.sync }));
		}
	});
	const settleBatch = Effect.fn('Syncs.settleBatch')(function* (
		results: readonly DeliverySettlement[]
	) {
		if (results.length === 0) return;
		const now = iso(yield* Clock.currentTimeMillis),
			c = new Chain();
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
					via: [],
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
		const advisory = [
			...new Set(results.map((r) => `fus_sync_outbox:${r.row.sync}:${r.row.instance}`))
		].sort();
		// Serialize settlement per (sync, instance) with transaction-scoped advisory locks so concurrent tenant writes never block.
		const answer = yield* nativeCommit(
			(statement) => db.write(statement, { advisory }),
			e.live.publish,
			c,
			Schema.Struct({
				...CapturedResult.fields,
				next: Schema.NullOr(Schema.String)
			}),
			`${next_due(c)}::text AS next`
		);
		if (answer.next !== null) yield* e.announce(answer.next);
		yield* tell(results);
		// a refusal is its writer's to settle; one nobody made, or a change that never got there, is the connection's failure
		for (const result of results)
			if (result.status === 'dead' && (result.refused !== true || result.row.writer === null))
				yield* e.failed(
					sync_fault(
						syncs_of(m).get(result.row.sync) ?? { definition: result.row.sync },
						null,
						`The ${result.row.op} of ${result.row.model} ${result.row.record} was not synced: ${result.message}`
					)
				);
	});
	/** SQL: `r`'s record still stands as its write left it (gone, for a delete). */
	const asWritten = (c: Pick<Chain, 'p'>, r: Outbox): string =>
		r.op === 'delete'
			? `NOT EXISTS (SELECT 1 FROM ${q(r.model)} WHERE id = ${c.p(r.record)})`
			: `EXISTS (SELECT 1 FROM ${q(r.model)} WHERE id = ${c.p(r.record)} AND revision = ${c.p(r.record_revision)})`;
	/**
	 * Rolls back the refused writes `rows` (one group: one sync and instance, one row per record) as a whole, in one
	 * commit: every record back to its last acknowledged revision, or none. `false` when any was edited locally since, met
	 * a newer remote checkpoint, lost its claim, or its instance left: then nothing is rolled back.
	 */
	const refuse = Effect.fn('Syncs.rollbackWrites')(function* (
		rows: readonly Outbox[],
		message: string,
		i18n?: LocalizedMessagePayload
	) {
		const first = rows[0];
		const sync = first === undefined ? undefined : syncs_of(m).get(first.sync);
		if (first === undefined || sync === undefined || !sync.write) return false;
		/** Every row's record and replica as its write left them, as one SQL condition. */
		const unchanged = (c: Pick<Chain, 'p'>) =>
			rows.map((r) => `(${replicaUnchanged(c, r)} AND ${asWritten(c, r)})`).join(' AND ');
		const observed = new Chain();
		// A local edit, recovery or newly observed remote checkpoint supersedes a rejected image.
		if (
			!(yield* db.value(Schema.Boolean, {
				text: `SELECT ${unchanged(observed)} AS current`,
				params: observed.params
			}))
		)
			return false;
		const bindings = yield* e.bindings();
		const plan = yield* rollbackPlan(
			m,
			db,
			rows.map((r) => ({ model: r.model, id: r.record, op: r.op, before: r.acked_revision })),
			bindings
		);
		const ids = rows.map((r) => r.id).sort();
		const actor: EngineActor = {
			kind: 'system',
			run: first.id,
			by: { sync: first.sync, instance: first.instance }
		};
		const settled = yield* executeCommit(
			db,
			m,
			catalog_of(m),
			{
				// one row's rollback keeps its own key; a group's is its rows' digest
				key: `sync:rollback:${ids.length === 1 ? first.id : sha256_hex(canonical(ids))}`,
				digest: canonical([...ids, message]),
				issuedAt: bindings.now,
				now: bindings.now,
				today: bindings.today,
				actor,
				writer: {
					// the holder a sync page writes as: its rollback's effects run as the same
					starter: { actor, policies: sync.entry.policies ?? [], admin: false },
					actor: actor_ref(actor),
					depth: 0,
					visitor: false
				},
				writes: plan.writes,
				rate: [],
				runs: [],
				output: null,
				restored: plan.restored,
				mode: {
					kind: 'rollback',
					before: (c) => {
						// each claim by its key: a join may hash the whole outbox
						const claims = c.p(
							rows.map(({ id, attempts, claimed_at }) => ({ id, attempts, claimed_at }))
						);
						c.cte(
							'sync_lease',
							`SELECT o.id FROM sys_outbox o JOIN jsonb_to_recordset(${claims}::jsonb)
						AS t(id uuid, attempts int, claimed_at timestamptz) ON o.id = t.id AND o.attempts = t.attempts AND o.claimed_at = t.claimed_at
						WHERE o.id = ANY(ARRAY(SELECT k.id FROM jsonb_to_recordset(${claims}::jsonb) AS k(id uuid)))
						AND o.status = 'sending' AND ${GATED} FOR UPDATE OF o`
						);
						c.assert(`(SELECT count(*) FROM sync_lease) = ${rows.length}`, 'conflict');
						c.assert(unchanged(c), 'conflict');
						c.assert(
							`EXISTS (SELECT 1 FROM sys_integration WHERE id = ${c.p(first.instance)}
					AND active AND integration = ${c.p(sync.definition)})`,
							'conflict'
						);
					}
				},
				pieces: (c) => {
					// every claim is read, and locked, before this update: an EXISTS would read one, and the lock skips a claim this
					// statement already updated
					capturePiece(
						c,
						'sync_failed',
						'sys_outbox',
						`UPDATE sys_outbox SET status = CASE WHEN id = ANY(ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(${c.p(ids)}::jsonb) x)) THEN 'failed' ELSE 'skipped' END,
					error = ${c.p({ message })}::jsonb WHERE sync = ${c.p(first.sync)} AND instance = ${c.p(first.instance)}
					AND record = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p(rows.map((r) => r.record))}::jsonb)))
					AND status IN ('sending', 'queued') AND ${GATED} AND (SELECT count(*) FROM sync_lease) = ${rows.length}`
					);
					c.cte(
						'sends_skipped',
						`SELECT * FROM ${messagePiece(
							c,
							`UPDATE sys_message SET status = 'skipped', error = ${c.p(message)}
					WHERE meta ->> 'sync_write' IN (SELECT jsonb_array_elements_text(${c.p(rows.map((r) => r.key))}::jsonb))
					AND status = 'queued' AND EXISTS (SELECT 1 FROM sync_failed)`,
							'sys_message.id'
						)}`
					);
					deliverRun(c, 'sends_skipped', bindings.now);
					// Peer sends keep FIFO ownership; their later acknowledgement supplies the recovery's remote id/version.
					syncOutboxPiece(m, c, bindings.now, new Set(Object.keys(m.models)), actor, 'allp', {
						preserve_local: true
					});
					const notices = rows.flatMap((r) =>
						r.writer === null
							? []
							: [
									{
										id: `sync:${r.id}`,
										to: [{ user: r.writer }],
										via: [],
										title: REFUSED,
										body: message,
										link: { model: r.model, id: r.record },
										i18n: { title: { key: REFUSED }, ...(i18n ? { body: i18n } : {}) },
										once: `sync:${r.id}`,
										attachments: []
									}
								]
					);
					if (notices.length > 0) noticeInsert(c, 'sync_failure', notices, bindings.now);
				}
			},
			{
				advisory: [
					...new Set([
						`fus_sync_outbox:${first.sync}:${first.instance}`,
						...rows.map((r) => `fus_sync_record:${r.model}:${r.record}`)
					])
				].sort()
			}
		).pipe(
			Effect.map((answers) => ({ _tag: 'Committed' as const, answer: answers[0] })),
			// a guard that fails at the commit (a claim lost, the connection paused, a record moved since the check above)
			// rolls back nothing
			Effect.catchTag('DbError', (error) =>
				error.sqlstate === 'BA001' && error.message.split(' ', 1)[0] === 'conflict'
					? Effect.succeed({ _tag: 'Conflict' as const })
					: Effect.fail(error)
			)
		);
		if (settled._tag === 'Conflict') return false;
		const answer = settled.answer;
		if (answer === undefined)
			return yield* Effect.fail(
				FuselageError.make('bad_answer', 'commit', 'The sync rollback returned no answer.')
			);
		if (answer.outcome?.kind === 'conflict') return false;
		e.live.publish(answer.captured);
		if (answer.next_due !== null) yield* e.announce(answer.next_due);
		return true;
	});
	const deliverBatch = Effect.fn('Syncs.deliverBatch')(function* (rows: readonly Outbox[]) {
		const gate = yield* Semaphore.make(1);
		const owned = new Map(rows.map((row) => [row.id, row]));
		const pending = new Map<string, DeliverySettlement>();
		const renew = gate.withPermit(
			Effect.uninterruptible(
				Effect.gen(function* () {
					if (owned.size === 0) return;
					const c = new Chain();
					const tokens = yield* db.returning(ClaimToken, {
						text: renewClaims(
							'sync',
							c,
							[...owned.values()].map(({ id, attempts, claimed_at }) => ({
								id,
								attempts,
								claimed_at
							})),
							iso(yield* Clock.currentTimeMillis)
						),
						params: c.params
					});
					const renewed = new Map(tokens.map((token) => [token.id, token]));
					for (const [id, row] of owned) {
						const token = renewed.get(id);
						if (token === undefined) owned.delete(id);
						else owned.set(id, { ...row, ...token });
					}
				})
			)
		);
		const flush = gate.withPermit(
			Effect.uninterruptible(
				Effect.gen(function* () {
					const results = [...pending.values()].flatMap((result) => {
						const row = owned.get(result.row.id);
						return row === undefined ? [] : [{ ...result, row }];
					});
					yield* settleBatch(results);
					for (const id of pending.keys()) owned.delete(id);
					pending.clear();
				})
			)
		);
		/**
		 * Which of `rows` this batch still holds and may send, in one statement over them all: a claim it lost or whose
		 * lease ran out it lets go. A paused instance waits. A changed destination requires review.
		 * A newer acknowledged change supersedes the row.
		 */
		const admitted = (
			rows: readonly Outbox[],
			instance?: Instance,
			intent?: { batch: string; digest: string }
		) =>
			gate.withPermit(
				Effect.gen(function* () {
					const held = rows.flatMap((row) => owned.get(row.id) ?? []);
					const leader = rows[0];
					if (leader === undefined || held.length === 0) return [];
					const c = new Chain(),
						now = iso(yield* Clock.currentTimeMillis);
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
					const claims = c.p(
						held.map(({ id, attempts, claimed_at }) => ({ id, attempts, claimed_at }))
					);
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
					AND (SELECT count(*) FROM checked WHERE active AND connected AND NOT superseded) = ${c.p(rows.length)}
					AND (o.result->>'batch' IS NULL OR o.id = ${c.shared('leader', leader.id)}::uuid))
				SELECT * FROM checked`;
					const states = yield* (intent === undefined ? db.rows : db.returning)(
						Schema.Struct({
							id: Schema.String,
							active: Schema.Boolean,
							connected: Schema.NullOr(Schema.Boolean),
							superseded: Schema.Boolean
						}),
						{ text, params: c.params }
					);
					const byId = new Map(states.map((state) => [state.id, state]));
					const ready: Outbox[] = [];
					for (const r of held) {
						const action = decideAdmissionAction(byId.get(r.id));
						if (action === 'drop_claim') owned.delete(r.id);
						else if (action === 'skip_superseded')
							pending.set(r.id, {
								row: r,
								status: 'skipped',
								message: 'A newer change has already been delivered.',
								notify: false
							});
						else if (action === 'dead_changed_destination')
							pending.set(r.id, {
								row: r,
								status: 'dead',
								message:
									'The integration changed during delivery. Check its destination and provider records before replaying.'
							});
						else if (action === 'send') ready.push(r);
					}
					return ready;
				})
			);
		/**
		 * Settles a group whose write failed. A transient failure retries each row (dead past its attempts); a refusal
		 * rolls back every row it may undo as one commit, all or nothing: a group it cannot roll back whole goes to dead
		 * letter whole. Rejected initialization/recovery and database writes preserve the existing local commitment, but for
		 * a delete a database refuses: its record comes back.
		 */
		const failGroup = Effect.fn('Syncs.failWriteGroup')(function* (
			rows: readonly Outbox[],
			inst: Instance,
			error: EngineError,
			i18n?: LocalizedMessagePayload
		) {
			const sql = inst.definition.driver === 'sqlserver';
			if (is_transient(error)) {
				const now = yield* Clock.currentTimeMillis;
				for (const r of rows) {
					const settled = decideTransientFailure({
						isSqlServer: sql,
						attempts: r.attempts,
						maxAttempts: ATTEMPTS,
						nowMs: now,
						retryAfterMs: retryAfterOf(db, r.instance),
						jitter: 0.9 + Math.random() * 0.2
					});
					if (settled.status === 'dead')
						pending.set(r.id, { row: r, status: 'dead', i18n, message: error.message });
					else
						pending.set(r.id, {
							row: r,
							status: 'queued',
							at: iso(settled.nextAttemptAtMs),
							message: error.message
						});
				}
				return;
			}
			// a database keeps what was written here for a person to mend; a record deleted here has no one left to mend it
			const undone = rows.filter((r) =>
				shouldRollbackOnRefusal({
					preserveLocal: r.preserve_local,
					isSqlServer: sql,
					op: r.op,
					ackedRevision: r.acked_revision
				})
			);
			for (const r of rows)
				if (!undone.includes(r))
					pending.set(r.id, {
						row: r,
						status: 'dead',
						i18n,
						message: error.message,
						refused: true
					});
			if (undone.length === 0) return;
			// Earlier acknowledgements must be committed before a refusal plans its rollback.
			yield* flush;
			yield* gate.withPermit(
				Effect.gen(function* () {
					const current = undone.flatMap((r) => owned.get(r.id) ?? []);
					// a claim lost since leaves the rest to dead letter: never a partial rollback
					if (current.length === undone.length && (yield* refuse(current, error.message, i18n))) {
						for (const r of current) owned.delete(r.id);
						yield* tell(
							current.map((row) => ({
								row,
								status: 'dead',
								message: error.message,
								refused: true
							})),
							true
						);
					} else
						for (const r of current)
							pending.set(r.id, {
								row: r,
								status: 'dead',
								i18n,
								message: error.message,
								refused: true
							});
				})
			);
		});
		/** The groups still to send, in order. */
		const waiting: (readonly Outbox[])[] = [];
		const attemptBatch = Effect.fn('Syncs.writeBatch')(function* (group: readonly Outbox[]) {
			const readyRows = yield* admitted(group);
			const first = readyRows[0];
			if (first === undefined) return;
			const s = syncs_of(m).get(first.sync);
			if (s === undefined || !s.write) {
				for (const r of readyRows)
					pending.set(r.id, {
						row: r,
						status: 'skipped',
						message: 'This sync is no longer declared.'
					});
				return;
			}
			const [inst] = yield* instancesOf(m, db, { ids: [first.instance] });
			if (inst === undefined) {
				for (const r of readyRows)
					pending.set(r.id, {
						row: r,
						status: 'skipped',
						message: 'The integration instance was removed.'
					});
				return;
			}
			written.set(inst.id, inst);
			if (inst.integration !== s.definition || first.model !== s.model) {
				for (const r of readyRows)
					pending.set(r.id, {
						row: r,
						status: 'skipped',
						message: 'The sync integration or model changed.'
					});
				return;
			}
			if (!inst.active) {
				const now = iso(yield* Clock.currentTimeMillis);
				for (const r of readyRows)
					pending.set(r.id, {
						row: r,
						status: 'queued',
						at: now,
						message: 'The integration instance is inactive.'
					});
				return;
			}
			const changes = readyRows.map((r) => ({
				op: r.delivery_op,
				instance: r.instance,
				...syncChange(m, r.model, r.image, r.changed),
				$id: r.remote_id,
				$version: r.remote_version,
				$key: r.retry ?? r.id
			}));
			const repeatable = inst.definition.http?.idempotent_writes === true;
			const http = requestKind(inst.definition) === 'http';
			const lookup = !repeatable && first.batch !== null;
			// A read-only recovery cannot compare a re-issued mutation. Pin the input and connection instead.
			const batch = sha256_hex(
				canonical(
					!http || repeatable
						? readyRows.map((r) => r.id)
						: [
								inst.integration,
								inst.configuration,
								inst.definition.driver,
								inst.definition.http,
								changes
							]
				)
			);
			const hold = () => {
				for (const row of readyRows)
					pending.set(row.id, {
						row,
						status: 'dead',
						message:
							'Delivery is uncertain. Reconcile the records with the provider before retrying or retiring this write.'
					});
			};
			if (!http && first.batch !== null) return hold();
			if (first.batch !== null && first.batch !== batch) {
				// Another member may still be waiting for its backoff or lease. Never retry just the due subset.
				const [rest] = yield* db.rows(Schema.Struct({ at: Schema.NullOr(Schema.String) }), {
					text: `SELECT max(CASE WHEN status='sending' THEN ${leaseExpiry('sync', '')} ELSE next_attempt_at END)::text AS at
						FROM sys_outbox WHERE instance=$1 AND sync=$2 AND result->>'batch'=$3 AND status IN ('queued','sending')
						AND id NOT IN (SELECT jsonb_array_elements_text($4::jsonb)::uuid)`,
					params: [
						first.instance,
						first.sync,
						first.batch,
						JSON.stringify(readyRows.map((r) => r.id))
					]
				});
				if (rest?.at == null || first.attempts >= ATTEMPTS) return hold();
				const at = iso(Math.max(Date.parse(rest.at), (yield* Clock.currentTimeMillis) + 1000));
				for (const row of readyRows)
					pending.set(row.id, {
						row,
						status: 'queued',
						at,
						message: 'Waiting for the rest of the original delivery.'
					});
				return;
			}
			const saved = first.requests ?? [];
			let writes = 0,
				changed = false,
				reached = false;
			const receipts = lookup
				? new Map<string, Set<string> | null>(changes.map(({ $key }) => [$key, null]))
				: undefined;
			const result = yield* integrationBody(e, {
				id: `${first.id}:${first.attempts}:batch`,
				kind: 'syncWrite',
				target: s.target,
				actor: syncActor(s, first.instance, first.id),
				instance: first.instance,
				key: first.key,
				configuration: inst.configuration,
				...(receipts && { observe: (value: Json) => observeReceipts(value, receipts) }),
				fence: (op) =>
					Effect.gen(function* () {
						if (op?.method !== 'GET') reached = true;
						if (lookup && op?.method !== 'GET') changed = true;
						const index = op !== undefined && op.method !== 'GET' ? writes++ : -1;
						const request = canonical(op ?? null);
						const digest =
							index < 0
								? undefined
								: sha256_hex(
										canonical([inst.integration, inst.configuration, inst.definition.http, request])
									);
						if (saved[index] !== undefined && saved[index] !== digest) changed = true;
						if (changed)
							return yield* FuselageError.make(
								'fenced',
								'admission',
								'The original delivery changed.'
							);
						const intent =
							digest !== undefined && index >= saved.length && (repeatable || index === 0)
								? { batch, digest }
								: undefined;
						const ready = yield* admitted(readyRows, inst, intent);
						if (ready.length !== readyRows.length)
							return yield* FuselageError.make(
								'fenced',
								'admission',
								'A delivery claim in this batch expired.'
							);
						const root = first.retry ?? first.key;
						return index === 0 ? root : stableId('sync.request', root, String(index), request);
					}),
				args: [
					lookup ? changes.map((item) => ({ ...item, reconcile: true })) : changes,
					{ $ctx: true }
				]
			}).pipe(
				Effect.flatMap((value) => decodeAcks(s.name, readyRows, value)),
				Effect.result
			);
			if (changed) return hold();
			if (result._tag === 'Success') {
				if (receipts) {
					for (const [i, { $key, $id }] of changes.entries()) {
						const row = readyRows[i];
						if (
							row === undefined ||
							!verifyReconcileReceipt({
								key: $key,
								existingRemoteId: $id,
								recordId: row.record,
								ack: result.success[i],
								proof: receipts.get($key)
							})
						)
							return hold();
					}
				} else if (writes < saved.length) return hold();
				const failed: {
					readonly row: Outbox;
					readonly error: EngineError;
					readonly i18n: LocalizedMessagePayload | undefined;
				}[] = [];
				for (const [i, r] of readyRows.entries()) {
					const ack = result.success[i] ?? null;
					if (ack?.failed === undefined)
						pending.set(r.id, { row: r, status: 'acked', result: ack });
					else
						failed.push({
							row: r,
							i18n: ack.failed.i18n,
							error: FuselageError.make('guest_error', 'guest', ack.failed.message, ack.failed)
						});
				}
				for (const { row, error, i18n } of failed) {
					yield* failGroup(yield* admitted([row], inst), inst, error, i18n);
					// An explicit negative acknowledgement releases just that item from its HTTP batch.
					const settlement = pending.get(row.id);
					if (settlement !== undefined && writes > 0 && is_transient(error))
						pending.set(row.id, { ...settlement, refusedItem: true });
				}
				return;
			}
			const overran =
				result.failure._tag === 'FuselageError' && result.failure.code === 'cpu_budget';
			const failureAction = decideBatchFailureAction({
				overran,
				reached,
				hasPriorBatch: first.batch !== null,
				batchSize: readyRows.length,
				writesIssued: writes,
				transient: is_transient(result.failure),
				repeatable,
				attempts: first.attempts,
				maxAttempts: ATTEMPTS,
				badAnswer: result.failure._tag === 'FuselageError' && result.failure.code === 'bad_answer'
			});
			// Too much work for one budget, and nothing left this host: send it again as two halves.
			if (failureAction === 'split_half') {
				const half = Math.ceil(readyRows.length / 2);
				waiting.unshift(readyRows.slice(0, half), readyRows.slice(half));
				return;
			}
			// A refusal on a later call cannot prove that earlier writes did not land.
			if (failureAction === 'hold_dead') return hold();
			yield* failGroup(yield* admitted(readyRows, inst), inst, result.failure);
		});
		const runUnits = Effect.gen(function* () {
			// Claim admission already selects a single head per replica. A retry keeps its original boundaries.
			for (const [key, members] of Map.groupBy(rows, (r) => r.batch ?? r.sync)) {
				const size = syncs_of(m).get(key)?.batch ?? members.length;
				for (let i = 0; i < members.length; i += size) waiting.push(members.slice(i, i + size));
			}
			for (let group = waiting.shift(); group !== undefined; group = waiting.shift())
				yield* attemptBatch(group);
		});
		yield* Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				yield* renew;
				// A paced connection can take longer than one lease; keep its unstarted and completed claims owned together.
				const heartbeat = renew.pipe(
					Effect.repeat(Schedule.spaced(LEASE_MS.sync / 3)),
					Effect.delay(LEASE_MS.sync / 3)
				);
				const result = yield* restore(Effect.raceFirst(runUnits, heartbeat)).pipe(Effect.exit);
				// External successes still settle when a later item fails or the generation interrupts the batch.
				const saved = yield* flush.pipe(Effect.exit);
				if (Exit.isFailure(result))
					return yield* Effect.failCause(
						Exit.isFailure(saved) ? Cause.combine(result.cause, saved.cause) : result.cause
					);
				if (Exit.isFailure(saved)) return yield* Effect.failCause(saved.cause);
			})
		);
	});
	return {
		deliver: Effect.fn('Syncs.deliver')(function* () {
			const skipped = new Chain();
			capturePiece(
				skipped,
				'other_epoch',
				'sys_outbox',
				`UPDATE sys_outbox SET status = 'skipped',
				error = '{"message":"Queued in another environment epoch"}'::jsonb
				WHERE status IN ('queued', 'sending') AND coalesce(epoch, '') <> ${skipped.p(e.epoch)}`
			);
			yield* nativeCommit(db.write, e.live.publish, skipped, CapturedResult);
			let delivered = 0,
				guarded = false;
			for (let left = 1000; left > 0;) {
				const now = iso(yield* Clock.currentTimeMillis);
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
				const { rows } = yield* nativeCommit(
					db.write,
					e.live.publish,
					claims,
					Schema.Struct({ ...CapturedResult.fields, rows: Schema.Array(Outbox) }),
					`(SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row.seq), '[]'::jsonb) FROM (
				SELECT o.seq, o.id::text, o.sync, o.instance::text, o.model, o.record, o.op, o.delivery_op, o.record_revision, o.changed, o.image,
					o.writer::text, o.key, o.result->>'retry' AS retry, o.result->>'batch' AS batch,
					o.result->'requests' AS requests, o.attempts, o.preserve_local, o.claimed_at::text, r.id::text AS replica_id, r.remote_id, r.remote_version, r.acked_revision
				FROM claimed o LEFT JOIN LATERAL (SELECT r.id, r.remote_id, r.remote_version, r.acked_revision FROM sys_sync_row r
					WHERE r.sync = o.sync AND r.instance = o.instance AND r.record = o.record OFFSET 0) r ON true) row) AS rows`
				);
				if (rows.length === 0) break;
				left -= rows.length;
				if (!guarded) {
					yield* schedule(leaseUntil(now, LEASE_MS.sync));
					guarded = true;
				}
				yield* Effect.forEach(
					[...Map.groupBy(rows, (row) => row.instance)],
					([, batch]) => deliverBatch(batch),
					{ concurrency: DELIVERY_CONNECTIONS, discard: true }
				);
				delivered += rows.length;
			}
			const [next] = yield* db.rows(Schema.Struct({ at: Schema.NullOr(Schema.String) }), {
				text: `SELECT min(greatest(CASE WHEN o.status = 'sending' THEN ${leaseExpiry('sync', 'o')} ELSE o.next_attempt_at END,
			(SELECT max(${leaseExpiry('sync', 'p')}) FROM sys_outbox p WHERE p.sync = o.sync AND p.instance = o.instance
			AND p.record = o.record AND p.id <> o.id AND p.status = 'sending')))::text AS at
			FROM sys_outbox o JOIN sys_integration i ON i.id = o.instance AND i.active WHERE ${ready('$1')} AND o.status IN ('queued', 'sending')
			AND NOT EXISTS (SELECT 1 FROM sys_outbox p WHERE p.sync = o.sync AND p.instance = o.instance AND p.record = o.record AND p.seq < o.seq AND p.status IN ('queued', 'sending'))`,
				params: [databases]
			});
			if (next?.at !== null && next?.at !== undefined) yield* schedule(next.at);
			return { delivered };
		})()
	};
}

const StateRow = Schema.Struct({
	record: Schema.String,
	sync: Schema.String,
	status: Schema.Literals(SYNC_STATUS),
	error: Schema.NullOr(Schema.Struct({ message: Schema.String }))
});
/** A record's `$sync`: per write sync, the state its connections' latest deliveries give (`SYNC_STATUS`). */
type SyncStates = Record<string, { status: SyncStatus; message?: string }>;
/**
 * Each record's `$sync`, for the records of a whole read batch in one statement (by model): per write sync, the state
 * its connections' latest deliveries give (`SYNC_STATUS`), `{}` before its first change. A model without a write
 * sync has none.
 */
export const syncState = Effect.fn('Syncs.state')(function* (
	m: EngineManifest,
	db: Pick<TenantDbShape, 'rows'>,
	records: ReadonlyMap<string, readonly string[]>
) {
	const syncs = [...syncs_of(m).values()].filter((s) => s.write && records.has(s.model));
	const out = new Map<string, Map<string, SyncStates>>(
		[...new Set(syncs.map((s) => s.model))].map((model) => [
			model,
			new Map((records.get(model) ?? []).map((id) => [id, {}]))
		])
	);
	const ids = [...new Set([...out.values()].flatMap((states) => [...states.keys()]))];
	if (ids.length === 0) return out;
	const rows = yield* db.rows(StateRow, {
		text: `SELECT DISTINCT ON (sync, record) sync, record, status, error FROM (
			SELECT DISTINCT ON (sync, record, instance) sync, record, instance, ${sync_state('status')} AS status, error, seq FROM sys_outbox
			WHERE ${sync_visible('status', 'error')}
				AND sync IN (SELECT jsonb_array_elements_text($1::jsonb)) AND record IN (SELECT jsonb_array_elements_text($2::jsonb))
			ORDER BY sync, record, instance, seq DESC
		) latest ORDER BY sync, record, array_position(ARRAY[${SYNC_STATUS.map((s) => `'${s}'`).join(', ')}], status), seq DESC, instance`,
		params: [JSON.stringify(syncs.map((s) => s.name)), JSON.stringify(ids)]
	});
	for (const r of rows) {
		const sync = syncs_of(m).get(r.sync);
		// a sync names its model: an id another model of the batch shares is not this record
		const row = sync === undefined ? undefined : out.get(sync.model)?.get(r.record);
		if (row !== undefined && sync !== undefined)
			row[sync.sync] = {
				status: r.status,
				...(r.error === null ? {} : { message: r.error.message })
			};
	}
	return out;
});
