// A rejected request's rollback: every record it holds back to its checkpoint, as ordinary
// writes of the decision's own statement, recorded `restored` from the checkpoint revision (0: the request created it).
// A record it updated is restored to its stored past; one it created is deleted; one it deleted is
// re-created from its history. A field restore must skip (a link to a since-deleted target) is reported, never fatal.
// Planned in bulk whatever the request holds: one read per wave, each set-based over every held record of a model.
import { Array, Effect, Predicate, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import { coalescing } from '../query/engine.ts';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import type { Bindings, RowData } from '../contracts.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { catalog_of } from '../access/pred.ts';
import { q, SYSTEM_COLUMN_SET } from '@norbital-ai/store';
import { storedRow } from '../db/stored.ts';
import { read_histories, type HistoryReads } from '../query/history.ts';
import { HistorySnapshotSchema } from '../../protocol/record-contracts.ts';
import type { RolledBack, Skipped } from '../../protocol/approval-view.ts';
import { decodeValue } from '../write/flatten.ts';
import { k, readRows } from '../write/act.ts';
import type { Write } from '../write/commit.ts';
import { Checkpoint, rebasedRow } from './snapshot.ts';
import {
	classifyRollbackRecord,
	decideRollbackFieldRestoration,
	dedupeCheckpoints,
	isRestorableCheckpointRevision
} from '../write/prospective.kernel.ts';

const Row = Schema.Record(Schema.String, Schema.Json);
const Probe = Schema.Struct({ id: Schema.String, kept: Row, differs: Schema.Array(Schema.String) });
const decodeSnapshot = Schema.decodeUnknownEffect(HistorySnapshotSchema);
/**
 * Each past row's values that still cast to their column (a jsonb column takes any value), and the columns where it
 * differs from the live row: one statement over every record of `table`, joined on its key of type `key`.
 */
const probed = (
	db: Pick<TenantDbShape, 'rows'>,
	table: string,
	key: string,
	pasts: readonly { id: string; past: RowData }[]
) =>
	db.rows(Probe, {
		text: `WITH p AS MATERIALIZED (SELECT p.id, p.past FROM jsonb_to_recordset($1::jsonb) AS p(id text, past jsonb)),
e AS (SELECT p.id, e.k, e.v FROM p CROSS JOIN LATERAL jsonb_each(p.past) e(k, v)
	JOIN pg_attribute a ON a.attrelid = $2::regclass AND a.attname = e.k AND a.attnum > 0 AND NOT a.attisdropped
	WHERE a.atttypid = 'jsonb'::regtype OR jsonb_typeof(e.v) NOT IN ('string', 'number', 'boolean')
		OR pg_input_is_valid(e.v #>> '{}', format_type(a.atttypid, a.atttypmod))),
kept AS (SELECT p.id, coalesce(jsonb_object_agg(e.k, e.v) FILTER (WHERE e.k IS NOT NULL), '{}'::jsonb) AS j FROM p LEFT JOIN e ON e.id = p.id GROUP BY p.id)
SELECT kept.id, kept.j AS kept, (SELECT coalesce(jsonb_agg(d.key), '[]'::jsonb) FROM jsonb_each(to_jsonb(jsonb_populate_record(t, kept.j))) d
	WHERE to_jsonb(t) -> d.key IS DISTINCT FROM d.value) AS differs
FROM kept JOIN ${q(table)} t ON t.id = kept.id::${key}`,
		params: [JSON.stringify(pasts), q(table)]
	});

/** A held record whose model a release removed: there is nothing left to put back. */
export const modelRemoved = (r: Pick<Checkpoint, 'model' | 'id'>): Skipped => ({
	model: r.model,
	id: r.id,
	field: '*',
	reason: 'modelRemoved'
});

export const rollbackPlan = Effect.fn('Approvals.rollbackPlan')(function* (
	m: EngineManifest,
	db: TenantDbShape,
	records: readonly Checkpoint[],
	bindings: Bindings
): Effect.fn.Return<
	{
		writes: Write[];
		restored: { model: string; id: string; revision: number }[];
		rolled_back: RolledBack[];
		skipped: Skipped[];
		observations: readonly { model: string; id: string; revision: number | null }[];
	},
	EngineError
> {
	const cat = catalog_of(m);
	// each wave of reads below crosses once: concurrent reads of the coalescing reader share one round trip
	const own = yield* coalescing(db);
	const held = dedupeCheckpoints(records);
	const first = new Map(held.map((r) => [k(r.model, r.id), r]));
	// a model a release removed has no rows to restore: reported below, never fatal
	const entries = held.filter((r) => cat.models.has(r.model));
	const live = yield* readRows(
		own,
		cat,
		entries.map((r) => [r.model, r.id] as const)
	);
	const observations = entries.map((r) => {
		const now = live.get(k(r.model, r.id));
		return {
			model: r.model,
			id: r.id,
			revision: now === undefined ? null : Number(now['revision'])
		};
	});
	const revisionOf = (r: Checkpoint) => Number(live.get(k(r.model, r.id))?.['revision']);
	// only a uuid-keyed record keeps history to re-create it from
	const gone = entries.filter(
		(r) => r.before !== null && !live.has(k(r.model, r.id)) && UUID_PATTERN.test(r.id)
	);
	const isRebasedObject = (r: Checkpoint): r is Checkpoint & { readonly o: RowData } =>
		r.rebased === true && Predicate.isObject(r.o) && !Array.isArray(r.o);
	// a live record its request changed goes back to its stored past, or its sync-rebased `o` when inbound sync moved the base up
	const moved = entries.filter(
		(r) =>
			r.before !== null &&
			live.has(k(r.model, r.id)) &&
			(isRebasedObject(r) || revisionOf(r) !== r.before)
	);
	const historyMoved = moved.filter((r) => !isRebasedObject(r));
	const byModel = (rows: readonly Checkpoint[]) => [...Map.groupBy(rows, (r) => r.model)];
	const histories = (rows: readonly Checkpoint[], as: Pick<HistoryReads, 'full' | 'view'>) =>
		Effect.map(
			Effect.forEach(
				byModel(rows),
				([model, held]) =>
					read_histories(
						own,
						m,
						{
							model,
							...as,
							records: held.map((r) => ({
								id: r.id,
								at: { _tag: 'Revision', revision: r.before ?? 0 }
							}))
						},
						{ as: 'workspace' },
						bindings
					).pipe(Effect.map((folded) => held.map((r, n) => [k(model, r.id), folded[n]] as const))),
				{ concurrency: 'unbounded' }
			),
			(folded) => new Map(folded.flat())
		);
	const [pasts, views, lasts] = yield* Effect.all(
		[
			histories(gone, { full: true }),
			histories(historyMoved, { view: true }),
			gone.length === 0
				? Effect.succeed([])
				: own
						.read([
							{
								text: `SELECT x.c, x.id, coalesce((SELECT max(h.revision) FROM fus_history h WHERE h.collection = x.c AND h.record = x.id::uuid), 0)::int AS n
				FROM jsonb_to_recordset($1::jsonb) AS x(c text, id text)`,
								params: [JSON.stringify(gone.map((r) => ({ c: r.model, id: r.id })))]
							}
						])
						.pipe(
							Effect.flatMap(([rows]) =>
								Schema.decodeUnknownEffect(
									Schema.Array(
										Schema.Struct({ c: Schema.String, id: Schema.String, n: Schema.Number })
									)
								)(rows?.rows ?? []).pipe(
									Effect.mapError((error) =>
										FuselageError.make('corrupt', 'decode', error.message, error)
									)
								)
							)
						)
		],
		{ concurrency: 'unbounded' }
	);
	const last = new Map(lasts.map((row) => [k(row.c, row.id), row.n]));
	const recreations = new Map<
		string,
		{ readonly past: Readonly<Record<string, Json>>; readonly revision: number }
	>();
	for (const r of gone) {
		const past = pasts.get(k(r.model, r.id));
		if (!Predicate.isObject(past) || Array.isArray(past)) continue;
		recreations.set(k(r.model, r.id), {
			past: storedRow(cat, r.model, past),
			revision: (last.get(k(r.model, r.id)) ?? r.before ?? 0) + 1
		});
	}
	const prospectiveTargets = new Set(recreations.keys());
	const writes: Write[] = [],
		restored: { model: string; id: string; revision: number }[] = [],
		rolled_back: RolledBack[] = [],
		skipped: Skipped[] = [];
	// a moved record's past as its stored row: a revision history cannot rebuild leaves the request held
	const unreadable = new Map<string, string>();
	const snapshots = new Map<
		string,
		Pick<typeof HistorySnapshotSchema.Type, 'compatible' | 'incompatible'>
	>();
	for (const r of moved) {
		if (isRebasedObject(r)) {
			snapshots.set(k(r.model, r.id), {
				compatible: rebasedRow(cat, r.model, r.o),
				incompatible: []
			});
			continue;
		}
		const raw = views.get(k(r.model, r.id));
		if (!isRestorableCheckpointRevision(r.before, revisionOf(r)))
			unreadable.set(
				k(r.model, r.id),
				`Revision ${r.before} is not a past revision of this record.`
			);
		else if (!Predicate.isObject(raw) || Array.isArray(raw))
			unreadable.set(
				k(r.model, r.id),
				`Revision ${r.before} cannot be rebuilt from this record's history.`
			);
		else
			snapshots.set(
				k(r.model, r.id),
				yield* decodeSnapshot(raw).pipe(
					Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', error.message))
				)
			);
	}
	const restoring = moved.filter((r) => snapshots.has(k(r.model, r.id)));
	const pastOf = (r: Checkpoint) =>
		storedRow(cat, r.model, snapshots.get(k(r.model, r.id))?.compatible ?? {});
	// every past row probed and every link a restore or a re-creation names read, in one wave
	const links = [
		...[...recreations].flatMap(([key, { past }]) => {
			const r = first.get(key),
				model = r === undefined ? undefined : cat.models.get(r.model);
			return Object.entries(past).flatMap(([column, value]) => {
				const target = model?.one.get(column)?.targets[0];
				return target !== undefined && typeof value === 'string' ? [[target, value] as const] : [];
			});
		}),
		...restoring.flatMap((r) => {
			const model = cat.models.get(r.model),
				past = snapshots.get(k(r.model, r.id))?.compatible ?? {};
			return [...(model?.one ?? [])].flatMap(([name, relation]) => {
				const value = past[name],
					target = relation.targets[0];
				return typeof value === 'string' && target !== undefined
					? [[target, value] as const]
					: Predicate.isObject(value) &&
						  typeof value['model'] === 'string' &&
						  typeof value['id'] === 'string'
						? [[value['model'], value['id']] as const]
						: [];
			});
		})
	];
	const [targets, probes] = yield* Effect.all(
		[
			readRows(own, cat, links),
			Effect.map(
				Effect.forEach(
					byModel(restoring),
					([model, held]) =>
						probed(
							own,
							cat.exposures.get(model)?.model.name ?? model,
							cat.models.get(model)?.fields.get('id')?.pg ?? 'text',
							held.map((r) => ({ id: r.id, past: pastOf(r) }))
						).pipe(Effect.map((rows) => rows.map((row) => [k(model, row.id), row] as const))),
					{ concurrency: 'unbounded' }
				),
				(rows) => new Map(rows.flat())
			)
		],
		{ concurrency: 'unbounded' }
	);
	const exists = (target: string, id: string) =>
		targets.has(k(target, id)) || prospectiveTargets.has(k(target, id));
	for (const r of held) {
		const model = cat.models.get(r.model);
		const now = live.get(k(r.model, r.id));
		const snapshot = snapshots.get(k(r.model, r.id));
		const probe = probes.get(k(r.model, r.id));
		const recreation = recreations.get(k(r.model, r.id));
		const recordAction = classifyRollbackRecord({
			modelExists: model !== undefined,
			before: r.before,
			liveRevision: now === undefined ? null : Number(now['revision']),
			rebased: isRebasedObject(r),
			isUuidId: UUID_PATTERN.test(r.id),
			hasHistorySnapshot: snapshot !== undefined,
			hasProbe: probe !== undefined,
			hasRecreationHistory: recreation !== undefined
		});
		if (recordAction === 'skip_model_removed' || model === undefined) {
			skipped.push(modelRemoved(r));
			continue;
		}
		if (recordAction === 'noop_already_gone' || recordAction === 'noop_at_checkpoint') {
			continue;
		}
		if (recordAction === 'delete_created' && now !== undefined) {
			writes.push({
				model: r.model,
				id: r.id,
				op: 'delete',
				revision: Number(now['revision'])
			});
			restored.push({ model: r.model, id: r.id, revision: 0 });
			rolled_back.push({ model: r.model, id: r.id, action: 'removed' });
			continue;
		}
		if (recordAction === 'skip_unreadable') {
			const reason =
				unreadable.get(k(r.model, r.id)) ?? 'This record moved while the decision read it.';
			skipped.push({ model: r.model, id: r.id, field: '*', reason });
			continue;
		}
		if (
			recordAction === 'restore_updated' &&
			now !== undefined &&
			snapshot !== undefined &&
			probe !== undefined &&
			r.before !== null
		) {
			const past = pastOf(r);
			for (const field of snapshot.incompatible)
				skipped.push({ model: r.model, id: r.id, field, reason: 'incompatible' });
			const columns = new Set([...model.fields.values()].map((f) => f.column));
			for (const [key, value] of Object.entries(past))
				if (!columns.has(key) && !key.startsWith('fus_') && value !== null)
					skipped.push({ model: r.model, id: r.id, field: key, reason: 'definition_changed' });
			const set: Record<string, Json> = {};
			for (const [name, f] of model.fields) {
				const cols = f.arms === undefined ? [f.column] : f.arms.map((arm) => `${f.column}__${arm}`);
				const present = cols.filter((col) => Object.hasOwn(past, col));
				const value = snapshot.compatible[name] ?? null;
				const relation = model.one.get(name),
					target = relation?.targets[0];
				let targetExists = true;
				if (value !== null && relation !== undefined) {
					const ref =
						typeof value === 'string' && target !== undefined
							? ([target, value] as const)
							: Predicate.isObject(value) &&
								  typeof value['model'] === 'string' &&
								  typeof value['id'] === 'string'
								? ([value['model'], value['id']] as const)
								: null;
					targetExists = ref !== null && exists(...ref);
				}
				const fieldDecision = decideRollbackFieldRestoration({
					isSystem: SYSTEM_COLUMN_SET.has(name),
					isComputed: f.computed === true,
					isDerivedNonSeq: f.derived === true && m.models[r.model]?.fields[name]?.kind !== 'seq',
					isDotted: name.includes('.'),
					presentInPast: present.length > 0,
					presentInLive: cols.some((col) => Object.hasOwn(now, col)),
					keptByProbe: present.every((col) => Object.hasOwn(probe.kept, col)),
					differsFromLive: cols.some((col) => probe.differs.includes(col)),
					valueValid: decodeValue(f, value, m.models[r.model]?.fields[name]) === null,
					isRelation: value !== null && relation !== undefined,
					targetExists
				});
				if (fieldDecision === 'ignore') continue;
				if (fieldDecision === 'skip_definition_changed') {
					skipped.push({ model: r.model, id: r.id, field: name, reason: 'definition_changed' });
					continue;
				}
				if (fieldDecision === 'skip_deleted_target') {
					skipped.push({ model: r.model, id: r.id, field: name, reason: 'deleted_target' });
					continue;
				}
				set[name] = value;
			}
			if (Object.keys(set).length === 0) continue;
			writes.push({
				model: r.model,
				id: r.id,
				op: 'update',
				set,
				revision: Number(now['revision'])
			});
			restored.push({ model: r.model, id: r.id, revision: r.before });
			rolled_back.push({ model: r.model, id: r.id, action: 'restored' });
			continue;
		}
		// deleted inside the request: re-created at its next revision from its stored past
		if (recordAction === 'skip_no_history' || recreation === undefined || r.before === null) {
			skipped.push({ model: r.model, id: r.id, field: '*', reason: 'noHistory' });
			continue;
		}
		const values: Record<string, Json> = {};
		const linked: (readonly [string, string, string])[] = [];
		for (const [column, value] of Object.entries(recreation.past)) {
			if (SYSTEM_COLUMN_SET.has(column) || column.startsWith('fus_')) continue;
			const f = model.fields.get(column);
			if (f !== undefined && (f.computed || f.kind === 'sum' || f.kind === 'count')) continue;
			const one = model.one.get(column);
			const target = one?.targets[0];
			if (target !== undefined && typeof value === 'string') linked.push([column, target, value]);
			values[column] = value;
		}
		for (const [column, target, id] of linked)
			if (!exists(target, id)) {
				values[column] = null;
				skipped.push({
					model: r.model,
					id: r.id,
					field: column,
					reason: 'deleted_target'
				});
			}
		writes.push({
			model: r.model,
			id: r.id,
			op: 'create',
			values,
			revision: recreation.revision
		});
		restored.push({ model: r.model, id: r.id, revision: r.before });
		rolled_back.push({ model: r.model, id: r.id, action: 'recreated' });
	}
	return { writes, restored, rolled_back, skipped, observations };
});
