// A remote sync's read: the run `'<model>.sync.<sync>'` reads each active instance (× partition) from its
// cursor. One page per guest call — what `read` returns from the cursor, the driver's pushed `items` (calendar) and the
// deliveries the inbox holds for it (webhooks, a conversation's messages and the reports of messages the sync sent) — is
// committed as ONE act statement on the sync's model (`Sync` mode, judged by no grant, writing only the fields the
// page returned): its upserts by record id, its deletes, the `sys_sync` cursor by compare-and-set, the `sys_sync_row` id
// map with each row's remote version and snapshot cycle, and the consumed deliveries. A remote row is its `$id` (else its
// model key's values); the id map names its record, else a stored row with the same key is adopted, else a record id is
// minted from the remote id, replay-stably. `$version`: an older version never overwrites a newer one. A snapshot is a
// new cycle of the id map: it begins at a read from no cursor (a first read, `retained: false`, a changed declaration)
// or a page marked `snapshot: 'begin'`; after the page marked `'end'` the records of older cycles are deleted, 1000 at a
// time, resumably. One failing instance never holds the others back; its health lands on `sys_integration.status.health`
// only when it changes. A sync over a driver that pushes (a conversation's messages, a calendar's items) hears its news
// from hints, so while healthy its slots rest until tomorrow; a page that found nothing and moved nothing commits nothing.
import { Clock, Effect, Predicate, Schema, Struct } from 'effect';
import { canonical, database_value, q, sha256_hex } from '@norbital-ai/store';
import { driver_of } from '../../decl/runtime/integration.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { type DriverPage, Port } from '@norbital-ai/host-api';
import { LIMITS, type Authority, type EngineActor } from '../contracts.ts';
import { is_transient, type EngineError } from '../errors.ts';
import { enqueue } from '../runs/queue.ts';
import { iso } from '../runs/time.ts';
import { modelKey } from '../write/flatten.ts';
import { Chain, fingerprintAsserts, fingerprinting, GATED, type ReadGuards } from '../write/sql.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { filesOf, stableId } from '../conversations/store.ts';
import {
	conversationOf,
	definitionOf,
	instancesOf,
	integrationBody,
	type Instance
} from '../integrations/instances.ts';
import { syncActor, syncs_of, type RemoteSync, type SyncEngine } from './index.ts';
import { remoteVersionNewer } from './version.ts';

type Obj = { readonly [k: string]: Json };
/** Rows a single SQL act commits at most; larger returns and streams flush in `PAGE_ROWS` chunks. */
const PAGE_ROWS = 1000;
/** Maximum rows a single `read` return value may carry directly (larger sets stream via `ctx.stream` / `ctx.paginate`). */
const RESULT_MAX_ROWS = LIMITS.act.rows;
/** Maximum total rows streamed within a single `read` invocation before requiring a continuation. */
const STREAM_MAX_ROWS = 100_000;
/** Flush batches per invocation before signalling `{ yield: true }` so streams checkpoint well inside crossing/CPU caps. */
const STREAM_YIELD_FLUSHES = Math.max(1, Math.floor(LIMITS.crossings.syncRead / 4));
/** Pages a run reads before it queues its continuation. */
export const PAGES = 1000;
const HealthSchema = Schema.Struct({
	state: Schema.Literals(['ready', 'attention']),
	code: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
	/** On `sys_sync` alone: the slots this read has failed in a row, and when the next one may read again. */
	failures: Schema.optionalKey(Schema.Number),
	retry_at: Schema.optionalKey(Schema.String),
	/** When this read began failing: what it last read is at most this old (`sys_integration.status.failing`). */
	since: Schema.optionalKey(Schema.String)
});
type Health = typeof HealthSchema.Type;
const READY: Health = { state: 'ready' };
const MINUTE = 60_000,
	DAY = 1_440 * MINUTE,
	/** An unconnected sync stays asleep until a workspace write (such as activating an integration) wakes it. */
	UNCONNECTED_REST = 365 * DAY;
/**
 * When a read rests to after `failures` failed slots: a minute, doubling, an hour at most, on a whole multiple of its
 * length, so a workspace's failing syncs wake its database together rather than one after another.
 */
const restEnd = (failures: number, now: number) => {
	const length = Math.min(60, 2 ** Math.min(failures - 1, 6)) * MINUTE;
	return Math.ceil((now + length) / length) * length;
};
const restOf = (health: Health | null | undefined) =>
	health?.retry_at === undefined ? 0 : Date.parse(health.retry_at);
/** The UTC midnight after `at`: a whole multiple, so a workspace's resting syncs wake its database together. */
const dayAfter = (at: number) => (Math.floor(at / DAY) + 1) * DAY;
const SyncRowSchema = Schema.Record(Schema.String, Schema.Json).check(
	Schema.makeFilter((row) =>
		(row['$id'] === undefined || typeof row['$id'] === 'string') &&
		(row['$version'] === undefined || typeof row['$version'] === 'string') &&
		(row['$deleted'] === undefined || row['$deleted'] === true)
			? undefined
			: 'a row marks `$id` and `$version` with text and `$deleted` with true'
	)
);
const ResultSchema = Schema.Struct({
	rows: Schema.Array(SyncRowSchema).check(Schema.isMaxLength(RESULT_MAX_ROWS)),
	cursor: Schema.optionalKey(Schema.Json),
	more: Schema.optionalKey(Schema.Boolean),
	snapshot: Schema.optionalKey(Schema.Literals(['begin', 'end'])),
	retained: Schema.optionalKey(Schema.Literal(false)),
	health: Schema.optionalKey(HealthSchema),
	$stream_yield: Schema.optionalKey(Schema.Literal(true))
});
const StreamRowsSchema = Schema.Array(SyncRowSchema);
const StreamCursorSchema = Schema.Struct({
	$stream_cursor: Schema.Literal(1),
	cursor: Schema.Json,
	stream: Schema.Json,
	next_cursor: Schema.optionalKey(Schema.Json)
});
type StreamCursor = typeof StreamCursorSchema.Type;
const decodeStreamCursor = (cursor: Json): StreamCursor | undefined => {
	const parsed = Schema.decodeUnknownOption(StreamCursorSchema)(cursor);
	return parsed._tag === 'Some' ? parsed.value : undefined;
};
const encodeStreamCursor = (cursor: Json, stream: Json, nextCursor?: Json): Json => ({
	$stream_cursor: 1,
	cursor,
	stream,
	...(nextCursor === undefined ? {} : { next_cursor: nextCursor })
});
/** One page as the run commits it: what `read` returned, its defaults filled from the driver's page and the cursor. */
type Page = {
	readonly rows: readonly Obj[];
	readonly cursor: Json;
	readonly more: boolean;
	readonly snapshot?: 'begin' | 'end' | undefined;
	readonly retained?: false | undefined;
	readonly health?: Health | undefined;
};
const StateSchema = Schema.Struct({
	cursor: Schema.Json,
	cycle: Schema.Number,
	phase: Schema.Literals(['read', 'reconcile']),
	version: Schema.Number,
	health: Schema.NullOr(HealthSchema),
	digest: Schema.String
});
type State = typeof StateSchema.Type;
const StoredState = Schema.Struct({
	...StateSchema.fields,
	sync: Schema.String,
	instance: Schema.String,
	partition: Schema.String,
	last_read_at: Schema.NullOr(Schema.String)
});
type StoredRow = typeof StoredState.Type;
const STORED_STATE = `sync, instance, partition, cursor, cycle, phase, health, digest, version, last_read_at::text AS last_read_at`;
/** One id map entry a page writes: the remote row, its record and the remote version last seen. */
type Mark = {
	readonly rid: string;
	readonly record: string;
	readonly version: string | null;
};
/** What a page leaves besides its act: id map entries, released remote ids, retagged cycles and consumed deliveries. */
type Effects = {
	readonly marks: readonly Mark[];
	readonly gone: readonly string[];
	readonly retag: readonly string[];
	readonly consumed: readonly string[];
	readonly changed: boolean;
};
const NONE: Effects = { marks: [], gone: [], retag: [], consumed: [], changed: false };
const worst = (all: Iterable<Health | null>): Health => {
	for (const h of all) if (h?.state === 'attention') return Struct.omit(h, ['failures', 'retry_at', 'since']);
	return READY;
};
const text = (v: Json) => {
	const x = database_value(v);
	return typeof x === 'string' ? x : JSON.stringify(x);
};

export function makeRead(e: SyncEngine) {
	const { manifest: m, db } = e;
	const enqueue_read = Effect.fn('Syncs.enqueue_read')(function* (
		automation: string,
		input: { instance: string; partition: string },
		admission: { cause: 'continue'; key: string } | { cause: 'provider' }
	) {
		const at = iso(yield* Clock.currentTimeMillis), c = new Chain();
		const options = admission.cause === 'continue' ? { conflict: 'keep' as const } : {
			when: `NOT EXISTS (SELECT 1 FROM sys_run WHERE automation = ${c.p(automation)} AND state = 'queued' AND input = ${c.p(input)}::jsonb)`
		};
		enqueue(c, [{
			automation, input, due_at: at,
			...(admission.cause === 'continue' ? { key: admission.key } : {}),
			cause: admission.cause, depth: 0
		}], options);
		yield* nativeCommit(db.write, e.live.publish, c, CapturedResult);
		yield* e.announce(at);
	});
	/** One read run's work on one instance, as that sync's actor. */
	function session(s: RemoteSync, inst: Instance, run: string, authority: Authority) {
		const actor: EngineActor = syncActor(s, inst.id, run);
		let n = 0;
		return { s, inst, run, actor, authority, id: () => `${run}:${inst.id}:${n++}` };
	}
	type Session = ReturnType<typeof session>;
	/**
	 * The page's state pieces: the cursor compare-and-set, then (only when it held) the id map entries, the released remote
	 * ids and the consumed deliveries. `gate` is the act's statement gate, `true` for a page that writes no row.
	 */
	const statePieces = (
		c: Chain,
		x: Session,
		partition: string,
		state: State,
		next: State,
		now: string,
		fx: Effects,
		gate: string,
		revision: (record: string) => string
	) => {
		const [sync, inst, part] = [c.p(x.s.name), c.p(x.inst.id), c.p(partition)];
		capturePiece(c,
			'sync_cursor',
			'sys_sync',
			`INSERT INTO sys_sync (id, sync, instance, partition, cursor, cycle, phase, health, digest, version, last_read_at, last_change_at)
			SELECT uuidv7(), ${sync}, ${inst}, ${part}, ${c.p(next.cursor === null ? null : JSON.stringify(next.cursor))}::jsonb,
				${c.p(next.cycle)}, ${c.p(next.phase)}, ${c.p(JSON.stringify(next.health))}::jsonb, ${c.p(next.digest)}, ${c.p(state.version + 1)},
				${c.p(now)}::timestamptz, ${c.p(fx.changed ? now : null)}::timestamptz WHERE ${gate}
			ON CONFLICT (sync, instance, partition) DO UPDATE SET cursor = excluded.cursor, cycle = excluded.cycle, phase = excluded.phase,
				health = excluded.health, digest = excluded.digest, version = excluded.version, last_read_at = excluded.last_read_at,
				last_change_at = coalesce(excluded.last_change_at, sys_sync.last_change_at)
			WHERE sys_sync.version = ${c.p(state.version)}`, { returning: 'version' }
		);
		const after = `${gate} AND EXISTS (SELECT 1 FROM sync_cursor)`;
		if (fx.marks.length > 0)
			capturePiece(c,
				'sync_marks',
				'sys_sync_row',
				`INSERT INTO sys_sync_row (id, sync, instance, partition, remote_id, record, remote_version, cycle, acked_revision)
				SELECT uuidv7(), ${sync}, ${inst}, ${part}, k.rid, k.record, k.version, ${c.p(next.cycle)}, ${revision('k.record')}
				FROM jsonb_to_recordset(${c.p(fx.marks)}::jsonb) AS k(rid text, record text, version text) WHERE ${after}
				ON CONFLICT (sync, instance, record) DO UPDATE SET remote_id = excluded.remote_id, partition = excluded.partition,
					remote_version = coalesce(excluded.remote_version, sys_sync_row.remote_version), cycle = excluded.cycle,
					acked_revision = coalesce(excluded.acked_revision, sys_sync_row.acked_revision)`
			);
		if (fx.gone.length > 0)
			capturePiece(c,
				'sync_gone',
				'sys_sync_row',
				`DELETE FROM sys_sync_row WHERE sync = ${sync} AND instance = ${inst}
				AND remote_id IN (SELECT jsonb_array_elements_text(${c.p(fx.gone)}::jsonb)) AND ${after}`
			);
		if (fx.retag.length > 0)
			capturePiece(c,
				'sync_retag',
				'sys_sync_row',
				`UPDATE sys_sync_row SET cycle = ${c.p(next.cycle)} WHERE sync = ${sync} AND instance = ${inst}
				AND remote_id IN (SELECT jsonb_array_elements_text(${c.p(fx.retag)}::jsonb)) AND ${after}`
			);
		if (fx.consumed.length > 0)
			capturePiece(c,
				'sync_consumed',
				'sys_inbox',
				`UPDATE sys_inbox SET consumed_at = ${c.p(now)}::timestamptz WHERE consumed_at IS NULL
				AND id::text IN (SELECT jsonb_array_elements_text(${c.p(fx.consumed)}::jsonb)) AND ${after}`
			);
	};
	/** A page that writes no row: its state pieces alone, in one statement. */
	const advance = Effect.fn('Syncs.advance')(function* (
		x: Session,
		partition: string,
		state: State,
		next: State,
		fx: Effects = NONE,
		reads?: ReadGuards
	) {
		const c = new Chain(),
			now = iso(yield* Clock.currentTimeMillis);
		fingerprintAsserts(c, reads?.fingerprints ?? [], 'true');
		statePieces(c, x, partition, state, next, now, fx, 'true', () => 'NULL::int');
		const answer = yield* nativeCommit(
			(statement) => db.write(statement, { tables: [...(reads?.tables ?? ['sys_sync_row'])].sort(), mode: 'SHARE ROW EXCLUSIVE' }),
			e.live.publish, c,
			Schema.Struct({ ...CapturedResult.fields, n: Schema.Number }),
			'(SELECT count(*) FROM sync_cursor)::int AS n'
		).pipe(Effect.mapError((error) =>
			error._tag === 'DbError' && error.sqlstate === 'BA001' && /^fingerprint(?: |$)/.test(error.message)
				? FuselageError.make('conflict', 'commit', `${x.s.name}: the replica changed while planning the page`, error)
				: error));
		if (answer.n !== 1)
			return yield* Effect.fail(
				FuselageError.make(
					'conflict',
					'commit',
					`${x.s.name}: another run advanced ${x.inst.id}'s cursor`
				)
			);
		return { ...next, version: state.version + 1 };
	});
	/** A page that writes rows: one act on the sync's model, its state pieces in the act's (last) statement. */
	const write = Effect.fn('Syncs.write')(function* (
		x: Session,
		partition: string,
		state: State,
		next: State,
		upserts: readonly Obj[],
		deletes: readonly string[],
		fx: Effects,
		reads: ReadGuards
	) {
		const s = x.s,
			b = yield* e.bindings();
		// The cursor compare-and-set owns page deduplication; a fresh plan must not replay a prior conflict receipt.
		const key = JSON.stringify(['sync', s.name, x.inst.id, partition, state.version, yield* e.crypto.uuidV7()]);
		const fields = [...new Set(upserts.flatMap((row) => Object.keys(row).filter((k) => k !== 'id')))];
		const pieces = (c: Chain, rows: string) => {
			statePieces(
				c,
				x,
				partition,
				state,
				next,
				b.now,
				fx,
				GATED,
				(record) =>
					`(SELECT max(a.revision) FROM ${rows} a WHERE a.c = ${c.p(s.model)} AND a.id = ${record})`
			);
			c.assert(
				'(SELECT count(*) FROM sync_cursor) = 1',
				'conflict',
				JSON.stringify({ model: 'sys_sync', ids: [s.name] })
			);
		};
		const o = (yield* e.act({
			name: `${s.model}.upsert`,
			acts: [{ model: s.model, verb: 'upsert', on_conflict: 'update', input: upserts }],
			from: 'Server',
			key,
			issuedAt: b.now,
			authority: x.authority,
			bindings: b,
			invocationId: key,
			readGuards: reads,
			sync: { sync: s.name, instance: x.inst.id, fields, deletes, pieces }
		})).outcome;
		if (o.kind !== 'committed')
			return yield* Effect.fail(
				FuselageError.make(
					o.kind === 'refused' ? o.code : o.kind,
					'commit',
					`${s.name}: the page for ${x.inst.id} was not committed${o.kind === 'refused' ? `: ${o.message}` : ''}`,
					o
				)
			);
		return { ...next, version: state.version + 1 };
	});
	const rowRid = (key: readonly string[], row: Obj): string | undefined =>
		typeof row['$id'] === 'string'
			? row['$id']
			: key.length > 0 && key.every((k) => row[k] !== undefined && row[k] !== null)
				? JSON.stringify(key.map((k) => text(row[k] ?? null)))
				: undefined;
	const putRow = (map: Map<string, Obj>, rid: string, row: Obj) => {
		const previous = map.get(rid),
			currentVersion = row['$version'],
			previousVersion = previous?.['$version'];
		if (
			typeof currentVersion === 'string' &&
			typeof previousVersion === 'string' &&
			!remoteVersionNewer(currentVersion, previousVersion)
		)
			return;
		map.delete(rid);
		map.set(rid, row);
	};
	const commitChunk = Effect.fn('Syncs.commit')(function* (
		x: Session,
		partition: string,
		state: State,
		page: Page,
		consumed: readonly string[],
		options?: { readonly skipAutoCycle?: boolean; readonly retag?: readonly string[] }
	) {
		const s = x.s;
		const retag = options?.retag ?? [];
		const next: State = {
			...state,
			cursor: page.cursor,
			cycle:
				options?.skipAutoCycle === true
					? state.cycle
					: page.snapshot === 'begin' || state.cursor === null
						? state.cycle + 1
						: state.cycle,
			phase: page.snapshot === 'end' ? 'reconcile' : 'read',
			health: page.health ?? READY
		};
		// a row is its `$id`, else its model key's values; the last of a page wins
		const key = modelKey(m, s.model);
		const last = new Map<string, Obj>();
		for (const row of page.rows) {
			const rid = rowRid(key, row);
			if (rid === undefined)
				return yield* Effect.fail(
					FuselageError.make(
						'bad_answer',
						'guest',
						`${s.name}: a row has no $id, and ${s.model} has no key to match it by`
					)
				);
			putRow(last, rid, row);
		}
		if (last.size === 0) return yield* advance(x, partition, state, next, { ...NONE, consumed, retag });
		const observed = fingerprinting(db);
		const rids = [...last.keys()];
		const mapped = new Map(
			(yield* observed.db.rows(
				Schema.Struct({
					remote_id: Schema.String,
					record: Schema.String,
					remote_version: Schema.NullOr(Schema.String),
					exists: Schema.Boolean
				}),
				{
					text: `SELECT r.remote_id, r.record, r.remote_version, (t.id IS NOT NULL) AS exists
				FROM sys_sync_row r LEFT JOIN ${q(s.model)} t ON t.id::text = r.record
				WHERE r.sync = $1 AND r.instance = $2
				AND r.remote_id IN (SELECT jsonb_array_elements_text($3::jsonb)) ORDER BY r.remote_id`,
					params: [s.name, x.inst.id, JSON.stringify(rids)]
				}
			)).map((r) => [r.remote_id, r])
		);
		// a stored row the id map does not know yet (or whose mapped row was removed), with this row's key, is adopted
		const unmapped = [...last].filter(
			([rid, row]) =>
				mapped.get(rid)?.exists !== true &&
				key.length > 0 &&
				key.every((k) => row[k] !== undefined && row[k] !== null)
		);
		const adopted = new Map(
			unmapped.length === 0
				? []
				: (yield* observed.db.rows(Schema.Struct({ rid: Schema.String, id: Schema.String }), {
						text: `SELECT k.rid, t.id::text AS id FROM jsonb_to_recordset($1::jsonb) AS k(rid text, v jsonb)
					JOIN ${q(s.model)} t ON ${key.map((f, i) => `t.${q(f)}::text = k.v ->> ${i}`).join(' AND ')}
					WHERE NOT EXISTS (SELECT 1 FROM sys_sync_row r WHERE r.sync = $2 AND r.instance = $3
						AND r.record = t.id::text AND r.remote_id IS NOT NULL AND r.remote_id <> k.rid)
					ORDER BY k.rid, t.id::text`,
						params: [
							JSON.stringify(
								unmapped.map(([rid, row]) => ({ rid, v: key.map((k) => text(row[k] ?? null)) }))
							), s.name, x.inst.id
						]
					})).map((r) => [r.rid, r.id])
		);
		const upserts: Obj[] = [],
			deletes: string[] = [],
			marks: Mark[] = [],
			gone: string[] = [];
		for (const [rid, row] of last) {
			const known = mapped.get(rid);
			const live = known?.exists === true ? known.record : undefined;
			const record = live ?? adopted.get(rid);
			const id = record ?? known?.record ?? stableId('sync', s.name, x.inst.id, rid);
			const version = typeof row['$version'] === 'string' ? row['$version'] : null,
				prior = known?.remote_version ?? null;
			const stale = prior !== null && version !== null && !remoteVersionNewer(version, prior);
			if (row['$deleted'] === true) {
				if (stale) {
					marks.push({ rid, record: id, version: prior });
					continue;
				}
				const nextVersion = version ?? prior;
				if (record !== undefined) {
					if (nextVersion !== null) marks.push({ rid, record: id, version: nextVersion });
					else gone.push(rid);
					deletes.push(record);
					continue;
				}
				// no live local row: keep a versioned tombstone to block stale resurrects; never create or retain an unversioned orphan
				if (nextVersion !== null) marks.push({ rid, record: id, version: nextVersion });
				else if (known !== undefined) gone.push(rid);
				continue;
			}
			marks.push({ rid, record: id, version: stale ? prior : (version ?? prior) });
			if (stale) continue;
			upserts.push({
				...Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('$'))),
				id
			});
		}
		const fx: Effects = {
			...NONE,
			marks,
			gone,
			retag,
			consumed,
			changed: upserts.length > 0 || deletes.length > 0
		};
		const reads: ReadGuards = {
			sourceEpoch: e.epoch, fingerprints: observed.fingerprints(), tables: [s.model, 'sys_outbox', 'sys_sync_row']
		};
		return upserts.length === 0 && deletes.length === 0
			? yield* advance(x, partition, state, next, fx, reads)
			: yield* write(x, partition, state, next, upserts, deletes, fx, reads);
	});
	const reconcile = Effect.fn('Syncs.reconcile')(function* (
		x: Session,
		partition: string,
		state: State
	) {
		const observed = fingerprinting(db);
		const rows = yield* observed.db.rows(
			Schema.Struct({ remote_id: Schema.String, id: Schema.NullOr(Schema.String) }),
			{
				text: `SELECT r.remote_id, t.id::text AS id FROM sys_sync_row r LEFT JOIN ${q(x.s.model)} t ON t.id::text = r.record
			WHERE r.sync = $1 AND r.instance = $2 AND r.partition = $3 AND r.remote_id IS NOT NULL
			AND r.cycle < $4 ORDER BY r.remote_id LIMIT ${PAGE_ROWS}`,
				params: [x.s.name, x.inst.id, partition, state.cycle]
			}
		);
		const next: State = { ...state, phase: rows.length === PAGE_ROWS ? 'reconcile' : 'read' };
		const live = rows.flatMap((r) => (r.id === null ? [] : [r.id]));
		const fx: Effects = { ...NONE, gone: rows.map((r) => r.remote_id), changed: live.length > 0 };
		const reads: ReadGuards = {
			sourceEpoch: e.epoch, fingerprints: observed.fingerprints(), tables: [x.s.model, 'sys_outbox', 'sys_sync_row']
		};
		return yield* live.length === 0
			? advance(x, partition, state, next, fx, reads)
			: write(x, partition, state, next, [], live, fx, reads);
	});
	/** The deliveries the inbox holds for this sync and instance, oldest first, as `read` receives them. */
	const deliveries = Effect.fn('Syncs.deliveries')(function* (x: Session) {
		const rows = yield* db.rows(Schema.Struct({ id: Schema.String, body: Schema.Json }), {
			text: `SELECT id::text AS id, body FROM sys_inbox WHERE sync = $1 AND instance = $2 AND consumed_at IS NULL
			ORDER BY received_at, id LIMIT ${PAGE_ROWS}`,
			params: [x.s.name, x.inst.id]
		});
		const messages = rows.flatMap((r) =>
			Predicate.isObject(r.body) && r.body['kind'] === 'message' && typeof r.body['id'] === 'string'
				? [r.body['id']]
				: []
		);
		const items = new Map(
			messages.length === 0
				? []
				: (yield* messageItems(x.inst, messages)).map((i) => [i.id, i.item])
		);
		return {
			ids: rows.map((r) => r.id),
			deliveries: rows.flatMap((r): Json[] => {
				if (!Predicate.isObject(r.body) || r.body['kind'] !== 'message') return [r.body];
				const item = items.get(String(r.body['id']));
				return item === undefined ? [] : [{ kind: 'message', message: item }];
			})
		};
	});
	/** Inbound conversation messages as a sync's `read` receives them: the message as stored, its version, whether recalled. */
	const messageItems = Effect.fn('Syncs.messageItems')(function* (
		inst: Instance,
		ids: readonly string[]
	) {
		const kind = conversationOf(inst.definition)?.kind ?? 'chat';
		const [res] = yield* db.read([
			{
				text: `SELECT m.id, m.provider_id, m.version, m.sender, m.sender_name, m.sent_at::text AS sent_at, m.text, m.email, ${filesOf('m')} AS files, m.reply_to,
				m.deleted_at IS NOT NULL AS deleted, c.thread, c.kind, c.participants FROM sys_message m LEFT JOIN sys_conversation c ON c.id = m.conversation
			WHERE m.integration = $1 AND m.direction = 'inbound' AND m.id IN (SELECT jsonb_array_elements_text($2::jsonb)) ORDER BY m.seq`,
				params: [inst.id, JSON.stringify(ids)]
			}
		]);
		return (res?.rows ?? []).map((r) => {
			const facts = {
				attachments: r['files'] ?? [],
				version: r['version'] ?? r['sent_at'] ?? '',
				deleted: r['deleted'] === true
			};
			const item: Json =
				kind === 'email'
					? {
							...(Predicate.isObject(r['email']) ? r['email'] : { id: r['provider_id'] ?? '' }),
							...facts
						}
					: {
							id: r['provider_id'] ?? '',
							thread: r['thread'] ?? '',
							sent_at: r['sent_at'] ?? null,
							from: { handle: r['sender'] ?? '', name: r['sender_name'] ?? null },
							reply_to: r['reply_to'] ?? null,
							text: r['text'] ?? '',
							group: r['kind'] === 'group',
							...(Array.isArray(r['participants']) ? { participants: r['participants'] } : {}),
							...facts
						};
			return { id: String(r['id']), item };
		});
	});
	/**
	 * Whether rows can wait in `sys_inbox` for a sync of `inst`: a webhook, a conversation's messages or the reports on
	 * them. A database or HTTP feed without these never asks for them, so its quiet read makes no trip.
	 */
	const receives = (inst: Instance) => {
		const driver = driver_of(inst.definition);
		return (
			m.integrations[inst.integration]?.webhook !== undefined ||
			driver.conversation !== undefined ||
			driver.read === 'deliveries'
		);
	};
	/** One page: the driver's pushed items from `cursor` (a pushing driver), the inbox's deliveries, then the guest `read`,
	 * buffering streamed rows on the host and flushing full `PAGE_ROWS` chunks atomically with zero-data-loss checkpoints. */
	const read = Effect.fn('Syncs.read')(function* (
		x: Session,
		partition: string,
		state: State,
		outerCursor: Json,
		streamState: Json | undefined,
		unchanged: boolean
	) {
		const s = x.s,
			inst = x.inst,
			key = modelKey(m, s.model);
		const pushed: DriverPage | undefined =
			driver_of(inst.definition).items !== undefined
				? yield* e.links.read(inst.id, s.target, partition, outerCursor).pipe(
						Port.call(`${s.name} driver`, LIMITS.callMs.http),
						Effect.mapError((error) =>
							FuselageError.make(
								error._tag === 'Unavailable' ? 'unavailable' : error.kind,
								'facility',
								`${s.name}: the driver read of ${inst.id} failed: ${error._tag === 'Unavailable' ? error.reason : error.message}`
							)
						)
					)
				: undefined;
		const inbox = receives(inst) ? yield* deliveries(x) : { ids: [], deliveries: [] };
		let liveState = state;
		const buf = new Map<string, { readonly row: Obj; readonly seq: number }>();
		const batchCheckpoints = new Map<number, Json>();
		const flushedRids = new Set<string>();
		let batchSeq = 0,
			flushCalls = 0,
			flushedChunks = 0,
			streamedTotal = 0,
			cycleStarted = false,
			snapshotBeginSeen = false,
			latestCheckpoint: Json | undefined = undefined;
		const safeFlushedCheckpoint = (): Json | undefined => {
			let minRemaining = Number.POSITIVE_INFINITY;
			for (const entry of buf.values()) if (entry.seq < minRemaining) minRemaining = entry.seq;
			const completedSeq = minRemaining === Number.POSITIVE_INFINITY ? batchSeq : minRemaining - 1;
			let bestSeq = -1;
			let bestCp: Json | undefined = undefined;
			for (const [seq, cp] of batchCheckpoints) {
				if (seq <= completedSeq) {
					if (seq > bestSeq) {
						bestSeq = seq;
						bestCp = cp;
					}
					batchCheckpoints.delete(seq);
				}
			}
			return bestCp;
		};
		const flushFull = Effect.fn('Syncs.flushFull')(function* (keepTail: boolean) {
			const limit = keepTail ? PAGE_ROWS + 1 : PAGE_ROWS;
			while (buf.size >= limit) {
				const chunk: Obj[] = [];
				const chunkRids: string[] = [];
				for (const [rid, entry] of buf) {
					chunk.push(entry.row);
					chunkRids.push(rid);
					buf.delete(rid);
					if (chunk.length === PAGE_ROWS) break;
				}
				const openCycle = !cycleStarted && (snapshotBeginSeen || liveState.cursor === null);
				if (openCycle) cycleStarted = true;
				const safeCp = safeFlushedCheckpoint();
				const flushCursor =
					safeCp !== undefined ? encodeStreamCursor(outerCursor, safeCp) : liveState.cursor;
				liveState = yield* commitChunk(
					x,
					partition,
					liveState,
					{
						rows: chunk,
						cursor: flushCursor,
						more: true,
						...(openCycle ? { snapshot: 'begin' as const } : {})
					},
					[],
					{ skipAutoCycle: !openCycle }
				);
				flushedChunks++;
				for (const rid of chunkRids) flushedRids.add(rid);
			}
		});
		const bufferRows = Effect.fn('Syncs.bufferRows')(function* (
			rows: readonly Obj[],
			seq: number,
			keepTail: boolean
		) {
			for (const row of rows) {
				const rid = rowRid(key, row);
				if (rid === undefined)
					return yield* Effect.fail(
						FuselageError.make(
							'bad_answer',
							'guest',
							`${s.name}: a row has no $id, and ${s.model} has no key to match it by`
						)
					);
				const prev = buf.get(rid);
				const curVer = row['$version'];
				const prevVer = prev?.row['$version'];
				if (
					typeof curVer === 'string' &&
					typeof prevVer === 'string' &&
					!remoteVersionNewer(curVer, prevVer)
				)
					continue;
				buf.delete(rid);
				buf.set(rid, { row, seq });
				if (buf.size >= (keepTail ? PAGE_ROWS + 1 : PAGE_ROWS)) yield* flushFull(keepTail);
			}
		});
		const onStreamFlush = (call: {
			readonly rows: readonly Json[];
			readonly checkpoint?: Json | undefined;
			readonly snapshot?: 'begin' | undefined;
			readonly done?: boolean | undefined;
		}) =>
			Effect.gen(function* () {
				const decoded = yield* Schema.decodeUnknownEffect(StreamRowsSchema)(call.rows, {
					errors: 'all',
					onExcessProperty: 'error'
				}).pipe(
					Effect.mapError((error) =>
						FuselageError.make('bad_answer', 'guest', `${s.name}: stream ${error.message}`)
					)
				);
				if (streamedTotal + decoded.length > STREAM_MAX_ROWS)
					return yield* Effect.fail(
						FuselageError.make(
							'too_large',
							'guest',
							`${s.name}: stream exceeded ${STREAM_MAX_ROWS} rows in one invocation`
						)
					);
				streamedTotal += decoded.length;
				if (call.snapshot === 'begin') snapshotBeginSeen = true;
				batchSeq++;
				if (decoded.length > 0) yield* bufferRows(decoded, batchSeq, false);
				// record this batch's checkpoint ONLY after every row of this batch has entered the buffer,
				// so a mid-batch flush can never persist this batch's checkpoint while its tail rows remain uncommitted
				if (call.checkpoint !== undefined) {
					latestCheckpoint = call.checkpoint;
					batchCheckpoints.set(batchSeq, call.checkpoint);
				}
				flushCalls++;
				return { yield: call.done !== true && flushCalls >= STREAM_YIELD_FLUSHES };
			});
		const answer = yield* integrationBody(e, {
			id: x.id(),
			actor: x.actor,
			kind: 'syncRead',
			target: s.target,
			args: [
				{
					partition: partition === '' ? null : partition,
					instance: inst.id,
					...(driver_of(inst.definition).read === 'items'
						? { items: pushed?.items ?? [] }
						: driver_of(inst.definition).read === 'deliveries'
							? { deliveries: inbox.deliveries }
							: { cursor: outerCursor, local_unchanged: unchanged })
				},
				{ $ctx: true }
			],
			instance: inst.id,
			configuration: inst.configuration,
			held: inst,
			...(streamState === undefined ? {} : { streamState }),
			onStreamFlush
		});
		const result = yield* Schema.decodeUnknownEffect(ResultSchema)(answer, {
			errors: 'all',
			onExcessProperty: 'error'
		}).pipe(
			Effect.mapError((error) =>
				FuselageError.make('bad_answer', 'guest', `${s.name}: read ${error.message}`)
			)
		);
		const page: Page = {
			rows: result.rows,
			cursor: result.cursor !== undefined ? result.cursor : (pushed?.cursor ?? outerCursor),
			more: result.more ?? pushed?.more ?? false,
			snapshot: result.snapshot ?? pushed?.snapshot,
			retained: result.retained ?? pushed?.retained,
			health: result.health ?? pushed?.health
		};
		const commitStream = Effect.fn('Syncs.commitStream')(function* (
			finalCursor: Json,
			finalPage: Omit<Page, 'rows' | 'cursor'>,
			finalConsumed: readonly string[]
		) {
			// capture any rids flushed mid-body before `snapshot: 'begin'` was known so they are retagged to the new cycle
			const retag =
				finalPage.snapshot === 'begin' && !cycleStarted && flushedRids.size > 0
					? [...flushedRids]
					: [];
			if (finalPage.snapshot === 'begin') snapshotBeginSeen = true;
			batchSeq++;
			yield* bufferRows(page.rows, batchSeq, true);
			const remaining = [...buf.values()].map((entry) => entry.row);
			buf.clear();
			const openCycle = !cycleStarted && (snapshotBeginSeen || liveState.cursor === null);
			if (openCycle) cycleStarted = true;
			liveState = yield* commitChunk(
				x,
				partition,
				liveState,
				{
					rows: remaining,
					cursor: finalCursor,
					more: finalPage.more,
					...(finalPage.snapshot !== undefined
						? { snapshot: finalPage.snapshot }
						: openCycle
							? { snapshot: 'begin' as const }
							: {}),
					...(finalPage.retained === undefined ? {} : { retained: finalPage.retained }),
					...(finalPage.health === undefined ? {} : { health: finalPage.health })
				},
				finalConsumed,
				{ skipAutoCycle: !openCycle, retag }
			);
			return { state: liveState, chunks: flushedChunks + 1 };
		});
		return {
			page,
			resultCursor: result.cursor,
			streamYield: result.$stream_yield === true,
			latestCheckpoint: () => latestCheckpoint,
			consumed: inbox.ids,
			hasBuffered: buf.size > 0 || flushedChunks > 0,
			liveState: () => liveState,
			commitStream
		};
	});
	const syncDigest = (s: RemoteSync) =>
		sha256_hex(canonical({ with: s.definition, partitions: s.partitions ?? null }));
	const partitionRun = Effect.fn('Syncs.partitionRun')(function* (
		x: Session,
		partition: string,
		stored: State | undefined,
		digest: string
	) {
		const s = x.s;
		const key = readKey(s, x.inst.id, partition);
		// counted before the read, so a write that lands while it runs makes the next read look again
		const writes = db.writes();
		let unchanged = localWrites.get(key) === writes && stored?.digest === digest;
		localWrites.delete(key);
		let state: State =
			stored !== undefined && stored.digest === digest
				? stored
				: {
						cursor: null,
						cycle: stored?.cycle ?? 0,
						phase: 'read',
						version: stored?.version ?? 0,
						health: stored?.health ?? null,
						digest
					};
		let pages = 0,
			wrote = 0,
			done = false;
		const finished = () => {
			localWrites.set(key, writes);
			return { state, pages: wrote };
		};
		for (;;) {
			if (state.phase !== 'reconcile' && done) return finished();
			if (pages >= PAGES) {
				// a continuation run resumes this instance and partition, never an in-process loop past the cap
				yield* enqueue_read(s.name, { instance: x.inst.id, partition }, {
					cause: 'continue', key: JSON.stringify(['sync:continue', s.name, x.inst.id, partition, state.version])
				});
				return { state, pages: wrote };
			}
			pages++;
			if (state.phase === 'reconcile') {
				state = yield* reconcile(x, partition, state);
				wrote++;
				continue;
			}
			const envelope = decodeStreamCursor(state.cursor);
			const outerCursor = envelope !== undefined ? envelope.cursor : state.cursor;
			const r = yield* read(x, partition, state, outerCursor, envelope?.stream, unchanged);
			state = r.liveState();
			const { page, consumed } = r;
			// only the first page learns it: the next one follows this page's own commit
			unchanged = false;
			if (r.streamYield) {
				const nextCursor = r.resultCursor !== undefined ? r.resultCursor : envelope?.next_cursor;
				const checkpoint = r.latestCheckpoint() ?? envelope?.stream ?? null;
				const yieldCursor = encodeStreamCursor(outerCursor, checkpoint, nextCursor);
				const committed = yield* r.commitStream(yieldCursor, { ...page, more: true }, consumed);
				state = committed.state;
				wrote += committed.chunks;
				continue;
			}
			const finalCursor =
				r.resultCursor !== undefined
					? r.resultCursor
					: envelope?.next_cursor !== undefined
						? envelope.next_cursor
						: page.cursor;
			// nothing arrived and nothing moved: no write, so a quiet source leaves the database asleep
			if (
				stored?.digest === digest &&
				envelope === undefined &&
				!r.hasBuffered &&
				page.rows.length === 0 &&
				consumed.length === 0 &&
				!page.more &&
				page.snapshot === undefined &&
				page.retained === undefined &&
				canonical(finalCursor) === canonical(state.cursor) &&
				canonical(page.health ?? READY) === canonical(state.health)
			)
				return finished();
			if (page.retained === false) {
				if (outerCursor === null && envelope === undefined)
					return yield* Effect.fail(
						FuselageError.make(
							'no_progress',
							'commit',
							`${s.name}: the source lost its history even from no cursor`
						)
					);
				state = yield* advance(
					x,
					partition,
					state,
					{ ...state, cursor: null, phase: 'read', health: page.health ?? READY },
					{ ...NONE, consumed }
				);
				wrote++;
				continue;
			}
			if (page.more && canonical(finalCursor) === canonical(state.cursor))
				return yield* Effect.fail(
					FuselageError.make(
						'no_progress',
						'commit',
						`${s.name}: the page answered its own cursor again`
					)
				);
			const committed = yield* r.commitStream(finalCursor, page, consumed);
			state = committed.state;
			wrote += committed.chunks;
			// a full inbox reads on: the next page takes the deliveries this one could not
			done = !page.more && consumed.length < PAGE_ROWS;
		}
	});
	const settle = Effect.fn('Syncs.settle')(function* (
		inst: Instance,
		healths: ReadonlyMap<string, Health | null>
	) {
		const sorted = [...healths].sort(([a], [b]) => a.localeCompare(b));
		const next = worst(sorted.map(([, h]) => h));
		// each failing sync and when it began failing (its earliest partition): a page judges what it read by this,
		// so a quiet read that confirms its rows needs to write nothing
		const failing: { [sync: string]: string } = {};
		for (const [key, h] of sorted) {
			const sync = key.slice(0, key.indexOf('\u0000'));
			if (h?.since !== undefined && !(failing[sync] !== undefined && failing[sync] <= h.since)) failing[sync] = h.since;
		}
		const prev =
			Predicate.isObject(inst.status) && Predicate.isObject(inst.status['health'])
				? inst.status['health']
				: READY;
		const before = Predicate.isObject(inst.status) ? (inst.status['failing'] ?? {}) : {};
		if (canonical(prev) === canonical(next) && canonical(before) === canonical(failing)) return;
		// a notice on a health change is an ordinary automation on `sys_integration` updates
		yield* e.status(inst.id, { health: next, failing });
	});
	/** The partitions a sync reads of an instance: its configured ones, else the instance whole. */
	const partitionsOf = (s: RemoteSync, inst: Instance): readonly string[] => {
		const field = s.partitions,
			value =
				field === undefined || !Predicate.isObject(inst.configuration)
					? undefined
					: inst.configuration[field];
		return field === undefined ? [''] : Array.isArray(value) ? [...new Set(value.map(String))] : [];
	};
	/** What this generation last learned: each resting sync's end, so a slot in its rest asks no database. */
	const known = new Map<string, { readonly until: number; readonly integrations: number }>();
	/**
	 * The write count each partition's last finished read began at: equal now, nothing was written here since, and the
	 * next read is told so (`local_unchanged`), so a feed whose source is quiet can answer without asking the workspace.
	 */
	const localWrites = new Map<string, number>();
	/** When this generation last read each partition: a quiet read commits nothing, so `last_read_at` stands still. */
	const lastRead = new Map<string, { readonly instance: string; readonly at: number }>();
	const readKey = (s: RemoteSync, instance: string, partition: string) =>
		JSON.stringify([s.name, instance, partition]);
	/** A driver that pushes tells a sync when there is news; its slots are a daily backstop against a lost hint. */
	const pushes = (s: RemoteSync) => {
		const definition = definitionOf(m, s.definition);
		if (definition === undefined) return false;
		const driver = driver_of(definition);
		return driver.conversation !== undefined || driver.items !== undefined;
	};
	/** When a slot may read this partition: after a failing read's rest, and a healthy pushed sync from tomorrow. */
	const readableAt = (s: RemoteSync, instance: string, partition: string, row?: StoredRow) => {
		if (row === undefined || row.health?.state === 'attention' || !pushes(s))
			return restOf(row?.health);
		const read = Math.max(
			row.last_read_at === null ? 0 : Date.parse(row.last_read_at),
			lastRead.get(readKey(s, instance, partition))?.at ?? 0
		);
		return read === 0 ? 0 : dayAfter(read);
	};
	/**
	 * When a sync with nothing to read next has something: the first of its connections' rests ending, or a year ahead
	 * with no active connection at all (any workspace write, including activating an integration, wakes it).
	 * `undefined` while one can read. Asks the database only when it is awake or the rest is over.
	 */
	const eligible = (i: Instance, s: RemoteSync) =>
		i.active &&
		i.integration === s.definition &&
		(i.definition.driver !== 'sqlserver' ||
			e.links.unpaced ||
			(Predicate.isObject(i.status) &&
				i.status['state'] === 'connected' &&
				i.status['databaseVerified'] === true));
	/** Each definition's instances and their sync states as last read, with the write count read before them. */
	const seen = new Map<
		string,
		{
			readonly writes: number;
			readonly instances: readonly Instance[];
			readonly rows: readonly StoredRow[];
		}
	>();
	/**
	 * A definition's instances and sync states: read again only once this generation wrote anything, so a slot of a
	 * quiet workspace asks its database nothing (a commit, a status change or a person's edit is a write).
	 */
	const observe = Effect.fn('Syncs.observe')(function* (definition: string) {
		const writes = db.writes();
		const held = seen.get(definition);
		if (held !== undefined && held.writes === writes) return held;
		const instances = yield* instancesOf(m, db, { integration: definition });
		const rows =
			instances.length === 0
				? []
				: yield* db.rows(StoredState, {
						text: `SELECT ${STORED_STATE} FROM sys_sync
						WHERE instance IN (SELECT jsonb_array_elements_text($1::jsonb))`,
						params: [JSON.stringify(instances.map((i) => i.id))]
					});
		const next = { writes, instances, rows };
		seen.set(definition, next);
		return next;
	});
	const rests = Effect.fn('Syncs.rests')(function* (s: RemoteSync, now: number) {
		if (!e.links.available) return undefined;
		const held = known.get(s.name);
		if (
			held !== undefined &&
			held.until > now &&
			held.integrations === db.integrationWrites() &&
			!(yield* db.awake)
		)
			return held.until;
		const integrations = db.integrationWrites();
		const observed = yield* db.quietly(observe(s.definition));
		const stored = {
			instances: observed.instances.filter((i) => eligible(i, s)),
			rows: observed.rows.filter((row) => row.sync === s.name)
		};
		const ends = stored.instances.flatMap((inst) =>
			partitionsOf(s, inst).map((partition) =>
				readableAt(
					s,
					inst.id,
					partition,
					stored.rows.find((row) => row.instance === inst.id && row.partition === partition)
				)
			)
		);
		const until = ends.length === 0 ? now + UNCONNECTED_REST : Math.min(...ends);
		if (until > now) known.set(s.name, { until, integrations });
		else known.delete(s.name);
		return until > now ? until : undefined;
	});
	const run = Effect.fn('Syncs.run')(function* (
		s: RemoteSync,
		input: Json,
		start: { readonly id: string; readonly cause?: string; readonly attempts?: number }
	) {
		// live environments only: a host binds links there and nowhere else, so a preview or a fork reads nothing, records
		// no health and wakes no automation on its instances
		if (!e.links.available) return { pages: 0, unlinked: true };
		const runId = start.id,
			// only a slot rests: its own retries, and a person's start, read
			slot = start.cause === 'cron' && start.attempts === 1;
		const args = Predicate.isObject(input) ? input : {};
		const only = typeof args['instance'] === 'string' ? args['instance'] : undefined;
		const observed = yield* observe(s.definition);
		const instances = observed.instances.filter(
			(i) => eligible(i, s) && (only === undefined || i.id === only)
		);
		if (instances.length === 0) return { pages: 0, unconnected: true };
		const stored = observed.rows;
		// a changed declaration of what is read (its integration, its partitions, its over) starts again from no cursor
		const digest = syncDigest(s);
		const failures: EngineError[] = [];
		let pages = 0;
		for (const inst of instances) {
			const rows = stored.filter((row) => row.instance === inst.id);
			const healths = new Map(rows.map((row) => [`${row.sync}\u0000${row.partition}`, row.health]));
			const states = new Map(
				rows
					.filter((row) => row.sync === s.name)
					.map((row): [string, StoredRow] => [row.partition, row])
			);
			let partition: string | undefined;
			yield* Effect.gen(function* () {
				const work = session(
					s,
					inst,
					runId,
					yield* e.authority(
						{ actor: syncActor(s, inst.id, runId), policies: s.entry.policies ?? [], admin: false },
						`sync:${s.name}:${inst.id}`
					)
				);
				const partitions = partitionsOf(s, inst);
				// a partition the configuration dropped releases its cursor and id map; its rows stay as they are
				const dropped = [...states.keys()].filter((p) => !partitions.includes(p));
				if (dropped.length > 0) {
					const c = new Chain(), where = `sync = ${c.p(s.name)} AND instance = ${c.p(inst.id)}
						AND partition IN (SELECT jsonb_array_elements_text(${c.p(dropped)}::jsonb))`;
					capturePiece(c, 'released', 'sys_sync_row', `DELETE FROM sys_sync_row WHERE ${where}`);
					capturePiece(c, 'dropped', 'sys_sync', `DELETE FROM sys_sync WHERE ${where}`);
					yield* nativeCommit(db.write, e.live.publish, c, CapturedResult);
					for (const p of dropped) healths.delete(`${s.name}\u0000${p}`);
				}
				for (partition of typeof args['partition'] === 'string'
					? partitions.filter((p) => p === args['partition'])
					: partitions) {
					if (
						slot &&
						readableAt(s, inst.id, partition, states.get(partition)) >
							(yield* Clock.currentTimeMillis)
					)
						continue;
					const done = yield* partitionRun(work, partition, states.get(partition), digest);
					pages += done.pages;
					lastRead.set(readKey(s, inst.id, partition), {
						instance: inst.id,
						at: yield* Clock.currentTimeMillis
					});
					healths.set(`${s.name}\u0000${partition}`, done.state.health);
				}
			}).pipe(
				Effect.catch((error) =>
					Effect.gen(function* () {
						failures.push(error);
						const prior = partition === undefined ? undefined : states.get(partition),
							slots = Math.max(1, (prior?.health?.failures ?? 0) + (start.attempts === 1 ? 1 : 0));
						const now = yield* Clock.currentTimeMillis;
						const failed: Health = {
							state: 'attention',
							code: error instanceof FuselageError ? error.code : 'processingFailure',
							message: error instanceof Error ? error.message.slice(0, 500) : String(error),
							failures: slots,
							since: prior?.health?.since ?? iso(now),
							retry_at: iso(
								inst.definition.driver === 'sqlserver' && is_transient(error)
									? now
									: restEnd(slots, now)
							)
						};
						healths.set(`${s.name}\u0000${partition ?? ''}`, failed);
						// A failure before reading a partition belongs to the connection health.
						if (partition === undefined) return;
						const c = new Chain();
						capturePiece(c, 'sync_failed', 'sys_sync',
							`INSERT INTO sys_sync (id, sync, instance, partition, health, digest, cycle, version)
							VALUES (uuidv7(), ${c.p(s.name)}, ${c.p(inst.id)}, ${c.p(partition)},
								${c.p(JSON.stringify(failed))}::jsonb, ${c.p(prior?.digest ?? digest)}, ${c.p(prior?.cycle ?? 0)}, 1)
							ON CONFLICT (sync, instance, partition) DO UPDATE SET health = excluded.health`);
						yield* nativeCommit(db.write, e.live.publish, c, CapturedResult)
							.pipe(Effect.catch((written) => Effect.sync(() => failures.push(written))));
						if (e.onFailure !== undefined)
							yield* e.onFailure({
								source: s.name,
								key: `sync:read:${s.name}:${inst.id}`,
								detail: `Sync read ${s.name} on instance ${inst.id} failed (attempt ${slots}): ${failed.message ?? 'unknown error'}`
							});
					})
				)
			);
			yield* settle(inst, healths).pipe(
				Effect.catch((error) => Effect.sync(() => failures.push(error)))
			);
		}
		if (failures.length > 0) {
			known.delete(s.name);
			return yield* Effect.fail(
				failures[0] ?? FuselageError.make('internal', 'commit', 'the sync failed')
			);
		}
		// a quiet read leaves no row to learn this from, and the next slot must not wake a database to find out
		if (slot && pushes(s))
			known.set(s.name, {
				until: dayAfter(yield* Clock.currentTimeMillis),
				integrations: db.integrationWrites()
			});
		return { pages };
	});
	/**
	 * One page of `rows` (as `read` answers them: `$id`, `$version`, `$deleted` and fields) committed for `instance`
	 * exactly as a read run commits a page, its cursor kept: the test kit's sync page without the read body.
	 */
	const page = Effect.fn('Syncs.page')(function* (name: string, instance: string, rows: readonly Json[]) {
		const s = syncs_of(m).get(name);
		const [inst] = yield* instancesOf(m, db, { ids: [instance] });
		if (s === undefined || !s.read || inst === undefined || inst.integration !== s.definition)
			return yield* Effect.fail(
				FuselageError.make('invalid_input', 'decode', `'${instance}' has no remote read sync '${name}'`)
			);
		const decoded = yield* Schema.decodeUnknownEffect(ResultSchema)({ rows }).pipe(
			Effect.mapError((error) => FuselageError.make('bad_answer', 'decode', `${name}: ${error.message}`, error))
		);
		const runId = yield* e.crypto.uuidV7();
		const x = session(
			s,
			inst,
			runId,
			yield* e.authority(
				{ actor: syncActor(s, inst.id, runId), policies: s.entry.policies ?? [], admin: false },
				`sync:${s.name}:${inst.id}`
			)
		);
		const partition = partitionsOf(s, inst)[0] ?? '';
		const [stored] = yield* db.rows(StoredState, {
			text: `SELECT ${STORED_STATE} FROM sys_sync WHERE sync = $1 AND instance = $2 AND partition = $3`,
			params: [s.name, inst.id, partition]
		});
		let state: State = stored ?? {
			cursor: null,
			cycle: 0,
			phase: 'read',
			version: 0,
			health: null,
			digest: syncDigest(s)
		};
		for (let i = 0; i < decoded.rows.length; i += PAGE_ROWS) {
			const chunk = decoded.rows.slice(i, i + PAGE_ROWS);
			state = yield* commitChunk(
				x,
				partition,
				state,
				{ rows: chunk, cursor: state.cursor, more: false },
				[],
				{ skipAutoCycle: i > 0 }
			);
		}
		if (decoded.rows.length === 0)
			yield* commitChunk(x, partition, state, { rows: [], cursor: state.cursor, more: false }, []);
	});
	/** Clears `sys_sync` cursors and health for `instance` (or a single `sync`), clears caches, and wakes reads. */
	const reset = Effect.fn('Syncs.reset')(function* (instance: string, sync?: string) {
		const [inst] = yield* instancesOf(m, db, { ids: [instance] });
		if (inst === undefined)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'decode', `No integration instance '${instance}'.`)
			);
		const matching = [...syncs_of(m).values()].filter(
			(s) => s.definition === inst.integration && s.read && (sync === undefined || s.name === sync)
		);
		if (sync !== undefined && matching.length === 0)
			return yield* Effect.fail(
				FuselageError.make('not_found', 'decode', `'${instance}' has no remote read sync '${sync}'.`)
			);
		const c = new Chain();
		capturePiece(
			c,
			'sync_reset',
			'sys_sync',
			`UPDATE sys_sync SET cursor = NULL, phase = 'read', health = NULL, version = version + 1
			WHERE instance = ${c.p(instance)}${sync === undefined ? '' : ` AND sync = ${c.p(sync)}`}`,
			{ returning: 'sync' }
		);
		const answer = yield* nativeCommit(
			db.write,
			e.live.publish,
			c,
			Schema.Struct({ ...CapturedResult.fields, reset: Schema.Number }),
			'(SELECT count(*)::int FROM sync_reset) AS reset'
		);
		seen.delete(inst.integration);
		for (const s of matching) {
			known.delete(s.name);
			for (const partition of partitionsOf(s, inst)) {
				const k = readKey(s, instance, partition);
				localWrites.delete(k);
				lastRead.delete(k);
			}
		}
		if (sync === undefined) {
			yield* e.status(instance, { health: READY, failing: {} });
		} else {
			const remaining = yield* db.rows(StoredState, {
				text: `SELECT ${STORED_STATE} FROM sys_sync WHERE instance = $1`,
				params: [instance]
			});
			yield* settle(
				inst,
				new Map(remaining.map((r) => [`${r.sync}\u0000${r.partition}`, r.health]))
			);
		}
		for (const s of matching) {
			if (!eligible(inst, s)) continue;
			for (const partition of partitionsOf(s, inst))
				yield* enqueue_read(s.name, { instance, partition }, { cause: 'provider' });
		}
		return { reset: answer.reset };
	});
	return {
		run,
		rests,
		page,
		reset,
		/** This generation's last read of `instance`, newer than `last_read_at` when it found nothing. */
		lastReadOf: (instance: string) =>
			Math.max(
				0,
				...[...lastRead.values()].filter((x) => x.instance === instance).map((x) => x.at)
			),
		/** A pushing driver's `invalidate`: one read of that instance and partition, unless one is queued already. */
		invalidate: Effect.fn('Syncs.invalidate')(function* (
			instance: string,
			sync: string,
			partition: string
		) {
			const [inst] = yield* instancesOf(m, db, { ids: [instance] });
			const s = [...syncs_of(m).values()].find(
				(x) => x.target === sync && x.read && x.definition === inst?.integration
			);
			if (inst === undefined || s === undefined || driver_of(inst.definition).items === undefined)
				return yield* Effect.fail(
					FuselageError.make('invalid_input', 'decode', `'${instance}' has no pushed sync '${sync}'`)
				);
			yield* enqueue_read(s.name, { instance, partition }, { cause: 'provider' });
		})
	};
}
