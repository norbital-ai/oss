// Editable committed SQL: replay originals, alternatives and the declared schema before issuing a release lock.
import { Effect, FileSystem, Path, Result, Schema } from 'effect';
import {
	INTROSPECT,
	IntrospectRow,
	archive_of,
	build,
	canonical,
	check_file,
	check_squash_sources,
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
	type PhysicalDefinitions,
	type SchemaObject,
	type SchemaSpec,
	type SquashReceipt
} from '@norbital-ai/store';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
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
/** Names whose declared definition neither the verified history (`physical.json` at its last file) nor this replay holds. */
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
 * ponytail: a removed function still fails the proof until handled here.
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
	const drifted = (o: SchemaObject, column = o.deps[0] ?? '') =>
		columns.has(`${o.table}.${column}`);
	const rebuilt = objects.filter(
		(o) =>
			tables.has(o.table) &&
			(((o.rank === 'column' || o.rank === 'backfill') && drifted(o)) ||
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

/** How `prepare_migrations` handles `migrations/`: `generate` writes the next migration (optionally squashing or accepting destructive steps) and proves the history; `verify` checks an already-locked history. */
export type MigrationMode =
	| {
			readonly kind: 'generate';
			readonly squash?: string;
			readonly accept?: true | readonly string[];
	  }
	| { readonly kind: 'verify' };

/** Generation writes its SQL, snapshot, proof and lock together, only once the whole history is proved and accepted. */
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
	const physicalFile = path.join(directory, 'physical.json');
	const physicalText = (yield* fs.exists(physicalFile))
		? yield* fs.readFileString(physicalFile)
		: undefined;
	const oldLock: MigrationLock | undefined = (yield* fs.exists(lockFile))
		? yield* read_lock(yield* fs.readFileString(lockFile)).pipe(Effect.mapError(from_store))
		: undefined;
	const { files, squashes } = yield* read_migration_sources(directory, oldLock);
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
	const next = migration_schema(manifest);
	const declared = yield* build(next).pipe(Effect.mapError(from_store));
	const native = yield* migration_objects(next);
	const held =
		physicalText === undefined
			? undefined
			: yield* read_physical_definitions(physicalText).pipe(Effect.mapError(from_store));
	// a rebased history's own files have no proof yet: its last proved prefix is what it holds
	const heldLines = held?.[files.findLast((file) => held[file.name] !== undefined)?.name ?? ''];
	if (
		mode.kind === 'generate' &&
		(previous === null || canonical(previous.original) !== canonical(next))
	) {
		if (previous === null && files.length > 0)
			return yield* FuselageError.make(
				'migration_invalid',
				'admission',
				'migrations/snapshot.json is missing beside existing files'
			);
		const generated = yield* generate(
			previous,
			next,
			{
				number: files.length + 1,
				name: files.length === 0 ? 'initial' : 'schema',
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
			// The schema plan creates new functions before their columns; only runtime upgrades need a prologue.
			prologue.push(
				...runtimeFunctions(heldLines ?? [], heldLines ?? [], expected, [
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
	let heldPhysical: PhysicalDefinitions | undefined;
	if (mode.kind === 'verify') {
		if (oldLock === undefined || oldLock.physical === undefined || physicalText === undefined)
			return yield* FuselageError.make(
				'migration_changed',
				'admission',
				'migrations need physical replay verification; run fuselage build'
			);
		yield* pending(files, oldLock, [], snapshot, squashes).pipe(Effect.mapError(from_store));
		heldPhysical = yield* read_physical_definitions(physicalText).pipe(Effect.mapError(from_store));
	}
	const squash = mode.kind === 'generate' ? mode.squash : undefined;
	const isFullManifest = (m: EngineManifest | SchemaSlice): m is EngineManifest =>
		'exposures' in m && 'policies' in m;
	const key = sha256_hex(
		canonical({
			proofVersion: 9,
			snapshot,
			files,
			squashes,
			next,
			declared,
			native,
			lock: oldLock,
			physicalText,
			...(isFullManifest(manifest)
				? { exposures: manifest.exposures, policies: manifest.policies }
				: {})
		})
	);
	const cache = path.join(root, '.norbital', 'cache', 'migrations.sha256');
	// the same inputs as the last verified proof (either mode): its replay would answer the same physical definitions
	// and only over a lock that already holds this history: a build that wrote its proof elsewhere left this one stale
	const proved =
		oldLock !== undefined &&
		Result.isSuccess(yield* Effect.result(pending(files, oldLock, [], snapshot, squashes)));
	if (
		squash === undefined &&
		proved &&
		(yield* fs.exists(cache)) &&
		(yield* fs.readFileString(cache)) === key
	)
		return;
	yield* Effect.forEach(files, check_file).pipe(Effect.mapError(from_store));
	const proof = yield* Effect.scoped(
		Effect.gen(function* () {
			// resume from the longest replayed prefix of this history; every shorter prefix's definitions are remembered
			const keys = prefixKeys(files);
			let start = 0,
				remembered = 0;
			for (; remembered < keys.length && prefixLines.has(keys[remembered] ?? ''); remembered++)
				if (prefixImages.has(keys[remembered] ?? '')) start = remembered;
			// a history whose every prefix is remembered needs no replay: its database opens only for a write after it
			const all = remembered === keys.length;
			const history = files.slice(start);
			const replay = yield* Effect.cached(
				Effect.gen(function* () {
					const pg = yield* PgliteDb.open(prefixImages.get(keys[start] ?? ''));
					const db = TenantDb.typed(PgliteDb.make(pg));
					if (all)
						for (const file of history) yield* db.write({ text: executable(file), params: [] });
					return { pg, db };
				})
			);
			const inspect = { text: INTROSPECT, params: [] };
			const physical: Record<string, string> = {};
			const definitions: Record<string, readonly string[]> = {};
			const prefixes = new Map<number, readonly string[]>();
			const record = (index: number, lines: readonly string[]) => {
				const name = index === 0 ? '' : (files[index - 1]?.name ?? '');
				prefixes.set(index, lines);
				physical[name] = physical_hash(lines);
				definitions[name] = lines;
				rememberLines(keys[index] ?? '', lines);
			};
			// read before recording: recording may clear the remembered definitions
			const held = (all ? keys : keys.slice(0, start + 1)).map((key) => prefixLines.get(key));
			for (const [index, lines] of held.entries())
				record(
					index,
					lines ??
						migration_lines(yield* (yield* replay).db.rows(IntrospectRow, inspect), true, true)
				);
			if (!all) {
				const { pg, db } = yield* replay;
				for (const [index, file] of history.entries()) {
					yield* db.write({ text: executable(file), params: [] });
					record(
						start + index + 1,
						migration_lines(yield* db.rows(IntrospectRow, inspect), true, true)
					);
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
			// One script, not one transaction per statement: the declared schema is hundreds of statements.
			const expected = yield* definitionsOf(
				[...declared, ...native.flatMap((object) => object.create)]
					.map((text) => `${text.trim().replace(/;$/, '')};`)
					.join('\n')
			);
			let actual = prefixes.get(files.length) ?? [];
			const statements = [...declared, ...native.flatMap((object) => object.create)];
			const bodies =
				heldLines === undefined
					? []
					: [...runtimeFunctions(heldLines, actual, expected, statements)];
			if (bodies.length > 0)
				bodies.push(
					...(yield* history_schema_objects(next.tables, next.currency)).flatMap(
						(object) => object.create
					)
				);
			if (heldLines !== undefined)
				bodies.push(
					...derivedColumns(
						heldLines,
						actual,
						expected,
						next,
						yield* schema_objects(next).pipe(Effect.mapError(from_store))
					),
					...runtimeTriggers(heldLines, actual, expected, statements)
				);
			// a check passing here would cache this proof, and the next build would skip generating what the runtime needs
			if (mode.kind === 'verify' && bodies.length > 0)
				return yield* FuselageError.make(
					'migration_changed',
					'admission',
					'this Fuselage release changed runtime functions, triggers or derived columns the migrations do not hold yet; run fuselage build to generate the next migration'
				);
			if (bodies.length > 0) {
				const name = `${String(files.length + 1).padStart(4, '0')}_runtime_functions.sql`;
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
				const { db } = yield* replay;
				yield* db.write({ text: file.sql, params: [] });
				actual = migration_lines(yield* db.rows(IntrospectRow, inspect), true, true);
				prefixes.set(files.length, actual);
				physical[name] = physical_hash(actual);
				definitions[name] = actual;
			}
			const receipts: SquashReceipt[] = [];
			for (const receipt of oldLock?.squashes ?? []) {
				const file = squashes.find((file) => file.name === receipt.file);
				if (file === undefined)
					return yield* FuselageError.make(
						'migration_changed',
						'admission',
						`${receipt.file} is missing`
					);
				const lines = yield* definitionsOf(file.sql);
				const verified = yield* verify_squash(
					files.slice(0, receipt.replaces.length),
					file,
					prefixes.get(receipt.replaces.length) ?? [],
					lines
				).pipe(Effect.mapError(from_store));
				if (canonical(verified) !== canonical(receipt))
					return yield* FuselageError.make(
						'migration_changed',
						'admission',
						`${receipt.file}: a retained squash receipt changed; create a new squash instead`
					);
				receipts.push(verified);
				physical[file.name] = verified.proof;
				definitions[file.name] = lines;
			}
			let archived: SquashReceipt | undefined;
			if (squash !== undefined) {
				const prefix: MigrationFile[] = [];
				for (const file of files) {
					const checked = yield* Effect.result(check_squash_sources([...prefix, file]));
					if (Result.isFailure(checked)) {
						if (prefix.length === 0) return yield* from_store(checked.failure);
						break;
					}
					prefix.push(file);
				}
				const complete = prefix.length === files.length;
				const tables = Object.keys(next.tables);
				if (
					complete &&
					tables.length > 0 &&
					(yield* (yield* replay).db.value(Schema.Boolean, {
						text: `select ${tables.map((table) => `exists(select 1 from ${q(table)})`).join(' or ')}`,
						params: []
					}))
				)
					return yield* FuselageError.make(
						'migration_invalid',
						'admission',
						'a squash cannot replace history that creates rows; schema equality does not prove data equivalence'
					);
				const slug = `squash_${squash}_${archive_of(prefix).slice(0, 12)}`
					.replace(/[^a-z0-9]+/gi, '_')
					.replace(/^_+|_+$/g, '')
					.toLowerCase();
				// A procedural/data suffix stays byte-for-byte. Replay the DDL prefix to preserve its historical definitions.
				const proposed: MigrationFile = complete
					? (yield* generate_squash(prefix, next, { name: squash }, migration_objects).pipe(
							Effect.catchTag('StoreError', (e) => Effect.fail(from_store(e)))
						)).file
					: {
							name: `${String(prefix.length).padStart(4, '0')}_${slug}.sql`,
							sql: `-- Verified replay of ${prefix.length} immutable schema migration files.\n\n${prefix.map((file) => file.sql).join('\n\n')}`
						};
				const destination = path.join(directory, 'squashes', proposed.name);
				yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
				const file = (yield* fs.exists(destination))
					? { name: proposed.name, sql: yield* fs.readFileString(destination) }
					: proposed;
				if (!(yield* fs.exists(destination))) yield* fs.writeFileString(destination, file.sql);
				const lines = yield* definitionsOf(file.sql);
				archived = yield* verify_squash(
					prefix,
					file,
					prefixes.get(prefix.length) ?? [],
					lines
				).pipe(Effect.mapError(from_store));
				definitions[file.name] = lines;
				const existing = receipts.find((receipt) => receipt.file === archived?.file);
				if (existing !== undefined && canonical(existing) !== canonical(archived))
					return yield* FuselageError.make(
						'migration_changed',
						'admission',
						`${file.name}: a retained squash never changes`
					);
				if (existing === undefined) receipts.push(archived);
				physical[file.name] = archived.proof;
			}
			const lock = yield* verify(files, snapshot, next, actual, expected, {
				physical,
				...(receipts.length === 0 ? {} : { squashes: receipts })
			}).pipe(Effect.mapError(from_store));
			if (isFullManifest(manifest)) {
				const proofErrors = yield* proveCompiledQueries((yield* replay).db, manifest);
				if (proofErrors.length > 0)
					return yield* FuselageError.make(
						'schema',
						'admission',
						proofErrors.map((e) => `${e.code} ${e.message}`).join('\n')
					);
			}
			return { lock, archived, definitions };
		}).pipe(Effect.provide(Pristine.layer))
	);
	if (
		mode.kind === 'verify' &&
		canonical(yield* read_lock(proof.lock).pipe(Effect.mapError(from_store))) !== canonical(oldLock)
	)
		return yield* FuselageError.make(
			'migration_changed',
			'admission',
			'migration replay proofs changed; run fuselage build and review migrations.lock.json'
		);
	if (mode.kind === 'verify') {
		if (canonical(heldPhysical) !== canonical(proof.definitions))
			return yield* FuselageError.make(
				'migration_changed',
				'admission',
				'migration physical definitions changed; run fuselage build and review physical.json'
			);
	}
	if (mode.kind === 'generate') {
		if (proof.archived !== undefined) {
			const archive = path.join(directory, 'archive', proof.archived.archive);
			yield* fs.makeDirectory(archive, { recursive: true });
			for (const file of files.slice(0, proof.archived.replaces.length)) {
				const destination = path.join(archive, file.name);
				if (yield* fs.exists(destination)) {
					if (sha256_hex(yield* fs.readFileString(destination)) !== checksum_of(file))
						return yield* FuselageError.make(
							'migration_changed',
							'admission',
							`${file.name}: an existing archive never changes`
						);
				} else yield* fs.writeFileString(destination, file.sql);
			}
		}
		yield* fs.makeDirectory(directory, { recursive: true });
		for (const [file, text] of generatedFiles) yield* fs.writeFileString(file, text);
		yield* fs.writeFileString(physicalFile, physical_definitions_of(proof.definitions));
		yield* fs.writeFileString(lockFile, proof.lock);
		// Only remove redundant source copies once immutable archived bytes and their verified receipt are durable.
		if (proof.archived !== undefined)
			for (const file of files.slice(0, proof.archived.replaces.length)) {
				const source = path.join(directory, file.name);
				if (yield* fs.exists(source)) {
					if (sha256_hex(yield* fs.readFileString(source)) !== checksum_of(file))
						return yield* FuselageError.make(
							'migration_changed',
							'admission',
							`${file.name} changed during squash; its source copy was preserved`
						);
					yield* fs.remove(source);
				}
			}
	}
	yield* fs.makeDirectory(path.dirname(cache), { recursive: true });
	yield* fs.writeFileString(cache, key);
});
