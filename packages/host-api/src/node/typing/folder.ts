/// <reference types="node" />
// A workspace in a folder of this machine, as the type service is asked about it. Its packages are filed when they are
// first seen, and again when what is installed has changed.
import { createHash } from 'node:crypto';
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync
} from 'node:fs';
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	utimes
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Clock, Effect, Schema } from 'effect';
import { NAMES_INDEX } from '../../typing.ts';
import { write_whole } from '../write-whole.ts';
import type { Source } from './client.ts';
import { filePackages, packagesIn, PackageSet, RULE } from './packages.ts';
import { TypingError, typingFailed } from './process.ts';
import type { ScriptWorkspace } from './questions.ts';

/** Packages as `filePackages` keeps them for this machine's user. */
export const localStore = (): string =>
	join(process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'norbital', 'types');
const DAY = 86_400_000;
const UNUSED = 14 * DAY;

const stampOf = async (modules: string, roots?: readonly string[]) => {
	const hash = createHash('sha256').update(RULE);
	const rootSet = roots === undefined ? undefined : new Set(roots);
	if (roots !== undefined) hash.update(`\0roots=${[...roots].sort().join(',')}`);
	const seen = async (path: string) => {
		const { ino, mtimeMs, size } = await stat(path);
		return `${path}\0${ino}\0${mtimeMs}\0${size}`;
	};
	const said = await Promise.all(
		(await packagesIn(modules)).map(async ([name, dir]) => {
			if (!existsSync(join(dir, 'package.json'))) return [];
			const linked = (await lstat(dir)).isSymbolicLink();
			// In a monorepo `node_modules`, unrelated symlinked app workspaces (e.g. `colony`, `website`) are
			// outside a scoped `roots` graph and should not bust the cache on app edits.
			if (
				rootSet !== undefined &&
				linked &&
				!name.startsWith('@norbital-ai/') &&
				!rootSet.has(name)
			) {
				return [];
			}
			if (name.startsWith('@norbital-ai/') || linked) {
				const entries = (await readdir(dir)).filter(
					(entry) => !entry.startsWith('.') && entry !== 'node_modules'
				);
				return Promise.all(entries.map((entry) => seen(join(dir, entry))));
			}
			return [await seen(join(dir, 'package.json'))];
		})
	);
	for (const each of said.flat().sort()) hash.update(`${each}\n`);
	return hash.digest('hex');
};
/** What tells one installation from another: every package's manifest, and what lies in those built on this machine. */
export const installation = (modules: string, roots?: readonly string[]) =>
	Effect.tryPromise({ try: () => stampOf(modules, roots), catch: typingFailed });
/** Marks a set's folders as used, and removes the folders and the sets that nobody has used for two weeks. */
const sweep = async (store: string, sets: string, { folders }: PackageSet) => {
	const now = new Date();
	await Promise.all(folders.map((folder) => utimes(join(store, folder), now, now)));
	for (const kept of [store, sets])
		await Promise.all(
			(await readdir(kept)).map(async (entry) => {
				const at = join(kept, entry),
					// (another process may have removed or renamed it by now)
					seen = statSync(at, { throwIfNoEntry: false });
				if (seen !== undefined && now.getTime() - seen.mtimeMs > UNUSED)
					await rm(at, { recursive: true, force: true });
			})
		);
};
const Filed = Schema.fromJsonString(
	Schema.Struct({ stamp: Schema.String, at: Schema.Number, set: PackageSet })
);

/** The packages installed in `modules`, as `store` keeps them: a host's own, or this user's.
 * When `roots` is given, only those top-level packages and their transitive type dependencies are filed. */
export const installed = Effect.fn('hostApi.types.installed')(function* (
	modules: string,
	store: string = localStore(),
	roots?: readonly string[]
) {
	const sets = `${store}-sets`,
		scopeKey =
			roots === undefined
				? resolve(modules)
				: `${resolve(modules)}\0${[...roots].sort().join(',')}`,
		file = join(sets, `${createHash('sha256').update(scopeKey).digest('hex').slice(0, 32)}.json`);
	const stamp = yield* installation(modules, roots),
		at = yield* Clock.currentTimeMillis;
	const known = existsSync(file)
		? yield* Effect.tryPromise({ try: () => readFile(file, 'utf8'), catch: typingFailed }).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Filed)),
				Effect.mapError(typingFailed)
			)
		: undefined;
	const filed =
		known?.stamp === stamp && known.set.folders.every((folder) => existsSync(join(store, folder)))
			? known
			: undefined;
	if (filed !== undefined && at - filed.at < DAY) return filed.set;
	const set = filed?.set ?? (yield* filePackages(modules, store, roots));
	yield* Effect.tryPromise({
		try: async () => {
			await mkdir(sets, { recursive: true });
			await sweep(store, sets, set);
		},
		catch: typingFailed
	});
	yield* write_whole(file, JSON.stringify({ stamp, at, set })).pipe(Effect.mapError(typingFailed));
	return set;
});

const SKIPPED = new Set(['node_modules', '.norbital', '.git', '.svelte-kit', 'dist']);
const TEXT = /\.(ts|mts|cts|svelte|json|js|mjs)$/;
/** What a workspace may hold of it: whoever asks has all of it in memory. */
const MOST_BYTES = 64 * 1024 ** 2;
/** What is generated in a working folder: the compiler's options and its ambients. */
const SETUP = ['.norbital/tsconfig.json', '.norbital/fuselage.d.ts'];
/** Where a build of the workspace in `root` keeps what it was built from. */
export const builtIn = (root: string) => join(root, '.norbital', 'bundle', 'workspace');
const isContained = (realRoot: string, realTarget: string): boolean => {
	const within = relative(realRoot, realTarget);
	return within !== '' && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within);
};
const isMissingFileError = (cause: unknown): boolean =>
	cause !== null &&
	typeof cause === 'object' &&
	'code' in cause &&
	(cause.code === 'ENOENT' || cause.code === 'ENOTDIR');
const readContainedUtf8 = async (realRoot: string, root: string, rel: string): Promise<string> => {
	const target = resolve(root, rel);
	const realTarget = await realpath(target);
	if (!isContained(realRoot, realTarget))
		throw new TypingError({
			reason: 'refused',
			message: `Refused path escaping workspace root: ${rel}`
		});
	const handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	try {
		return await handle.readFile('utf8');
	} finally {
		await handle.close();
	}
};
const readContainedUtf8Sync = (workspace: string, rel: string): string | undefined => {
	const target = resolve(workspace, rel);
	if (!existsSync(target)) return undefined;
	const realRoot = realpathSync(workspace);
	const realTarget = realpathSync(target);
	if (!isContained(realRoot, realTarget))
		throw new TypingError({
			reason: 'refused',
			message: `Refused path escaping workspace root: ${rel}`
		});
	const fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	try {
		return readFileSync(fd, 'utf8');
	} finally {
		closeSync(fd);
	}
};
/** The names index of the release built from `workspace`. */
export const builtNames = (workspace: string) =>
	Effect.try({
		try: () => readContainedUtf8Sync(workspace, NAMES_INDEX),
		catch: (cause) => (cause instanceof TypingError ? cause : typingFailed(cause))
	});
/** Every file the compiler may read of the workspace in `root`, with the index of its names, which no folder holds. */
export const workspaceFiles = Effect.fn('hostApi.types.files')(function* (
	root: string,
	names: string | undefined
) {
	const read = yield* Effect.tryPromise({
		try: async () => {
			const realRoot = await realpath(root);
			const paths: string[] = [];
			for (const setup of SETUP) {
				const target = resolve(root, setup);
				const entry = await lstat(target).catch((cause: unknown) => {
					if (isMissingFileError(cause)) return undefined;
					throw cause;
				});
				if (entry === undefined || entry.isSymbolicLink() || !entry.isFile()) continue;
				const realTarget = await realpath(target);
				if (isContained(realRoot, realTarget)) paths.push(setup);
			}
			for (const entry of await readdir(root, { withFileTypes: true }))
				if (SKIPPED.has(entry.name) || entry.isSymbolicLink()) continue;
				else if (entry.isFile()) paths.push(entry.name);
				else if (entry.isDirectory())
					for (const inner of await readdir(join(root, entry.name), {
						recursive: true,
						withFileTypes: true
					})) {
						if (inner.isSymbolicLink() || !inner.isFile()) continue;
						const path = relative(root, join(inner.parentPath, inner.name)).split(sep).join('/');
						if (!path.includes('/node_modules/')) paths.push(path);
					}
			const texts = paths.filter((path) => TEXT.test(path)).sort(),
				sizes = await Promise.all(
					texts.map(async (path) => {
						const target = resolve(root, path);
						const realTarget = await realpath(target);
						if (!isContained(realRoot, realTarget))
							throw new TypingError({
								reason: 'refused',
								message: `Refused path escaping workspace root: ${path}`
							});
						const info = await lstat(target);
						if (info.isSymbolicLink() || !info.isFile())
							throw new TypingError({
								reason: 'refused',
								message: `Refused non-regular file in workspace: ${path}`
							});
						return info.size;
					})
				),
				bytes = sizes.reduce((sum, size) => sum + size, 0);
			if (bytes > MOST_BYTES)
				throw new TypingError({
					reason: 'refused',
					message: `The workspace holds ${Math.ceil(bytes / 1024 ** 2)} MB of source and JSON, and its types can be read of ${MOST_BYTES / 1024 ** 2} MB.`
				});
			return Promise.all(
				texts.map(async (path) => [path, await readContainedUtf8(realRoot, root, path)] as const)
			);
		},
		catch: (cause) => (cause instanceof TypingError ? cause : typingFailed(cause))
	});
	return new Map([...read, ...(names === undefined ? [] : [[NAMES_INDEX, names] as const])]);
});

/** What `files` has other than `base`, `null` for a file it lacks. */
export const changedFiles = (
	base: ReadonlyMap<string, string>,
	files: ReadonlyMap<string, string>
): ReadonlyMap<string, string | null> =>
	new Map([
		...[...files].filter(([rel, text]) => base.get(rel) !== text),
		...[...base.keys()].filter((rel) => !files.has(rel)).map((rel) => [rel, null] as const)
	]);
/** A folder's files, over those its workspace was last asked about when only some of them differ. */
export const folderSources = () => {
	const bases = new Map<
		string,
		{
			readonly files: ReadonlyMap<string, string>;
			readonly packages: PackageSet;
			readonly name: string;
		}
	>();
	return (id: string, files: ReadonlyMap<string, string>, packages: PackageSet): Source => {
		const last = bases.get(id),
			same = last !== undefined && JSON.stringify(last.packages) === JSON.stringify(packages),
			changed = same ? changedFiles(last.files, files) : new Map<string, null>();
		const base =
			same && changed.size * 2 < files.size
				? last
				: {
						files,
						packages,
						name: createHash('sha256')
							.update(JSON.stringify([...files, packages]))
							.digest('hex')
					};
		bases.set(id, base);
		return {
			id,
			base: base.name,
			read: Effect.succeed({ files: base.files, packages }),
			changed: base === last ? changed : new Map()
		};
	};
};

/**
 * What the scripts of a release know of its workspace, which `built` holds as it was built; null where it holds none.
 * Without `built` a workspace has no files, and each question brings its names.
 */
export const folderScripts = Effect.fn('hostApi.types.scripts')(function* (
	id: string,
	built: string | undefined,
	packages: Effect.Effect<PackageSet, TypingError>
) {
	const types = new Map<string, string>();
	if (built !== undefined) {
		const names = yield* builtNames(built);
		if (names === undefined) return null;
		const ambient = yield* Effect.tryPromise({
			try: async () => readContainedUtf8(await realpath(built), built, '.norbital/fuselage.d.ts'),
			catch: (cause) => (cause instanceof TypingError ? cause : typingFailed(cause))
		});
		// the index holds every type itself: the workspace's own files are not needed
		types.set(NAMES_INDEX, names).set('.norbital/fuselage.d.ts', ambient);
	}
	const { names } = yield* packages,
		fuselage = names['@norbital-ai/fuselage'];
	if (fuselage === undefined)
		return yield* new TypingError({
			reason: 'failed',
			message: `${id} has no Fuselage installed.`
		});
	return { id, fuselage, types } satisfies ScriptWorkspace;
});
