/// <reference types="node" />
// A workspace as TypeScript 7's API server (`tsc --api`, `@typescript/native`) reads it, for `fuselage check` and for a
// host's language service: source arrives as data through the server's virtual filesystem (nothing is checked out or
// written). Each workspace is a virtual root holding its text files, `.svelte` components as svelte2tsx shadows, and
// `node_modules` mapped onto the host's package store at its canonical paths, so workspaces on the same packages share
// parsed dependency files. This module owns that mapping and the whole-program check; the host owns processes and answers.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Diagnostic, DiagnosticCategory, Project } from '@typescript/native/unstable/async';
import type { SourceFile } from '@typescript/native/unstable/ast';
import { Duration, Effect, Hash, Predicate, Schema } from 'effect';
import { componentOf, redirectOf, redirectText, shadow, shims, type Shadow } from './svelte.ts';

/** An editor's position: workspace-relative path, 1-based line and column. A dependency's path is `node_modules/…`. */
export type LangPosition = {
	readonly path: string;
	readonly line: number;
	readonly column: number;
};
/** A TypeScript language-service diagnostic positioned in a workspace file or dependency. */
export type LangDiagnostic = LangPosition & {
	readonly code: number;
	readonly category: 'error' | 'warning' | 'suggestion' | 'message';
	readonly message: string;
};

const ROOTS = '/__norbital_lang';
const SHIMS = 'node_modules/.svelte2tsx-language-server-files';
const CONFIG = 'tsconfig.lang.json';
const SCRIPT_CONFIG = 'tsconfig.script.json';
const MODULES_CONFIG = 'tsconfig.modules.json';
export const PROBE = '.norbital/lang-probe.ts';
export const SCRIPT = '.norbital/code-mode-script.ts';
export const SCOPE_DTS = '.norbital/code-mode-scope.d.ts';
export const PRIVATE_PREFIX = '.norbital/private/';
const EMPTY = 'export {};\n';
const DIAGNOSTICS = 500;
const SYNTHETIC_FILES = new Set([PROBE, SCRIPT, SCOPE_DTS]);
const isSyntheticRel = (rel: string): boolean =>
	SYNTHETIC_FILES.has(rel) || rel.startsWith(PRIVATE_PREFIX);

const DEFAULT_TSCONFIG = JSON.stringify({
	compilerOptions: {
		target: 'ES2024',
		module: 'ESNext',
		moduleResolution: 'bundler',
		strict: true,
		skipLibCheck: true,
		noEmit: true
	}
});

// ── a workspace held in a process: its virtual root ──

/** A workspace held in a TypeScript API server process: its virtual root, source files, Svelte shadows, directory index and lifecycle state. */
export type Held = {
	readonly tenant: string;
	readonly key: string;
	readonly root: string;
	readonly config: string;
	readonly scriptConfig: string;
	readonly modulesConfig: string;
	files: ReadonlyMap<string, string>;
	modules: string | undefined;
	/** Component path → its shadow. */
	shadows: Map<string, Shadow>;
	/** Absolute path → text: shadows, redirects, shims, the configs, probe and script files. */
	virtual: Map<string, string>;
	/** Directory → its entries, as the server lists them (components as their shadows). */
	entries: Map<string, { files: Set<string>; directories: Set<string> }>;
	/** Lowercased absolute path → as served: a case-insensitive host hands back canonical (lowercased) paths. */
	lower: Map<string, string>;
	open: boolean;
	scriptOpen: boolean;
	modulesOpen: boolean;
	usedAt: number;
};

export const root_of = (key: string) =>
	`${ROOTS}/${
		key
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.slice(0, 40) || 'w'
	}-${(Hash.string(key) >>> 0).toString(36)}`;
const parentOf = (rel: string) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));

/** Rebuilds `held` for `files`, returning what the server must re-read. */
export function refresh(
	held: Held,
	files: ReadonlyMap<string, string>,
	modules: string | undefined,
	probe: string | undefined,
	extraVirtual?: ReadonlyMap<string, string>
): { changed: string[]; created: string[]; deleted: string[] } | { invalidateAll: true } {
	const abs = (rel: string) => `${held.root}/${rel}`;
	const before = held.virtual,
		old = held.files;
	const shadows = new Map<string, Shadow>();
	for (const [rel, text] of files)
		if (rel.endsWith('.svelte')) {
			const kept = held.shadows.get(rel);
			shadows.set(rel, kept !== undefined && old.get(rel) === text ? kept : shadow(abs(rel), text));
		}
	const virtual = new Map<string, string>();
	for (const [rel, s] of shadows) {
		virtual.set(s.path, s.code);
		virtual.set(redirectOf(abs(rel)), redirectText(abs(rel), s.ts));
	}
	const html = modules !== undefined && existsSync(join(modules, 'svelte', 'svelte-html.d.ts'));
	const shimFiles = shadows.size === 0 ? new Map<string, string>() : shims(html);
	for (const [name, text] of shimFiles) virtual.set(abs(`${SHIMS}/${name}`), text);
	virtual.set(abs(PROBE), probe ?? before.get(abs(PROBE)) ?? EMPTY);
	const prevScope = before.get(abs(SCOPE_DTS));
	if (prevScope !== undefined) virtual.set(abs(SCOPE_DTS), prevScope);
	const prevScript = before.get(abs(SCRIPT));
	if (prevScript !== undefined) virtual.set(abs(SCRIPT), prevScript);
	if (!files.has('tsconfig.json')) virtual.set(abs('tsconfig.json'), DEFAULT_TSCONFIG);
	const privateFiles: string[] = [];
	if (extraVirtual !== undefined) {
		for (const [rel, text] of extraVirtual) {
			virtual.set(abs(rel), text);
			if (rel.startsWith(PRIVATE_PREFIX)) privateFiles.push(abs(rel));
		}
	}
	const hasNames = files.has('.norbital/names.ts') || virtual.has(abs('.norbital/names.ts'));
	const hasFuselageDts =
		files.has('.norbital/fuselage.d.ts') || virtual.has(abs('.norbital/fuselage.d.ts'));
	const hasScopeDts = virtual.has(abs(SCOPE_DTS));
	const hasScript = virtual.has(abs(SCRIPT));
	virtual.set(
		held.config,
		JSON.stringify({
			extends: './tsconfig.json',
			compilerOptions: { allowArbitraryExtensions: true, noEmit: true },
			files: [
				...(hasNames ? [abs('.norbital/names.ts')] : []),
				...(shadows.size > 0 && html ? [abs('node_modules/svelte/svelte-html.d.ts')] : []),
				...[...shimFiles.keys()].map((name) => abs(`${SHIMS}/${name}`)),
				abs(PROBE)
			]
		})
	);
	virtual.set(
		held.scriptConfig,
		JSON.stringify({
			compilerOptions: {
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'bundler',
				strict: true,
				strictNullChecks: true,
				noImplicitAny: false,
				exactOptionalPropertyTypes: false,
				noUncheckedIndexedAccess: false,
				skipLibCheck: true,
				noEmit: true,
				lib: ['ES2024'],
				types: []
			},
			files: [
				...(hasNames ? [abs('.norbital/names.ts')] : []),
				...(hasFuselageDts ? [abs('.norbital/fuselage.d.ts')] : []),
				...(hasScopeDts ? [abs(SCOPE_DTS)] : []),
				...(hasScript ? [abs(SCRIPT)] : [])
			]
		})
	);
	virtual.set(
		held.modulesConfig,
		JSON.stringify({
			compilerOptions: {
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'bundler',
				allowImportingTsExtensions: true,
				noUncheckedSideEffectImports: true,
				strict: false,
				noImplicitAny: false,
				strictNullChecks: false,
				skipLibCheck: true,
				noEmit: true,
				lib: ['ES2024'],
				types: []
			},
			files: [...(hasScopeDts ? [abs(SCOPE_DTS)] : []), ...privateFiles]
		})
	);
	const entries = new Map<string, { files: Set<string>; directories: Set<string> }>();
	const entry = (dir: string) => {
		let at = entries.get(dir);
		if (at === undefined) {
			at = { files: new Set(), directories: new Set() };
			entries.set(dir, at);
			if (dir !== '') entry(parentOf(dir)).directories.add(dir.slice(dir.lastIndexOf('/') + 1));
		}
		return at;
	};
	entry('');
	if (modules !== undefined) entry('node_modules');
	const served = [
		...[...files.keys()].filter((rel) => !rel.endsWith('.svelte')),
		...[...virtual.keys()].map((path) => path.slice(held.root.length + 1))
	];
	for (const rel of served) entry(parentOf(rel)).files.add(rel.slice(rel.lastIndexOf('/') + 1));
	const lower = new Map(served.map((rel) => [abs(rel).toLowerCase(), abs(rel)]));

	const wasModules = held.modules;
	Object.assign(held, { files, modules, shadows, virtual, entries, lower });
	if (wasModules !== modules && (held.open || held.scriptOpen || held.modulesOpen))
		return { invalidateAll: true };
	const changed: string[] = [],
		created: string[] = [],
		deleted: string[] = [];
	for (const [rel, text] of files)
		if (!rel.endsWith('.svelte'))
			if (!old.has(rel)) created.push(abs(rel));
			else if (old.get(rel) !== text) changed.push(abs(rel));
	for (const rel of old.keys())
		if (!files.has(rel) && !rel.endsWith('.svelte')) deleted.push(abs(rel));
	for (const [path, text] of virtual)
		if (!before.has(path)) created.push(path);
		else if (before.get(path) !== text) changed.push(path);
	for (const path of before.keys()) if (!virtual.has(path)) deleted.push(path);
	return { changed, created, deleted };
}

const ABSENT_PATHS = 200_000;
/** Only virtual source, admitted package graphs and the compiler's standard library are readable. */
export function filesystem(roots: ReadonlyMap<string, Held>) {
	const packages = new Set<string>();
	const scannedModules = new Set<string>();
	const canonical = new Map<string, string>();
	/**
	 * Paths the package store does not hold. Module resolution asks after the same ones on every edit, and each answer
	 * blocks the host's serving thread.
	 */
	const absent = new Set<string>();
	const registerModules = (modulesDir: string): void => {
		const resolved = resolve(modulesDir);
		if (scannedModules.has(resolved)) return;
		scannedModules.add(resolved);
		packages.add(resolved);
		const addPackageDir = (entry: string) => {
			if (!existsSync(entry)) return;
			try {
				const real = realpathSync.native(entry);
				if (real.includes('/node_modules/')) return;
				if (existsSync(join(real, 'package.json'))) packages.add(real);
			} catch {
				// fuselage-check:allow empty-catch -- broken or unreadable package symlink under node_modules is skipped
			}
		};
		if (!existsSync(resolved)) return;
		try {
			for (const entry of readdirSync(resolved, { withFileTypes: true })) {
				if (entry.name.startsWith('.')) continue;
				const full = join(resolved, entry.name);
				if (entry.name.startsWith('@') && (entry.isDirectory() || entry.isSymbolicLink())) {
					if (!existsSync(full)) continue;
					try {
						for (const sub of readdirSync(full, { withFileTypes: true })) {
							if (sub.isSymbolicLink()) addPackageDir(join(full, sub.name));
						}
					} catch {
						// fuselage-check:allow empty-catch -- unreadable scope directory under node_modules is skipped
					}
				} else if (entry.isSymbolicLink()) {
					addPackageDir(full);
				}
			}
		} catch {
			// fuselage-check:allow empty-catch -- unreadable node_modules root is skipped
		}
	};
	const native = import.meta.resolve('@typescript/native/package.json');
	const compiler = [
		dirname(fileURLToPath(native)),
		// TypeScript ships its standard library alongside the platform binary.
		dirname(
			createRequire(native).resolve(
				`@typescript/typescript-${process.platform}-${process.arch}/package.json`
			)
		)
	];
	const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
	const isMissingFsError = (cause: unknown): boolean => {
		const code = Predicate.hasProperty(cause, 'code') ? cause.code : undefined;
		return code === 'ENOENT' || code === 'ENOTDIR';
	};
	/** Canonical installed dependencies remain readable; a package symlink cannot grant access outside node_modules. */
	const disk = (path: string): string | undefined => {
		path = resolve(path);
		const cached = canonical.get(path);
		if (cached !== undefined) return cached;
		if (absent.has(path)) return undefined;
		for (const held of roots.values())
			if (held.modules !== undefined) registerModules(held.modules);
		if (![...compiler, ...packages].some((root) => inside(path, root))) return;
		try {
			const real = realpathSync.native(path);
			if (compiler.some((root) => inside(real, root))) {
				canonical.set(path, real);
				return real;
			}
			const end = real.lastIndexOf('/node_modules/');
			if (end === -1) return [...packages].some((root) => inside(real, root)) ? real : undefined;
			packages.add(real.slice(0, end + '/node_modules'.length));
			canonical.set(path, real);
			return real;
		} catch (cause) {
			if (isMissingFsError(cause)) {
				if (absent.size >= ABSENT_PATHS) absent.clear();
				absent.add(path);
			} else {
				Effect.runSync(Effect.logWarning(`filesystem could not resolve ${path}`, cause));
			}
			return undefined;
		}
	};
	const read = (path: string) => {
		const real = disk(path);
		if (real === undefined) return null;
		try {
			return readFileSync(real, 'utf8');
		} catch (cause) {
			if (!isMissingFsError(cause))
				Effect.runSync(Effect.logWarning(`filesystem could not read ${real}`, cause));
			return null;
		}
	};
	const locate = (path: string) => {
		if (!path.startsWith(`${ROOTS}/`)) return undefined;
		const end = path.indexOf('/', ROOTS.length + 1);
		const held = roots.get(end === -1 ? path : path.slice(0, end));
		return { held, rel: end === -1 || held === undefined ? '' : path.slice(end + 1) };
	};
	/** A path under a root's `node_modules`, on the package store. */
	const store = (held: Held, rel: string) =>
		held.modules !== undefined &&
		(rel === 'node_modules' || rel.startsWith('node_modules/')) &&
		!held.virtual.has(`${held.root}/${rel}`) &&
		!held.entries.has(rel)
			? join(held.modules, rel.slice('node_modules'.length))
			: undefined;
	const stat = (path: string) => {
		try {
			const real = disk(path);
			return real === undefined ? undefined : statSync(real);
		} catch (cause) {
			if (!isMissingFsError(cause))
				Effect.runSync(Effect.logWarning(`filesystem could not stat ${path}`, cause));
			return undefined;
		}
	};
	return {
		readFile(path: string): string | null | undefined {
			// Svelte's ambient `declare module '*.svelte'` would shadow every component's shadow
			if (path.endsWith('/svelte/types/ambient.d.ts')) return '';
			const at = locate(path);
			// Trusted disk paths use the native reader; everything outside the allowlist fails closed.
			if (at === undefined) return disk(path) === undefined ? null : undefined;
			if (at.held === undefined) return null;
			const text = at.held.virtual.get(path) ?? at.held.files.get(at.rel);
			if (text !== undefined) return text;
			const real = store(at.held, at.rel);
			if (real === undefined) return null;
			return read(real);
		},
		fileExists(path: string): boolean | undefined {
			const at = locate(path);
			if (at === undefined) return disk(path) === undefined ? false : undefined;
			if (at.held === undefined) return false;
			if (at.held.virtual.has(path) || at.held.files.has(at.rel)) return true;
			const real = store(at.held, at.rel);
			return real !== undefined && (stat(real)?.isFile() ?? false);
		},
		directoryExists(path: string): boolean | undefined {
			const at = locate(path);
			if (at === undefined) return disk(path) === undefined ? false : undefined;
			if (at.held === undefined) return path === ROOTS;
			if (at.held.entries.has(at.rel)) return true;
			const real = store(at.held, at.rel);
			return real !== undefined && (stat(real)?.isDirectory() ?? false);
		},
		getAccessibleEntries(path: string): { files: string[]; directories: string[] } | undefined {
			const at = locate(path);
			if (at === undefined)
				return disk(path) === undefined ? { files: [], directories: [] } : undefined;
			if (at.held === undefined) return { files: [], directories: [] };
			const own = at.held.entries.get(at.rel);
			const real =
				store(at.held, at.rel) ?? (at.rel === 'node_modules' ? at.held.modules : undefined);
			const files = new Set(own?.files),
				directories = new Set(own?.directories);
			if (real !== undefined && disk(real) !== undefined)
				try {
					for (const e of readdirSync(real, { withFileTypes: true })) {
						const kind = e.isSymbolicLink() ? stat(join(real, e.name)) : e;
						if (kind?.isFile()) files.add(e.name);
						else if (kind?.isDirectory()) directories.add(e.name);
					}
				} catch (cause) {
					if (!isMissingFsError(cause))
						Effect.runSync(Effect.logWarning(`filesystem could not list ${real}`, cause));
				}
			return { files: [...files], directories: [...directories] };
		},
		realpath(path: string): string | undefined {
			const at = locate(path);
			if (at?.held === undefined) return at === undefined ? (disk(path) ?? path) : path;
			const real = store(at.held, at.rel);
			if (real === undefined) return path;
			return disk(real) ?? path;
		}
	};
}

/** A fresh holder for `key`'s workspace, not yet open in any process. */
export const holder = (tenant: string, key: string): Held => {
	const root = root_of(key);
	return {
		tenant,
		key,
		root,
		config: `${root}/${CONFIG}`,
		scriptConfig: `${root}/${SCRIPT_CONFIG}`,
		modulesConfig: `${root}/${MODULES_CONFIG}`,
		files: new Map(),
		modules: undefined,
		shadows: new Map(),
		virtual: new Map(),
		entries: new Map(),
		lower: new Map(),
		open: false,
		scriptOpen: false,
		modulesOpen: false,
		usedAt: Date.now()
	};
};

/** A position → its file as the server holds it (a component's shadow) and offset; `null` inside generated markup. */
export const offset_in = (
	held: Held,
	at: LangPosition
): { file: string; offset: number } | null | undefined => {
	const text = held.files.get(at.path);
	if (text === undefined) return undefined;
	const lines = text.split('\n');
	const line = Math.min(Math.max(1, at.line), lines.length);
	const offset =
		lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0) +
		Math.min(Math.max(0, at.column - 1), (lines[line - 1] ?? '').length);
	const sh = held.shadows.get(at.path);
	if (sh === undefined) return { file: `${held.root}/${at.path}`, offset };
	const generated = sh.toGenerated(offset);
	return generated === undefined ? null : { file: sh.path, offset: generated };
};
const lineColumn = (text: string, offset: number) => {
	const before = text.slice(0, offset).split('\n');
	return { line: before.length, column: (before.at(-1) ?? '').length + 1 };
};
// The checker loads on first use: importing `@norbital-ai/host-api/node` must not start TypeScript.
let native: Promise<typeof import('@typescript/native/unstable/async')> | undefined;
const typescript = () => (native ??= import('@typescript/native/unstable/async'));
const categoryOf = (
	categories: typeof DiagnosticCategory,
	c: DiagnosticCategory
): LangDiagnostic['category'] =>
	c === categories.Error
		? 'error'
		: c === categories.Warning
			? 'warning'
			: c === categories.Suggestion
				? 'suggestion'
				: 'message';
const messageOf = (d: Diagnostic, depth = 0): string =>
	[
		d.text,
		...(d.messageChain ?? []).map((m) => `\n${'  '.repeat(depth + 1)}${messageOf(m, depth + 1)}`)
	].join('');
/** Unused-declaration and unreachable-code diagnostics: in generated markup they name svelte2tsx's own scaffolding. */
const SCAFFOLD_ONLY = new Set([6133, 6192, 6196, 6198, 6199, 6205, 7027, 7028]);
/** What one request sees: its project and how to turn the server's paths and offsets back into the editor's. */
export function view(project: Project, held: Held) {
	const sources = new Map<string, Promise<SourceFile | undefined>>();
	const source = (path: string) => {
		let sf = sources.get(path);
		if (sf === undefined) {
			sf = project.program.getSourceFile(path);
			sources.set(path, sf);
		}
		return sf;
	};
	/**
	 * A server path and offset as an editor position; `undefined` in generated code, unless `near`: a diagnostic in a
	 * component's generated markup then lands on the nearest mapped code before it (the tag it checks).
	 */
	const position = async (path: string, offset: number, near = false): Promise<LangPosition | undefined> => {
		const served = held.lower.get(path.toLowerCase()) ?? path;
		if (served.startsWith(`${held.root}/`)) {
			const rel = served.slice(held.root.length + 1),
				component = componentOf(rel);
			if (component !== undefined) {
				const sh = held.shadows.get(component),
					original = served.endsWith('.d.svelte.ts')
						? undefined
						: (sh?.toOriginal(offset) ?? (near ? sh?.nearOriginal(offset) : undefined));
				const text = held.files.get(component);
				return original === undefined || text === undefined
					? undefined
					: { path: component, ...lineColumn(text, original) };
			}
			const text = held.files.get(rel) ?? held.virtual.get(served);
			return text === undefined ? undefined : { path: rel, ...lineColumn(text, offset) };
		}
		const sf = await source(path);
		const at = path.lastIndexOf('/node_modules/');
		return sf === undefined
			? undefined
			: {
					path: at === -1 ? path : `node_modules/${path.slice(at + '/node_modules/'.length)}`,
					...lineColumn(sf.text, offset)
				};
	};
	const diagnostics = async (files: readonly (string | undefined)[]): Promise<LangDiagnostic[]> => {
		const found: Diagnostic[] = [];
		for (const file of files)
			found.push(
				...(await project.program.getSyntacticDiagnostics(file)),
				...(await project.program.getSemanticDiagnostics(file))
			);
		if (files.includes(undefined))
			found.push(
				...(await project.program.getConfigFileParsingDiagnostics()),
				...(await project.program.getGlobalDiagnostics())
			);
		const out: LangDiagnostic[] = [];
		const { DiagnosticCategory: categories } = await typescript();
		for (const d of found) {
			const at =
				d.fileName === undefined
					? { path: 'tsconfig.json', line: 1, column: 1 }
					: await position(d.fileName, d.pos, !SCAFFOLD_ONLY.has(d.code));
			// outside the workspace (a dependency, with skipLibCheck off) or before any mapped markup;
			// whole-program checks also ignore synthetic probe/script files.
			if (
				at === undefined ||
				at.path.startsWith('node_modules/') ||
				(files.includes(undefined) && isSyntheticRel(at.path))
			)
				continue;
			out.push({ ...at, code: d.code, category: categoryOf(categories, d.category), message: messageOf(d) });
		}
		for (const [path, sh] of held.shadows)
			if (sh.error !== undefined && (files.includes(undefined) || files.includes(sh.path)))
				out.push({
					path,
					...lineColumn(held.files.get(path) ?? '', sh.error.offset),
					code: 0,
					category: 'error',
					message: sh.error.message
				});
		return out.slice(0, DIAGNOSTICS);
	};
	return { project, held, position, diagnostics, source };
}

class TypeCheckError extends Schema.TaggedError<TypeCheckError>()('TypeCheckError', {
	message: Schema.String
}) {}

/** The whole program's diagnostics in a `tsc --api` process of its own, closed when it answers. */
export const check_workspace = Effect.fn('fuselage.check_workspace')(function* (
	files: ReadonlyMap<string, string>,
	modules: string | undefined,
	options: { readonly timeout_ms?: number; readonly tsserver_path?: string } = {}
) {
	const timeoutMs = options.timeout_ms ?? 600_000;
	const held = holder('check', 'check');
	return yield* Effect.acquireUseRelease(
		Effect.tryPromise({
			try: async () =>
				new (await typescript()).API({
					cwd: '/',
					fs: filesystem(new Map([[held.root, held]])),
					...(options.tsserver_path === undefined ? {} : { tsserverPath: options.tsserver_path })
				}),
			catch: (cause) => new TypeCheckError({ message: String(cause) })
		}),
		(api) =>
			Effect.tryPromise({
				try: async () => {
					refresh(held, files, modules, undefined);
					const snapshot = await api.updateSnapshot({ openProjects: [held.config] });
					held.open = true;
					const project = snapshot.getProject(held.config);
					if (project === undefined) throw new Error("the workspace's tsconfig.json did not open");
					return view(project, held).diagnostics([undefined]);
				},
				catch: (cause) => new TypeCheckError({ message: String(cause) })
			}).pipe(
				Effect.timeoutOrElse({
					duration: Duration.millis(timeoutMs),
					orElse: () =>
						Effect.fail(
							new TypeCheckError({ message: `the check took over ${timeoutMs / 1000} s` })
						)
				})
			),
		(api) =>
			Effect.tryPromise({ try: () => api.close(), catch: (cause) => cause }).pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.ignore,
				Effect.timeoutOption(Duration.seconds(5))
			)
	);
});

/**
 * A host's language service over these workspaces: `holder` a workspace, `refresh` it, serve it through `filesystem`,
 * read it through `view`; `check_workspace` checks a whole program in a process of its own. Positions, diagnostics and
 * holders derive from these (`Parameters<typeof type_service.offset_in>[1]`, `ReturnType<typeof type_service.holder>`).
 */
export const type_service = {
	PROBE,
	SCRIPT,
	SCOPE_DTS,
	PRIVATE_PREFIX,
	root_of,
	refresh,
	filesystem,
	holder,
	offset_in,
	view,
	check_workspace
};
