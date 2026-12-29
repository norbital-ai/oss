/// <reference types="node" />
// The platform layer ("Sharing package code in memory"): the browser code of Fuselage's shell and page entries, ui,
// svelte, effect and the packages they pin, built with no workspace input at all. Every artifact on one Fuselage
// release carries the same `assets/platform/**` byte for byte, so the CAS, a host's byte cache and a browser's cache
// hold one copy. A workspace's own build imports every module the layer exposes (an entry, its exports kept exactly)
// from there, and bundles only its own code and the packages it added.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';
import { Effect, FileSystem, Option, Schema } from 'effect';
import { parseAst, type InlineConfig, type Plugin, type Rolldown } from 'vite';
import { EDITOR_SINGLETONS } from '../editor-dependencies.ts';
import { tree } from '@norbital-ai/fuselage/artifact';
import { sha256_hex } from '@norbital-ai/store';
import { cachedSvelte } from './svelte-cache.ts';
import { FUSELAGE, FUSELAGE_PACKAGE, EXT } from '../fuselage.ts';

export const SHELL = join(FUSELAGE, 'shell');
const MOUNT = join(SHELL, `mount${EXT}`);
/** Where the layer's chunks sit in a client build, beside the workspace's own `assets/*`. */
export const PLATFORM = 'assets/platform';

/** Fuselage's browser entries: the shell, `@norbital-ai/fuselage` and its client subpaths. */
const ENTRIES = ['shell/mount', 'index', 'page/index', 'decl/errors', 'protocol/index'];
/** Bare specifiers the layer exposes, resolved as the shell resolves them, else as ui does; one a release lacks is left out. */
const SPECIFIERS = [
	...['', '/layout', '/brand', '/behaviors', '/effect'].map((sub) => `@norbital-ai/ui${sub}`),
	...[
		'',
		'/animate',
		'/attachments',
		'/easing',
		'/events',
		'/motion',
		'/reactivity',
		'/reactivity/window',
		'/store',
		'/transition',
		'/internal/client',
		'/internal/disclose-version',
		'/internal/flags/async',
		'/internal/flags/tracing'
	].map((sub) => `svelte${sub}`),
	'@iconify/svelte',
	'@internationalized/date',
	'marked',
	'fflate',
	...EDITOR_SINGLETONS
];

/** Specifiers whose named imports may be rewritten to their defining modules. */
const REWRITABLE_SPECIFIER =
	/^(?:@norbital-ai\/(?:ui|host-api|store)(?:\/[a-z-]+)?|effect(?:\/[a-z]+)?|\.\.?\/[^"']+\.js)$/;
/** Side-effect-free first-party packages whose empty `import {} from …` (type-only remnants) can be elided. */
const SIDE_EFFECT_FREE_SPECIFIER =
	/^(?:@norbital-ai\/(?:ui|host-api|store)(?:\/[a-z-]+)?|effect(?:\/[a-z]+)?)$/;

type AstProgram = ReturnType<typeof parseAst>;
type AstStatement = AstProgram['body'][number];
type AstBindingPattern = Extract<
	AstStatement,
	{ readonly type: 'VariableDeclaration' }
>['declarations'][number]['id'];
type AstPattern = NonNullable<
	Extract<AstBindingPattern, { readonly type: 'ArrayPattern' }>['elements'][number]
>;
type AstNameNode =
	| { readonly type: 'Identifier'; readonly name: string }
	| { readonly type: 'Literal'; readonly value: unknown };

const astName = (node: AstNameNode): string =>
	node.type === 'Identifier' ? node.name : String(node.value);

const collectBoundNames = (pattern: AstPattern, out: Set<string>): void => {
	switch (pattern.type) {
		case 'Identifier':
			out.add(pattern.name);
			return;
		case 'AssignmentPattern':
			collectBoundNames(pattern.left, out);
			return;
		case 'RestElement':
			collectBoundNames(pattern.argument, out);
			return;
		case 'ArrayPattern':
			for (const element of pattern.elements) if (element !== null) collectBoundNames(element, out);
			return;
		case 'ObjectPattern':
			for (const prop of pattern.properties)
				if (prop.type === 'RestElement') collectBoundNames(prop.argument, out);
				else collectBoundNames(prop.value, out);
			return;
	}
};

/**
 * What a module re-exports by name (the module it comes from and the binding there, `*` a namespace), the modules it
 * re-exports wholesale (`export * from`), and the bindings it declares locally — parsed via Rollup/Rolldown's ESTree AST.
 */
const reexports = (file: string) => {
	const names = new Map<string, Readonly<{ from: string; name: string }>>();
	const stars: string[] = [];
	const declared = new Set<string>();
	const ast = parseAst(readFileSync(file, 'utf8'));
	for (const node of ast.body) {
		if (node.type === 'ExportAllDeclaration') {
			const from = node.source.value;
			if (!from.startsWith('.')) continue;
			const resolved = join(dirname(file), from);
			if (node.exported !== null) names.set(astName(node.exported), { from: resolved, name: '*' });
			else stars.push(resolved);
		} else if (node.type === 'ExportNamedDeclaration') {
			if (node.source !== null) {
				const from = node.source.value;
				if (!from.startsWith('.')) continue;
				const resolved = join(dirname(file), from);
				for (const spec of node.specifiers)
					names.set(astName(spec.exported), { from: resolved, name: astName(spec.local) });
			} else {
				if (node.declaration !== null) {
					if (node.declaration.type === 'VariableDeclaration') {
						for (const decl of node.declaration.declarations) collectBoundNames(decl.id, declared);
					} else if (
						(node.declaration.type === 'FunctionDeclaration' ||
							node.declaration.type === 'ClassDeclaration') &&
						node.declaration.id !== null
					) {
						declared.add(node.declaration.id.name);
					}
				}
				for (const spec of node.specifiers) declared.add(astName(spec.exported));
			}
		}
	}
	return { names, stars, declared };
};
type Seen = Map<string, ReturnType<typeof reexports>>;
const origin = (
	file: string,
	name: string,
	seen: Seen
): Readonly<{ file: string; name: string }> | undefined => {
	// a type-only module a package names by its `.js` path need not exist: nothing is re-exported through it
	if (!file.endsWith('.js') || !existsSync(file)) return undefined;
	let module = seen.get(file);
	if (module === undefined) seen.set(file, (module = reexports(file)));
	const next = module.names.get(name);
	if (next !== undefined)
		return next.name === '*'
			? { file: next.from, name: '*' }
			: (origin(next.from, next.name, seen) ?? { file: next.from, name: next.name });
	if (module.declared.has(name)) return { file, name };
	for (const star of module.stars) {
		const found = origin(star, name, seen);
		if (found !== undefined) return found;
	}
	return undefined;
};
/** The module that defines `name` behind the barrel `file`, and its name there; a binding found nowhere stays the barrel's. */
export const barrelOrigin = (
	file: string,
	name: string,
	seen: Seen = new Map()
): Readonly<{ file: string; name: string }> => origin(file, name, seen) ?? { file, name };
/** Every concrete defining module re-exported by a barrel `.js` file (used to emit granular `@norbital-ai/ui` chunks). */
const barrelLeaves = (
	file: string,
	seen: Seen = new Map(),
	visited = new Set<string>()
): string[] => {
	if (!file.endsWith('.js') || !existsSync(file) || visited.has(file)) return [];
	visited.add(file);
	let module = seen.get(file);
	if (module === undefined) seen.set(file, (module = reexports(file)));
	const out = new Set<string>();
	for (const [, target] of module.names) {
		const resolved =
			target.name === '*'
				? target.from
				: (origin(target.from, target.name, seen)?.file ?? target.from);
		if (existsSync(resolved)) out.add(resolved);
	}
	for (const star of module.stars)
		for (const leaf of barrelLeaves(star, seen, visited)) out.add(leaf);
	return [...out];
};
const mountRequire = createRequire(MOUNT);
/**
 * Rewrites named imports from barrel entries to their defining modules so startup and workspace pages load only the
 * modules they use. When `allowed` is provided (workspace builds), only bindings whose defining module is present in
 * the platform layer are rewritten, guaranteeing shared singleton chunks with zero duplication.
 */
export const directImports = (allowed?: ReadonlyMap<string, string>): Plugin => {
	const barrels: Seen = new Map();
	const barrelPath = new Map<string, string | null>();
	const resolveBarrel = (specifier: string): string | undefined => {
		if (!specifier.startsWith('@norbital-ai/ui')) return undefined;
		let cached = barrelPath.get(specifier);
		if (cached === undefined) {
			try {
				cached = mountRequire.resolve(specifier);
			} catch {
				cached = null;
			}
			barrelPath.set(specifier, cached);
		}
		return cached ?? undefined;
	};
	return {
		name: 'fuselage:direct-imports',
		enforce: 'post',
		// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
		async transform(code, id) {
			if (!id.startsWith('/') || !code.includes('import')) return null;
			let ast: AstProgram;
			try {
				ast = this.parse(code);
			} catch {
				// Non-JS modules (CSS, JSON, assets) reach post-transform; leave them untouched.
				return null;
			}
			const edits: {
				readonly start: number;
				readonly end: number;
				readonly replacement: string;
			}[] = [];
			for (const node of ast.body) {
				if (node.type !== 'ImportDeclaration') continue;
				const specifier = node.source.value;
				if (node.specifiers.length === 0) {
					if (
						SIDE_EFFECT_FREE_SPECIFIER.test(specifier) &&
						code.slice(node.start, node.source.start).includes('{')
					)
						edits.push({ start: node.start, end: node.end, replacement: '' });
					continue;
				}
				if (
					!REWRITABLE_SPECIFIER.test(specifier) ||
					!node.specifiers.every((spec) => spec.type === 'ImportSpecifier')
				)
					continue;
				const target =
					allowed !== undefined
						? resolveBarrel(specifier)
						: specifier.startsWith('.')
							? join(dirname(id), specifier)
							: (await this.resolve(specifier, id))?.id;
				if (target === undefined) continue;
				const rewritten: string[] = [];
				const kept: string[] = [];
				let changed = false;
				for (const spec of node.specifiers) {
					if (spec.type !== 'ImportSpecifier') continue;
					const imported = astName(spec.imported);
					const local = spec.local.name;
					const at = barrelOrigin(target, imported, barrels);
					if (at.file !== target && (allowed === undefined || allowed.has(at.file))) {
						changed = true;
						rewritten.push(
							at.name === '*'
								? `import * as ${local} from ${JSON.stringify(at.file)};`
								: `import { ${at.name} as ${local} } from ${JSON.stringify(at.file)};`
						);
					} else {
						kept.push(imported === local ? imported : `${imported} as ${local}`);
					}
				}
				if (!changed) continue;
				if (kept.length > 0)
					rewritten.push(`import { ${kept.join(', ')} } from ${JSON.stringify(specifier)};`);
				edits.push({ start: node.start, end: node.end, replacement: rewritten.join('\n') });
			}
			if (edits.length === 0) return null;
			let out = '';
			let cursor = 0;
			for (const edit of edits) {
				out += code.slice(cursor, edit.start) + edit.replacement;
				cursor = edit.end;
			}
			out += code.slice(cursor);
			return out === code ? null : { code: out, map: null };
		}
	};
};

/**
 * An effect module two copies could not share: it holds state at its top level (a `let`, a weak map or set, an empty
 * map or set — a cache) or exports a value compared by identity (a `Symbol()`, `{}` or an instance). A copy of any other
 * module is safe; a table built from constants (`new Set([...])`) is copied with it.
 */
const hasSharedState = (code: string): boolean => {
	const ast = parseAst(code);
	for (const stmt of ast.body) {
		const exported = stmt.type === 'ExportNamedDeclaration';
		const decl = exported ? stmt.declaration : stmt;
		if (decl === null || decl.type !== 'VariableDeclaration') continue;
		if (decl.kind === 'let') return true;
		if (decl.kind !== 'const') continue;
		for (const declarator of decl.declarations) {
			const init = declarator.init;
			if (init === null) continue;
			if (init.type === 'NewExpression' && init.callee.type === 'Identifier') {
				const name = init.callee.name;
				if (name === 'WeakMap' || name === 'WeakSet') return true;
				if ((name === 'Map' || name === 'Set') && init.arguments.length === 0) return true;
				if (exported && /^[A-Z]/.test(name)) return true;
			}
			if (exported) {
				if (
					init.type === 'CallExpression' &&
					init.callee.type === 'Identifier' &&
					init.callee.name === 'Symbol'
				)
					return true;
				if (init.type === 'ObjectExpression' && init.properties.length === 0) return true;
			}
		}
	}
	return false;
};

/** One svelte and one ui, the shell's: a package that would resolve its own copy reaches the shell's instead. */
export const shellRuntime = (id: string, importer: string | undefined) =>
	(id === 'svelte' ||
		id.startsWith('svelte/') ||
		id === '@norbital-ai/ui' ||
		id.startsWith('@norbital-ai/ui/')) &&
	importer !== undefined &&
	!importer.startsWith(SHELL);

export function lucideNames(sources: readonly string[]): string[] {
	const names = new Set<string>();
	for (const source of sources)
		for (const [, name] of source.matchAll(/lucide:([a-z0-9]+(?:-[a-z0-9]+)*)/g))
			if (name !== undefined) names.add(name);
	return [...names].sort();
}

const PlatformChunk = Schema.Struct({
	fileName: Schema.String,
	imports: Schema.Array(Schema.String),
	dynamicImports: Schema.Array(Schema.String)
});
export type PlatformChunk = typeof PlatformChunk.Type;
export type PlatformLayer = {
	/** A module the layer exposes, by its resolved id → the import a workspace chunk under `assets/` writes for it. */
	readonly modules: ReadonlyMap<string, string>;
	/** Every chunk of the layer by file name, for the workspace's initial module graph. */
	readonly chunks: ReadonlyMap<string, PlatformChunk>;
	readonly css: readonly string[];
	/** Subset of `css` imported by the static startup graph; lazy chunks load the rest on demand. */
	readonly startupCss: readonly string[];
	/** Literal Lucide references from the shared client chunks, collected once per toolchain. */
	readonly icons: readonly string[];
};

const CachedPlatform = Schema.fromJsonString(
	Schema.Struct({
		key: Schema.String,
		modules: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
		chunks: Schema.Array(PlatformChunk),
		css: Schema.Array(Schema.String),
		/** Subset of `css` the static startup graph imports. */
		startupCss: Schema.Array(Schema.String),
		icons: Schema.Array(Schema.String),
		/** Each file by its digest (`*.map` left out, as a tree's hash leaves it): a build hashes the layer unread. */
		digests: Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
	})
);
const heldLayer = (held: typeof CachedPlatform.Type): PlatformLayer => ({
	modules: new Map(held.modules),
	chunks: new Map(held.chunks.map((chunk) => [chunk.fileName, chunk])),
	css: held.css,
	icons: held.icons,
	startupCss: held.startupCss
});
export type PreparedLayer = Readonly<{
	layer: PlatformLayer;
	digests: readonly (readonly [file: string, hex: string])[];
}>;
/**
 * A layer `fuselage platform` wrote. A host holds one per package graph and mounts it read-only into every build on that
 * graph, so no build builds, copies or hashes it: the bundle a build leaves lacks `assets/platform/**` until its host
 * adds those files, and every digest already covers them (`layerLines`).
 */
export const preparedLayer = Effect.fn('fuselage.preparedLayer')(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	const held = yield* fs
		.readFileString(join(dir, 'layer.json'))
		.pipe(Effect.flatMap(Schema.decodeUnknownEffect(CachedPlatform)));
	return { layer: heldLayer(held), digests: held.digests } satisfies PreparedLayer;
});
/** The prepared layer's `memoTreeHash` lines, for a tree holding the client at `at`. */
export const layerLines = (prepared: PreparedLayer | undefined, at: string) =>
	prepared?.digests.map(([file, hex]) => `${join(at, PLATFORM, file)}\0${hex}`) ?? [];

/** Private to the workspace: pages always build through their import boundary. */
export const cachedPlatformLayer = Effect.fn('fuselage.cachedPlatformLayer')(function* <E, R>(
	cache: string,
	key: string,
	out: string,
	build: Effect.Effect<PlatformLayer, E, R>
) {
	const fs = yield* FileSystem.FileSystem;
	const metadata = join(cache, 'layer.json'),
		files = join(cache, 'files');
	const held = yield* fs
		.readFileString(metadata)
		.pipe(Effect.flatMap(Schema.decodeUnknownEffect(CachedPlatform)), Effect.option);
	if (Option.isSome(held) && held.value.key === key && (yield* fs.exists(files))) {
		yield* fs.copy(files, join(out, PLATFORM), { overwrite: true });
		return heldLayer(held.value);
	}
	const layer = yield* build;
	yield* fs.makeDirectory(cache, { recursive: true });
	// An interrupted refresh must not leave old metadata describing a partial copy.
	yield* fs.remove(metadata, { force: true });
	yield* fs.remove(files, { recursive: true, force: true });
	yield* fs.copy(join(out, PLATFORM), files);
	const digests: [string, string][] = [];
	for (const file of yield* tree(files))
		if (!file.endsWith('.map'))
			digests.push([file, sha256_hex(yield* fs.readFile(join(files, file)))]);
	const temporary = `${metadata}.${process.pid}`;
	yield* fs.writeFileString(
		temporary,
		yield* Schema.encodeEffect(CachedPlatform)({
			key,
			modules: [...layer.modules],
			chunks: [...layer.chunks.values()],
			css: [...layer.css],
			startupCss: [...layer.startupCss],
			icons: [...layer.icons],
			digests
		})
	);
	yield* fs.rename(temporary, metadata);
	return layer;
});

/**
 * The layer's build into `out` (emptied first): rooted at Fuselage's own package, with no workspace env, PostCSS or
 * public directory, no defines and no Tailwind, so nothing of the building workspace or host reaches its bytes.
 */
export const platformConfig = Effect.fn('fuselage.platformConfig')(function* (
	out: string,
	cache: string,
	specifiers: Map<string, string>
) {
	const fs = yield* FileSystem.FileSystem;
	// each effect module two copies could not share is an entry kept whole: every copy of another module a consumer
	// bundles (the shell's, a workspace page's) reaches that one state through the layer. Every other module is
	// tree-shaken by whoever imports it, so the shell carries only the effect code it calls.
	const effect = dirname(createRequire(import.meta.url).resolve('effect'));
	const modules: string[] = [];
	for (const file of (yield* fs.readDirectory(effect, { recursive: true })).sort())
		if (
			file.endsWith('.js') &&
			(file.startsWith('internal/') || !file.includes('/')) &&
			hasSharedState(yield* fs.readFileString(join(effect, file)))
		)
			modules.push(join(effect, file));
	for (const id of modules) {
		const sub = posix.relative(effect, id).replace(/\.js$/, '');
		specifiers.set(sub === 'index' ? 'effect' : `effect/${sub}`, id);
	}
	const startup = new Set<string>();
	const entries: Plugin = {
		name: 'fuselage:platform',
		enforce: 'pre',
		// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
		async resolveId(id, importer) {
			return shellRuntime(id, importer) ? this.resolve(id, MOUNT, { skipSelf: true }) : null;
		},
		// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
		async buildStart() {
			// a package this install lacks resolves to null and is left out of the layer (its importers bundle it)
			const find = (specifier: string, importer: string) => this.resolve(specifier, importer);
			const ui = await find('@norbital-ai/ui', MOUNT);
			const ids = new Set<string>();
			for (const specifier of SPECIFIERS) {
				const resolved =
					(await find(specifier, MOUNT)) ?? (ui === null ? null : await find(specifier, ui.id));
				if (resolved !== null && !resolved.external) {
					ids.add(resolved.id);
					specifiers.set(specifier, resolved.id);
					if (specifier === '@norbital-ai/ui' || specifier.startsWith('@norbital-ai/ui/')) {
						for (const leaf of barrelLeaves(resolved.id)) ids.add(leaf);
					}
				}
			}
			for (const id of [...ids].sort()) this.emitFile({ type: 'chunk', id });
		},
		buildEnd(error) {
			if (error) return;
			// Keep the shell's static dependency graph together, without pulling in feature chunks
			// or other platform entries. Keep the entry facades for workspace imports.
			const pending = [MOUNT];
			while (pending.length > 0) {
				const id = pending.pop();
				if (id === undefined || startup.has(id)) continue;
				const module = this.getModuleInfo(id);
				if (module === null) continue;
				startup.add(id);
				pending.push(...module.importedIds);
			}
		}
	};
	const config: InlineConfig = {
		configFile: false,
		logLevel: 'silent',
		root: yield* fs.realPath(FUSELAGE_PACKAGE),
		base: './',
		envDir: false,
		publicDir: false,
		cacheDir: join(cache, 'vite'),
		css: { postcss: {} },
		plugins: [
			entries,
			directImports(),
			// a scoped class hashes the component's CSS, not its absolute path, which differs per install
			cachedSvelte(
				{
					configFile: false,
					compilerOptions: { cssHash: ({ hash, css }) => `svelte-${hash(css)}` }
				},
				join(cache, 'svelte')
			)
		],
		build: {
			outDir: out,
			emptyOutDir: true,
			assetsDir: PLATFORM,
			// Workspace pages import platform chunks as externals, so Vite's page preloader never sees
			// per-chunk platform CSS sidecars (Map, Split, charts, editor). Emit one cached stylesheet.
			cssCodeSplit: false,
			sourcemap: false,
			rolldownOptions: {
				input: [...ENTRIES.map((path) => join(FUSELAGE, `${path}${EXT}`)), ...modules],
				preserveEntrySignatures: 'strict',
				output: {
					// Keep the startup graph consolidated into minimal stable chunks without micro-chunk waterfalls.
					strictExecutionOrder: true,
					codeSplitting: {
						groups: [{ name: 'shell', test: (id) => startup.has(id) }]
					}
				}
			}
		}
	};
	return config;
});

/** What a workspace build reads of the layer's output. */
export const platformLayer = (
	built: Rolldown.RolldownOutput,
	specifiers: ReadonlyMap<string, string>
): PlatformLayer => {
	const chunks = built.output.filter((o): o is Rolldown.OutputChunk => o.type === 'chunk');
	const modules = new Map(
		chunks.flatMap((chunk) =>
			chunk.isEntry && chunk.facadeModuleId !== null
				? [[chunk.facadeModuleId, `./${posix.relative('assets', chunk.fileName)}`] as const]
				: []
		)
	);
	// Resolve bare imports before Vite's workspace-root dedupe can select a second runtime.
	for (const [specifier, resolved] of specifiers) {
		const shared = modules.get(resolved);
		if (shared !== undefined) modules.set(specifier, shared);
	}
	const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
	const allCss = built.output
		.filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'))
		.map((o) => o.fileName)
		.sort();
	const mountChunk = chunks.find((c) => c.isEntry && c.facadeModuleId === MOUNT);
	const startupCssSet = new Set<string>();
	if (mountChunk !== undefined) {
		const seen = new Set<string>();
		const stack = [mountChunk.fileName];
		while (stack.length > 0) {
			const file = stack.pop();
			if (file === undefined || seen.has(file)) continue;
			seen.add(file);
			const chunk = byFile.get(file);
			if (chunk === undefined) continue;
			const meta = 'viteMetadata' in chunk ? chunk.viteMetadata : undefined;
			if (
				meta !== undefined &&
				typeof meta === 'object' &&
				meta !== null &&
				'importedCss' in meta
			) {
				const imported = meta.importedCss;
				if (imported instanceof Set)
					for (const cssFile of imported)
						if (typeof cssFile === 'string') startupCssSet.add(cssFile);
			}
			for (const dep of chunk.imports) stack.push(dep);
		}
	}
	const startupCss = startupCssSet.size > 0 ? [...startupCssSet].sort() : allCss;
	return {
		modules,
		chunks: byFile,
		css: allCss,
		icons: lucideNames(chunks.map((chunk) => chunk.code)),
		startupCss
	};
};
