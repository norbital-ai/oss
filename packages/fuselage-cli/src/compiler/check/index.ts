/// <reference types="node" />
// `fuselage check`: discover → bundle → evaluate → manifest → names → seed decode → schema → build checks, every
// error of every stage in one run (a stage whose input failed is skipped, the others still run). The names index, which
// no folder holds, is printed from the evaluated declarations. Declarations are evaluated on a worker thread stripped to a guest's globals, with a frozen clock and seeded `Math.random`, twice,
// and both manifest hashes must match; the guest program obeys the guest walls.
import { sha256_hex } from '@norbital-ai/store';
import { builtinModules } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Deferred, Effect, Exit, FileSystem, Option, Result, Schedule, Schema } from 'effect';
import { Worker } from 'node:worker_threads';
import { build, type Rolldown } from 'vite';
import {
	decode_projected_manifest,
	project_manifest,
	type EngineManifest,
	plan,
	decode_seed,
	type SeedPack
} from '@norbital-ai/fuselage/engine';
import { isVerifySpecPath, type CheckDiagnostic, type GuestProgram } from '@norbital-ai/host-api';
import { NON_MANIFEST_ROLES, PRELUDE } from '@norbital-ai/fuselage/tooling';
import { module_script, type ImportDeclaration } from '@norbital-ai/host-api/node';
import type { EvaluateInput } from './evaluate-worker.ts';
import { discover, type Discovered } from '../discover.ts';
import { FUSELAGE, EXT } from '../fuselage.ts';
import { load, manifestErrors } from '../load.ts';
import { namesIndex, writeTypeSetup } from '../names.ts';
import { seedPack } from '../seed.ts';
import { migrationFileRules, prepare_migrations, type MigrationMode } from '../migrations.ts';
import { FRESH, type Kept } from './kept.ts';
import { messageAdvice, messageRules, partialLocaleReleaseRules } from './messages.ts';
import { performanceRules } from './performance.ts';
import { checkAdvice, checkRules, Finding } from './rules.ts';
import { sourceAdvice, sourceRules } from './source.ts';
import { workspaceEntry } from '../artifact/client-boundary.ts';
import type { BundlerKind } from '../../cli/toolchain.kernel.ts';

export type Stage =
	'discover' | 'bundle' | 'evaluate' | 'manifest' | 'names' | 'seed' | 'schema' | 'rules';
export type CheckResult = {
	/** The stages that ran, in order (test `compiler/check-order`). */
	stages: Stage[];
	errors: CheckDiagnostic[];
	/** What the author may want to know and need not fix; never fails a check or a build. */
	advice: CheckDiagnostic[];
	/** The text of the names index: what the workspace's own source is typed with. */
	names?: string;
	manifest?: EngineManifest;
	/** What a host runs, of a `compile` without errors. */
	guest?: GuestProgram;
	/** The model transforms, per verb: `'<model>.create'`, `'<model>.update'`, `'<model>.delete'`. */
	transforms: string[];
	seed?: SeedPack;
};

const GUEST_BYTES = 8 * 1024 * 1024,
	EVAL_CPU_MS = 100,
	// the worker's reference workload's CPU on an unloaded fast core: the speed the evaluation budget is graded at
	REFERENCE_MS = 7;
/** Fuselage's root module, src or the published build (`fuselage.ts`). */
const FUSELAGE_INDEX = join(FUSELAGE, `index${EXT}`);
const ENTRY = 'virtual:fuselage-guest',
	BYTES = '?bytes',
	BYTES_ID = '\0fuselage-bytes:';
// The guest edge: a module under root with a generator body imports and installs it first, so `attached` wraps the
// body; a bundle without one (`blank`) carries neither the edge nor Effect.
const EDGE = `import { install as __fuselageEdge } from ${JSON.stringify(join(FUSELAGE, 'decl', 'runtime', `guest${EXT}`))}; __fuselageEdge();`;
const SCRIPT = /\.[cm]?[jt]sx?$/,
	GENERATOR = /\bfunction\s*\*|[{,]\s*\*\s*[\w$]+\s*\(/;
const NODE = new Set([...builtinModules, ...builtinModules.map((b) => `node:${b}`)]);
export class BundleError extends Schema.TaggedError<BundleError>()('BundleError', {
	cause: Schema.Defect()
}) {}
export class EvalError extends Schema.TaggedError<EvalError>()('EvalError', {
	cause: Schema.Defect()
}) {}
const Evaluated = Schema.Struct({
	roles: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
	bodies: Schema.Struct({
		transforms: Schema.Array(Schema.String),
		automations: Schema.Array(Schema.String),
		models: Schema.Array(Schema.String)
	})
});

/**
 * The front of every check: discover → bundle → evaluate → manifest → names. The type setup is written first (the
 * workspace tsconfig extends it).
 */
const front = Effect.fn('fuselage.front')(function* (
	root: string,
	stage: (s: Stage) => void,
	errors: CheckDiagnostic[],
	timing: boolean,
	kept: Kept,
	bundler: BundlerKind
) {
	stage('discover');
	const { files, errors: layout } = yield* discover(root);
	errors.push(...layout);
	yield* writeTypeSetup(root);

	const code = files.filter((f) => f.path.endsWith('.ts') && !NON_MANIFEST_ROLES.has(f.role));
	const evaluated = yield* declarations(root, code, stage, errors, timing, kept, bundler);
	if (evaluated === undefined) return undefined;

	stage('manifest');
	const { roles, bodies } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Evaluated))(
		evaluated
	).pipe(Effect.mapError((cause) => new EvalError({ cause })));
	const { manifest, errors: text } = yield* load(
		root,
		files.filter((f) => !f.path.endsWith('.ts') || NON_MANIFEST_ROLES.has(f.role))
	);
	errors.push(...text);
	for (const f of code) manifest[f.role][f.name] = roles[f.role]?.[f.name];
	errors.push(...manifestErrors(manifest, 'workspace', files));

	stage('names');
	const names = Result.try({
		try: () => namesIndex(files, manifest),
		catch: (cause) => (cause instanceof Error ? cause.message : String(cause))
	});
	if (Result.isFailure(names))
		errors.push({
			code: 'names/failed',
			path: 'src',
			message: `the names index could not be printed: ${names.failure}`
		});
	return {
		files,
		code,
		manifest,
		bodies,
		...(Result.isSuccess(names) ? { names: names.success } : {})
	};
});

/** Files of `root` and what each holds. */
const digests = Effect.fnUntraced(function* (root: string, paths: readonly string[]) {
	const fs = yield* FileSystem.FileSystem;
	return yield* Effect.forEach(
		paths,
		(path) =>
			Effect.map(fs.readFile(join(root, path)), (bytes) => [path, sha256_hex(bytes)] as const),
		{ concurrency: 16 }
	);
});
/** The declarations as they were evaluated, and each file of the workspace that took. */
const Declared = Schema.Struct({
	json: Schema.String,
	read: Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
});
/** The code roles' declarations as JSON: the last check's while no module they are made of has changed. */
const declarations = Effect.fn('fuselage.declarations')(function* (
	root: string,
	code: readonly Discovered[],
	stage: (s: Stage) => void,
	errors: CheckDiagnostic[],
	timing: boolean,
	kept: Kept,
	bundler: BundlerKind
) {
	const fs = yield* FileSystem.FileSystem;
	// (a new module may be what an import now finds; verify-role specs never enter manifest evaluation)
	const names = (yield* fs.readDirectory(join(root, 'src'), { recursive: true }))
		.filter(
			(name) => !name.endsWith('.svelte') && !isVerifySpecPath(`src/${name.split(sep).join('/')}`)
		)
		.toSorted();
	const last = kept.held(Declared, ['declared', bundler, ...names]);
	if (last !== undefined) {
		const now = yield* Effect.option(
			digests(
				root,
				last.read.map(([path]) => path)
			)
		);
		if (Option.isSome(now) && now.value.every(([, digest], i) => digest === last.read[i]?.[1]))
			return last.json;
	}
	stage('bundle');
	const known = errors.length;
	const guest = yield* bundle(root, code, errors, false, [], bundler);
	if (guest === undefined) return undefined;

	stage('evaluate');
	const before = kept.held(Schema.Boolean, ['evaluated']) ?? false;
	const json = yield* evaluated(guest.program, errors, { timing, twice: !before });
	if (json !== undefined && errors.length === known) {
		kept.hold(['evaluated'], true);
		kept.hold(['declared', bundler, ...names], { json, read: yield* digests(root, guest.read) });
	}
	return json;
});

type CompilerOptions = {
	migrations?: MigrationMode;
	/** The evaluation CPU budget is a gate for `fuselage check` and CI; a test run on a busy machine measures load, not the workspace. */
	timing?: boolean;
	/** What the checks before this one worked out; without it everything is worked out. */
	kept?: Kept;
	/** Guest bundler (`vite` default, or `bun` when running on Bun 1.5+). */
	bundler?: BundlerKind;
};
/** The halves of the work: `compileManifest` skips `schema` and `diagnostics` for fast `fuselage verify`. */
type Parts = { readonly diagnostics: boolean; readonly schema: boolean; readonly guest: boolean };
/** What is wrong with the tables `m` makes, and with the migrations that lead to them. */
const schema = Effect.fn('fuselage.schema')(function* (
	root: string,
	m: EngineManifest,
	migrations: MigrationMode = { kind: 'verify' }
) {
	const planned = yield* Effect.result(plan(null, m));
	if (Result.isFailure(planned)) {
		const { code, message } = planned.failure;
		return [{ code: `schema/${code}`, path: 'src/data', message }];
	}
	const prepared = yield* Effect.result(prepare_migrations(root, m, migrations));
	if (Result.isSuccess(prepared)) return [];
	const error = prepared.failure;
	if (
		error !== null &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === 'schema' &&
		error instanceof Error &&
		error.message.startsWith('proof/')
	) {
		return [
			{
				code: 'proof/sql',
				path: 'src',
				message: error.message
			}
		];
	}
	return [
		{
			code: 'schema/migrations',
			path: 'migrations',
			message: error instanceof Error ? error.message : String(error)
		}
	];
});
/** Shared declaration compilation; the diagnostic pass belongs to `fuselage check`. */
const workspace = Effect.fn('fuselage.workspace')(function* (
	dir: string,
	options: CompilerOptions,
	parts: Parts
) {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.realPath(dir); // importers arrive resolved; relative paths need the same spelling
	const stages: Stage[] = [],
		errors: CheckDiagnostic[] = [];
	let lastStage = performance.now();
	const stage = (s: Stage) => {
		if (process.env.FUSELAGE_CHECK_TIMING === '1') {
			const now = performance.now();
			console.error(`CHECK-STAGE ${s} ${Math.round(now - lastStage)}ms`);
			lastStage = now;
		}
		stages.push(s);
	};
	const out: CheckResult = { stages, errors, advice: [], transforms: [] };

	const kept = options.kept ?? FRESH;
	const bundler: BundlerKind = options.bundler ?? 'vite';
	const declared = yield* front(root, stage, errors, options.timing ?? true, kept, bundler);
	if (declared === undefined) return out;
	const { files, code, manifest, bodies, names } = declared;
	if (names !== undefined) out.names = names;
	const projection = Result.try(() => project_manifest(manifest));
	if (Result.isFailure(projection)) {
		errors.push({ code: 'manifest/invalid', path: 'src', message: String(projection.failure) });
		return out;
	}
	const decoded = decode_projected_manifest(projection.success);
	if (Result.isFailure(decoded)) {
		errors.push({
			code: 'manifest/invalid',
			path: 'src',
			message: decoded.failure.issues.join('\n')
		});
		return out;
	}
	const m = decoded.success;
	out.manifest = m;
	out.transforms = [...bodies.transforms];
	const over = kept.over(JSON.stringify(projection.success));
	if (parts.diagnostics) {
		stage('seed');
		const { publicSeed } = yield* Effect.tryPromise({
			try: () => import('../artifact/seed.ts'),
			catch: (cause) => new EvalError({ cause })
		});
		const pack = yield* publicSeed(root, m, join(root, '.norbital', 'cache'), errors);
		// Identity rows are decoded by the identity area's seed path.
		if (pack !== undefined)
			out.seed = Object.fromEntries(Object.entries(pack).filter(([c]) => !c.startsWith('sys_')));
	}

	if (parts.schema) {
		stage('schema');
		const migrations = join(root, 'migrations');
		const migrationFiles: string[] = [];
		if (yield* fs.exists(migrations)) {
			for (const entry of (yield* fs.readDirectory(migrations, { recursive: true })).toSorted()) {
				const normalized = entry.split(sep).join('/');
				if (normalized.split('/').some((part) => part.startsWith('.'))) continue;
				if ((yield* fs.stat(join(migrations, entry))).type === 'File')
					migrationFiles.push(normalized);
			}
		}
		const history = [
			'schema',
			...(migrationFiles.length > 0 ? (yield* digests(migrations, migrationFiles)).flat() : [])
		];
		const proved =
			over.held(Schema.Array(Finding), history) ?? (yield* schema(root, m, options.migrations));
		over.hold(history, proved);
		errors.push(...proved);
	}

	if (parts.diagnostics) {
		stage('rules');
		const where = (role: string, name: string) =>
			files.find((f) => f.role === role && f.name === name)?.path ?? `src (${role} ${name})`;
		errors.push(...checkRules(m, bodies, where));
		out.advice.push(...checkAdvice(m, where));
		const src = join(root, 'src'),
			sources = new Map<string, string>();
		for (const entry of yield* fs.readDirectory(src, { recursive: true }))
			if (
				/\.(ts|svelte)$/.test(entry) &&
				!entry.split(sep).some((s) => s.startsWith('.') || s === 'node_modules')
			)
				sources.set(
					`src/${entry.split(sep).join('/')}`,
					yield* fs.readFileString(join(src, entry))
				);
		errors.push(...sourceRules(m, sources, files, over));
		out.advice.push(...sourceAdvice(sources, files, over));
		errors.push(...messageRules(files, sources, m, over));
		out.advice.push(...messageAdvice(files, sources));
		errors.push(...performanceRules(m, sources, over));
		const migrationsDir = join(root, 'migrations');
		if (yield* fs.exists(migrationsDir)) {
			const sqlFiles = (yield* fs.readDirectory(migrationsDir))
				.filter((name) => name.endsWith('.sql'))
				.toSorted();
			const committed = yield* Effect.forEach(sqlFiles, (name) =>
				fs.readFileString(join(migrationsDir, name)).pipe(Effect.map((sql) => ({ name, sql })))
			);
			errors.push(...migrationFileRules(committed));
		}
	}
	if (parts.guest && errors.length === 0) {
		const localeFiles = files.filter((f) => f.role === 'locale');
		if (localeFiles.length > 0) {
			const localeSources = new Map<string, string>();
			for (const lf of localeFiles) {
				localeSources.set(lf.path, yield* fs.readFileString(join(root, lf.path)));
			}
			errors.push(...partialLocaleReleaseRules(files, localeSources));
		}
		if (errors.length === 0) {
			const runtime = yield* bundle(root, code, errors, true, bodies.models, bundler);
			if (runtime !== undefined) out.guest = runtime.program;
		}
	}
	return out;
});

/** The names index of `dir` as its files stand; none while its declarations cannot be evaluated. */
export const names = Effect.fn('fuselage.names')(function* (dir: string, kept: Kept) {
	const fs = yield* FileSystem.FileSystem;
	const declared = yield* front(yield* fs.realPath(dir), () => {}, [], false, kept, 'vite');
	return declared?.names;
});
/** Every authoring diagnostic; with `guest`, the program a host runs too, whose own faults a build otherwise finds. */
export const check = (
	dir: string,
	{ guest = false, ...options }: CompilerOptions & { readonly guest?: boolean } = {}
) => workspace(dir, options, { diagnostics: true, schema: true, guest });
/** Compiles the artifact inputs and migrations without running the authoring diagnostics. */
export const compile = (dir: string, options: CompilerOptions = {}) =>
	workspace(dir, options, { diagnostics: false, schema: true, guest: true });
/** Compiles only the workspace `EngineManifest` (cached via `kept`), skipping PGlite schema replay and authoring rules. */
export const compileManifest = (dir: string, options: CompilerOptions = {}) =>
	workspace(dir, options, { diagnostics: false, schema: false, guest: false });

/**
 * A policy's guest part: each write grant's `verdict` (`policy.<p>.grants.<model>.<op>.verdict`), a ctx-bearing generator
 * called with its batch and a `PolicyCtx` (invocation kind `policy`), answering the data of the `Verdict` it returns.
 */
const VERDICTS = `import { attached_verdict as __attached_verdict } from ${JSON.stringify(join(FUSELAGE, 'decl', `body${EXT}`))};
const __verdicts = (p) => ({ grants: Object.fromEntries(Object.entries(p?.grants ?? {}).map(([model, g]) => [model, Object.fromEntries(['create', 'update', 'delete'].flatMap((op) => typeof g?.[op]?.verdict === 'function' ? [[op, { verdict: __attached_verdict(g[op].verdict, 1) }]] : []))])) });`;
/** Merges each `+<sync>.sync.ts` into the model beside it, in both entries, before anything reads the model. */
const WITH_SYNCS = `import { with_syncs as __withSyncs } from ${JSON.stringify(join(FUSELAGE, 'decl', 'runtime', `sync${EXT}`))};`;
/** A model's binding with the sync files beside it merged in (`model.<model>.spec.syncs`, `….bodies.syncs`). */
function withSyncs(code: readonly Discovered[], model: Discovered, binding: string): string {
	const syncs = code.flatMap((f, i) =>
		f.role === 'sync' && dirname(f.path) === dirname(model.path)
			? [`${JSON.stringify(f.name.slice(f.name.indexOf('.') + 1))}: r${i}`]
			: []
	);
	return syncs.length === 0 ? binding : `__withSyncs(${binding}, { ${syncs.join(', ')} })`;
}
/**
 * The callback paths selected by the runner (the Guest ABI), retaining every role module's original initialization order:
 * a model's bodies under `model.<model>.bodies`, a policy's write checks, an automation's `body`, a custom
 * field's `check`, and an integration's `bodies.test` and `bodies.check`.
 */
function runtimeEntry(
	root: string,
	code: readonly Discovered[],
	models: readonly string[]
): string {
	const groups = new Map<string, string[]>();
	const callbackModels = new Set(models);
	const imports = code.map((file, index) => {
		const binding = `r${index}`,
			path = JSON.stringify(join(root, file.path));
		let group: string = file.role,
			value: string | undefined;
		switch (file.role) {
			case 'model':
				group = 'model';
				if (callbackModels.has(file.name))
					value = `{ bodies: ${withSyncs(code, file, binding)}.bodies }`;
				break;
			case 'sync':
				return `import ${binding} from ${path};`;
			case 'policy':
				value = `__verdicts(${binding})`;
				break;
			case 'automation':
				value = `{ body: ${binding}.body }`;
				break;
			case 'custom_field':
				value = `{ check: ${binding}.check }`;
				break;
			case 'integration_definition':
				value = `{ bodies: ${binding}.bodies }`;
				break;
		}
		if (value === undefined) return `import ${path};`;
		const entries = groups.get(group) ?? [];
		entries.push(`${JSON.stringify(file.name)}: ${value}`);
		groups.set(group, entries);
		return `import ${binding} from ${path};`;
	});
	return [
		...imports,
		...(code.some((f) => f.role === 'sync') ? [WITH_SYNCS] : []),
		...(groups.has('policy') ? [VERDICTS] : []),
		`export default { ${[...groups].map(([group, entries]) => `${group}: { ${entries.join(', ')} }`).join(', ')} };`
	].join('\n');
}

type BunResolveArgs = {
	readonly path: string;
	readonly importer: string;
	readonly namespace: string;
	readonly resolveDir: string;
	readonly kind: string;
};
type BunBuildPluginBuilder = {
	readonly onResolve: (
		options: { readonly filter: RegExp; readonly namespace?: string },
		callback: (
			args: BunResolveArgs
		) =>
			| { readonly path?: string; readonly namespace?: string; readonly external?: boolean }
			| null
			| undefined
			| Promise<
					| { readonly path?: string; readonly namespace?: string; readonly external?: boolean }
					| null
					| undefined
			  >
	) => void;
	readonly onLoad: (
		options: { readonly filter: RegExp; readonly namespace?: string },
		callback: (args: { readonly path: string; readonly namespace: string }) =>
			| {
					readonly contents: string | Uint8Array;
					readonly loader?: 'js' | 'ts' | 'tsx' | 'jsx';
					readonly resolveDir?: string;
			  }
			| null
			| undefined
			| Promise<
					| {
							readonly contents: string | Uint8Array;
							readonly loader?: 'js' | 'ts' | 'tsx' | 'jsx';
							readonly resolveDir?: string;
					  }
					| null
					| undefined
			  >
	) => void;
	readonly resolve: (
		specifier: string,
		options: { readonly resolveDir: string; readonly kind: string }
	) => Promise<{ readonly path: string; readonly errors?: readonly unknown[] }>;
};
type BunBuildFn = (options: {
	readonly entrypoints: readonly string[];
	readonly root: string;
	readonly format: 'esm';
	readonly target: 'browser';
	readonly splitting: false;
	readonly sourcemap: 'external';
	readonly metafile: true;
	readonly minify:
		| false
		| {
				readonly whitespace: true;
				readonly identifiers: true;
				readonly syntax: true;
				readonly keepNames: true;
		  };
	readonly plugins: readonly {
		readonly name: string;
		readonly setup: (build: BunBuildPluginBuilder) => void;
	}[];
}) => Promise<{
	readonly success: boolean;
	readonly outputs: readonly {
		readonly kind: string;
		readonly path: string;
		readonly text: () => Promise<string>;
	}[];
	readonly logs: readonly { readonly message: string }[];
	readonly metafile?: { readonly inputs?: Readonly<Record<string, unknown>> };
}>;
const hasBunBuild = (value: unknown): value is { readonly Bun: { readonly build: BunBuildFn } } => {
	if (typeof value !== 'object' || value === null || !('Bun' in value)) return false;
	const bun: unknown = value.Bun;
	return (
		typeof bun === 'object' && bun !== null && 'build' in bun && typeof bun.build === 'function'
	);
};
const bunLoaderFor = (file: string): 'js' | 'ts' | 'tsx' | 'jsx' => {
	const ext = extname(file);
	if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts';
	if (ext === '.tsx') return 'tsx';
	if (ext === '.jsx') return 'jsx';
	return 'js';
};
const VIRTUAL_NS = 'fuselage-virtual';
const BYTES_NS = 'fuselage-bytes';

/** Bundles the workspace guest module through native `Bun.build` with exact guest-wall parity. */
const bundleWithBun = Effect.fn('fuselage.bundleWithBun')(function* (
	root: string,
	entry: string,
	errors: CheckDiagnostic[],
	runtime: boolean
) {
	const globalRuntime: unknown = globalThis;
	if (!hasBunBuild(globalRuntime)) {
		return yield* Effect.fail(
			new BundleError({
				cause: new Error('--bundler=bun requires running fuselage under Bun 1.5+')
			})
		);
	}
	const bunBuild = globalRuntime.Bun.build;
	const assets: Record<string, Uint8Array> = {};
	const bundled = yield* Effect.tryPromise({
		try: (signal) =>
			bunBuild({
				entrypoints: [ENTRY],
				root,
				format: 'esm',
				target: 'browser',
				splitting: false,
				sourcemap: 'external',
				metafile: true,
				minify: runtime
					? { whitespace: true, identifiers: true, syntax: true, keepNames: true }
					: false,
				plugins: [
					{
						name: 'fuselage:guest-bun',
						setup(pluginBuild) {
							// repository-health:allow EFF3 -- Bun.build resolves through its Promise plugin ABI.
							pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
								if (args.path === ENTRY) return { path: ENTRY, namespace: VIRTUAL_NS };
								workspaceEntry(args.path);
								if (args.path === '@norbital-ai/fuselage') return { path: FUSELAGE_INDEX };
								if (args.path.endsWith(BYTES)) {
									// repository-health:allow EFF3 -- Bun plugin resolver returns a Promise.
									const resolved = await pluginBuild.resolve(args.path.slice(0, -BYTES.length), {
										resolveDir: args.resolveDir,
										kind: args.kind
									});
									if ((resolved.errors?.length ?? 0) > 0 || resolved.path === '') return undefined;
									return { path: resolved.path, namespace: BYTES_NS };
								}
								if (!NODE.has(args.path) || args.namespace === VIRTUAL_NS) return undefined;
								const from =
									args.importer === '' ? 'src' : relative(root, args.importer).split(sep).join('/');
								errors.push({
									code: 'guest/node-import',
									path: from,
									message: `${from}: imports '${args.path}'; guest code runs in the isolate, which has no node modules`
								});
								return { path: args.path, external: true };
							});
							pluginBuild.onLoad({ filter: /.*/, namespace: VIRTUAL_NS }, () => ({
								contents: entry,
								loader: 'js',
								resolveDir: root
							}));
							pluginBuild.onLoad({ filter: /.*/, namespace: BYTES_NS }, (args) =>
								readFile(args.path, { signal }).then((bytes) => {
									const sha = sha256_hex(bytes);
									assets[sha] = bytes;
									return {
										contents: `export default globalThis[Symbol.for('norbital.fuselage.asset')](${JSON.stringify(sha)});`,
										loader: 'js' as const
									};
								})
							);
							// repository-health:allow EFF3 -- Bun.build loads transformed sources via its Promise plugin ABI.
							pluginBuild.onLoad({ filter: SCRIPT, namespace: 'file' }, async (args) => {
								const rel = relative(root, args.path);
								if (
									rel.startsWith('..') ||
									isAbsolute(rel) ||
									rel.split(sep).includes('node_modules')
								)
									return undefined;
								const source = await readFile(args.path, { encoding: 'utf8', signal });
								if (!GENERATOR.test(source)) return undefined;
								return { contents: `${EDGE}${source}`, loader: bunLoaderFor(args.path) };
							});
						}
					}
				]
			}),
		catch: (cause) => new BundleError({ cause })
	}).pipe(Effect.result);
	if (Result.isFailure(bundled)) {
		const e = bundled.failure.cause;
		errors.push({
			code: 'bundle/failed',
			path: 'src',
			message: e instanceof Error ? e.message : String(e)
		});
		return undefined;
	}
	const result = bundled.success;
	if (!result.success) {
		const detail = result.logs
			.map((logEntry) => logEntry.message)
			.filter(Boolean)
			.join('\n');
		errors.push({
			code: 'bundle/failed',
			path: 'src',
			message: detail === '' ? 'Bun.build failed to bundle guest.mjs' : detail
		});
		return undefined;
	}
	const entryOutput = result.outputs.find((output) => output.kind === 'entry-point');
	if (entryOutput === undefined)
		return yield* Effect.fail(
			new BundleError({ cause: new Error('Bun.build emitted no guest chunk') })
		);
	const mapOutput = result.outputs.find((output) => output.kind === 'sourcemap');
	const source = yield* Effect.tryPromise({
		try: () => entryOutput.text(),
		catch: (cause) => new BundleError({ cause })
	});
	const sourceMap =
		mapOutput === undefined
			? undefined
			: yield* Effect.tryPromise({
					try: () => mapOutput.text(),
					catch: (cause) => new BundleError({ cause })
				});
	if (runtime && Buffer.byteLength(source) > GUEST_BYTES)
		errors.push({
			code: 'guest/size',
			path: 'guest.mjs',
			message: `guest.mjs is over 8 MiB`
		});
	const read = Object.keys(result.metafile?.inputs ?? {}).flatMap((raw) => {
		if (raw.startsWith(`${VIRTUAL_NS}:`)) return [];
		const cleaned = raw.replace(`${BYTES_NS}:`, '').replace(/\?.*$/, '');
		const abs = isAbsolute(cleaned) ? cleaned : resolve(cleaned);
		const path = relative(root, abs);
		return /^(\.\.|\0)|\0|(^|\/)node_modules\//.test(path.split(sep).join('/')) || isAbsolute(path)
			? []
			: [path];
	});
	return {
		program: {
			source,
			...(sourceMap === undefined ? {} : { source_map: sourceMap }),
			...(Object.keys(assets).length > 0 ? { assets } : {})
		},
		read: [...new Set(read)]
	};
});

/** Native ES modules for full declaration evaluation or the runner's callback projection, with the guest import walls. */
const bundle = Effect.fn('fuselage.bundle')(function* (
	root: string,
	code: readonly Discovered[],
	errors: CheckDiagnostic[],
	runtime: boolean = false,
	models: readonly string[] = [],
	bundler: BundlerKind = 'vite'
) {
	const byRole = Map.groupBy(code, (f) => f.role);

	const entry = runtime
		? runtimeEntry(root, code, models)
		: [
				...code.map((f, i) => `import r${i} from ${JSON.stringify(join(root, f.path))};`),
				...(byRole.has('sync') ? [WITH_SYNCS] : []),
				`export default { ${[...byRole].map(([role, fs]) => `${role}: { ${fs.map((f) => `${JSON.stringify(f.name)}: ${role === 'model' ? withSyncs(code, f, `r${code.indexOf(f)}`) : `r${code.indexOf(f)}`}`).join(', ')} }`).join(', ')} };`
			].join('\n');

	if (bundler === 'bun') return yield* bundleWithBun(root, entry, errors, runtime);

	const assets: Record<string, Uint8Array> = {};
	const bundled = yield* Effect.tryPromise({
		try: (signal) =>
			build({
				configFile: false,
				logLevel: 'silent',
				root,
				resolve: {
					alias: [{ find: /^@norbital-ai\/fuselage$/, replacement: FUSELAGE_INDEX }]
				},
				plugins: [
					{
						name: 'fuselage:guest',
						enforce: 'pre',
						// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
						async resolveId(id, importer) {
							if (id === ENTRY) return `\0${ENTRY}`;
							workspaceEntry(id);
							// `import bytes from './x.wasm?bytes'` is the file's bytes, a server-only asset of the artifact
							if (id.endsWith(BYTES)) {
								// repository-health:allow EFF3 -- Vite's resolver returns a Promise.
								const file = await this.resolve(id.slice(0, -BYTES.length), importer, {
									skipSelf: true
								});
								return file === null ? null : `${BYTES_ID}${file.id}`;
							}
							if (!NODE.has(id) || importer?.startsWith('\0') === true) return null;
							const from =
								importer === undefined ? 'src' : relative(root, importer).split(sep).join('/');
							errors.push({
								code: 'guest/node-import',
								path: from,
								message: `${from}: imports '${id}'; guest code runs in the isolate, which has no node modules`
							});
							return { id, external: true };
						},
						transform(source, id) {
							const path = relative(root, id);
							if (
								id.startsWith('\0') ||
								path.startsWith('..') ||
								path.split(sep).includes('node_modules') ||
								!SCRIPT.test(id) ||
								!GENERATOR.test(source)
							)
								return null;
							return { code: `${EDGE}${source}`, map: null }; // one line: only line 1's columns move
						},
						load(id) {
							if (id === `\0${ENTRY}`) return entry;
							if (!id.startsWith(BYTES_ID)) return null;
							// Vite owns this Promise hook; the enclosing bundle Effect supplies cancellation and captures failures.
							return readFile(id.slice(BYTES_ID.length), { signal }).then((bytes) => {
								const sha = sha256_hex(bytes);
								assets[sha] = bytes;
								// ponytail: every invocation copies the bytes in at module evaluation; lazy access when an asset is large
								return `export default globalThis[Symbol.for('norbital.fuselage.asset')](${JSON.stringify(sha)});`;
							});
						}
					}
				],
				build: {
					write: false,
					minify: runtime ? 'oxc' : false,
					sourcemap: true,
					rolldownOptions: {
						input: ENTRY,
						preserveEntrySignatures: 'strict',
						optimization: { pifeForModuleWrappers: runtime },
						output: {
							format: 'es',
							entryFileNames: 'guest.mjs',
							codeSplitting: false,
							strictExecutionOrder: true,
							// Compact bindings reduce isolate startup CPU; preserve names for runtime diagnostics and reflection.
							// (a check's bundle is evaluated and thrown away)
							minify: runtime && {
								compress: { keepNames: { function: true, class: true } },
								mangle: { toplevel: true, keepNames: { function: true, class: true } },
								codegen: { removeWhitespace: true, legalComments: 'inline' }
							},
							comments: { legal: true }
						}
					}
				}
			}),
		catch: (cause) => new BundleError({ cause })
	}).pipe(
		Effect.map((output) => (Array.isArray(output) ? output[0] : output)),
		Effect.result
	);
	if (Result.isFailure(bundled)) {
		const e = bundled.failure.cause;
		errors.push({
			code: 'bundle/failed',
			path: 'src',
			message: e instanceof Error ? e.message : String(e)
		});
		return undefined;
	}
	const result = bundled.success;
	if (result === undefined || 'close' in result)
		return yield* Effect.fail(
			new BundleError({ cause: new Error('the bundler returned no output') })
		);
	const chunk = result.output.find((o): o is Rolldown.OutputChunk => o.type === 'chunk');
	if (chunk === undefined)
		return yield* Effect.fail(
			new BundleError({ cause: new Error('the bundler emitted no guest chunk') })
		);
	const source = chunk.code,
		sourceMap = chunk.map?.toString();
	if (runtime && Buffer.byteLength(source) > GUEST_BYTES)
		errors.push({
			code: 'guest/size',
			path: 'guest.mjs',
			message: `guest.mjs is over 8 MiB`
		});
	const read = chunk.moduleIds.flatMap((id) => {
		const path = relative(root, id.replace(BYTES_ID, '').replace(/\?.*$/, ''));
		return /^(\.\.|\0)|\0|(^|\/)node_modules\//.test(path.split(sep).join('/')) || isAbsolute(path)
			? []
			: [path];
	});
	return {
		program: {
			source,
			...(sourceMap === undefined ? {} : { source_map: sourceMap }),
			...(Object.keys(assets).length > 0 ? { assets } : {})
		},
		/** The workspace's own files in it. */
		read: [...new Set(read)]
	};
});

/** The worker's one answer: the declarations' JSON, the module's CPU and its reference workload's, or why evaluating it failed. */
export const EvaluateOutput = Schema.Union([
	Schema.Struct({ json: Schema.String, cpuMs: Schema.Number, referenceMs: Schema.Number }),
	Schema.Struct({ error: Schema.String })
]);
// src or the published build, as this module
const WORKER = join(
	dirname(fileURLToPath(import.meta.url)),
	`evaluate-worker${extname(fileURLToPath(import.meta.url))}`
);
/**
 * A module's evaluation CPU at reference speed: a thread that ran its reference workload slower than `REFERENCE_MS`
 * (a busy machine's slower core or contended cache) ran the module slower alike. A faster thread is taken as measured.
 */
export const evaluationCpuMs = (cpuMs: number, referenceMs: number): number =>
	cpuMs * Math.min(1, REFERENCE_MS / referenceMs);
// One evaluation on its own worker thread. The runaway guard reads the worker thread's own CPU, never wall time: a busy
// machine stretches wall time without the module doing more work.
const evaluate = (script: string, assets: GuestProgram['assets']) =>
	Effect.scoped(
		Effect.gen(function* () {
			const input: EvaluateInput = {
				prelude: PRELUDE,
				script,
				...(assets === undefined ? {} : { assets })
			};
			const worker = yield* Effect.acquireRelease(
				Effect.sync(() => new Worker(WORKER, { workerData: input, stdout: true, stderr: true })),
				(w) =>
					Effect.tryPromise(() => w.terminate()).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					)
			);
			const done = yield* Deferred.make<
				{ readonly json: string; readonly cpuMs: number; readonly referenceMs: number },
				EvalError
			>();
			const fail = (message: string) =>
				Deferred.doneUnsafe(done, Exit.fail(new EvalError({ cause: new Error(message) })));
			worker.once('message', (message: unknown) => {
				const output = Schema.decodeUnknownOption(EvaluateOutput)(message);
				if (Option.isNone(output)) fail('the evaluation answered nothing readable');
				else if ('error' in output.value) fail(output.value.error);
				else Deferred.doneUnsafe(done, Exit.succeed(output.value));
			});
			worker.once('error', (error: Error) => {
				fail(error.message);
			});
			worker.once('exit', (code) => {
				if (!Deferred.isDoneUnsafe(done)) fail(`module evaluation exited unexpectedly (${code})`);
			});
			const checkCpu = Effect.tryPromise(() => worker.cpuUsage()).pipe(
				Effect.tap((used) =>
					(used.user + used.system) / 1000 > 100 * EVAL_CPU_MS
						? Effect.sync(() => fail('module evaluation timed out'))
						: Effect.void
				),
				Effect.catch((error) =>
					Deferred.isDoneUnsafe(done)
						? Effect.void
						: Effect.logWarning('worker.cpuUsage() failed during evaluation guard', error)
				)
			);
			yield* checkCpu.pipe(
				Effect.delay('250 millis'),
				Effect.repeat(Schedule.spaced('250 millis')),
				Effect.forkScoped
			);
			return yield* Deferred.await(done);
		})
	);

/** An import the guest lacks: every binding the bundle imports from it throws when called. */
const missing = (node: ImportDeclaration): string => {
	const specifier = node.source.value;
	const stub = (n: string) =>
		`function () { throw new Error(${JSON.stringify(`guest code cannot use ${specifier} (${n})`)}); }`;
	return node.specifiers.length === 0
		? ''
		: `const ${node.specifiers
				.map(
					(s) =>
						`${s.local.name} = ${stub(
							s.type === 'ImportSpecifier'
								? s.imported.type === 'Literal'
									? s.imported.value
									: s.imported.name
								: s.type === 'ImportDefaultSpecifier'
									? 'default'
									: '*'
						)}`
				)
				.join(', ')};`;
};

/** The declarations a check's bundle holds. A workspace whose declarations differ from run to run shows it when run twice. */
const evaluated = Effect.fn('fuselage.evaluated')(function* (
	program: GuestProgram,
	errors: CheckDiagnostic[],
	{ timing, twice }: { readonly timing: boolean; readonly twice: boolean }
) {
	const slow = (run: { readonly cpuMs: number; readonly referenceMs: number }) =>
		timing && evaluationCpuMs(run.cpuMs, run.referenceMs) > EVAL_CPU_MS;
	const runs = yield* Effect.try({
		try: () => module_script(program.source, missing),
		catch: (cause) =>
			new EvalError({ cause: cause instanceof Error ? cause : new Error(String(cause)) })
	}).pipe(
		Effect.flatMap((script) => {
			const run = evaluate(script, program.assets);
			// the cheaper of two runs counts: a busy machine only ever adds CPU time, never removes it
			return Effect.flatMap(run, (first) =>
				Effect.map(
					twice || slow(first) ? run : Effect.succeed(first),
					(second) => [first, second] as const
				)
			);
		}),
		Effect.result
	);
	if (Result.isFailure(runs)) {
		const e = runs.failure.cause;
		const message = e instanceof Error ? e.message : String(e);
		errors.push(
			/ctx-bearing body must be a generator function/.test(message)
				? { code: 'guest/body-generator', path: 'src', message }
				: /timed out/.test(message)
					? {
							code: 'guest/eval-cpu',
							path: 'guest.mjs',
							message: `module evaluation took over ${EVAL_CPU_MS} ms of CPU`
						}
					: {
							code: 'load/failed',
							path: 'guest.mjs',
							message: `evaluating the declarations failed: ${message}`
						}
		);
		return undefined;
	}
	const [a, b] = runs.success;
	if (sha256_hex(a.json) !== sha256_hex(b.json))
		errors.push({
			code: 'load/nondeterministic',
			path: 'src',
			message: 'two evaluations of the declarations gave different manifests'
		});
	if (slow(a) && slow(b))
		errors.push({
			code: 'guest/eval-cpu',
			path: 'guest.mjs',
			message: `module evaluation took over ${EVAL_CPU_MS} ms of CPU`
		});
	return a.json;
});
