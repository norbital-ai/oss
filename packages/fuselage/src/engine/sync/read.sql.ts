// The remote read's statements (`read.ts`), each built whole from its inputs and described against the schema by
// `read.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { q } from '@norbital-ai/store';
import { catalog_of } from '../access/pred.ts';
import { filesOf } from '../conversations/store.ts';
import { capturePiece, type Commit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineManifest } from '../manifest.ts';
import { enqueue } from '../runs/queue.ts';
import { Chain, fingerprintAsserts, type Fingerprint } from '../write/sql.ts';
import {
	PAGE_ROWS,
	statePieces,
	type Effects,
	type Health,
	type Reading,
	type State
} from './read.ts';

const STORED_STATE = `sync, instance, partition, cursor, cycle, phase, health, digest, version, last_read_at::text AS last_read_at`;
/** The type of `model`'s key: a mapped record cast to it, never the key to text, lets the primary key answer. */
const keyType = (m: EngineManifest, model: string) =>
	catalog_of(m).models.get(model)?.fields.get('id')?.pg ?? 'text';

/** One read of a sync in a run of its own: a continuation under its key, a provider's unless one is queued already. */
export const readRunCommit = (
	automation: string,
	input: { readonly instance: string; readonly partition: string },
	admission: { readonly cause: 'continue'; readonly key: string } | { readonly cause: 'provider' },
	at: string
): Commit => {
	const c = new Chain();
	const options =
		admission.cause === 'continue'
			? { conflict: 'keep' as const }
			: {
					when: `NOT EXISTS (SELECT 1 FROM sys_run WHERE automation = ${c.p(automation)} AND state = 'queued' AND input = ${c.p(input)}::jsonb)`
				};
	enqueue(
		c,
		[
			{
				automation,
				input,
				due_at: at,
				...(admission.cause === 'continue' ? { key: admission.key } : {}),
				cause: admission.cause,
				depth: 0
			}
		],
		options
	);
	return { chain: c, select: '' };
};

/** A page that writes no row: its state pieces alone, once what it was planned on is found unchanged. */
export const advanceCommit = (
	x: Reading,
	partition: string,
	state: State,
	next: State,
	now: string,
	fx: Effects,
	fingerprints: readonly Fingerprint[]
): Commit => {
	const c = new Chain();
	fingerprintAsserts(c, fingerprints, 'true');
	statePieces(c, x, partition, state, next, now, fx, 'true', () => 'NULL::int');
	return { chain: c, select: '(SELECT count(*) FROM sync_cursor)::int AS n' };
};

/** What the id map holds of a page's remote ids, and whether each one's record is still there. */
export const mappedSql = (
	m: EngineManifest,
	model: string,
	sync: string,
	instance: string,
	rids: readonly string[]
): Sql =>
	sql(
		// each remote id's row and its record by their keys (`OFFSET 0` keeps each a lookup): a join may hash the table
		`SELECT r.remote_id, r.record, r.remote_version, (t.id IS NOT NULL) AS exists
			FROM sys_sync_row r LEFT JOIN LATERAL (SELECT t.id FROM ${q(model)} t WHERE t.id = r.record::${keyType(m, model)} OFFSET 0) t ON true
			WHERE r.sync = $1 AND r.instance = $2
			AND r.remote_id = ANY(ARRAY(SELECT jsonb_array_elements_text($3::jsonb))) ORDER BY r.remote_id`,
		sync,
		instance,
		JSON.stringify(rids)
	);

/** The stored rows with the model key (`key`) of a page's remote rows, but those another remote id already names. */
export const adoptedSql = (
	model: string,
	key: readonly string[],
	sync: string,
	instance: string,
	rows: readonly { readonly rid: string; readonly v: readonly string[] }[]
): Sql =>
	sql(
		`SELECT k.rid, t.id::text AS id FROM jsonb_to_recordset($1::jsonb) AS k(rid text, v jsonb)
			JOIN ${q(model)} t ON ${key.map((f, i) => `t.${q(f)}::text = k.v ->> ${i}`).join(' AND ')}
			WHERE NOT EXISTS (SELECT 1 FROM sys_sync_row r WHERE r.sync = $2 AND r.instance = $3
				AND r.record = t.id::text AND r.remote_id IS NOT NULL AND r.remote_id <> k.rid)
			ORDER BY k.rid, t.id::text`,
		JSON.stringify(rows),
		sync,
		instance
	);

/** The remote ids a closed snapshot no longer holds (last seen before cycle `below`), a page of them, with their records. */
export const sweepSql = (
	m: EngineManifest,
	model: string,
	sync: string,
	instance: string,
	partition: string,
	below: number
): Sql =>
	sql(
		`SELECT r.remote_id, t.id::text AS id FROM sys_sync_row r
			LEFT JOIN LATERAL (SELECT t.id FROM ${q(model)} t WHERE t.id = r.record::${keyType(m, model)} OFFSET 0) t ON true
			WHERE r.sync = $1 AND r.instance = $2 AND r.partition = $3 AND r.remote_id IS NOT NULL
			AND r.cycle < $4 ORDER BY r.remote_id LIMIT ${PAGE_ROWS}`,
		sync,
		instance,
		partition,
		below
	);

/** The deliveries the inbox holds for a sync and instance, oldest first. */
export const deliveriesSql = (sync: string, instance: string): Sql =>
	sql(
		`SELECT id::text AS id, body FROM sys_inbox WHERE sync = $1 AND instance = $2 AND consumed_at IS NULL
			ORDER BY received_at, id LIMIT ${PAGE_ROWS}`,
		sync,
		instance
	);

/** Inbound messages of a conversation instance, with their threads and files. */
export const messagesSql = (instance: string, ids: readonly string[]): Sql =>
	sql(
		`SELECT m.id, m.provider_id, coalesce(m.deleted_at::text, m.version) AS version, m.deleted_at IS NOT NULL AS deleted, m.sender, m.sender_name,
				m.sent_at::text AS sent_at, m.text, m.email, ${filesOf('m')} AS files, m.reply_to, c.thread, c.kind, c.participants
			FROM sys_message m LEFT JOIN sys_conversation c ON c.id = m.conversation
			WHERE m.integration = $1 AND m.direction = 'inbound' AND m.id = ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb))) ORDER BY m.seq`,
		instance,
		JSON.stringify(ids)
	);

/** Every sync state of the instances. */
export const statesSql = (instances: readonly string[]): Sql =>
	sql(
		`SELECT ${STORED_STATE} FROM sys_sync
			WHERE instance IN (SELECT jsonb_array_elements_text($1::jsonb))`,
		JSON.stringify(instances)
	);

/** One partition's sync state. */
export const stateSql = (sync: string, instance: string, partition: string): Sql =>
	sql(
		`SELECT ${STORED_STATE} FROM sys_sync WHERE sync = $1 AND instance = $2 AND partition = $3`,
		sync,
		instance,
		partition
	);

/** The cursors and id maps of partitions the configuration dropped, released; their rows stay as they are. */
export const droppedCommit = (
	sync: string,
	instance: string,
	dropped: readonly string[]
): Commit => {
	const c = new Chain(),
		where = `sync = ${c.p(sync)} AND instance = ${c.p(instance)}
		AND partition = ANY(ARRAY(SELECT jsonb_array_elements_text(${c.p(dropped)}::jsonb)))`;
	capturePiece(c, 'released', 'sys_sync_row', `DELETE FROM sys_sync_row WHERE ${where}`);
	capturePiece(c, 'dropped', 'sys_sync', `DELETE FROM sys_sync WHERE ${where}`);
	return { chain: c, select: '' };
};

/** A failed read, kept as its partition's health. */
export const failedCommit = (
	sync: string,
	instance: string,
	partition: string,
	failed: Health,
	digest: string,
	cycle: number
): Commit => {
	const c = new Chain();
	capturePiece(
		c,
		'sync_failed',
		'sys_sync',
		`INSERT INTO sys_sync (id, sync, instance, partition, health, digest, cycle, version)
		VALUES (uuidv7(), ${c.p(sync)}, ${c.p(instance)}, ${c.p(partition)},
			${c.p(JSON.stringify(failed))}::jsonb, ${c.p(digest)}, ${c.p(cycle)}, 1)
		ON CONFLICT (sync, instance, partition) DO UPDATE SET health = excluded.health`
	);
	return { chain: c, select: '' };
};
