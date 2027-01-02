// Databases for suites, the seed rehearsal and the benchmark. Verified SQL migrations build each schema once per machine into a checkpoint (`images/<hash>.zst` and its shape); a
// worker loads a checkpoint into one in-memory PGlite and pools it, and every later acquisition restores that database
// to its checkpoint in place: the tables a test changed emptied and refilled, sequences rewound, session state reset.
// A database whose catalogs changed (a test ran DDL or kept a temp table) is closed and loaded afresh instead.
import type { PGlite } from '@electric-sql/pglite';
import { pg_surgery } from '@electric-sql/pglite/contrib/pg_surgery';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { Effect, Exit, FileSystem, Layer, Option, Schema, Scope } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { TenantDb, apply_migrations, read_migrations } from '@norbital-ai/fuselage/engine';
import { schema_slice, type SchemaSlice } from '@norbital-ai/fuselage/tooling';
import { PgliteDb, Pristine, write_whole } from '@norbital-ai/host-api/node';
import { db_error, type DbError } from '@norbital-ai/host-api';
import type { EngineManifest, FuselageError } from '@norbital-ai/fuselage/engine';
import { CHECKPOINTS, WORKER_MEMORY, inputs, prune } from './checkpoint.ts';
import { derive_definitions, prepare_migrations } from '../compiler/migrations.ts';
import * as BunPath from '@effect/platform-bun/BunPath';

export type TestDbFailure = FuselageError | DbError | PlatformError;
/** The PGlite build (its versioned store path): an image from another build is another key. */
// `createRequire`, not `import.meta.resolve`: a template's vitest module runner supports only the former
const PGLITE = createRequire(import.meta.url).resolve('@electric-sql/pglite');
/** Images kept per machine (zstd, a few MiB each): more than one suite's schemas, so a run never evicts its own. */
const KEPT_IMAGES = 256;
/** Pooled databases a worker keeps idle; the oldest beyond this closes. */
const IDLE = 4;
/**
 * A released database's heap past which it is closed: a WASM Postgres never gives memory back, its plans stay from test
 * to test (the adapter holds them to a size), and at 1 GiB it answers "out of memory".
 */
const DATABASE_MEMORY = 900 * 1024 ** 2;
const TABLES = `select format('%I.%I', n.nspname, c.relname) as name,
	coalesce((select string_agg(format('%I', a.attname), ', ' order by a.attnum) from pg_attribute a
		where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''), '') as cols
	from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' order by 1`;
const SEQUENCES = `select format('setval(%L, %s, %s)', format('%I.%I', schemaname, sequencename),
	coalesce(last_value, start_value), (last_value is not null)::text) as s
	from pg_sequences where schemaname !~ '^pg_' and schemaname <> 'information_schema'`;
/** A checkpoint's tables (columns, row counts) and sequences: read once when its image is made, not on every load. */
const Shape = Schema.Struct({
	tables: Schema.Array(Schema.Struct({ name: Schema.String, cols: Schema.String })),
	counts: Schema.Array(Schema.Number),
	sequences: Schema.Array(Schema.String)
});
type Shape = typeof Shape.Type;
const decodeShape = Schema.decodeUnknownEffect(Schema.fromJsonString(Shape));
const shapeOf = async (pg: PGlite): Promise<Shape> => {
	const tables = (await pg.query<{ name: string; cols: string }>(TABLES)).rows;
	const sequences = (await pg.query<{ s: string }>(SEQUENCES)).rows.map((r) => r.s);
	const row =
		tables.length === 0
			? {}
			: ((
					await pg.query<Record<string, number>>(
						`select ${tables.map((t, i) => `(select count(*)::int from ${t.name}) as "${i}"`).join(', ')}`
					)
				).rows[0] ?? {});
	return { tables, counts: tables.map((_, i) => row[String(i)] ?? 0), sequences };
};
/** A database to load: its dump, uncompressed (PGlite only untars it), and for a schema image its shape. */
type Checkpoint = { readonly blob: Blob; readonly shape: Shape };

/**
 * A migrated schema, from the pristine dump, built once per schema and machine: the SQL `fuselage build` would write for
 * it, run by the host's own migration executor.
 */
const freshImage = (slice: SchemaSlice) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-test-migrations-' });
			yield* prepare_migrations(root, slice, { kind: 'generate', accept: true });
			const bundle = yield* read_migrations(
				join(root, 'migrations'),
				yield* derive_definitions(root)
			);
			const pg = yield* PgliteDb.open().pipe(Effect.provide(Pristine.layer));
			yield* apply_migrations(TenantDb.typed(PgliteDb.make(pg)), slice, bundle);
			const shape = yield* Effect.tryPromise({ try: () => shapeOf(pg), catch: db_error });
			return { blob: yield* PgliteDb.dump(pg), shape };
		})
	);
/** The schema's checkpoint (`<hash>.zst`, its shape `<hash>.json`), else built once and kept (newest few hundred). */
const image = (slice: SchemaSlice, key: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const dir = join(CHECKPOINTS, 'images');
		const hash = createHash('sha256')
			.update(JSON.stringify([PGLITE, yield* inputs.image, key]))
			.digest('hex');
		const file = join(dir, `${hash}.zst`),
			shapeFile = join(dir, `${hash}.json`);
		// zstd, inflated natively: several times cheaper than gzip both ways, and PGlite only untars
		const kept = yield* Effect.all({
			bytes: fs
				.readFile(file)
				.pipe(Effect.flatMap((bytes) => Effect.try(() => zstdDecompressSync(bytes)))),
			shape: fs.readFileString(shapeFile).pipe(Effect.flatMap(decodeShape))
		}).pipe(Effect.option);
		if (Option.isSome(kept))
			return {
				blob: new Blob([kept.value.bytes]),
				shape: kept.value.shape
			} satisfies Checkpoint;
		return yield* Effect.gen(function* () {
			const made = yield* freshImage(slice);
			// the shape first, so an image on disk has its shape beside it
			yield* write_whole(shapeFile, JSON.stringify(made.shape));
			yield* write_whole(
				file,
				zstdCompressSync(new Uint8Array(yield* Effect.promise(() => made.blob.arrayBuffer())))
			);
			yield* prune(dir, KEPT_IMAGES);
			return made satisfies Checkpoint;
		});
	}).pipe(Effect.provide(BunFileSystem.layer), Effect.provide(BunPath.layer));

// Every catalog DDL writes: a create or alter leaves a newer xmin, a drop a smaller count. The write buffers exist
// before the baseline. Only objects created after initdb (oid 16384 on) can change, so each catalog is read
// over that oid range, not the thousands of built-in rows; the two tiny catalogs DDL may touch built-in rows of (a
// grant on `public`, an extension) are read whole.
const CATALOGS: readonly (readonly [catalog: string, oid: string | null])[] = [
	['pg_class', 'oid'],
	['pg_attribute', 'attrelid'],
	['pg_attrdef', 'oid'],
	['pg_constraint', 'oid'],
	['pg_index', 'indexrelid'],
	['pg_trigger', 'oid'],
	['pg_rewrite', 'oid'],
	['pg_proc', 'oid'],
	['pg_type', 'oid'],
	['pg_enum', 'oid'],
	['pg_policy', 'oid'],
	['pg_sequence', 'seqrelid'],
	['pg_namespace', null],
	['pg_extension', null]
];
const FINGERPRINT = `select concat_ws(',', ${CATALOGS.map(
	([c, oid]) =>
		`(select count(*) || ':' || coalesce(max(xmin::text::bigint), 0) from ${c}${oid === null ? '' : ` where ${oid} >= 16384`})`
).join(', ')}) as f`;

type Pooled = {
	readonly key: string;
	/** The checkpoint it was loaded from: a database whose catalogs changed reloads from it, not from disk. */
	readonly checkpoint: Checkpoint;
	readonly pg: PGlite;
	readonly scope: Scope.Closeable;
	/** Restores the checkpoint: only the tables a test changed, in one native transaction. */
	readonly restore: () => Promise<void>;
	readonly fingerprint: string;
};
const idle: Pooled[] = [];

// prepared once per session: planning the fourteen subqueries costs more than running them
const fingerprintOf = async (pg: PGlite) =>
	(await pg.query<{ f: string }>('execute fus_kit_fingerprint')).rows[0]?.f ?? '';
/**
 * This session's next transaction id (32-bit, as `xmin` reads): every row written later has a newer `xmin`. Kept in a
 * session table, not passed as a parameter, so `fus_kit_changed` has none and is planned once, not per restore.
 */
const BASE = 'update pg_temp.fus_kit_base set x = txid_current() & 4294967295;';
/**
 * A statement is planned once: the engine sends its reads and writes prepared, up to 400 KB of SQL each, and Postgres
 * plans one again on each of its first five runs. A pooled database keeps its plans from test to test.
 */
const PLANNED_ONCE = 'set plan_cache_mode = force_generic_plan;';
const SESSION = [
	'reset all;',
	PLANNED_ONCE,
	`set time zone 'UTC';`,
	'select pg_advisory_unlock_all();',
	'unlisten *;'
].join('\n');
/**
 * The checkpoint's rows copied into session temp tables (they outlive every test), and the restore. A table is as the
 * checkpoint left it while it holds as many rows and none newer than the last restore (an insert or update leaves a
 * newer `xmin`, a delete a smaller count): only the others are emptied and refilled.
 *
 * No trigger or foreign key fires, so rows return exactly as the checkpoint held them. `pg_surgery` empties a table that
 * way and keeps the session's plans; `session_replication_role` drops them all, so it is set only where rows go back in.
 */
const capture = async (pg: PGlite, { tables, counts, sequences }: Shape) => {
	await pg.exec('create extension pg_surgery schema pg_catalog;');
	await pg.exec(`prepare fus_kit_fingerprint as ${FINGERPRINT}`);
	await pg.exec(
		'create temp table fus_kit_base (x bigint); insert into pg_temp.fus_kit_base values (0);'
	);
	const refill = new Map<number, string>();
	for (const [i, t] of tables.entries()) {
		if ((counts[i] ?? 0) === 0 || t.cols === '') continue;
		await pg.exec(`create temp table fus_kit_${i} as select ${t.cols} from ${t.name}`);
		refill.set(
			i,
			`insert into ${t.name} (${t.cols}) overriding system value select ${t.cols} from pg_temp.fus_kit_${i};`
		);
	}
	if (tables.length > 0)
		await pg.exec(
			`prepare fus_kit_changed as select ${tables
				.map(
					(t, i) =>
						`((select count(*) from ${t.name}) <> ${counts[i] ?? 0} or exists(select 1 from ${t.name} where xmin::text::bigint > (select x from pg_temp.fus_kit_base))) as "${i}"`
				)
				.join(', ')}`
		);
	const rewind = sequences.length === 0 ? '' : `select ${sequences.join(', ')};`;
	await pg.exec(BASE + PLANNED_ONCE);
	const restore = async () => {
		const changed =
			tables.length === 0
				? {}
				: ((await pg.query<Record<string, boolean>>('execute fus_kit_changed')).rows[0] ?? {});
		const dirty = tables.flatMap((t, i) =>
			changed[String(i)] === true ? [[i, t.name] as const] : []
		);
		const back = dirty.flatMap(([i]) => refill.get(i) ?? []);
		await pg.exec(
			[
				'begin;',
				...dirty.map(
					([, name]) =>
						`select heap_force_kill('${name}'::regclass, k.at) from (select array_agg(ctid) as at from ${name}) k where k.at is not null;`
				),
				...(back.length === 0 ? [] : ['set local session_replication_role = replica;', ...back]),
				rewind,
				'commit;',
				SESSION,
				BASE
			].join('\n')
		);
	};
	return { restore, fingerprint: await fingerprintOf(pg) };
};
/** Closing frees a WASM heap only when it is collected: with `--expose-gc` each close asks for it. */
const close = (entry: Pooled) =>
	Scope.close(entry.scope, Exit.void).pipe(Effect.tap(() => Effect.sync(() => globalThis.gc?.())));
const load = (key: string, source: Effect.Effect<Checkpoint, TestDbFailure>) =>
	Effect.gen(function* () {
		const checkpoint = yield* source;
		const scope = yield* Scope.make();
		return yield* Effect.gen(function* () {
			const pg = yield* PgliteDb.open(checkpoint.blob, { pg_surgery }).pipe(
				Scope.provide(scope),
				Effect.provide(Pristine.layer)
			);
			const state = yield* Effect.tryPromise({
				try: async () => capture(pg, checkpoint.shape),
				catch: db_error
			});
			return { key, checkpoint, pg, scope, ...state } satisfies Pooled;
		}).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
	});
/** A pooled database at its checkpoint again, or `false` when a test changed its catalogs. A failed restore is a bug here: it dies. */
const restored = (entry: Pooled) =>
	Effect.tryPromise({
		try: async () => {
			if ((await fingerprintOf(entry.pg)) !== entry.fingerprint) return false;
			await entry.restore();
			return true;
		},
		catch: db_error
	}).pipe(Effect.orDie);
const acquire = (key: string, source: Effect.Effect<Checkpoint, TestDbFailure>) =>
	Effect.gen(function* () {
		const at = idle.findIndex((e) => e.key === key);
		const [entry] = at < 0 ? [] : idle.splice(at, 1);
		if (entry !== undefined) {
			if (yield* restored(entry)) return entry;
			yield* close(entry);
			return yield* load(key, Effect.succeed(entry.checkpoint));
		}
		return yield* load(key, source);
	});
const release = (entry: Pooled) =>
	Effect.suspend(() => {
		// past its own budget or the worker's it is closed, and the next acquisition loads its checkpoint again
		if (
			entry.pg.Module.HEAPU8.byteLength > DATABASE_MEMORY ||
			process.memoryUsage().rss > WORKER_MEMORY
		)
			return close(entry);
		idle.push(entry);
		return Effect.forEach(idle.splice(0, Math.max(0, idle.length - IDLE)), close, {
			discard: true
		});
	});

/** A test's database: in-memory PGlite at `manifest`'s schema, empty and exclusive to the scope. */
const open = (manifest: EngineManifest): Effect.Effect<PGlite, TestDbFailure, Scope.Scope> => {
	const slice = schema_slice(manifest),
		key = JSON.stringify(slice);
	return Effect.acquireRelease(acquire(key, image(slice, key)), release).pipe(
		Effect.map((e) => e.pg)
	);
};
export const TestDb = {
	open,
	layer: (manifest: EngineManifest): Layer.Layer<TenantDb, TestDbFailure> =>
		Layer.effect(
			TenantDb,
			Effect.map(open(manifest), (pg) => TenantDb.typed(PgliteDb.make(pg)))
		),
	/** Closes every pooled database: a one-shot command ends with none open, or PGlite's timers keep its process alive. */
	close_idle: Effect.suspend(() => Effect.forEach(idle.splice(0), close, { discard: true }))
};
