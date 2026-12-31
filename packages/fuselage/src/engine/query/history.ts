import { Effect, Predicate, Schema } from 'effect';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
// Committed history is scoped by current reader authority and shows the fields of the query the read names; pending
// proposals append no revisions.
import type { Json } from '../../decl/values.ts';
import type { Sql } from '@norbital-ai/host-api';
import type { Bindings, Reader } from '../contracts.ts';
import type { Pred, FieldSpec, ExposureInfo } from '@norbital-ai/store';
import { FuselageError } from '../../protocol/errors.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import type { EngineManifest } from '../manifest.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import { catalog_of } from '../access/pred.ts';
import { historyArms, viewQuery } from '../access/authority.ts';
import { or } from '../access/pred.ts';
import {
	catalog_for,
	exposure_of,
	exposed_field,
	DEFAULT_QUERY,
	SYSTEM_COLUMNS,
	SYSTEM_COLUMN_SET
} from '@norbital-ai/store';
import { grant_sql, canonical } from '@norbital-ai/store';
import { resolverOf } from './reader.ts';
import { ApprovalStatus } from '../../protocol/approval-view.ts';
import { acknowledgements } from '../audit-retention.ts';
import { from_store } from '../../protocol/errors.ts';
import {
	HistorySchema,
	historyChanges,
	historyKinds,
	compatibleHistoryValue,
	type HistoricalValue
} from './history-schema.ts';
import { historySql, liveSql, pruneSql, versionsSql } from './history.sql.ts';
const isTrue = (p: Pred) => p.t === 'const' && p.value;
const HistoryRows = Schema.Array(
	Schema.Struct({
		collection: Schema.String,
		revision: Schema.Int,
		at: Schema.NullOr(Schema.String),
		actor: Schema.NullOr(Schema.String),
		op: Schema.String,
		cause: Schema.String,
		restored_from: Schema.NullOr(Schema.Int),
		meta: Schema.Struct({
			schema: Schema.String,
			full: Schema.optionalKey(Schema.Boolean),
			id: Schema.optionalKey(Schema.Json),
			revision: Schema.optionalKey(Schema.Json),
			created_at: Schema.optionalKey(Schema.Json),
			created_by: Schema.optionalKey(Schema.Json),
			updated_at: Schema.optionalKey(Schema.Json),
			updated_by: Schema.optionalKey(Schema.Json)
		}),
		changes: Schema.Record(Schema.String, Schema.Json),
		request: Schema.NullOr(Schema.String),
		request_status: Schema.NullOr(ApprovalStatus)
	})
);
type HistoryRead = Extract<ReadIR, { kind: 'history' }>;
/** Records of one model under one history read's query and fold (`full` / `view`), each with its own cut. */
export type HistoryReads = Pick<HistoryRead, 'model' | 'query' | 'full' | 'view'> & {
	readonly records: readonly Pick<HistoryRead, 'id' | 'at'>[];
};
/** A model's schema versions, checked: each revision decodes by its own version, then projects onto the current one. */
type Versions = {
	readonly byId: ReadonlyMap<string, HistorySchema>;
	readonly currentKinds: Readonly<Record<string, FieldSpec>>;
	readonly currentFields: ReadonlyMap<string, string>;
};
const versionsOf = Effect.fnUntraced(function* (model: string, rows: readonly unknown[]) {
	const versions = yield* Schema.decodeUnknownEffect(Schema.Array(HistorySchema), {
		onExcessProperty: 'error'
	})(rows).pipe(Effect.mapError((error) => FuselageError.make('schema', 'decode', error.message)));
	const byId = new Map(versions.map((version) => [version.id, version]));
	const current = versions.find((version) => version.current === true);
	if (current === undefined || current.model !== model)
		return yield* FuselageError.make(
			'schema',
			'decode',
			`History requires a registered current schema for ${model}.`
		);
	for (const version of versions) {
		const identities = new Set<string>();
		const declared = Object.keys({ ...version.definition.fields, ...version.definition.computed });
		if (Object.keys(version.fields).length !== declared.length)
			return yield* FuselageError.make(
				'schema',
				'decode',
				`History schema ${version.id} has incomplete field metadata.`
			);
		for (const field of declared) {
			const identity = version.fields[field];
			if (identity === undefined || !UUID_PATTERN.test(identity) || identities.has(identity))
				return yield* FuselageError.make(
					'schema',
					'decode',
					`History schema ${version.id} has invalid field identities.`
				);
			identities.add(identity);
		}
	}
	const versioned: Versions = {
		byId,
		currentKinds: historyKinds(current),
		currentFields: new Map(
			Object.entries(current.fields).map(([field, identity]) => [identity, field])
		)
	};
	return versioned;
});
/** One record's history rows folded as `read` asks: its revisions, or its row at its cut (`full` / `view`). */
const fold = Effect.fnUntraced(function* (
	m: EngineManifest,
	read: HistoryReads,
	{ id, at }: HistoryReads['records'][number],
	reader: Reader,
	query: string,
	c: ExposureInfo,
	{ byId, currentKinds, currentFields }: Versions,
	historyRows: readonly unknown[]
) {
	const convert = (value: Json, before: FieldSpec, after: FieldSpec) =>
		compatibleHistoryValue(value, before, after, m.custom_fields);
	const canSeeRemoved =
		reader.as === 'workspace' ||
		(reader.authority.admin && query === 'default' && c.fields === 'all');
	const visibleField = (identity: string, stored: HistoricalValue) => {
		if (reader.as === 'workspace' || SYSTEM_COLUMN_SET.has(stored.field)) return true;
		const archived =
			stored.version.definition.fields[stored.field] ??
			stored.version.definition.computed?.[stored.field];
		if (archived === undefined) return false;
		const field = currentFields.get(identity);
		if (field !== undefined) return exposed_field(c, field);
		return canSeeRemoved && !(Predicate.isReadonlyObject(archived) && archived['hidden'] === true);
	};
	const state = new Map<string, HistoricalValue>();
	const rows = yield* Schema.decodeUnknownEffect(HistoryRows, { onExcessProperty: 'error' })(
		historyRows
	).pipe(Effect.mapError((error) => FuselageError.make('schema', 'decode', error.message)));
	const revisions = yield* Effect.forEach(rows, (row) =>
		Effect.gen(function* () {
			const meta = row.meta;
			const version = byId.get(meta.schema);
			if (version === undefined || version.model !== row.collection)
				return yield* FuselageError.make(
					'schema',
					'decode',
					`History revision ${row.revision} has no matching registered schema.`
				);
			const changes = historyChanges(version, row.changes);
			if (changes instanceof FuselageError) return yield* changes;
			const previous = new Map(state);
			if (row.op === 'create' || row.cause === 'erased' || meta.full === true) state.clear();
			for (const [identity, value] of changes) state.set(identity, value);
			for (const field of SYSTEM_COLUMNS) {
				const value = meta[field];
				if (value !== undefined) state.set(`system:${field}`, { version, field, value });
			}
			if (row.op === 'delete') state.clear();
			const actor = row.actor;
			const colon = actor?.indexOf(':') ?? -1;
			const changed = Object.fromEntries(
				[...changes]
					.filter(
						([identity, value]) =>
							visibleField(identity, value) &&
							(meta.full !== true ||
								canonical(previous.get(identity)?.value) !== canonical(value.value))
					)
					.map(([, value]) => [value.field, value.value])
			);
			const incompatible = [...state].flatMap(([identity, value]) => {
				if (!visibleField(identity, value) || SYSTEM_COLUMN_SET.has(value.field)) return [];
				const field = currentFields.get(identity);
				const kind = field === undefined ? undefined : currentKinds[field];
				const before = historyKinds(value.version)[value.field];
				return kind === undefined ||
					before === undefined ||
					convert(value.value, before, kind) === undefined
					? [value.field]
					: [];
			});
			return {
				revision: row.revision,
				at: row.at,
				cause: row.cause,
				restored_from: row.restored_from,
				/** The approval request this revision belongs to: its provisional change, a reviewer's edit, or its rollback. */
				approval:
					row.request !== null ? { request: row.request, status: row.request_status } : null,
				changed,
				schema_version: version.id,
				incompatible,
				/** Whether the whole revision still projects into today's representation. */
				valid: incompatible.length === 0,
				actor:
					actor === null || colon < 0
						? null
						: { kind: actor.slice(0, colon), id: actor.slice(colon + 1) }
			};
		})
	);
	if (read.full !== true && read.view !== true) return revisions;
	const last = revisions.at(-1);
	if (last === undefined || state.size === 0) return null;
	if (read.view === true && at?._tag === 'Revision' && last.revision !== at.revision) return null;
	const definition = byId.get(last.schema_version);
	if (definition === undefined)
		return yield* FuselageError.make('schema', 'decode', 'The selected history schema is missing.');
	const kinds = historyKinds(definition);
	const values: Record<string, Json> = { id, revision: last.revision };
	const fields: Record<string, FieldSpec> = {};
	const compatible: Record<string, Json> = { id, revision: last.revision };
	const incompatible: string[] = [];
	for (const [identity, value] of state) {
		if (!visibleField(identity, value)) continue;
		const original = SYSTEM_COLUMN_SET.has(value.field)
			? value.field
			: Object.entries(definition.fields).find(([, id]) => id === identity)?.[0];
		if (original === undefined) continue;
		values[original] = value.value;
		const oldKind = kinds[original] ?? historyKinds(value.version)[value.field];
		if (oldKind !== undefined) fields[original] = oldKind;
		if (SYSTEM_COLUMN_SET.has(original)) {
			compatible[original] = value.value;
			continue;
		}
		const field = currentFields.get(identity);
		const kind = field === undefined ? undefined : currentKinds[field];
		const converted =
			kind === undefined || oldKind === undefined ? undefined : convert(value.value, oldKind, kind);
		if (field === undefined || converted === undefined) incompatible.push(original);
		else compatible[field] = converted;
	}
	if (read.view === true)
		return {
			model: read.model,
			record: id,
			revision: last.revision,
			at: last.at,
			schema_version: last.schema_version,
			fields: yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
				canonical(fields)
			).pipe(
				Effect.mapError(() =>
					FuselageError.make('corrupt', 'decode', 'A history field definition is not JSON.')
				)
			),
			values,
			compatible,
			incompatible
		};
	return compatible;
});
/**
 * Each of `read.records` folded as `read` asks (`fold`), in order, every record in one read: their history rows, the
 * model's schema versions and, for a caller who is no administrator, their history admission of every record at once.
 * A caller sees a record's history through a `history` grant of the query: a live record within that grant's scope,
 * a deleted one only under an unconditional grant. A record they may not see, or that no uuid names, answers as one
 * without history does: `null` (`full` / `view`) or `[]`.
 */
export const read_histories = Effect.fn('Fuselage.read_histories')(function* (
	db: TenantDb,
	m: EngineManifest,
	read: HistoryReads,
	reader: Reader,
	bindings: Bindings
) {
	const cat = catalog_of(m),
		model = read.model,
		auth = reader.as === 'caller' && !reader.authority.admin ? reader.authority : null,
		query =
			read.query ?? (auth === null ? DEFAULT_QUERY : (viewQuery(m, auth, model) ?? DEFAULT_QUERY)),
		c = yield* catalog_for(cat, model, query).pipe(
			Effect.flatMap((view) => exposure_of(view, model)),
			Effect.mapError(from_store)
		);
	const answers: Effect.Success<ReturnType<typeof fold>>[] = read.records.map(() =>
		read.full === true || read.view === true ? null : []
	);
	const keyed = read.records.flatMap((record, n) =>
		UUID_PATTERN.test(record.id) ? [{ n, record }] : []
	);
	const granted = auth === null ? [] : historyArms(auth, model, query);
	if (keyed.length === 0 || (auth !== null && granted.length === 0)) return answers;
	const ids = [...new Set(keyed.map(({ record }) => record.id.toLowerCase()))];
	const statements: Sql[] = [
		historySql(
			model,
			keyed.map(({ n, record: { id, at } }) => ({
				n,
				id,
				...(at === undefined
					? {}
					: at._tag === 'Instant'
						? { instant: at.instant }
						: at._tag === 'Revision'
							? { revision: at.revision }
							: { request: at.before })
			}))
		),
		versionsSql(model)
	];
	if (auth !== null)
		// grant predicates, so compiled raw; a requestor variable in them resolves against the caller
		statements.push(
			liveSql(c.model.name, ids),
			yield* grant_sql(
				cat,
				model,
				{
					t: 'and',
					of: [
						or(granted.map((arm) => arm.where)),
						{ t: 'in', field: 'id', negated: false, args: ids }
					]
				},
				{ resolve: resolverOf(bindings, auth), tz: bindings.tz }
			).pipe(Effect.mapError(from_store))
		);
	const [history, versionRows, existence, scope] = yield* db.read(statements);
	if (
		history === undefined ||
		versionRows === undefined ||
		(auth !== null && (existence === undefined || scope === undefined))
	)
		return yield* FuselageError.make(
			'corrupt',
			'decode',
			'The history read returned an incomplete answer.'
		);
	const live = new Set(existence?.rows.map((row) => String(row['id'])));
	const scoped = new Set(scope?.rows.map((row) => String(row['id'])));
	const unconditional = granted.some((arm) => isTrue(arm.where));
	// a live row needs the history scope; a deleted one, an unconditional grant of the query
	const visible = (id: string) => auth === null || (live.has(id) ? scoped.has(id) : unconditional);
	const versions = yield* versionsOf(model, versionRows.rows);
	const rows = Map.groupBy(history.rows, (row) => Number(row['n']));
	for (const { n, record } of keyed)
		if (visible(record.id.toLowerCase()))
			answers[n] = yield* fold(
				m,
				read,
				record,
				reader,
				query,
				c,
				versions,
				(rows.get(n) ?? []).map(({ n: _, ...row }) => row)
			);
	return answers;
});
/**
 * Keeps open approval checkpoints, unacknowledged audit history, the newest revisions and erased audit markers. The oldest kept revision becomes
 * its anchor: the full row folded from its last schema snapshot, recorded as a create, so every kept revision still rebuilds (and
 * so stays restorable) — never an open restore point. One pass prunes a capped batch of the records past the horizon
 * (`more`: others wait for the next), and checks the schema registration of their history alone.
 */
export const prune_history = Effect.fn('Fuselage.prune_history')(function* (
	db: TenantDb,
	keep: number = 256
) {
	// acknowledgements waiting for the next commit statement ride on this one: their history may go now
	const acks = [...acknowledgements(db)];
	const res = yield* db.write(pruneSql(keep, acks), {
		tables: ['fus_history'],
		mode: 'SHARE ROW EXCLUSIVE'
	});
	for (const operation of acks) acknowledgements(db).delete(operation);
	return { deleted: Number(res.rows[0]?.['n'] ?? 0), more: res.rows[0]?.['more'] === true };
});
