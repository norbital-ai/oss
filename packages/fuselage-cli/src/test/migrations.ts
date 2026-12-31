// Synthetic schemas use the compiler's SQL generation and replay proofs, then the host's migration executor.
// sql-inline: the test kit's own statements, sent only where the kit runs
import { Effect, FileSystem, Schema } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { dirname, join } from 'node:path';
import {
	canonical,
	checksum_of,
	sha256_hex,
	APPLIED,
	AppliedRow,
	type Applied
} from '@norbital-ai/store';
import {
	apply_migrations,
	read_applied,
	MigrationBundleSchema,
	read_migrations,
	FuselageError,
	type EngineManifest,
	type MigrationBundle,
	type TenantDbShape
} from '@norbital-ai/fuselage/engine';
import { schema_slice, type SchemaSlice } from '@norbital-ai/fuselage/tooling';
import { derive_definitions, prepare_migrations } from '../compiler/migrations.ts';
import { CHECKPOINTS, inputs, keep, tree_hash } from './checkpoint.ts';

export type MigrationOptions = { readonly accept?: true | readonly string[] };
const decode = (text: string) =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(MigrationBundleSchema))(text).pipe(
		Effect.mapError((cause) =>
			FuselageError.make('migration_changed', 'decode', cause.message, cause)
		)
	);
const directory = join(CHECKPOINTS, 'migrations');
const ledgerKey = (files: readonly Applied[]) => sha256_hex(canonical(files));
const remembered = new Map<string, Effect.Effect<void, PlatformError>>();
/** The ledger of an empty database that ran the history: its newest baseline, then the files after it. */
const freshLedger = (bundle: MigrationBundle): readonly Applied[] =>
	[...bundle.squashes, ...bundle.files].map((file) => ({
		name: file.name,
		checksum: checksum_of(file)
	}));
/** Keeps a history under the ledger it produced, once per process: one ledger is one immutable history. */
export const rememberMigrations = (
	bundle: MigrationBundle,
	ledger: readonly Applied[] = freshLedger(bundle)
) =>
	Effect.gen(function* () {
		const key = ledgerKey(ledger);
		let kept = remembered.get(key);
		if (kept === undefined) {
			kept = yield* Effect.cached(keep(join(directory, `${key}.json`), JSON.stringify(bundle)));
			remembered.set(key, kept);
		}
		return yield* kept;
	});
/** A workspace's history with the definitions derived from it, as a release would carry both. */
const readWorkspace = (root: string) =>
	Effect.flatMap(derive_definitions(root), (definitions) =>
		read_migrations(join(root, 'migrations'), definitions)
	);
const committed = new Map<string, ReturnType<typeof readWorkspace>>();
/**
 * A workspace's committed `migrations/`, read and verified (every prefix's physical proof hashed) once per process per
 * content: each workspace a suite starts reads the same files.
 */
export const committedMigrations = (path: string) =>
	Effect.gen(function* () {
		const key = yield* tree_hash(path);
		let verified = committed.get(key);
		if (verified === undefined) {
			verified = yield* Effect.cached(readWorkspace(dirname(path)));
			committed.set(key, verified);
		}
		return yield* verified;
	});
const read = (file: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		return (yield* fs.exists(file))
			? yield* fs.readFileString(file).pipe(Effect.flatMap(decode))
			: undefined;
	});

/** Retained SQL histories are immutable and indexed by the exact ledger they produced. */
const generatedMigrations = Effect.fn('TestDb.generatedMigrations')(function* (
	next: EngineManifest | SchemaSlice,
	previous?: MigrationBundle,
	options: MigrationOptions = {}
) {
	const slice = 'workspace' in next ? schema_slice(next) : next;
	const key = sha256_hex(
		canonical([yield* inputs.image, previous?.lock ?? null, slice, options.accept ?? []])
	);
	const file = join(directory, `generated-${key}.json`);
	const cached = yield* read(file);
	if (cached !== undefined) {
		yield* rememberMigrations(cached);
		return cached;
	}
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-test-migrations-' });
			const migrations = join(root, 'migrations');
			if (previous !== undefined) {
				yield* fs.makeDirectory(migrations);
				for (const file of previous.files)
					yield* fs.writeFileString(join(migrations, file.name), file.sql);
				for (const file of previous.squashes) {
					yield* fs.makeDirectory(join(migrations, 'squashes'), { recursive: true });
					yield* fs.writeFileString(join(migrations, 'squashes', file.name), file.sql);
				}
				yield* fs.writeFileString(join(migrations, 'snapshot.json'), previous.snapshotText);
				yield* fs.writeFileString(
					join(migrations, 'migrations.lock.json'),
					JSON.stringify(previous.lock)
				);
			}
			yield* prepare_migrations(root, slice, { kind: 'generate', ...options });
			const bundle = yield* readWorkspace(root);
			yield* rememberMigrations(bundle);
			yield* keep(file, JSON.stringify(bundle));
			return bundle;
		})
	);
});

/** Prepare a verified source history against the database's exact applied prefix. */
export const prepareTestMigrations = Effect.fn('TestDb.prepare_migrations')(function* (
	db: TenantDbShape,
	next: EngineManifest | SchemaSlice,
	options: MigrationOptions = {}
) {
	const previous = yield* read_applied(db);
	let source: MigrationBundle | undefined;
	if (previous !== null) {
		const tracked = yield* db.value(Schema.Boolean, {
			text: "SELECT to_regclass('store_migration') IS NOT NULL",
			params: []
		});
		if (!tracked)
			return yield* FuselageError.make(
				'migration_changed',
				'admission',
				'The test database has no SQL migration history.'
			);
		const ledger = yield* db.rows(AppliedRow, { text: APPLIED, params: [] });
		source = yield* read(join(directory, `${ledgerKey(ledger)}.json`));
		if (source === undefined) {
			const baseline = yield* generatedMigrations(previous.schema, undefined, { accept: true });
			if (ledgerKey(freshLedger(baseline)) !== ledgerKey(ledger))
				return yield* FuselageError.make(
					'migration_changed',
					'admission',
					'The test database migration sources are missing.'
				);
			source = baseline;
		}
	}
	const bundle = yield* generatedMigrations(next, source, options);
	return bundle;
});

/** A test transition executes the same verified SQL files as a host. */
export const migrate = Effect.fn('TestDb.migrate')(function* (
	db: TenantDbShape,
	next: EngineManifest | SchemaSlice,
	options: MigrationOptions = {}
) {
	const bundle = yield* prepareTestMigrations(db, next, options);
	const impact = yield* apply_migrations(db, next, bundle);
	yield* rememberMigrations(bundle, yield* db.rows(AppliedRow, { text: APPLIED, params: [] }));
	return impact;
});
