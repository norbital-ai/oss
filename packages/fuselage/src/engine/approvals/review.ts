// A requester's resubmission: each record the request's act named, its own checkpoint against the final proposal,
// including held child changes, as the before/set/after envelopes the verdicts judge, one batch per verb as the act's
// were, and the (path, field) needs the admitting arms must cover.
import { Array as EffectArray, Effect, Predicate, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { Bindings, RowData } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { LIMITS } from '../contracts.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { HistorySnapshotSchema } from '../../protocol/record-contracts.ts';
import { storedChanges } from '../db/stored.ts';
import { q, type Catalog } from '@norbital-ai/store';
import { read_histories } from '../query/history.ts';
import { fingerprinting, type Fingerprint } from '../write/sql.ts';
import type { Write } from '../write/commit.ts';
import { k, treeSelect, wireRows, writeTree, type Need } from '../write/act.ts';
import type { Judged } from '../write/shared.ts';
import type { Holder } from './lock.ts';
import { rebasedRow } from './snapshot.ts';

const jsonArray = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
/**
 * What `verb`'s verdict judges of a resubmission: every held record of the request's model its act or this save (`named`)
 * names, that the request as it now stands creates, updates or deletes. One it created and no longer has is nothing to
 * judge.
 */
export const reviewChanges = Effect.fn('Approvals.reviewChanges')(function* (
	m: EngineManifest,
	cat: Catalog,
	db: TenantDb,
	bindings: Bindings,
	request: Pick<Holder, 'id' | 'model' | 'record'>,
	named: ReadonlyMap<string, Json | undefined>,
	verb: Judged,
	writes: readonly { readonly write: Write }[],
	reads: { readonly readTables: Set<string>; readonly fingerprints: Fingerprint[] }
): Effect.fn.Return<
	{
		ids: string[];
		changes: { before: RowData | null; set: RowData; after: RowData | null }[];
		needs: Need[];
	},
	EngineError
> {
	const recorded = fingerprinting(db),
		own = recorded.db;
	const columns: Readonly<Record<string, readonly string[]>> =
		verb === 'delete' ? {} : (m.exposures[request.model]?.[verb]?.columns ?? {});
	const targets = new Map([[request.model, request.model]]);
	for (const path of Object.keys(columns).sort()) {
		let parentPath = request.model,
			model = request.model;
		for (const rel of path
			.slice(request.model.length + 1)
			.split('.')
			.filter(Boolean)) {
			const edge = cat.models.get(model)?.many.get(rel);
			if (edge === undefined)
				return yield* FuselageError.make(
					'invalid_spec',
					'admission',
					`The review tree has no ${parentPath}.${rel} relationship.`
				);
			model = edge.child;
			parentPath += `.${rel}`;
			targets.set(parentPath, model);
		}
	}
	const records = yield* own.rows(
		Schema.Struct({
			model: Schema.String,
			id: Schema.String,
			op: Schema.Literals(['create', 'update', 'delete']),
			before: Schema.NullOr(Schema.Int),
			unnamed: Schema.Boolean,
			rebased: Schema.Boolean,
			o: Schema.NullOr(Schema.Json),
			stands: Schema.Boolean
		}),
		{
			text: `SELECT entry.collection AS model, entry.id, entry.op, entry.before, coalesce(entry.unnamed, false) AS unnamed,
		coalesce(entry.rebased, false) AS rebased, entry.o,
		CASE WHEN entry.collection = a.collection THEN EXISTS (SELECT 1 FROM ${q(cat.exposures.get(request.model)?.model.name ?? request.model)} t
			WHERE t.id = entry.id::${cat.models.get(request.model)?.fields.get('id')?.pg ?? 'text'}) ELSE true END AS stands
		FROM fus_approvals a, jsonb_to_recordset(a.records) AS entry(collection text,id text,op text,before int,unnamed boolean,rebased boolean,o jsonb) WHERE a.id=$1::uuid`,
			params: [request.id]
		}
	);
	if (!records.some((record) => record.model === request.model && record.id === request.record))
		return yield* FuselageError.make(
			'conflict',
			'admission',
			'The approval checkpoint is missing; its records remain held.'
		);
	const removed = new Set(
		writes.flatMap(({ write }) => (write.op === 'delete' ? [k(write.model, write.id)] : []))
	);
	const roots = records.flatMap((record) => {
		const key = k(record.model, record.id);
		if (record.model !== request.model || (record.unnamed && !named.has(key))) return [];
		const now =
			record.stands && !removed.has(key) ? record.op : record.before === null ? null : 'delete';
		return now === verb ? [record.id] : [];
	});
	if (roots.length === 0) return { ids: [], changes: [], needs: [] };
	const saved = new Map<string, RowData | null>();
	const models = new Set(targets.values());
	const checkpoints = records.filter((record) => models.has(record.model));
	const isRebasedObject = (
		record: (typeof checkpoints)[number]
	): record is (typeof checkpoints)[number] & { readonly o: RowData } =>
		record.rebased && Predicate.isObject(record.o) && !Array.isArray(record.o);
	// Limit each query and the number of simultaneous reads. Keep all checkpoints in
	// the same fingerprinting scope so a concurrent change still invalidates the act.
	const groups = Map.groupBy(
		checkpoints.filter((record) => record.before !== null && !isRebasedObject(record)),
		(record) => record.model
	);
	const histories = [...groups].flatMap(([model, records]) =>
		EffectArray.chunksOf(records, 500).map((held) => ({ model, held }))
	);
	const values = new Map(
		(yield* Effect.forEach(
			histories,
			({ model, held }) =>
				read_histories(
					own,
					m,
					{
						model,
						view: true,
						records: held.map((record) => ({
							id: record.id,
							at: { _tag: 'Before', before: request.id }
						}))
					},
					{ as: 'workspace' },
					bindings
				).pipe(
					Effect.map((folded) =>
						held.map((record, n) => [k(model, record.id), folded[n] ?? null] as const)
					)
				),
			{ concurrency: 4 }
		)).flat()
	);
	for (const record of checkpoints) {
		if (record.before === null) {
			saved.set(k(record.model, record.id), null);
			continue;
		}
		if (isRebasedObject(record)) {
			saved.set(k(record.model, record.id), rebasedRow(cat, record.model, record.o));
			continue;
		}
		const value = values.get(k(record.model, record.id)) ?? null;
		if (value === null)
			return yield* FuselageError.make(
				'conflict',
				'admission',
				'An approval checkpoint is missing; its records remain held.'
			);
		const snapshot = yield* Schema.decodeUnknownEffect(HistorySnapshotSchema)(value).pipe(
			Effect.mapError((error) => FuselageError.make('schema', 'decode', error.message))
		);
		const row = snapshot.compatible;
		for (const field of cat.models.get(record.model)?.fields.values() ?? [])
			if (
				!field.computed &&
				!field.derived &&
				!['seq', 'sum', 'count'].includes(field.kind) &&
				!field.name.startsWith('fus_') &&
				!Object.hasOwn(row, field.name)
			)
				return yield* FuselageError.make(
					'conflict',
					'admission',
					`The approval checkpoint cannot supply ${record.model}.${field.name}; its records remain held.`
				);
		saved.set(k(record.model, record.id), row);
	}
	const live = new Map<string, RowData | null>();
	const paths = [...targets.keys()];
	const pages = [...targets].flatMap(([path, model]) => {
		const ids =
			path === request.model
				? roots
				: [
						...new Set([
							...records.filter((record) => record.model === model).map((record) => record.id),
							...writes.filter(({ write }) => write.model === model).map(({ write }) => write.id)
						])
					];
		const select = treeSelect(cat, paths, path, model);
		return EffectArray.chunksOf(ids, 500).map((page) => ({ path, model, select, ids: page }));
	});
	const trees = yield* Effect.forEach(
		pages,
		({ path, model, select, ids }) =>
			Effect.map(wireRows(own, cat, model, ids, bindings, select), (rows) => ({ path, ids, rows })),
		{ concurrency: 4 }
	);
	for (const { path, ids, rows } of trees)
		for (const [index, id] of ids.entries()) live.set(k(path, id), rows[index] ?? null);
	for (const table of [
		...targets.values(),
		'fus_approvals',
		'fus_history',
		'fus_history_schema',
		'fus_history_current',
		'fus_audit_erase'
	])
		reads.readTables.add(table);
	reads.fingerprints.push(...recorded.fingerprints());
	const drafted = Map.groupBy(writes, ({ write }) => k(write.model, write.id));
	// the held or written rows that are, were or become a parent's children, by child path and parent
	const kin = new Map<string, Map<string, RowData>>();
	const join = (path: string, parent: Json | undefined, id: string, row: RowData) => {
		if (typeof parent !== 'string') return;
		const key = k(path, parent),
			rows = kin.get(key) ?? new Map<string, RowData>();
		kin.set(key, rows.set(id, row));
	};
	for (const path of targets.keys()) {
		const at = path.lastIndexOf('.'),
			edge =
				at < 0
					? undefined
					: cat.models.get(targets.get(path.slice(0, at)) ?? '')?.many.get(path.slice(at + 1));
		if (edge === undefined) continue;
		for (const { model, id } of records) {
			if (model !== edge.child) continue;
			const old = saved.get(k(model, id)),
				present = live.get(k(path, id));
			for (const parent of new Set([old?.[edge.column], present?.[edge.column]]))
				join(path, parent, id, present ?? old ?? { id });
		}
		for (const { write } of writes)
			if (write.model === edge.child && write.op !== 'delete')
				join(
					path,
					(write.op === 'create' ? write.values : write.set)[edge.column],
					write.id,
					live.get(k(path, write.id)) ?? { id: write.id }
				);
	}
	const rowList = (value: Json | undefined, path: string): readonly RowData[] => {
		if (!jsonArray(value))
			throw FuselageError.make('internal', 'decode', `The stored review tree is missing ${path}.`);
		if (value.length > LIMITS.page.max)
			throw FuselageError.make(
				'too_large',
				'admission',
				`The stored ${path} exceeds the review tree limit.`
			);
		return value.map((row) => {
			if (!Predicate.isObject(row) || typeof row['id'] !== 'string')
				throw FuselageError.make(
					'internal',
					'decode',
					`The stored review tree has an invalid ${path} row.`
				);
			return row;
		});
	};
	const tree = (
		side: 'before' | 'after',
		path: string,
		model: string,
		id: string,
		fallback: RowData | null
	): RowData | null => {
		const current = live.has(k(path, id)) ? (live.get(k(path, id)) ?? null) : fallback,
			key = k(model, id);
		let row = side === 'before' && saved.has(key) ? (saved.get(key) ?? null) : current;
		if (side === 'after')
			for (const { write } of drafted.get(key) ?? [])
				row =
					write.op === 'delete'
						? null
						: write.op === 'create'
							? { ...write.values, id }
							: row === null
								? null
								: { ...row, ...write.set };
		if (row === null) return null;
		const answer: Record<string, Json> = { ...row };
		if (side === 'after')
			for (const field of cat.models.get(model)?.fields.values() ?? [])
				if (field.computed || field.derived || field.kind === 'sum' || field.kind === 'count')
					delete answer[field.name];
		for (const [rel, edge] of cat.models.get(model)?.many ?? []) {
			const childPath = `${path}.${rel}`;
			if (!targets.has(childPath)) continue;
			const candidates = new Map<string, RowData>();
			for (const child of current === null ? [] : rowList(current[rel], childPath))
				candidates.set(String(child['id']), child);
			for (const [childId, child] of kin.get(k(childPath, id)) ?? [])
				candidates.set(childId, child);
			const children: RowData[] = [];
			for (const [childId, child] of candidates) {
				const next = tree(side, childPath, edge.child, childId, child);
				if (next?.[edge.column] === id) children.push(next);
			}
			if (children.length > LIMITS.page.max)
				throw FuselageError.make(
					'too_large',
					'admission',
					`The approval's ${childPath} exceeds the review tree limit.`
				);
			answer[rel] = children;
		}
		return answer;
	};
	const targetOf = (row: RowData): RowData => {
		if (typeof row['id'] !== 'string' || typeof row['revision'] !== 'number')
			throw FuselageError.make(
				'conflict',
				'admission',
				'An approval child has no stored revision; its records remain held.'
			);
		return { id: row['id'], revision: row['revision'] };
	};
	const needs: Need[] = [];
	const inputTree = (
		path: string,
		model: string,
		before: RowData | null,
		after: RowData,
		create: boolean
	): RowData => {
		const values: Record<string, Json> = {};
		const at = path.lastIndexOf('.');
		const parent = at < 0 ? undefined : targets.get(path.slice(0, at));
		const fixed =
			parent === undefined
				? undefined
				: cat.models.get(parent)?.many.get(path.slice(at + 1))?.column;
		for (const field of columns[path] ?? []) {
			if (field === fixed) continue;
			const value = after[field];
			if (
				value !== undefined &&
				(create ||
					Object.hasOwn(storedChanges(cat, model, before ?? {}, { [field]: value }), field))
			) {
				values[field] = value;
				// a create's stored row carries every column; one still empty was never the requester's to be granted
				if (!create || value !== null) needs.push({ path, field });
			}
		}
		for (const [rel, edge] of cat.models.get(model)?.many ?? []) {
			const childPath = `${path}.${rel}`;
			if (!targets.has(childPath)) continue;
			const previous = new Map(
				(before === null ? [] : rowList(before[rel], childPath)).map((row) => [
					String(row['id']),
					row
				])
			);
			const next = new Map(rowList(after[rel], childPath).map((row) => [String(row['id']), row]));
			const owned = m.relationships[`${edge.child}.${edge.column}`]?.owned === true;
			const groups: Record<string, Json[]> = {};
			const add = (action: string, value: Json) => {
				(groups[action] ??= []).push(value);
			};
			for (const [id, row] of next) {
				const old = previous.get(id);
				if (old === undefined) {
					const key = k(edge.child, id);
					const checkpoint = saved.has(key) ? saved.get(key) : live.get(k(childPath, id));
					if (!owned && checkpoint != null) {
						add('link', targetOf(checkpoint));
						if (!create) {
							const baseline = tree('before', childPath, edge.child, id, checkpoint) ?? checkpoint;
							const set = inputTree(childPath, edge.child, baseline, row, false);
							if (Object.keys(set).length > 0) add('update', { target: targetOf(checkpoint), set });
						}
					} else add('create', inputTree(childPath, edge.child, null, row, true));
				} else if (!create) {
					const set = inputTree(childPath, edge.child, old, row, false);
					if (Object.keys(set).length > 0) add('update', { target: targetOf(old), set });
				}
			}
			for (const [id, row] of previous)
				if (!next.has(id))
					add(owned || live.get(k(childPath, id)) === null ? 'delete' : 'unlink', targetOf(row));
			if (Object.keys(groups).length > 0) {
				values[rel] = create ? Object.values(groups).flat() : groups;
				needs.push({ path: childPath });
			}
		}
		return values;
	};
	return yield* Effect.try({
		try: () => {
			const changes = roots.map((id) => {
				const before =
					verb === 'create' ? null : tree('before', request.model, request.model, id, null);
				const after =
					verb === 'delete' ? null : tree('after', request.model, request.model, id, null);
				return {
					before: writeTree(cat, request.model, before),
					after: writeTree(cat, request.model, after),
					set:
						after === null
							? {}
							: inputTree(request.model, request.model, before, after, verb === 'create')
				};
			});
			return { ids: roots, changes, needs };
		},
		catch: (error) =>
			error instanceof FuselageError
				? error
				: FuselageError.make('internal', 'decode', String(error))
	});
});
