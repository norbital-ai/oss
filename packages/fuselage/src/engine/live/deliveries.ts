// A flush's one statement for the `$sync` a view's filter tests (`ViewPlan.syncs`): the deliveries (`sys_outbox`) of
// each record a commit delivered or moved, as they stand, through the outbox's connection key; and the row of a record
// delivered without a change of its own. From those and the flush's images, each capture's state of its record before
// and after it (`SyncAt`): a delivery is judged against its record's row, never by reading the view again.
//
// The statement reads after the flush's commits; a commit it saw that the lane has not routed would stand in each
// judgment's context. So each record judged keeps that statement's snapshot (`Judged`), and a later capture of it the
// snapshot already held reads its views again; so does a delivery whose image the statement contradicts.
import { Effect, Predicate, Schema } from 'effect';
import {
	literal,
	OUTBOX_STATUS,
	q,
	SYNC_STATUS,
	sync_visible,
	type Catalog,
	type SyncStatus
} from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { Captured, RowData } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { syncs_of } from '../sync/index.ts';
import { readSnapshot, type ReadSnapshot } from '../query/snapshot.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { SyncState, ViewPlan } from '../query/view.ts';
import { storedRow, storedRowSql } from '../db/stored.ts';
import type { SyncAt } from './patch.ts';
import { touches, type Reads } from './fields.ts';
import { visibleIn } from './flush.kernel.ts';

/** Records judged at most this many back keep the snapshot they were judged at. */
const JUDGED = 10_000;

/** One delivery as its record's state reads it: the latest visible one (`sync_visible`) of a connection, by `seq`. */
type Entry = {
	readonly id: string;
	readonly sync: string;
	readonly instance: string;
	readonly seq: number;
	readonly status: string;
	readonly visible: boolean;
};
/** A delivery's columns; `seq` a number, or the text a stored image keeps an `int8` as. */
const Delivery = Schema.Struct({
	id: Schema.String,
	sync: Schema.String,
	instance: Schema.String,
	record: Schema.String,
	seq: Schema.Union([Schema.Number, Schema.NumberFromString]),
	status: Schema.String,
	visible: Schema.Boolean
});
const Found = Schema.Struct({
	k: Schema.Literals(['e', 'r', 's']),
	m: Schema.NullOr(Schema.String),
	j: Schema.Json
});
/** A record's key in the flush (`recordKey`). */
const keyOf = (model: string, id: string) => `${model}\u0000${id}`;
const decodeDelivery = Schema.decodeUnknownOption(Delivery);
const decodeRow = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));
const decodeText = Schema.decodeUnknownOption(Schema.String);

/** A captured outbox image as the statement reads a delivery (`undefined`: an image that is not one). */
const entryOf = (image: RowData): (Entry & { readonly record: string }) | undefined => {
	const error = image['error'];
	const retired =
		Predicate.isObject(error) && !Array.isArray(error) && Object.hasOwn(error, 'retired');
	const status = image['status'];
	const found = decodeDelivery({ ...image, visible: status !== 'skipped' || !retired });
	return found._tag === 'Some' ? found.value : undefined;
};
const stateOf = (status: string): SyncStatus =>
	SYNC_STATUS.find((state) => OUTBOX_STATUS[state].includes(status)) ?? 'failed';
/** A record's state with each sync (`names`: a sync's name to its key), as `syncState` reads it from its deliveries. */
const state = (entries: Iterable<Entry>, names: ReadonlyMap<string, string>): SyncState => {
	const latest = new Map<string, Entry>();
	for (const entry of entries) {
		if (!entry.visible || !names.has(entry.sync)) continue;
		const at = `${entry.sync}\u0000${entry.instance}`,
			held = latest.get(at);
		if (held === undefined || held.seq < entry.seq) latest.set(at, entry);
	}
	const out: { [sync: string]: SyncStatus } = {};
	for (const entry of latest.values()) {
		const key = names.get(entry.sync),
			given = stateOf(entry.status),
			held = key === undefined ? undefined : out[key];
		if (
			key !== undefined &&
			(held === undefined || SYNC_STATUS.indexOf(given) < SYNC_STATUS.indexOf(held))
		)
			out[key] = given;
	}
	return out;
};

/** The records (`recordKey`) judged by an earlier flush's statement, each with its snapshot. */
export type Judged = Map<string, ReadSnapshot>;
/** A view's captures and what its leaves read, as the flush routed them. */
export type Concern = {
	readonly plan: ViewPlan;
	readonly reads: ReadonlyMap<string, Reads>;
	readonly captured: readonly Captured[];
};

/**
 * Each capture's state of its record, for the leaves whose filter tests `$sync`: the deliveries of each record a
 * delivery concerns, or a change of its row may move, read once with the rows the flush holds no image of (`undefined`:
 * no leaf needs one, nothing read).
 */
export const syncAt = Effect.fn('Live.syncAt')(function* (
	db: Pick<TenantDbShape, 'rows'>,
	m: EngineManifest,
	cat: Catalog,
	batch: readonly Captured[],
	concerns: Iterable<Concern>,
	changed: (c: Captured) => ReadonlySet<string>,
	judged: Judged
) {
	// each model's records the views need told, and the captures of each in the flush's order
	const wanted = new Map<string, Set<string>>();
	const want = (model: string, id: Json | undefined) => {
		if (typeof id !== 'string') return;
		const ids = wanted.get(model) ?? new Set<string>();
		wanted.set(model, ids.add(id));
	};
	for (const { plan, reads, captured } of concerns) {
		const walk = (leaf: ViewPlan): void => {
			if (leaf.kind === 'request') return leaf.roots.forEach((root) => walk(root.plan));
			if ((leaf.kind !== 'read' && leaf.kind !== 'count') || leaf.syncs.length === 0) return;
			const filter = reads.get(leaf.key)?.filter.get(leaf.model),
				seen = new Set<string>();
			for (const c of captured) {
				if (c.model === 'sys_outbox')
					for (const image of [c.old, c.new])
						if (image?.['model'] === leaf.model) want(leaf.model, image['record']);
				// a row change moves the row only by a column its filter reads, or after an earlier change of it
				if (
					c.model === leaf.model &&
					(filter === undefined || touches(c, changed(c), filter) || seen.has(c.id))
				)
					want(c.model, c.id);
				if (c.model === leaf.model) seen.add(c.id);
			}
		};
		walk(plan);
	}
	if (wanted.size === 0) return undefined;
	const of = (c: Captured): readonly string[] =>
		c.model === 'sys_outbox'
			? [
					...new Set(
						[c.old, c.new].flatMap((image) =>
							image === null ||
							typeof image['record'] !== 'string' ||
							typeof image['model'] !== 'string'
								? []
								: [keyOf(image['model'], image['record'])]
						)
					)
				]
			: [keyOf(c.model, c.id)];
	const concerning = new Map<string, Captured[]>();
	for (const c of batch)
		for (const key of of(c)) {
			const [model, id] = key.split('\u0000');
			if (model === undefined || id === undefined || wanted.get(model)?.has(id) !== true) continue;
			const own = concerning.get(key);
			if (own === undefined) concerning.set(key, [c]);
			else own.push(c);
		}
	// one statement: the deliveries of the records (each connection of each sync, by its key), the rows the flush holds
	// no image of, and its snapshot
	const syncs = [...syncs_of(m).values()].filter((s) => s.write && wanted.has(s.model));
	const params: Json[] = [];
	const p = (value: Json) => `$${params.push(JSON.stringify(value))}::jsonb`;
	const list = (value: readonly string[], pg = 'text') =>
		`ANY(ARRAY(SELECT jsonb_array_elements_text(${p(value)})::${pg}))`;
	const parts = [
		`SELECT 'e' AS k, NULL::text AS m, jsonb_build_object('id', o.id, 'sync', o.sync, 'instance', o.instance, 'record', o.record, 'seq', o.seq,
			'status', o.status, 'visible', ${sync_visible('o.status', 'o.error')}) AS j FROM sys_outbox o
		WHERE o.sync = ${list(syncs.map((s) => s.name))}
			AND o.instance = ANY(ARRAY(SELECT i.id FROM sys_integration i WHERE i.integration = ${list([...new Set(syncs.map((s) => s.definition))])}))
			AND o.record = ${list([...wanted.values()].flatMap((ids) => [...ids]))}`
	];
	for (const [model, ids] of wanted) {
		const bare = [...ids].filter(
			(id) => !(concerning.get(keyOf(model, id)) ?? []).some((c) => c.model === model)
		);
		const info = cat.models.get(model),
			key = info?.key[0] ?? 'id';
		if (bare.length > 0)
			parts.push(`SELECT 'r', ${literal(model)}, ${storedRowSql(cat, model, 't')} FROM ${q(model)} t
				WHERE t.${q(key)} = ${list(bare, info?.fields.get(key)?.pg ?? 'text')}`);
	}
	parts.push(`SELECT 's', NULL, to_jsonb(pg_current_snapshot()::text)`);
	const found = yield* db.rows(Found, { text: parts.join('\nUNION ALL\n'), params });
	const entries = new Map<string, Map<string, Entry>>(),
		rows = new Map<string, RowData>();
	let snapshot: string | undefined;
	const names = new Map(syncs.map((s) => [s.name, s.sync]));
	const models = new Map(syncs.map((s) => [s.name, s.model]));
	for (const { k, m: model, j } of found) {
		if (k === 's') {
			const text = decodeText(j);
			if (text._tag === 'Some') snapshot = text.value;
		} else if (k === 'e') {
			const entry = decodeDelivery(j),
				owner = entry._tag === 'Some' ? models.get(entry.value.sync) : undefined;
			if (entry._tag === 'None' || owner === undefined) continue;
			const key = keyOf(owner, entry.value.record);
			entries.set(key, (entries.get(key) ?? new Map()).set(entry.value.id, entry.value));
		} else {
			const row = decodeRow(j),
				id = row._tag === 'Some' ? row.value['id'] : undefined;
			if (row._tag === 'Some' && model !== null && typeof id === 'string')
				rows.set(keyOf(model, id), storedRow(cat, model, row.value));
		}
	}
	const seen = snapshot;
	if (seen === undefined)
		return yield* FuselageError.make(
			'corrupt',
			'decode',
			'The live `$sync` statement returned no snapshot.'
		);
	const taken = yield* Effect.try({
		try: () => readSnapshot(seen),
		catch: (error) =>
			error instanceof FuselageError
				? error
				: FuselageError.make(
						'corrupt',
						'decode',
						'The live `$sync` snapshot did not decode.',
						error
					)
	});
	const out = new Map<Captured, SyncAt>();
	for (const [key, captures] of concerning) {
		const [model, record] = key.split('\u0000');
		if (model === undefined || record === undefined) continue;
		// a capture an earlier statement saw before the lane routed it stood in that judgment's context: read again
		const earlier = judged.get(key);
		if (earlier !== undefined && captures.some((c) => visibleIn(c.transaction, earlier))) continue;
		const now = new Map(entries.get(key) ?? []);
		// each delivery the flush changed stands as its last image left it, or a later commit changed it since
		const last = new Map<string, RowData | null>();
		for (const c of captures)
			if (c.model === 'sys_outbox') last.set(String((c.new ?? c.old)?.['id']), c.new);
		const contradicted = [...last].some(([id, image]) => {
			const held = now.get(id),
				entry = image === null ? undefined : entryOf(image);
			return held === undefined || entry === undefined
				? held !== entry
				: held.status !== entry.status ||
						held.seq !== entry.seq ||
						held.visible !== entry.visible ||
						held.instance !== entry.instance;
		});
		if (contradicted) continue;
		// from the deliveries as they stand back through the flush's captures: each one's state after it, then before
		const own = captures.filter((c) => c.model === model);
		const steps: { c: Captured; before: SyncState; after: SyncState }[] = [];
		for (const c of [...captures].reverse()) {
			const after = state(now.values(), names);
			if (c.model === 'sys_outbox') {
				const id = String((c.new ?? c.old)?.['id']),
					entry = c.old === null ? undefined : entryOf(c.old);
				if (entry === undefined) now.delete(id);
				else now.set(id, entry);
			}
			steps.unshift({ c, before: state(now.values(), names), after });
		}
		for (const { c, before, after } of steps) {
			const at = captures.indexOf(c);
			// a delivery's record as its row stood there: the last change of it before, else the first after, else as it stands
			const prior = own.filter((x) => captures.indexOf(x) < at).at(-1),
				next = own.find((x) => captures.indexOf(x) > at);
			const row =
				c.model === model
					? c.new
					: prior !== undefined
						? prior.new
						: next !== undefined
							? next.old
							: (rows.get(key) ?? null);
			out.set(c, { record, row, before, after });
		}
		judged.delete(key);
		judged.set(key, taken);
		for (const oldest of judged.keys()) {
			if (judged.size <= JUDGED) break;
			judged.delete(oldest);
		}
	}
	return out;
});
