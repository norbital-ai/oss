/// <reference types="node" />
// The packages types are read from. Workspaces have hundreds each, nearly all the same, so what a compiler can read of
// one is kept once, in a folder named by a hash of it, and an installed `node_modules` becomes a list of such folders.
// Two packages are one folder when everything a compiler could read in them is the same and every package they name leads
// to the same folder: a folder holds links to those it names and to no other, so nothing it shows depends on who asks.
import { constants, existsSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
	copyFile,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { dirname, join, posix, relative } from 'node:path';
import { Effect, Predicate, Schema } from 'effect';
import { typingFailed, type TypingError } from './process.ts';

/** An installed `node_modules`, filed: the folder of each package it holds, and all folders those lead to. */
export const PackageSet = Schema.Struct({
	/** Package name → folder. */
	names: Schema.Record(Schema.String, Schema.String),
	folders: Schema.Array(Schema.String)
});
export type PackageSet = typeof PackageSet.Type;

/** Text naming an installed package by its folder: the package and module only, as an import of it would. */
export const packageText = (text: string) => text.replace(/[^\s"'`(]*node_modules\//g, '');

/** What a compiler reads whole. */
const READ = /\.(?:[mc]?ts|tsx|json|svelte)$/;
/** What it only looks for by name. */
const NAMED = /\.(?:[mc]?js|jsx)$/;
/** The fields of a `package.json` that resolution reads: a new version with the same declarations is the same package. */
const RESOLVED = [
	'name',
	'type',
	'main',
	'types',
	'typings',
	'typesVersions',
	'exports',
	'imports'
];
/** Svelte's own `declare module '*.svelte'`, which would stand in for every component; its lines stay, as blank ones. */
const ANY_COMPONENT = /declare module '\*\.svelte' \{[\s\S]*?(?:\n\}|$)/;
/** What source names: a module, a type package or a file. */
const NAMED_IN = /\b(?:from|import|require|module|types\s*=|path\s*=)[\s(]*["'`]([^"'`\n]+)/g;
const PACKAGE = /^(?:@[\w.~-]+\/)?[\w~-][\w.~-]*/;
const AT_ONCE = 48;
/** Which rule folders are made by: a new one makes new folders. */
export const RULE = '2';

type Found = {
	readonly name: string;
	readonly dir: string;
	/** Path inside the package → the text to write, or `undefined`: the file as it is. */
	readonly files: ReadonlyMap<string, string | undefined>;
	readonly content: string;
	/** Name → the package it leads to from here. */
	readonly needs: Map<string, Found>;
};

/** Each package in a `node_modules` folder, by name. */
export const packagesIn = async (modules: string): Promise<[string, string][]> => {
	const found: [string, string][] = [];
	for (const entry of await readdir(modules)) {
		if (entry.startsWith('.')) continue;
		const at = join(modules, entry);
		if (entry.startsWith('@'))
			for (const inner of await readdir(at)) found.push([`${entry}/${inner}`, join(at, inner)]);
		else found.push([entry, at]);
	}
	return found;
};

const Manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const manifest = (text: string) =>
	Object.fromEntries(
		Object.entries(Schema.decodeUnknownSync(Manifest)(text)).filter(([field]) =>
			RESOLVED.includes(field)
		)
	);
/** The file paths a manifest leads to. */
const targets = (value: Schema.Json): string[] =>
	typeof value === 'string'
		? [value]
		: value !== null && typeof value === 'object'
			? Object.values(value).flatMap(targets)
			: [];
/** The folder at a package's root that a path inside it is under; `''`, the root itself. */
const under = (path: string) => {
	const [first = '', ...rest] = posix.normalize(path).split('/');
	return rest.length === 0 ? '' : first;
};
/**
 * Text and comments of a declaration file, which has no regular expressions to take for either. One that never ends runs
 * to the end of the file: it is looked for once.
 */
const TOKEN =
	/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[^])*`|\/\*[^]*?(?:\*\/|$)|\/\/[^\n]*/g;
/**
 * Other source keeps its comments: a package one of them names leads there too, which costs a link. Nothing parses it
 * here, since a parser ends its process on source nested deep enough, and this one is every workspace's.
 */
const withoutComments = (rel: string, text: string) =>
	/\.d\.[mc]?ts$/.test(rel)
		? text.replace(TOKEN, (token) =>
				token.startsWith('/') && !/^\/\/\/\s*<reference\s/.test(token) ? ' ' : token
			)
		: text;
/** What a source file names beside `known`. Comments hold examples, looked at only where they could matter. */
const namesIn = (rel: string, text: string, known: ReadonlySet<string>) => {
	const found = (of: string) =>
		new Set(
			[...of.matchAll(NAMED_IN)].map(([, name = '']) => name).filter((name) => !known.has(name))
		);
	const all = found(text);
	return all.size === 0 ? all : found(withoutComments(rel, text));
};

/** One package as a compiler reads it, its names not looked up yet. */
const read = async (name: string, dir: string) => {
	const files = new Map<string, string | undefined>(),
		said = new Set<string>(),
		hash = createHash('sha256').update(`${RULE}\0${name}`),
		/** The folders at its root that resolution can reach, and those still to read. */
		reached = new Set<string>(),
		next: string[] = [''];
	const list = async (at: string): Promise<string[]> => {
		const inner: string[] = [];
		for (const entry of await readdir(join(dir, at), { withFileTypes: true })) {
			const rel = at === '' ? entry.name : `${at}/${entry.name}`;
			// a link may point outside the package, and a compiler would follow it; hidden dot-directories (e.g. .git, .svelte-kit, .tenant_substrate) are never package exports
			if (entry.isFile()) inner.push(rel);
			else if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.'))
				continue;
			else if (at === '') folders.push(entry.name);
			else inner.push(...(await list(rel)));
		}
		return inner;
	};
	const folders: string[] = [];
	const keep = async (rel: string, all: ReadonlySet<string>) => {
		// a component with declarations beside it is read by those
		if (rel.endsWith('.svelte') && all.has(`${rel}.d.ts`)) return;
		if (NAMED.test(rel)) files.set(rel, '');
		else if (READ.test(rel)) {
			const text = await readFile(join(dir, rel), 'utf8');
			let kept = text;
			if (/(?:^|\/)package\.json$/.test(rel)) {
				const fields = manifest(text);
				kept = JSON.stringify(fields);
				if (rel === 'package.json')
					// without `exports` any file can be asked for
					next.push(...(fields['exports'] === undefined ? folders : targets(fields).map(under)));
			} else if (name === 'svelte' && rel.startsWith('types/'))
				kept = text.replace(ANY_COMPONENT, (said) => said.replace(/[^\n]/g, ''));
			files.set(rel, kept === text ? undefined : kept);
			// its length tells where it ends: whoever files a folder first files it for every workspace
			hash.update(`\0${kept.length}\0${kept}`);
			if (!rel.endsWith('.json'))
				for (const other of namesIn(rel, kept, said)) {
					if (other.startsWith('.')) next.push(under(posix.join(posix.dirname(rel), other)));
					else said.add(other);
				}
		} else return;
		hash.update(`\0${rel}\0`);
	};
	for (let at = next.pop(); at !== undefined; at = next.pop()) {
		if (reached.has(at) || (at !== '' && !folders.includes(at) && !at.includes('*'))) continue;
		reached.add(at);
		if (at.includes('*')) next.push(...folders);
		else {
			const all = new Set(await list(at));
			for (const rel of [...all].sort()) await keep(rel, all);
		}
	}
	const named = new Set([...said].map((other) => PACKAGE.exec(other)?.[0] ?? ''));
	return { name, dir, files, named, content: hash.digest('hex') };
};

/** Every package under `modules`, those nested in others too, each knowing what the names in it lead to.
 * When `roots` is given, only those top-level packages and their transitive type dependencies are read. */
const walked = Effect.fnUntraced(function* (modules: string, roots?: readonly string[]) {
	/** `node_modules` folder → its packages. */
	const at = new Map<string, Map<string, Found>>();
	if (roots !== undefined) {
		const dirIndex = new Map<string, ReadonlyMap<string, string>>();
		const indexOf = (folder: string): Effect.Effect<ReadonlyMap<string, string>, TypingError> => {
			const cached = dirIndex.get(folder);
			if (cached !== undefined) return Effect.succeed(cached);
			return Effect.tryPromise({ try: () => packagesIn(folder), catch: typingFailed }).pipe(
				Effect.map((entries) => {
					const map = new Map(entries);
					dirIndex.set(folder, map);
					return map;
				})
			);
		};
		const byDir = new Map<string, Found>();
		const all: Found[] = [];
		const top = new Map<string, Found>();
		const loadAt = (
			folder: string,
			name: string,
			dir: string,
			above: readonly string[]
		): Effect.Effect<Found | undefined, TypingError> =>
			Effect.gen(function* () {
				if (!existsSync(join(dir, 'package.json'))) return undefined;
				const existing = byDir.get(dir);
				if (existing !== undefined) return existing;
				const { named, ...found } = yield* Effect.tryPromise({
					try: () => read(name, dir),
					catch: typingFailed
				});
				const made: Found = { ...found, needs: new Map<string, Found>() };
				byDir.set(dir, made);
				all.push(made);
				let here = at.get(folder);
				if (here === undefined) {
					here = new Map();
					at.set(folder, here);
				}
				here.set(name, made);
				const nested = join(dir, 'node_modules');
				const nextAbove = existsSync(nested) ? [nested, ...above] : above;
				yield* Effect.forEach(
					[...named],
					(dep) =>
						Effect.forEach(
							[dep, `@types/${dep.replace(/^@([^/]+)\//, '$1__')}`],
							(each) =>
								Effect.gen(function* () {
									for (let i = 0; i < nextAbove.length; i++) {
										const scope = nextAbove[i];
										if (scope === undefined) continue;
										const map = yield* indexOf(scope);
										const depDir = map.get(each);
										if (depDir === undefined) continue;
										const loaded = yield* loadAt(scope, each, depDir, nextAbove.slice(i));
										if (loaded !== undefined && loaded !== made) made.needs.set(each, loaded);
										break;
									}
								}),
							{ concurrency: AT_ONCE, discard: true }
						),
					{ concurrency: AT_ONCE, discard: true }
				);
				return made;
			});
		const topMap = yield* indexOf(modules);
		yield* Effect.forEach(
			roots,
			(name) =>
				Effect.gen(function* () {
					const dir = topMap.get(name);
					if (dir === undefined) return;
					const loaded = yield* loadAt(modules, name, dir, [modules]);
					if (loaded !== undefined) top.set(name, loaded);
				}),
			{ concurrency: AT_ONCE, discard: true }
		);
		return { top, all };
	}
	const pending: {
		readonly found: Found;
		readonly named: ReadonlySet<string>;
		readonly above: readonly string[];
	}[] = [];
	const enter = (folder: string, above: readonly string[]): Effect.Effect<void, TypingError> =>
		Effect.gen(function* () {
			const here = new Map<string, Found>(),
				packages = yield* Effect.tryPromise({ try: () => packagesIn(folder), catch: typingFailed }),
				reach = [folder, ...above];
			at.set(folder, here);
			yield* Effect.forEach(
				packages,
				([name, dir]) =>
					Effect.gen(function* () {
						if (!existsSync(join(dir, 'package.json'))) return;
						const { named, ...found } = yield* Effect.tryPromise({
								try: () => read(name, dir),
								catch: typingFailed
							}),
							nested = join(dir, 'node_modules'),
							own = existsSync(nested),
							made = { ...found, needs: new Map<string, Found>() };
						here.set(name, made);
						pending.push({ found: made, named, above: own ? [nested, ...reach] : reach });
						if (own) yield* enter(nested, reach);
					}),
				{ concurrency: AT_ONCE, discard: true }
			);
		});
	yield* enter(modules, []);
	const lookup = (name: string, above: readonly string[]) => {
		for (const folder of above) {
			const found = at.get(folder)?.get(name);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	for (const { found, named, above } of pending)
		for (const name of named)
			// a package without types of its own is typed by `@types`
			for (const each of [name, `@types/${name.replace(/^@([^/]+)\//, '$1__')}`]) {
				const other = lookup(each, above);
				if (other !== undefined && other !== found) found.needs.set(each, other);
			}
	return {
		top: at.get(modules) ?? new Map<string, Found>(),
		all: pending.map(({ found }) => found)
	};
});

/**
 * Each package's folder name. Packages that name each other in a circle are named together: by all their contents, and by
 * the folders of what the circle names outside itself.
 */
const named = (all: readonly Found[]) => {
	const folders = new Map<Found, string>(),
		order = new Map<Found, number>(),
		low = new Map<Found, number>(),
		stack: Found[] = [];
	const key = ({ name, content }: Found) => `${name}\0${content}`;
	const visit = (found: Found): void => {
		const index = order.size;
		order.set(found, index);
		low.set(found, index);
		stack.push(found);
		for (const other of found.needs.values()) {
			if (!order.has(other)) visit(other);
			// one that already has its folder is outside this circle
			if (!folders.has(other))
				low.set(found, Math.min(low.get(found) ?? index, low.get(other) ?? index));
		}
		if (low.get(found) !== index) return;
		const circle = stack.splice(stack.indexOf(found));
		const said = circle
			.map((one) =>
				[
					key(one),
					...[...one.needs]
						.map(([name, other]) => `${name}=${folders.get(other) ?? key(other)}`)
						.sort()
				].join('\0')
			)
			.sort()
			.join('\n');
		for (const one of circle)
			folders.set(
				one,
				createHash('sha256')
					.update(`${key(one)}\n${said}`)
					.digest('hex')
					.slice(0, 32)
			);
	};
	for (const found of all) if (!order.has(found)) visit(found);
	return folders;
};

/** Files whole or not at all: another process may be making the same one. */
const appears = async (path: string, make: (at: string) => Promise<unknown>) => {
	if (existsSync(path)) return;
	const next = `${path}.${randomUUID()}`;
	try {
		await make(next);
		await rename(next, path);
	} catch (cause) {
		await rm(next, { recursive: true, force: true });
		if (!existsSync(path)) throw cause;
	}
};
const fill = (found: Found, folders: ReadonlyMap<Found, string>) => async (folder: string) => {
	const own = join(folder, 'node_modules', found.name);
	for (const [rel, text] of found.files) {
		const to = join(own, rel);
		await mkdir(dirname(to), { recursive: true });
		if (text === undefined) await copyFile(join(found.dir, rel), to, constants.COPYFILE_FICLONE);
		else await writeFile(to, text);
	}
	for (const [name, other] of found.needs) {
		const link = join(folder, 'node_modules', name),
			target = join(dirname(folder), folders.get(other) ?? '', 'node_modules', name);
		await mkdir(dirname(link), { recursive: true });
		await symlink(relative(dirname(link), target), link);
	}
};

/** Files the packages installed in `modules` into `store`, those it lacks only.
 * When `roots` is given, only those top-level packages and their transitive dependencies are filed. */
export const filePackages = Effect.fnUntraced(function* (
	modules: string,
	store: string,
	roots?: readonly string[]
): Effect.fn.Return<PackageSet, TypingError> {
	const { top, all } = yield* walked(modules, roots),
		folders = named(all),
		reached = new Set<Found>();
	const reach = (found: Found): void => {
		if (reached.has(found)) return;
		reached.add(found);
		for (const other of found.needs.values()) reach(other);
	};
	for (const found of top.values()) reach(found);
	yield* Effect.tryPromise({ try: () => mkdir(store, { recursive: true }), catch: typingFailed });
	yield* Effect.forEach(
		reached,
		(found) =>
			Effect.tryPromise({
				try: () => appears(join(store, folders.get(found) ?? ''), fill(found, folders)),
				catch: typingFailed
			}),
		{ concurrency: AT_ONCE, discard: true }
	);
	return {
		names: Object.fromEntries(
			[...top].map(([name, found]) => [name, folders.get(found) ?? '']).sort()
		),
		folders: [...new Set([...reached].map((found) => folders.get(found) ?? ''))].sort()
	};
});

const FOLDER = /^[0-9a-f]{32}$/;

/** The modules a package exports, when `message` is of an import that names none of them. */
export const modulesOf = (
	store: string,
	names: PackageSet['names'],
	message: string
): readonly string[] => {
	const name = /Cannot find module '((?:@[^/']+\/)?[^/']+)/.exec(message)?.[1] ?? '',
		folder = Object.hasOwn(names, name) ? names[name] : undefined;
	if (typeof folder !== 'string' || !FOLDER.test(folder)) return [];
	let text: string;
	try {
		text = readFileSync(join(store, folder, 'node_modules', name, 'package.json'), 'utf8');
	} catch (error) {
		if (Predicate.hasProperty(error, 'code') && error.code === 'ENOENT') return [];
		throw error;
	}
	const { exports = null } = Schema.decodeUnknownSync(Manifest)(text);
	return Predicate.isObject(exports)
		? Object.keys(exports)
				.filter((key) => key.startsWith('.') && !key.includes('*') && !key.endsWith('.css'))
				.map((key) => `${name}${key.slice(1)}`)
		: [];
};
