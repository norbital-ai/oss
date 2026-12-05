/// <reference types="node" />
import { fileURLToPath } from 'node:url';
import { Effect, FileSystem, Path, Queue, Schema, Stream } from 'effect';
import { watch } from 'node:fs';
import { createHash } from 'node:crypto';
import {
	cloneTree,
	memoTreeHash,
	ReleaseJson,
	writeArtifact,
	writeSource
} from '../compiler/artifact/index.ts';
import { buildPacks } from '../compiler/artifact/seed.ts';
import { layerLines, preparedLayer } from '../compiler/artifact/platform.ts';
import { read_artifact, type Artifact } from '@norbital-ai/fuselage/artifact';
import { read_pack_source, type PackJson } from '@norbital-ai/fuselage/engine';
import { type CheckDiagnostic, Diagnostic, type GuestProgram } from '@norbital-ai/host-api';
import type { FuselageError, EngineManifest, ManifestInvalid } from '@norbital-ai/fuselage/engine';
import type { PlatformError } from 'effect/PlatformError';
import { BundleError, compile, EvalError } from '../compiler/check/index.ts';
import { BuildError } from '../compiler/artifact/client.ts';
import { discover, type Discovered } from '../compiler/discover.ts';

export type Log = (line: string) => void;
export class AuthorErrors extends Schema.TaggedError<AuthorErrors>()('AuthorErrors', {
	message: Schema.String,
	errors: Schema.Array(Diagnostic)
}) {}
/** A failed build's error names its first cause, so a host tool shows a diagnostic instead of "1 errors". */
export const authorErrors = (errors: readonly CheckDiagnostic[], message?: string) =>
	new AuthorErrors({
		errors,
		message:
			message ??
			(errors[0] === undefined
				? 'The workspace could not be built.'
				: `${errors.length} ${errors.length === 1 ? 'error' : 'errors'}: ${errors[0].message}`)
	});
export class ToolFailure extends Schema.TaggedError<ToolFailure>()('ToolFailure', {
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect())
}) {}
/**
 * Everything the base pack is built from: the seed tree, the schema it is written against, the locked toolchain and
 * the pack code itself (a local Fuselage build changes it under an unchanged lockfile).
 */
const seedInputs = Effect.fn('fuselage.seedInputs')(function* (root: string, schema: string) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		hash = createHash('sha256').update(schema),
		seed = path.join(root, 'seed'),
		lock = path.join(root, 'bun.lock');
	if (yield* fs.exists(lock)) hash.update(yield* fs.readFile(lock));
	for (const module of ['../compiler/seed', '../compiler/artifact/seed'])
		hash.update(
			yield* fs.readFile(
				fileURLToPath(new URL(`${module}${path.extname(import.meta.url)}`, import.meta.url))
			)
		);
	if (yield* fs.exists(seed))
		for (const file of (yield* fs.readDirectory(seed, { recursive: true })).toSorted()) {
			const at = path.join(seed, file);
			if ((yield* fs.stat(at)).type !== 'File') continue;
			hash.update(`\0${file}\0`).update(yield* fs.readFile(at));
		}
	return hash.digest('hex');
});
/**
 * Every build is a full build (a Studio preview's is the one its merge reuses) through declaration compilation; the
 * authoring diagnostics and type check are `fuselage check`. Any build reuses an unchanged base pack and the public pages'
 * output while their inputs hold (their digests are in `.norbital/cache/pages`), and an unchanged migration history
 * skips its replay. A watch's rebuild (`changed`) takes from its last
 * good build what its edits leave unchanged: the compiled declarations, the platform layer, the seed packs and every
 * unrewritten file's digest.
 *
 * A build is published atomically: each part (`bundle`, `source`, `seed`) is assembled under `.norbital/.next/` (a
 * watch's rebuild starts from clones of the live parts) and renamed into place, then `release.json` names their digests,
 * replaced whole and written last. A reader that resolves `release.json` and then reads its parts either sees that
 * build or finds a part whose digest no longer matches (a later build swapped it in), and reads again.
 */
/** Whether `pid` names a running process. */
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/**
 * Optional cross-process concurrency cap (`FUSELAGE_BUILD_SLOTS_DIR` + `FUSELAGE_BUILD_SLOTS`, set by `env start`'s watcher
 * supervisor) so steady-state rebuilds across all running template watchers stay bounded (default 2).
 */
export const holdingBuildSlot = <A, E, R>(
	build: Effect.Effect<A, E, R>,
	config: { readonly dir: string | undefined; readonly slots?: number } = {
		dir: process.env['FUSELAGE_BUILD_SLOTS_DIR'],
		slots: Number.parseInt(process.env['FUSELAGE_BUILD_SLOTS'] ?? '2', 10)
	}
): Effect.Effect<A, E | PlatformError, R | FileSystem.FileSystem | Path.Path> => {
	const slotsDir = config.dir?.trim();
	if (slotsDir === undefined || slotsDir.length === 0) return build;
	const count =
		config.slots !== undefined && Number.isInteger(config.slots) && config.slots > 0
			? config.slots
			: 2;
	return Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path;
		yield* fs.makeDirectory(slotsDir, { recursive: true });
		const tryClaim = (slot: string): Effect.Effect<boolean, PlatformError> =>
			fs.writeFileString(slot, String(process.pid), { flag: 'wx' }).pipe(
				Effect.as(true),
				Effect.catchTag('PlatformError', (error) =>
					error.reason._tag === 'AlreadyExists' ? Effect.succeed(false) : Effect.fail(error)
				)
			);
		const acquire: Effect.Effect<string, PlatformError> = Effect.gen(function* () {
			for (let i = 0; i < count; i++) {
				const slot = path.join(slotsDir, `slot-${i}.lock`);
				if (yield* tryClaim(slot)) return slot;
				const holder = yield* fs.readFileString(slot).pipe(
					Effect.catchTag('PlatformError', (error) =>
						error.reason._tag === 'NotFound' ? Effect.succeed('') : Effect.fail(error)
					)
				);
				const pid = Number(holder.trim());
				if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
				yield* fs.remove(slot, { force: true }).pipe(
					Effect.catchTag('PlatformError', (error) =>
						error.reason._tag === 'NotFound' ? Effect.void : Effect.fail(error)
					)
				);
				if (yield* tryClaim(slot)) return slot;
			}
			yield* Effect.sleep('250 millis');
			return yield* acquire;
		});
		return yield* Effect.acquireUseRelease(
			acquire,
			() => build,
			(slot) =>
				fs.remove(slot, { force: true }).pipe(
					Effect.catchTag('PlatformError', (error) =>
						error.reason._tag === 'NotFound' ? Effect.void : Effect.logWarning(error)
					)
				)
		);
	});
};
/**
 * One build of a workspace at a time: `.norbital/.building` holds the building process's pid, created exclusively. A
 * second build (another watcher, a manual `fuselage build`) waits for it, so two never swap `.norbital/` over each other; a
 * dead holder's marker is taken over.
 */
const holdingBuild = <A, E, R>(dir: string, build: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path,
			marker = path.join(dir, '.norbital', '.building');
		yield* fs.makeDirectory(path.dirname(marker), { recursive: true });
		const hold: Effect.Effect<void, PlatformError> = fs
			.writeFileString(marker, String(process.pid), { flag: 'wx' })
			.pipe(
				Effect.catchTag('PlatformError', (error) => {
					if (error.reason._tag !== 'AlreadyExists') return Effect.fail(error);
					return fs.readFileString(marker).pipe(
						Effect.catchTag('PlatformError', (readError) =>
							readError.reason._tag === 'NotFound' ? Effect.succeed('') : Effect.fail(readError)
						),
						Effect.flatMap((holder) => {
							const pid = Number(holder.trim());
							return Number.isInteger(pid) && pid > 0 && alive(pid)
								? Effect.sleep('250 millis')
								: fs.remove(marker, { force: true }).pipe(
										Effect.catchTag('PlatformError', (removeError) =>
											removeError.reason._tag === 'NotFound'
												? Effect.void
												: Effect.fail(removeError)
										)
									);
						}),
						Effect.andThen(Effect.suspend(() => hold))
					);
				})
			);
		return yield* Effect.acquireUseRelease(
			hold,
			() => holdingBuildSlot(build),
			() =>
				fs.remove(marker, { force: true }).pipe(
					Effect.catchTag('PlatformError', (error) =>
						error.reason._tag === 'NotFound' ? Effect.void : Effect.logWarning(error)
					)
				)
		);
	});
export type BuildOptions = {
	log?: Log;
	/** `fuselage dev` serves the internal SPA from source: an edit in its graph alone keeps the browser build. */
	spaServed?: boolean;
	/** A layer `fuselage platform` wrote: read here, its files left for the host to add to the bundle. */
	platform?: string;
} & (
	| {
			/** Migration mode during compilation (default `'generate'`). */
			migrations?: 'generate';
			squash?: string;
			incremental?: never;
	  }
	| {
			/** Watch mode uses `'verify'` so background saves never mutate `migrations/`. */
			migrations: 'verify';
			squash?: never;
			/** A watch's last good build and the paths edited since it. */
			incremental?: {
				readonly changed: readonly string[];
				readonly previous: Built;
			};
	  }
);
export type BuildFailure =
	| AuthorErrors
	| FuselageError
	| BuildError
	| BundleError
	| EvalError
	| ManifestInvalid
	| PlatformError
	| Schema.SchemaError;
const buildOnce = Effect.fn('fuselage.buildWorkspace')(function* (
	dir: string,
	options: BuildOptions = {}
) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		root = yield* fs.realPath(dir);
	const { files } = yield* discover(root),
		norbital = path.join(root, '.norbital'),
		next = path.join(norbital, '.next'),
		out = path.join(next, 'bundle'),
		previous = options.incremental?.previous,
		changed = options.incremental?.changed,
		edited = (test: (file: string) => boolean) => changed === undefined || changed.some(test);
	// a `.svelte` file reaches the manifest by its path alone and never the guest, and compilation reads no seed
	const compiled =
		previous !== undefined &&
		!edited((file) => !file.endsWith('.svelte') && !file.startsWith('seed/')) &&
		JSON.stringify(files) === JSON.stringify(previous.files)
			? previous.compiled
			: yield* compile(
					root,
					options.migrations === 'verify'
						? { migrations: { kind: 'verify' } }
						: {
								migrations: {
									kind: 'generate',
									...(options.squash === undefined ? {} : { squash: options.squash })
								}
							}
				).pipe(
					Effect.flatMap(({ errors, manifest, guest }) =>
						errors.length > 0 || manifest === undefined || guest === undefined
							? Effect.fail(authorErrors(errors))
							: Effect.succeed({ manifest, guest })
					)
				);
	const prepared =
		options.platform === undefined ? undefined : yield* preparedLayer(options.platform);
	yield* fs.remove(next, { recursive: true, force: true });
	if (changed !== undefined) yield* cloneTree(path.join(norbital, 'bundle'), out);
	const artifact = yield* writeArtifact(root, compiled, files, out, {
		...(changed === undefined ? {} : { changed }),
		...(options.spaServed === undefined ? {} : { spaServed: options.spaServed }),
		...(prepared === undefined ? {} : { prepared })
	});
	const seedOut = path.join(next, 'seed');
	// the packs are a function of the seed tree, the schema and the lockfile (which a watch does not see change)
	const seeded =
		previous !== undefined &&
		previous.artifact.artifact.schema === artifact.schema &&
		!edited((file) => file.startsWith('seed/'))
			? previous
			: yield* cloneTree(path.join(norbital, 'seed'), seedOut).pipe(
					Effect.andThen(seedWorkspace(root, compiled.manifest, artifact.schema, seedOut))
				);
	const release: ReleaseJson = {
		format: 1,
		handle: artifact.handle,
		bundle: yield* memoTreeHash(out, layerLines(prepared, 'client')),
		source: yield* writeSource(root, path.join(next, 'source')),
		seed:
			seeded === previous
				? previous.release.seed
				: Object.fromEntries(
						yield* Effect.forEach(
							(yield* fs.readDirectory(seedOut))
								.filter((name) => name !== 'inputs.sha256')
								.toSorted(),
							(name) =>
								fs
									.exists(path.join(seedOut, name, 'pack.json'))
									.pipe(
										Effect.flatMap((pack) =>
											pack
												? memoTreeHash(path.join(seedOut, name)).pipe(
														Effect.map((digest) => [[name, digest] as const])
													)
												: Effect.succeed([])
										)
									)
						).pipe(Effect.map((entries) => entries.flat()))
					)
	};
	// each part swapped in whole, never rewritten in place; the old one is removed once nothing names it
	const old = path.join(norbital, '.old');
	yield* fs.remove(old, { recursive: true, force: true });
	yield* fs.makeDirectory(old);
	for (const part of seeded === previous ? ['bundle', 'source'] : ['bundle', 'source', 'seed']) {
		const live = path.join(norbital, part);
		if (yield* fs.exists(live)) yield* fs.rename(live, path.join(old, part));
		yield* fs.rename(path.join(next, part), live);
	}
	// replaced whole, last: a reader that finds it finds every part it names
	const record = path.join(norbital, 'release.json');
	yield* fs.writeFileString(
		`${record}.next`,
		`${JSON.stringify(yield* Schema.encodeEffect(ReleaseJson)(release), null, '\t')}\n`
	);
	yield* fs.rename(`${record}.next`, record);
	yield* fs.remove(old, { recursive: true });
	yield* fs.remove(next, { recursive: true });
	const bundle = path.join(norbital, 'bundle');
	options.log?.(
		`built ${artifact.handle} ${artifact.hash.slice(0, 12)} (schema ${artifact.schema.slice(0, 12)}) → ${bundle}`
	);
	if (seeded !== previous)
		for (const [name, pack] of Object.entries(seeded.packs))
			options.log?.(
				`  seed pack ${name} ${pack.hash.slice(0, 12)}: ${
					Object.entries(pack.rows)
						.map(([model, count]) => `${model}=${count}`)
						.join(' ') || 'empty'
				}${pack.start.length > 0 ? `; start ${pack.start.join(', ')}` : ''}`
			);
	return {
		// its trees were hashed as they were written
		artifact: yield* read_artifact(bundle, 'executed'),
		files,
		packs: seeded.packs,
		release,
		compiled
	};
});
/** `fuselage build`: one at a time per workspace (`holdingBuild`). */
export const buildWorkspace = (
	dir: string,
	options?: BuildOptions
): Effect.Effect<Built, BuildFailure, FileSystem.FileSystem | Path.Path> =>
	holdingBuild(dir, buildOnce(dir, options));
/**
 * `fuselage build --migrations` writes and verifies the workspace's editable migration history. In a fresh build job,
 * mirror it under `bundle/migrations` for the sandbox collector. A published bundle owns the history it was built with.
 */
export const generateMigrations = (
	dir: string
): Effect.Effect<void, BuildFailure, FileSystem.FileSystem | Path.Path> =>
	holdingBuild(
		dir,
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path,
				root = yield* fs.realPath(dir),
				bundle = path.join(root, '.norbital', 'bundle');
			const { errors, manifest } = yield* compile(root, { migrations: { kind: 'generate' } });
			if (errors.length > 0 || manifest === undefined)
				return yield* Effect.fail(authorErrors(errors));
			if (yield* fs.exists(path.join(bundle, 'artifact.json'))) return;
			yield* cloneTree(path.join(root, 'migrations'), path.join(bundle, 'migrations'));
		})
	);
/** The seed packs under `seedOut`: an unchanged base pack is reused. */
const seedWorkspace = Effect.fn('fuselage.seedWorkspace')(function* (
	root: string,
	manifest: EngineManifest,
	schema: string,
	seedOut: string
) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		stampFile = path.join(seedOut, 'inputs.sha256'),
		stamp = yield* seedInputs(root, schema);
	if (
		(yield* fs.exists(path.join(seedOut, 'base', 'pack.json'))) &&
		(yield* fs
			.readFileString(stampFile)
			.pipe(
				Effect.catchTag('PlatformError', (error) =>
					error.reason._tag === 'NotFound' ? Effect.succeed('') : Effect.fail(error)
				)
			)) === stamp
	)
		return { packs: { base: (yield* read_pack_source(path.join(seedOut, 'base'))).meta } };
	yield* fs.remove(stampFile, { force: true });
	const packErrors: CheckDiagnostic[] = [];
	const packs = yield* buildPacks(root, manifest, seedOut, packErrors);
	if (packErrors.length > 0)
		return yield* Effect.fail(authorErrors(packErrors, `${packErrors.length} seed errors`));
	yield* fs.makeDirectory(seedOut, { recursive: true });
	yield* fs.writeFileString(stampFile, stamp);
	return { packs };
});

export type Built = {
	readonly artifact: Artifact;
	readonly files: readonly Discovered[];
	readonly packs: { readonly [pack: string]: PackJson };
	readonly release: ReleaseJson;
	readonly compiled: { readonly manifest: EngineManifest; readonly guest: GuestProgram };
};
/** Build options `watchWorkspace` passes on every steady-state rebuild: `migrations: 'verify'` keeps saves from mutating `migrations/`. */
export const watchRebuildOptions = (
	options: { readonly log: Log; readonly spaServed?: boolean },
	changed: readonly string[],
	previous?: Built
): BuildOptions => ({
	log: options.log,
	migrations: 'verify',
	...(previous === undefined ? {} : { incremental: { changed, previous } }),
	...(options.spaServed === undefined ? {} : { spaServed: options.spaServed })
});
/**
 * `fuselage dev` (tethered and untethered): one rebuild per settled burst of edits under `src/`, `seed/` and the editable
 * `migrations/*.sql`, handed to `built`. A rebuild skips the type check and an unchanged migration replay (`fuselage check`,
 * `fuselage build` and CI own those), and the browser and SSR builds are kept while no edited file is in their module graphs. Each
 * rebuild starts from the last good one (`first`, the build before the watch, if it succeeded). A failed rebuild is
 * logged; the loop goes on, and the next rebuild starts from nothing.
 */
export const watchWorkspace = Effect.fn('fuselage.watchWorkspace')(function* (
	root: string,
	options: { log: Log; spaServed?: boolean },
	built: (result: Built) => Effect.Effect<void>,
	first?: Built
) {
	let previous = first;
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	const dirs = yield* Effect.filter(
		['src', 'seed', 'migrations'].map((name) => ({ name, directory: path.join(root, name) })),
		({ directory }) => fs.exists(directory)
	);
	// the watcher's callbacks run outside the fiber: the burst's paths gather here until the debounce settles
	const pending = new Set<string>();
	const changes = Stream.callback<void, ToolFailure>((queue) =>
		Effect.acquireRelease(
			Effect.try({
				try: () =>
					dirs.map(({ name, directory }) =>
						watch(directory, { recursive: true }, (_event, file) => {
							// A build rewrites migration metadata; only editable SQL starts another build.
							if (name === 'migrations' && file?.endsWith('.sql') !== true) return;
							pending.add(file === null ? name : `${name}/${file.split(path.sep).join('/')}`);
							Queue.offerUnsafe(queue, undefined);
						})
					),
				catch: (cause) =>
					new ToolFailure({ message: 'The workspace watcher could not open.', cause })
			}),
			(watchers) =>
				Effect.sync(() => {
					for (const watcher of watchers) watcher.close();
				})
		)
	);
	return yield* changes.pipe(
		Stream.debounce('150 millis'),
		Stream.runForEach(() =>
			Effect.gen(function* () {
				const edited = [...pending];
				pending.clear();
				// an editor's atomic save writes through a temp file: a path neither on disk nor in the last build's source
				// copy came and went, and would otherwise make a page-only edit look like more
				const changed = yield* Effect.filter(edited, (file) =>
					Effect.map(
						Effect.all([
							fs.exists(path.join(root, file)),
							fs.exists(path.join(root, '.norbital', 'source', file))
						]).pipe(
							Effect.tapError((error) =>
								Effect.logWarning(`Failed to stat edited file ${file}`, error)
							),
							Effect.orElseSucceed(() => [true, true] as const)
						),
						([now, before]) => now || before
					)
				);
				if (changed.length === 0) return;
				// When `fuselage dev` serves the internal SPA directly via Vite HMR, editing existing internal `.svelte`
				// components (not public SSR pages) needs zero full artifact/source rebuild or release.json swap.
				if (
					options.spaServed === true &&
					previous !== undefined &&
					changed.every(
						(file) => file.endsWith('.svelte') && !file.includes('/public/') && !file.endsWith('.public.svelte')
					)
				) {
					const allExisted = yield* Effect.map(
						Effect.all(
							changed.map((file) =>
								Effect.all([
									fs.exists(path.join(root, file)),
									fs.exists(path.join(root, '.norbital', 'source', file))
								])
							)
						),
						(pairs) => pairs.every(([now, before]) => now && before)
					).pipe(
						Effect.tapError((error) =>
							Effect.logWarning('Failed to check edited files against previous build', error)
						),
						Effect.orElseSucceed(() => false)
					);
					if (allExisted) return;
				}
				yield* buildWorkspace(root, watchRebuildOptions(options, changed, previous)).pipe(
					Effect.tap((result) => Effect.sync(() => (previous = result))),
					Effect.flatMap(built),
					Effect.catch((error) =>
						Effect.sync(() => {
							previous = undefined;
							options.log(
								error instanceof AuthorErrors
									? error.errors.map((diagnostic) => diagnostic.message).join('\n')
									: String(error)
							);
						})
					)
				);
			})
		)
	);
});
