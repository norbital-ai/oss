// Editable committed SQL: replay the history and the declared schema before issuing a release lock, retire the files a
// squash replaces, and derive the definitions a release carries.
// sql-inline: migration statements; every build replays them on its scratch database
import { Effect, FileSystem, Path, Result, Schema } from 'effect';
import {
	INTROSPECT,
	IntrospectRow,
	build,
	canonical,
	check_file,
	checksum_of,
	executable,
	generate,
	generate_squash,
	pending,
	physical_hash,
	physical_definitions_of,
	q,
	read_lock,
	read_physical_definitions,
	read_snapshot,
	RANK,
	schema_objects,
	sha256_hex,
	verify,
	verify_squash,
	type MigrationLock,
	type MigrationFile,
	type SchemaObject,
	type SchemaSpec,
	type SquashReceipt
} from '@norbital-ai/store';
import type { EngineManifest, TenantDbShape } from '@norbital-ai/fuselage/engine';
import type { SchemaSlice } from '@norbital-ai/fuselage/tooling';
import type { Finding } from './check/rules.ts';

const stripSqlComments = (sql: string): string => {
	let out = '';
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i] ?? '';
		const next = sql[i + 1] ?? '';
		if (ch === '-' && next === '-') {
			const nl = sql.indexOf('\n', i + 2);
			if (nl < 0) break;
			out += '\n';
			i = nl + 1;
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			let depth = 1;
			while (i < sql.length && depth > 0) {
				if (sql[i] === '/' && sql[i + 1] === '*') {
					depth++;
					i += 2;
				} else if (sql[i] === '*' && sql[i + 1] === '/') {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			out += ' ';
			continue;
		}
		if (ch === "'") {
			out += ch;
			i++;
			while (i < sql.length) {
				const c = sql[i] ?? '';
				out += c;
				i++;
				if (c === "'") {
					if (sql[i] === "'") {
						out += "'";
						i++;
						continue;
					}
					break;
				}
			}
			continue;
		}
		out += ch;
		i++;
	}
	return out;
};

export function migrationFileRules(files: readonly MigrationFile[]): Finding[] {
	const out: Finding[] = [];
	for (const file of files) {
		const path = `migrations/${file.name}`;
		let current:
			| {
					readonly id: string;
					readonly klass: string;
					readonly line: number;
					accepted: boolean;
					actionRequired: boolean;
					readonly body: string[];
			  }
			| undefined;
		const flush = () => {
			if (
				current === undefined ||
				current.klass !== 'data' ||
				!current.actionRequired ||
				current.accepted
			)
				return;
			if (stripSqlComments(current.body.join('\n')).trim() === '')
				out.push({
					code: 'check/empty-migration-data-step',
					path,
					line: current.line,
					message: `${path}:${current.line}: data step '${current.id}' has no SQL statements; write an idempotent UPDATE transform for existing rows, or accept explicitly with '-- accept: ${current.id}' if no backfill is needed`
				});
		};
		for (const [index, raw] of file.sql.split('\n').entries()) {
			const step = /^-- step (\S+) \((\w+)\)\s*$/.exec(raw);
			if (step !== null) {
				flush();
				current = {
					id: step[1] ?? '',
					klass: step[2] ?? '',
					line: index + 1,
					accepted: false,
					actionRequired: false,
					body: []
				};
				continue;
			}
			if (current === undefined) continue;
			if (/^-- action-required:/.test(raw)) {
				current.actionRequired = true;
				continue;
			}
			const accept = /^-- accept: (\S+)\s*$/.exec(raw);
			if (accept !== null && accept[1] === current.id) {
				current.accepted = true;
				continue;
			}
			current.body.push(raw);
		}
		flush();
	}
	return out;
}
import {
	migration_lines,
	read_migration_sources,
	history_schema_objects,
	from_store
} from '@norbital-ai/fuselage/tooling';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import {
	migration_objects,
	migration_schema,
	FuselageError,
	TenantDb
} from '@norbital-ai/fuselage/engine';
import { proveCompiledQueries } from './proofs.ts';
import { proveReads } from './reads.ts';
import { proveMigrationRows } from './migration-rows.ts';
import { proveWrites } from './writes.ts';

/** `<kind> <name> <definition>` lines by name (a trigger's is `table.trigger`): what a comparison reads off an introspection. */
const kindLines = (
	kind: 'function' | 'trigger' | 'column' | 'index',
	lines: readonly string[]
): ReadonlyMap<string, string> =>
	new Map(
		[
			...Map.groupBy(
				lines.filter((line) => line.startsWith(`${kind} `)),
				(line) => line.split(' ', 2)[1] ?? ''
			)
		].map(([name, defs]) => [name, canonical([...defs].sort())])
	);
/** Names whose declared definition neither the verified history (what its last proved file leaves) nor this replay holds. */
const changedNames = (
	kind: 'function' | 'trigger' | 'column' | 'index',
	held: readonly string[],
	replayed: readonly string[],
	declared: readonly string[]
): readonly string[] => {
	const [before, now] = [kindLines(kind, held), kindLines(kind, replayed)];
	return [...kindLines(kind, declared)]
		.filter(([name, defs]) => before.get(name) !== defs && now.get(name) !== defs)
		.map(([name]) => name);
};
/**
 * The declared statements re-creating each function whose declared body a Fuselage release changed, which the schema
 * snapshot cannot see. An edited migration file differs from the held history instead, and stays refused.
 */
const runtimeFunctions = (
	held: readonly string[],
	replayed: readonly string[],
	declared: readonly string[],
	statements: readonly string[]
): readonly string[] => {
	const changed = changedNames('function', held, replayed, declared);
	return statements.filter((text) =>
		changed.some((name) =>
			new RegExp(`create\\s+or\\s+replace\\s+function\\s+(public\\.)?"?${name}"?\\s*\\(`, 'i').test(
				text
			)
		)
	);
};
/**
 * Drop each function a Fuselage release no longer declares (a label's is named by its body) that the held history and
 * this replay both carry. Runs last, once no column or trigger names it.
 */
const retiredFunctions = (
	held: readonly string[],
	replayed: readonly string[],
	declared: readonly string[]
): readonly string[] => {
	const [before, wanted] = [kindLines('function', held), kindLines('function', declared)];
	return [...kindLines('function', replayed).keys()]
		.filter((name) => before.has(name) && !wanted.has(name))
		.map((name) => `drop function if exists ${q(name)}`);
};
/**
 * Drop and re-create each native trigger a Fuselage release changed or added on an existing table, and drop each one it
 * removed that the held history and this replay both carry. Runs after the history's own files, so every table exists.
 */
const runtimeTriggers = (
	held: readonly string[],
	replayed: readonly string[],
	declared: readonly string[],
	statements: readonly string[]
): readonly string[] => {
	const tables = new Set(
		replayed.filter((line) => line.startsWith('table ')).map((line) => line.split(' ', 3)[1])
	);
	const wanted = kindLines('trigger', declared);
	const before = kindLines('trigger', held);
	const drop = (key: string) => {
		const [table = '', trigger = ''] = key.split('.');
		return `drop trigger if exists ${q(trigger)} on ${q(table)}`;
	};
	return [
		...[...kindLines('trigger', replayed).keys()]
			.filter((key) => before.has(key) && !wanted.has(key))
			.map(drop),
		...changedNames('trigger', held, replayed, declared)
			.filter((key) => tables.has(key.split('.')[0]))
			.flatMap((key) => {
				const [table = '', trigger = ''] = key.split('.');
				const create = statements.find((text) =>
					new RegExp(
						`^\\s*create\\s+trigger\\s+"?${trigger}"?\\s[\\s\\S]*?\\son\\s+(public\\.)?"?${table}"?\\s`,
						'i'
					).test(text)
				);
				return create === undefined ? [] : [drop(key), create];
			})
	];
};

/**
 * Re-derive each column a Fuselage release derives otherwise (a generated column's expression, a column the database
 * keeps) on an existing table, the columns new to it, each index on them and their backfills, and each index it adds or
 * no longer keeps: an unchanged schema snapshot cannot see them. Dropped before created, in rank order; a generated column reading a
 * backfilled one is added after the backfill, so each row is computed once and the table rewritten once, leaving none
 * of the row versions the backfill replaced.
 */
const derivedColumns = (
	held: readonly string[],
	replayed: readonly string[],
	declared: readonly string[],
	schema: SchemaSpec,
	objects: readonly SchemaObject[]
): readonly string[] => {
	// the workspace's own tables the history holds: the engine's are its runtime objects
	const tables = new Set(
		replayed
			.filter((line) => line.startsWith('table '))
			.map((line) => line.split(' ', 3)[1] ?? '')
			.filter((table) => Object.hasOwn(schema.tables, table))
	);
	const now = kindLines('column', replayed);
	const columns = new Set(
		changedNames('column', held, replayed, declared).filter((key) =>
			tables.has(key.split('.')[0] ?? '')
		)
	);
	const indexes = new Set(changedNames('index', held, replayed, declared));
	// a kept column's definition does not say how it is filled: a new function in its backfill does
	const functions = changedNames('function', held, replayed, declared);
	const refilled = (o: SchemaObject) =>
		functions.some((name) => o.create.some((sql) => sql.includes(`${q(name)}(`)));
	const drifted = (o: SchemaObject, column = o.deps[0] ?? '') =>
		columns.has(`${o.table}.${column}`);
	const rebuilt = objects.filter(
		(o) =>
			tables.has(o.table) &&
			(((o.rank === 'column' || o.rank === 'backfill') && drifted(o)) ||
				(o.rank === 'backfill' && refilled(o)) ||
				(o.id.startsWith('index:') &&
					(o.deps.some((c) => drifted(o, c)) ||
						indexes.has(o.id.slice(`index:${o.table}.`.length)))))
	);
	const filled = new Set(
		rebuilt.filter((o) => o.rank === 'backfill').map((o) => `${o.table}.${o.deps[0] ?? ''}`)
	);
	const at = (o: SchemaObject) =>
		o.rank === 'column' && o.deps.slice(1).some((c) => filled.has(`${o.table}.${c}`))
			? RANK.backfill + 0.5
			: RANK[o.rank];
	const before = kindLines('index', held);
	const wanted = kindLines('index', declared);
	return [
		...[...kindLines('index', replayed).keys()]
			.filter((name) => before.has(name) && !wanted.has(name))
			.map((name) => `drop index if exists ${q(name)}`),
		...rebuilt.flatMap((o) =>
			o.rank === 'column' && o.drop !== null && now.has(`${o.table}.${o.deps[0] ?? ''}`)
				? [o.drop]
				: []
		),
		...rebuilt.toSorted((a, b) => at(a) - at(b)).flatMap((o) => o.create)
	];
};

/**
 * The definitions a script leaves on a pristine database are a pure function of its text: cached by its hash.
 * ponytail: clears at 16 entries; a watch loop proves the same few schemas and squashes.
 */
const pristineDefinitions = new Map<string, readonly string[]>();
const definitionsOf = Effect.fn('Fuselage.pristineDefinitions')(function* (script: string) {
	const key = sha256_hex(script);
	const held = pristineDefinitions.get(key);
	if (held !== undefined) return held;
	const lines = yield* Effect.scoped(
		Effect.gen(function* () {
			const db = TenantDb.typed(PgliteDb.make(yield* PgliteDb.open()));
			yield* db.write({ text: script, params: [] });
			return migration_lines(
				yield* db.rows(IntrospectRow, { text: INTROSPECT, params: [] }),
				true,
				true
			);
		})
	);
	if (pristineDefinitions.size >= 16) pristineDefinitions.clear();
	pristineDefinitions.set(key, lines);
	return lines;
});

/**
 * Replayed migration prefixes by content (`prefixKeys`): each prefix's introspected definitions, and the database after
 * the last prefix a proof replayed, so the next proof of the same history replays only the files after it.
 * ponytail: definitions clear at 256 entries, images keep the newest 4; a watch loop and a test file prove few histories.
 */
const prefixLines = new Map<string, readonly string[]>();
const prefixImages = new Map<string, Blob>();
const prefixKeys = (files: readonly MigrationFile[]): readonly string[] =>
	files.reduce<string[]>(
		(keys, file) => [...keys, sha256_hex(`${keys.at(-1)}\n${file.name}\n${checksum_of(file)}`)],
		[sha256_hex('')]
	);
const rememberLines = (key: string, lines: readonly string[]) => {
	if (prefixLines.size >= 256) prefixLines.clear();
	prefixLines.set(key, lines);
};

// Not in INTROSPECT: a live database's provider keeps schemas of its own, so only a replay can tell these apart.
const SchemaName = Schema.Struct({ name: Schema.String });
const OTHER_SCHEMAS = `select nspname as name from pg_namespace
	where nspname not like 'pg\\_%' and nspname not in ('information_schema', current_schema())`;

/** Fails with what the migration certificate refuses of `file`, before the replay runs it. */
const certified = Effect.fn('Fuselage.certifiedMigration')(function* (
	db: TenantDbShape,
	file: MigrationFile
) {
	const refused = yield* proveMigrationRows(db, file);
	if (refused.length > 0)
		return yield* FuselageError.make(
			'schema',
			'admission',
			refused
				.map((e) => `${e.code} ${e.message}${e.help === undefined ? '' : ` ${e.help}`}`)
				.join('\n')
		);
});

/**
 * Replays `chain`, the files an empty database runs, from the longest prefix this process replayed before. Answers what
 * each prefix leaves, the empty one first, and the database after the last file. A file named in `fresh` (new, or edited
 * since the lock last held it) is first certified over tables that hold rows (`proveMigrationRows`); one the certificate
 * refuses is not run, so no later replay takes its prefix as proved.
 */
const replayed = Effect.fn('Fuselage.replayMigrations')(function* (
	chain: readonly MigrationFile[],
	fresh: ReadonlySet<string> = new Set()
) {
	yield* Effect.forEach(chain, check_file).pipe(Effect.mapError(from_store));
	const keys = prefixKeys(chain);
	let start = 0,
		remembered = 0;
	for (; remembered < keys.length && prefixLines.has(keys[remembered] ?? ''); remembered++)
		if (prefixImages.has(keys[remembered] ?? '')) start = remembered;
	// a history whose every prefix is remembered needs no replay: its database opens only when something asks for it
	const all = remembered === keys.length;
	const rest = chain.slice(start);
	const replay = yield* Effect.cached(
		Effect.gen(function* () {
			const pg = yield* PgliteDb.open(prefixImages.get(keys[start] ?? ''));
			const db = TenantDb.typed(PgliteDb.make(pg));
			if (all) for (const file of rest) yield* db.write({ text: executable(file), params: [] });
			return { pg, db };
		})
	);
	const inspect = { text: INTROSPECT, params: [] };
	const prefixes: (readonly string[])[] = [];
	const record = (lines: readonly string[]) => {
		rememberLines(keys[prefixes.length] ?? '', lines);
		prefixes.push(lines);
	};
	// read before recording: recording may clear the remembered definitions
	const held = (all ? keys : keys.slice(0, start + 1)).map((key) => prefixLines.get(key));
	for (const lines of held)
		record(
			lines ?? migration_lines(yield* (yield* replay).db.rows(IntrospectRow, inspect), true, true)
		);
	if (!all) {
		const { pg, db } = yield* replay;
		for (const file of rest) {
			if (fresh.has(file.name)) yield* certified(db, file);
			yield* db.write({ text: executable(file), params: [] });
			record(migration_lines(yield* db.rows(IntrospectRow, inspect), true, true));
		}
		const schemas = yield* db.rows(SchemaName, { text: OTHER_SCHEMAS, params: [] });
		if (schemas.length > 0)
			return yield* FuselageError.make(
				'migration_invalid',
				'admission',
				`a migration may not create a schema: ${schemas.map((row) => row.name).join(', ')}`
			);
		const last = keys.at(-1) ?? '';
		prefixImages.delete(last);
		if (prefixImages.size >= 4) prefixImages.delete(prefixImages.keys().next().value ?? '');
		prefixImages.set(last, yield* PgliteDb.dump(pg));
	}
	return { prefixes, database: Effect.map(replay, ({ db }) => db) };
});

/**
 * What a database at each prefix of `chain` holds, by the name its ledger ends at. At the newest baseline's cutoff that
 * is the baseline, the last file it retired, or an older baseline taken there.
 */
const linesByName = (
	chain: readonly MigrationFile[],
	prefixes: readonly (readonly string[])[],
	receipts: readonly SquashReceipt[]
): Map<string, readonly string[]> => {
	const lines = new Map<string, readonly string[]>([
		['', prefixes[0] ?? []],
		...chain.map((file, index) => [file.name, prefixes[index + 1] ?? []] as const)
	]);
	const newest = receipts.at(-1);
	if (newest === undefined) return lines;
	const made = lines.get(newest.file) ?? [];
	for (const { file, replaces } of receipts)
		if (replaces.length === newest.replaces.length)
			for (const name of [file, replaces.at(-1)?.name ?? file]) lines.set(name, made);
	return lines;
};

/**
 * Derives a workspace's `physical.json`, which a release carries beside its `migrations/`: every definition a database
 * may hold there, replayed from the history and held to its lock. Answers the file, `.norbital/cache/physical.json`,
 * used again while it still proves the lock.
 */
export const derive_definitions = Effect.fn('Fuselage.deriveDefinitions')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const directory = path.join(root, 'migrations');
	const derived = path.join(root, '.norbital', 'cache', 'physical.json');
	const lock = yield* read_lock(
		yield* fs.readFileString(path.join(directory, 'migrations.lock.json'))
	).pipe(Effect.mapError(from_store));
	if (
		(yield* fs.exists(derived)) &&
		Result.isSuccess(
			yield* Effect.result(read_physical_definitions(yield* fs.readFileString(derived), lock))
		)
	)
		return derived;
	const { files, squashes } = yield* read_migration_sources(directory, lock);
	const chain = [...squashes, ...files];
	const { prefixes } = yield* Effect.scoped(replayed(chain)).pipe(Effect.provide(Pristine.layer));
	const text = physical_definitions_of(
		Object.fromEntries(linesByName(chain, prefixes, lock.squashes ?? []))
	);
	yield* read_physical_definitions(text, lock).pipe(Effect.mapError(from_store));
	yield* fs.makeDirectory(path.dirname(derived), { recursive: true });
	yield* fs.writeFileString(derived, text);
	return derived;
});

const applied = (files: readonly MigrationFile[]) =>
	files.map((file) => ({ name: file.name, checksum: checksum_of(file) }));

/**
 * Replaces the whole history `lock` proves with one baseline of its snapshot's schema, once both leave an empty
 * database with the same definitions and the history leaves no rows. Answers the baseline and the lock with its receipt.
 */
const squash_history = Effect.fn('Fuselage.squashHistory')(function* (
	name: string,
	chain: readonly MigrationFile[],
	lock: MigrationLock,
	schema: SchemaSpec
) {
	const receipts = lock.squashes ?? [];
	const replaces = [
		...(receipts.at(-1)?.replaces ?? []),
		...applied(receipts.length === 0 ? chain : chain.slice(1))
	];
	const { prefixes, database } = yield* replayed(chain);
	const tables = Object.keys(schema.tables);
	if (
		tables.length > 0 &&
		(yield* (yield* database).value(Schema.Boolean, {
			text: `select ${tables.map((table) => `exists(select 1 from ${q(table)})`).join(' or ')}`,
			params: []
		}))
	)
		return yield* FuselageError.make(
			'migration_invalid',
			'admission',
			'a squash cannot replace history that creates rows; schema equality does not prove data equivalence'
		);
	const { file } = yield* generate_squash(replaces, schema, { name }, migration_objects).pipe(
		Effect.catchTag('StoreError', (e) => Effect.fail(from_store(e)))
	);
	const made = (yield* Effect.scoped(replayed([file]))).prefixes.at(-1) ?? [];
	const receipt = yield* verify_squash(replaces, file, prefixes.at(-1) ?? [], made).pipe(
		Effect.mapError(from_store)
	);
	return {
		baseline: file,
		lock: {
			...lock,
			squashes: [...receipts, receipt],
			physical: { ...lock.physical, [file.name]: receipt.proof }
		} satisfies MigrationLock
	};
});

/**
 * How `prepare_migrations` handles `migrations/`: `generate` writes the next migration (accepting destructive steps when
 * told to) and proves the history, first replacing what the lock holds with one baseline when `squash` names it;
 * `verify` checks an already-locked history.
 */
export type MigrationMode =
	| {
			readonly kind: 'generate';
			readonly squash?: string;
			readonly accept?: true | readonly string[];
	  }
	| { readonly kind: 'verify' };

/**
 * Generation writes its SQL, snapshot and lock together, only once the whole history is proved and accepted. Either mode
 * leaves the definitions the lock proves (`derive_definitions`).
 */
export const prepare_migrations = Effect.fn('Fuselage.prepare_migrations')(function* (
	root: string,
	manifest: EngineManifest | SchemaSlice,
	mode: MigrationMode
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const directory = path.join(root, 'migrations');
	if (mode.kind === 'verify' && !(yield* fs.exists(directory))) return;
	const lockFile = path.join(directory, 'migrations.lock.json');
	const oldLock: MigrationLock | undefined = (yield* fs.exists(lockFile))
		? yield* read_lock(yield* fs.readFileString(lockFile)).pipe(Effect.mapError(from_store))
		: undefined;
	const sources = yield* read_migration_sources(directory, oldLock);
	const snapshotFile = path.join(directory, 'snapshot.json');
	// generated files: written with the proof and lock, never before them
	const generatedFiles: Array<readonly [string, string]> = [];
	let snapshotText = (yield* fs.exists(snapshotFile))
		? yield* fs.readFileString(snapshotFile)
		: undefined;
	if (
		snapshotText !== undefined &&
		oldLock !== undefined &&
		oldLock.snapshot !== sha256_hex(snapshotText)
	)
		return yield* FuselageError.make(
			'migration_changed',
			'admission',
			'The original snapshot changed since verification; restore it before planning its successor.'
		);
	const previous =
		snapshotText === undefined
			? null
			: yield* read_snapshot(snapshotText).pipe(Effect.mapError(from_store));
	let squashed: Effect.Success<ReturnType<typeof squash_history>> | undefined;
	if (mode.kind === 'generate' && mode.squash !== undefined) {
		if (
			oldLock === undefined ||
			previous === null ||
			Result.isFailure(
				yield* Effect.result(pending(sources.files, oldLock, [], snapshotText, sources.squashes))
			)
		)
			return yield* FuselageError.make(
				'migration_invalid',
				'admission',
				'a squash retires the migrations the lock already holds, and these differ from it; build without --squash, release that, then squash'
			);
		if (sources.files.length === 0)
			return yield* FuselageError.make(
				'migration_invalid',
				'admission',
				'there is nothing to squash: no migration follows the last baseline'
			);
		squashed = yield* Effect.scoped(
			squash_history(mode.squash, [...sources.squashes, ...sources.files], oldLock, previous.schema)
		).pipe(Effect.provide(Pristine.layer));
	}
	// what this build starts from: the committed history, or the baseline that now stands for it
	const heldLock: MigrationLock | undefined = squashed?.lock ?? oldLock;
	const files = squashed === undefined ? sources.files : [];
	const squashes = squashed === undefined ? sources.squashes : [squashed.baseline];
	const newest = heldLock?.squashes?.at(-1);
	const retired = newest?.replaces ?? [];
	const chain = () => [...squashes, ...files];
	/**
	 * The files the lock on disk does not hold as they now read: generated by this build, or edited since. Each is
	 * certified before any replay runs it. A baseline is none of them: it stands for files every database has run, and
	 * nothing is before it.
	 */
	const fresh = () =>
		new Set(
			files
				.filter((file) => oldLock?.files[file.name] !== checksum_of(file))
				.map((file) => file.name)
		);
	/**
	 * What the verified history holds: what its last proved file leaves, unless an edit moved it from its proof. A rebased
	 * history's own files have no proof yet.
	 */
	const heldLines = (prefixes: readonly (readonly string[])[]): readonly string[] | undefined => {
		const names = ['', ...chain().map((file) => file.name)];
		const at = names.findLastIndex((name) => heldLock?.physical?.[name] !== undefined);
		const lines = prefixes[at];
		return lines !== undefined && physical_hash(lines) === heldLock?.physical?.[names[at] ?? '']
			? lines
			: undefined;
	};
	const next = migration_schema(manifest);
	const declared = yield* build(next).pipe(Effect.mapError(from_store));
	const native = yield* migration_objects(next);
	if (
		mode.kind === 'generate' &&
		(previous === null || canonical(previous.original) !== canonical(next))
	) {
		if (previous === null && chain().length > 0)
			return yield* FuselageError.make(
				'migration_invalid',
				'admission',
				'migrations/snapshot.json is missing beside existing files'
			);
		const generated = yield* generate(
			previous,
			next,
			{
				number: retired.length + files.length + 1,
				name: chain().length === 0 ? 'initial' : 'schema',
				...(mode.accept !== undefined && mode.accept !== true ? { accept: mode.accept } : {})
			},
			migration_objects
		).pipe(Effect.catchTag('StoreError', (e) => Effect.fail(from_store(e))));
		const prologue: string[] = [];
		if (previous !== null) {
			// Backfills must use the new runtime bodies: a function a Fuselage release changed is re-created first.
			const expected = yield* definitionsOf(
				[...declared, ...native.flatMap((object) => object.create)]
					.map((sql) => `${sql.trim().replace(/;$/, '')};`)
					.join('\n')
			).pipe(Effect.provide(Pristine.layer));
			const held =
				heldLock?.physical === undefined
					? []
					: (heldLines(
							(yield* Effect.scoped(replayed(chain(), fresh())).pipe(
								Effect.provide(Pristine.layer)
							)).prefixes
						) ?? []);
			// The schema plan creates new functions before their columns; only runtime upgrades need a prologue.
			prologue.push(
				...runtimeFunctions(held, held, expected, [
					...declared,
					...native.flatMap((object) => object.create)
				]).filter((sql) => !generated.file.sql.includes(sql))
			);
		}
		const upgraded = {
			...generated.file,
			sql: [
				prologue.length === 0
					? ''
					: `-- step runtime:functions (backfill)\n${prologue.map((sql) => `${sql};`).join('\n')}`,
				generated.file.sql
			]
				.filter((block) => block.length > 0)
				.join('\n\n')
		};
		// a Studio build runs on a copy of live's data, and its merge approval accepts these steps: a generated file a failed
		// build would discard could never carry its accept lines otherwise
		const accepted =
			mode.accept === true || process.env['FUSELAGE_ACCEPT_DESTRUCTIVE'] === '1'
				? upgraded.sql.replace(/^-- step (\S+) \(destructive\)\s*$/gm, '$&\n-- accept: $1')
				: upgraded.sql;
		const file = path.join(directory, upgraded.name);
		if (yield* fs.exists(file))
			return yield* FuselageError.make(
				'migration_changed',
				'admission',
				`${generated.file.name} already exists; existing migrations are never overwritten`
			);
		generatedFiles.push([file, accepted], [snapshotFile, generated.snapshot]);
		files.push({ ...upgraded, sql: accepted });
		snapshotText = generated.snapshot;
	}
	if (snapshotText === undefined)
		return yield* FuselageError.make(
			'migration_invalid',
			'admission',
			'migrations/snapshot.json is missing; run fuselage build'
		);
	const snapshot = snapshotText;
	if (mode.kind === 'verify') {
		if (heldLock?.physical === undefined)
			return yield* FuselageError.make(
				'migration_changed',
				'admission',
				'migrations need physical replay verification; run fuselage build'
			);
		yield* pending(files, heldLock, [], snapshot, squashes).pipe(Effect.mapError(from_store));
	}
	const isFullManifest = (m: EngineManifest | SchemaSlice): m is EngineManifest =>
		'exposures' in m && 'policies' in m;
	const key = sha256_hex(
		canonical({
			proofVersion: 11,
			snapshot,
			files,
			squashes,
			next,
			declared,
			native,
			lock: heldLock,
			// what the certificates read beside the schema: who reads what, how rows link, the zone a day is read in, and
			// the triggers an act's statement is compiled with
			...(isFullManifest(manifest)
				? {
						exposures: manifest.exposures,
						policies: manifest.policies,
						models: manifest.models,
						relationships: manifest.relationships,
						automations: manifest.automations,
						workspace: manifest.workspace
					}
				: {})
		})
	);
	const cache = path.join(root, '.norbital', 'cache', 'migrations.sha256');
	// the same inputs as the last verified proof (either mode): its replay would answer the same proofs, and only over a
	// lock that already holds this history: a build that wrote its proof elsewhere left this one stale
	const proved =
		heldLock !== undefined &&
		Result.isSuccess(yield* Effect.result(pending(files, heldLock, [], snapshot, squashes)));
	if (
		squashed === undefined &&
		proved &&
		(yield* fs.exists(cache)) &&
		(yield* fs.readFileString(cache)) === key
	)
		return;
	const proof = yield* Effect.scoped(
		Effect.gen(function* () {
			const { prefixes, database } = yield* replayed(chain(), fresh());
			const receipts = heldLock?.squashes ?? [];
			const lines = linesByName(chain(), prefixes, receipts);
			if (newest !== undefined && physical_hash(lines.get(newest.file) ?? []) !== newest.proof)
				return yield* FuselageError.make(
					'migration_changed',
					'admission',
					`${newest.file} no longer makes the schema its squash receipt proves`
				);
			// One script, not one transaction per statement: the declared schema is hundreds of statements.
			const expected = yield* definitionsOf(
				[...declared, ...native.flatMap((object) => object.create)]
					.map((text) => `${text.trim().replace(/;$/, '')};`)
					.join('\n')
			);
			let actual = prefixes.at(-1) ?? [];
			const held = heldLines(prefixes);
			const statements = [...declared, ...native.flatMap((object) => object.create)];
			const bodies =
				held === undefined ? [] : [...runtimeFunctions(held, actual, expected, statements)];
			if (bodies.length > 0)
				bodies.push(
					...(yield* history_schema_objects(next.tables, next.currency)).flatMap(
						(object) => object.create
					)
				);
			if (held !== undefined)
				bodies.push(
					...derivedColumns(
						held,
						actual,
						expected,
						next,
						yield* schema_objects(next).pipe(Effect.mapError(from_store))
					),
					...runtimeTriggers(held, actual, expected, statements),
					...retiredFunctions(held, actual, expected)
				);
			// a check passing here would cache this proof, and the next build would skip generating what the runtime needs
			if (mode.kind === 'verify' && bodies.length > 0)
				return yield* FuselageError.make(
					'migration_changed',
					'admission',
					'this Fuselage release changed runtime functions, triggers or derived columns the migrations do not hold yet; run fuselage build to generate the next migration'
				);
			if (bodies.length > 0) {
				const name = `${String(retired.length + files.length + 1).padStart(4, '0')}_runtime_functions.sql`;
				if (yield* fs.exists(path.join(directory, name)))
					return yield* FuselageError.make(
						'migration_changed',
						'admission',
						`${name} already exists; existing migrations are never overwritten`
					);
				const file: MigrationFile = {
					name,
					sql: `-- ${name}: runtime functions, triggers and derived columns this Fuselage release changed.\n\n${bodies.map((text) => `${text.trim().replace(/;$/, '')};`).join('\n\n')}\n`
				};
				yield* check_file(file).pipe(Effect.mapError(from_store));
				generatedFiles.push([path.join(directory, name), file.sql]);
				files.push(file);
				const db = yield* database;
				yield* certified(db, file);
				yield* db.write({ text: file.sql, params: [] });
				actual = migration_lines(
					yield* db.rows(IntrospectRow, { text: INTROSPECT, params: [] }),
					true,
					true
				);
				lines.set(name, actual);
				rememberLines(prefixKeys(chain()).at(-1) ?? '', actual);
			}
			// a retired file's SQL can prove nothing again: its hash stays as the last lock had it
			const physical: Record<string, string> = {};
			for (const name of [
				'',
				...[...retired, ...files].map((file) => file.name),
				...receipts.map((receipt) => receipt.file)
			]) {
				const left = lines.get(name);
				const hash = left === undefined ? heldLock?.physical?.[name] : physical_hash(left);
				if (hash !== undefined) physical[name] = hash;
			}
			const lock = yield* verify(files, snapshot, next, actual, expected, {
				physical,
				...(receipts.length === 0 ? {} : { squashes: receipts })
			}).pipe(Effect.mapError(from_store));
			if (isFullManifest(manifest)) {
				const db = yield* database;
				// what compiles and plans is then run: a statement PostgreSQL refuses has no answer to certify
				const refused = yield* proveCompiledQueries(db, manifest);
				const proofErrors =
					refused.length > 0
						? refused
						: [...(yield* proveReads(db, manifest)), ...(yield* proveWrites(db, manifest))];
				if (proofErrors.length > 0)
					return yield* FuselageError.make(
						'schema',
						'admission',
						proofErrors.map((e) => `${e.code} ${e.message}`).join('\n')
					);
			}
			return lock;
		}).pipe(Effect.provide(Pristine.layer))
	);
	if (
		mode.kind === 'verify' &&
		canonical(yield* read_lock(proof).pipe(Effect.mapError(from_store))) !== canonical(oldLock)
	)
		return yield* FuselageError.make(
			'migration_changed',
			'admission',
			'migration replay proofs changed; run fuselage build and review migrations.lock.json'
		);
	if (mode.kind === 'generate') {
		yield* fs.makeDirectory(directory, { recursive: true });
		for (const [file, text] of generatedFiles) yield* fs.writeFileString(file, text);
		const baselines = path.join(directory, 'squashes');
		if (squashed !== undefined) {
			yield* fs.makeDirectory(baselines, { recursive: true });
			yield* fs.writeFileString(
				path.join(baselines, squashed.baseline.name),
				squashed.baseline.sql
			);
		}
		yield* fs.writeFileString(lockFile, proof);
		// Only once the baseline and its receipt are written does the SQL they retire go.
		if (squashed !== undefined) {
			for (const { name, checksum } of retired) {
				const source = path.join(directory, name);
				if (!(yield* fs.exists(source))) continue;
				if (sha256_hex(yield* fs.readFileString(source)) !== checksum)
					return yield* FuselageError.make(
						'migration_changed',
						'admission',
						`${name} changed during squash; its source copy was preserved`
					);
				yield* fs.remove(source);
			}
			for (const name of yield* fs.readDirectory(baselines))
				if (name !== squashed.baseline.name) yield* fs.remove(path.join(baselines, name));
			yield* fs.remove(path.join(directory, 'archive'), { recursive: true, force: true });
		}
		// An earlier release committed the definitions here; a changed history leaves that copy stale, and nothing reads it.
		if (generatedFiles.length > 0 || squashed !== undefined)
			yield* fs.remove(path.join(directory, 'physical.json'), { force: true });
	}
	yield* derive_definitions(root);
	yield* fs.makeDirectory(path.dirname(cache), { recursive: true });
	yield* fs.writeFileString(cache, key);
});
