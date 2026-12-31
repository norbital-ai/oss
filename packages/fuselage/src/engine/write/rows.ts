// Write-side row reads, visibility checks, upsert lookup, dry-run rollback, and the transform read bridge.
import { Effect, Predicate, Schema } from 'effect';
import type { Lock, Sql } from '@norbital-ai/host-api';
import {
	canonical,
	compile_gets,
	database_value,
	type Catalog,
	type ConstraintMeta,
	type SelectIR
} from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import { FuselageError, from_store } from '../../protocol/errors.ts';
import { readsAny, writePredicates } from '../access/authority.ts';
import { catalog_of } from '../access/pred.ts';
import type { Authority, Bindings, CrossAnswer, Invocation, RowData } from '../contracts.ts';
import { storedRows } from '../db/rows.ts';
import type { TenantDbShape as TenantDb } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import { read_composed, read_engine, ReadDeps, readTargets } from '../query/engine.ts';
import { composable, printed, readOptions, scopeOf } from '../query/reader.ts';
import type { Bridge } from '../services.ts';
import type { Item } from './flatten.ts';
import { CommitAnswer, LOST_OUTCOME } from './result.ts';
import { heldBasesSql, overHeldBasesSql, storedSql, upsertedSql } from './rows.sql.ts';
import { k, treeSelect, writeTree, type ReadVisibility } from './shared.ts';
import { decideError, fingerprinting, type Fingerprint } from './sql.ts';

/** The caller's read scope admits the row, as the act's own native read found it (an administrator reads all). */
export function readableBy(
	auth: Authority,
	c: string,
	row: RowData,
	visibility: ReadonlyMap<string, boolean>
): boolean {
	return auth.admin || (typeof row['id'] === 'string' && visibility.get(k(c, row['id'])) === true);
}
/** The scope of the policies granting `verb` admits the row (`writePredicates`), as the act's native read found it. */
export function writableBy(
	auth: Authority,
	verb: 'update' | 'delete' | 'erase',
	c: string,
	row: RowData,
	writable: ReadonlyMap<string, boolean>
): boolean {
	return (
		auth.admin || (typeof row['id'] === 'string' && writable.get(k(verb, k(c, row['id']))) === true)
	);
}

/**
 * Reads raw rows and, with a caller `scope`, which of them its native read scope admits, keyed `model␀id`: a row any
 * query the caller holds admits. Only a model the caller reads is checked; any other row is not readable. The two reads
 * are issued together (one round trip over a coalescing reader); the visibility read is fingerprinted.
 */
export const readRows = Effect.fn('Fuselage.readRows')(function* (
	db: TenantDb,
	cat: Catalog,
	want: readonly (readonly [string, string])[],
	scope?: ReadVisibility
): Effect.fn.Return<Map<string, RowData>, EngineError> {
	// an id that is no uuid names no row of a uuid-keyed model: it reads as absent, never cast
	const named = want.filter(
		([table, id]) => cat.models.get(table)?.fields.get('id')?.pg !== 'uuid' || UUID_PATTERN.test(id)
	);
	const grouped = [...Map.groupBy(named, ([c]) => c)];
	if (grouped.length === 0) return new Map();
	const tables = grouped.map(([table]) => table);
	const checks =
		scope === undefined || scope.authority.admin
			? []
			: tables.filter((table) => readsAny(scope.authority, table));
	const writes: readonly ('update' | 'delete' | 'erase')[] =
		scope?.writable === undefined ? [] : scope.erase === true ? ['erase'] : ['update', 'delete'];
	const reads = checks.flatMap((table) => [
		[table, undefined] as const,
		...writes
			.filter(
				(verb) =>
					scope !== undefined && (writePredicates(scope.authority, table, verb)?.length ?? 0) > 0
			)
			.map((verb) => [table, verb] as const)
	]);
	const visible = yield* Effect.forEach(reads, ([table, verb]) => {
		if (scope === undefined)
			return Effect.fail(
				FuselageError.make('internal', 'admission', 'read visibility requires its caller scope')
			);
		const ids = [...new Set(named.filter(([model]) => model === table).map(([, id]) => id))];
		for (const id of ids) scope.visibility.set(k(table, id), false);
		const { authority } = scope;
		return compile_gets(
			cat,
			table,
			ids,
			{ fields: ['id'], relations: {} },
			{
				...readOptions({ as: 'caller', authority }, scope.bindings),
				scope:
					verb === undefined
						? scopeOf(authority, 'any')
						: {
								rows: (path) =>
									path === table ? writePredicates(authority, table, verb) : undefined
							}
			}
		).pipe(
			Effect.map((statement) => composable(printed(statement))),
			Effect.mapError(from_store)
		);
	});
	const recorded = fingerprinting(db);
	const [res, seen] = yield* Effect.all(
		[
			read_composed(
				db,
				grouped.map(([t, targets]) =>
					composable(
						storedSql(
							cat,
							t,
							targets.map(([, id]) => id)
						)
					)
				)
			),
			visible.length === 0 ? Effect.succeed([]) : read_composed(recorded.db, visible)
		],
		{ concurrency: 'unbounded' }
	);
	scope?.fingerprints.push(...recorded.fingerprints());
	if (visible.length > 0 && scope?.tables !== undefined) {
		for (const [table] of reads) {
			for (const target of readTargets(
				cat,
				{ kind: 'get', model: table, id: '', select: { fields: ['id'], relations: {} } },
				scope.authority
			))
				scope.tables.add(target);
		}
	}
	for (const [index, [table, verb]] of reads.entries())
		for (const row of seen[index]?.rows ?? []) {
			const value = row['j'];
			if (!Predicate.isObject(value) || typeof value['id'] !== 'string') continue;
			if (verb === undefined) scope?.visibility.set(k(table, value['id']), true);
			else scope?.writable?.set(k(verb, k(table, value['id'])), true);
		}
	const rows = new Map<string, RowData>();
	for (const [index, table] of tables.entries())
		for (const row of yield* storedRows(cat, table, res[index])) rows.set(k(table, row.id), row);
	return rows;
});

/**
 * Approved checkpoint bases (`r -> 'o'`) for open approvals holding any of `ids` of `model`, decoded as stored rows.
 * Used by inbound remote sync so diffs, transforms and rules compare against the committed base rather than unapproved proposals.
 */
export const readHeldBases = Effect.fn('Fuselage.readHeldBases')(function* (
	db: TenantDb,
	cat: Catalog,
	model: string,
	ids: readonly string[]
): Effect.fn.Return<Map<string, RowData>, EngineError> {
	const named = ids.filter(
		(id) => cat.models.get(model)?.fields.get('id')?.pg !== 'uuid' || UUID_PATTERN.test(id)
	);
	if (named.length === 0) return new Map();
	const table = cat.exposures.get(model)?.model.name ?? model;
	const [res] = yield* read_composed(db, [heldBasesSql(cat, model, table, named)]);
	const out = new Map<string, RowData>();
	for (const row of yield* storedRows(cat, model, res)) out.set(k(model, row.id), row);
	return out;
});

export const wireRows = Effect.fn('Fuselage.wireRows')(function* (
	db: TenantDb,
	cat: Catalog,
	c: string,
	ids: readonly (string | null)[],
	b: Bindings,
	select: SelectIR = { fields: null, relations: {} },
	writeScope?: { readonly authority: Authority; readonly verb: 'update' | 'delete' },
	asOfApproved: boolean = false
) {
	const want = ids.filter((id) => id !== null);
	if (want.length === 0) return ids.map(() => null);
	const preds =
		writeScope === undefined
			? undefined
			: writePredicates(writeScope.authority, c, writeScope.verb);
	if (preds !== undefined && preds.length === 0) return ids.map(() => null);
	const baseSource = '__fuselage_sync_base';
	const compiled = yield* compile_gets(
		cat,
		c,
		want,
		select,
		readOptions({ as: 'workspace' }, b, asOfApproved ? { sources: new Map([[c, baseSource]]) } : {})
	).pipe(Effect.mapError(from_store));
	const mainRead = asOfApproved
		? printed(overHeldBasesSql(cat, compiled, c, baseSource))
		: composable(printed(compiled));
	// a write reads every stored layer it may touch, whatever its caller's queries show: the caller's write scope
	// picks the rows alone
	const [res, within] = yield* read_composed(db, [
		mainRead,
		...(writeScope === undefined || preds === undefined
			? []
			: [
					composable(
						printed(
							yield* compile_gets(
								cat,
								c,
								want,
								{ fields: ['id'], relations: {} },
								{
									...readOptions({ as: 'caller', authority: writeScope.authority }, b),
									scope: { rows: (path) => (path === c ? preds : undefined) }
								}
							).pipe(Effect.mapError(from_store))
						)
					)
				])
	]);
	if (res === undefined)
		return yield* FuselageError.make(
			'internal',
			'decode',
			'A stored tree read returned no result.'
		);
	const rows = yield* Schema.decodeUnknownEffect(
		Schema.Array(
			Schema.Struct({
				j: Schema.NullOr(
					Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
						Schema.Record(Schema.String, Schema.Json)
					])
				)
			})
		)
	)(res.rows).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'decode', error.message))
	);
	const byId = new Map<string, RowData>();
	for (const { j } of rows) if (j !== null) byId.set(j.id, j);
	// the rows the caller's write scope keeps, of those read
	if (within !== undefined) {
		const writable = new Set(
			within.rows.flatMap((row) => {
				const j = row['j'];
				return Predicate.isObject(j) && typeof j['id'] === 'string' ? [j['id']] : [];
			})
		);
		for (const id of want) if (!writable.has(id)) byId.delete(id);
	}
	return ids.map((id) => (id === null ? null : (byId.get(id) ?? null)));
});

/** The stored trees a verdict or transform receives, in `ids` order (`null` where no row is stored). */
export const storedTrees = (
	db: TenantDb,
	m: EngineManifest,
	cat: Catalog,
	model: string,
	ids: readonly (string | null)[],
	b: Bindings,
	paths = Object.keys(m.exposures[model]?.update?.columns ?? {}),
	writeScope?: { readonly authority: Authority; readonly verb: 'update' | 'delete' }
) =>
	wireRows(db, cat, model, ids, b, treeSelect(cat, paths, model, model), writeScope).pipe(
		Effect.flatMap((rows) =>
			Effect.try({
				try: () => rows.map((row) => writeTree(cat, model, row)),
				catch: (error) =>
					error instanceof FuselageError
						? error
						: FuselageError.make('internal', 'decode', String(error))
			})
		)
	);

export const resolveUpserts = Effect.fn('Fuselage.resolveUpserts')(function* (
	db: TenantDb,
	m: EngineManifest,
	upserts: readonly Item[]
) {
	const found = new Map<Item, RowData>();
	const byTable = new Map<
		string,
		{ on: readonly string[]; items: { item: Item; values: RowData }[] }
	>();
	for (const item of upserts) {
		const change = item.change;
		if (change.op !== 'upsert')
			return yield* Effect.fail(
				FuselageError.make('internal', 'decode', 'an upsert lookup received another write')
			);
		const group = byTable.get(change.model);
		const entry = { item, values: change.values };
		if (group === undefined) byTable.set(change.model, { on: change.on, items: [entry] });
		else group.items.push(entry);
	}
	if (byTable.size === 0) return found;
	const tables = [...byTable];
	const cat = catalog_of(m);
	const raw = yield* read_composed(
		db,
		tables.map(([t, { on, items }]) =>
			composable(
				upsertedSql(
					m,
					cat,
					t,
					on,
					items.map(({ values }) => values)
				)
			)
		)
	);
	for (const [index, [table, { on, items }]] of tables.entries()) {
		const rows = yield* storedRows(cat, table, raw[index]);
		const indexed = new Map(
			rows.map((row) => [canonical(on.map((field) => String(row[field] ?? null))), row])
		);
		for (const { item, values } of items) {
			const row = indexed.get(
				canonical(on.map((field) => String(database_value(values[field] ?? null))))
			);
			if (row !== undefined) found.set(item, row);
		}
	}
	return found;
});

/** Runs a commit's statements and rolls them back: an import preview's outcome. */
export const dry_run = Effect.fn('Fuselage.dry_run')(function* (
	db: TenantDb,
	statements: readonly Sql[],
	lock: Lock | undefined,
	meta: ReadonlyMap<string, ConstraintMeta>
) {
	return yield* db
		.transaction({ statements, rollback: true, ...(lock === undefined ? {} : { lock }) })
		.pipe(
			Effect.flatMap((rows) =>
				Schema.decodeUnknownEffect(CommitAnswer)(rows[statements.length - 1]?.rows[0]).pipe(
					Effect.mapError((error) =>
						FuselageError.make('bad_answer', 'commit', error.message, error)
					),
					Effect.map((answer) => answer.outcome ?? LOST_OUTCOME)
				)
			),
			Effect.catch((error) =>
				error instanceof FuselageError
					? Effect.fail(error)
					: decideError(error, meta).pipe(Effect.map((decision) => decision.outcome))
			)
		);
});

/** Workspace reads shared by direct writes and verbs recorded in an atomic batch. */
export function transformBridge(
	manifest: EngineManifest,
	db: TenantDb,
	invocation: Invocation
): Bridge & { tables(): readonly string[]; fingerprints(): readonly Fingerprint[] } {
	const tables = new Set<string>();
	const recorded = fingerprinting(db);
	const reader = read_engine({ db: recorded.db, manifest });
	const bindings: Bindings = {
		now: invocation.ctx.now,
		today: invocation.ctx.today,
		tz: invocation.ctx.tz
	};
	return {
		tables: () => [...tables],
		fingerprints: recorded.fingerprints,
		cross: (calls) =>
			Effect.gen(function* () {
				type ReadCall = Extract<Parameters<Bridge['cross']>[0][number], { _tag: 'read' }>;
				const groups = new Map<string, { reads: { index: number; read: ReadCall['read'] }[] }>();
				const answers = calls.map((call): CrossAnswer => ({
					ok: false,
					error: {
						kind: 'fuselage',
						code: 'unsupported',
						message: `a write callback cannot ${call._tag}`
					}
				}));
				for (const [index, call] of calls.entries()) {
					if (call._tag !== 'read') continue;
					for (const table of readTargets(reader.catalog, call.read)) tables.add(table);
					const cte =
						call.read.kind === 'read' || call.read.kind === 'get' ? call.read.cte : undefined;
					const scope = cte === undefined ? index : cte.split(':', 1)[0];
					const key = canonical(scope ?? index);
					let group = groups.get(key);
					if (group === undefined) {
						group = { reads: [] };
						groups.set(key, group);
					}
					group.reads.push({ index, read: call.read });
				}
				yield* Effect.forEach(
					[...groups.values()],
					(group) =>
						reader
							.run(
								group.reads.map(({ read }) => read),
								{ as: 'workspace' },
								bindings
							)
							.pipe(
								Effect.provideService(ReadDeps, tables),
								Effect.map((values) => {
									for (const [position, { index }] of group.reads.entries())
										answers[index] = { ok: true, value: values[position] ?? null };
								}),
								Effect.catch((error) =>
									Effect.sync(() => {
										for (const { index } of group.reads)
											answers[index] = {
												ok: false,
												error: {
													kind: 'fuselage',
													code: error instanceof FuselageError ? error.code : 'internal',
													message: error.message
												}
											};
									})
								)
							),
					{ concurrency: 'unbounded' }
				);
				return answers;
			})
	};
}
