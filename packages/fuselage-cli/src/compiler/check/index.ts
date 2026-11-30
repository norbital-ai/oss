/// <reference types="node" />
// `fuselage check`: discover → bundle → evaluate → manifest → names → seed decode → schema → build checks, every
// error of every stage in one run (a stage whose input failed is skipped, the others still run). Its first stages are
// `fuselage sync`: the names index is printed from the evaluated declarations, and an evaluation that fails keeps the last
// good one. Workspace diagnostics use the TypeScript language service; deeper audits run on request. Declarations are
// evaluated on a worker thread stripped to a guest's globals, with a frozen clock and seeded `Math.random`, twice,
// and both manifest hashes must match; the guest program obeys the guest walls.
import { sha256_hex } from '@norbital-ai/store';
import { builtinModules } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, FileSystem, Option, Result, Schema } from 'effect';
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
import type { CheckDiagnostic, GuestProgram } from '@norbital-ai/host-api';
import { PRELUDE } from '@norbital-ai/fuselage/tooling';
import { module_script, type ImportDeclaration } from '@norbital-ai/host-api/node';
import type { EvaluateInput } from './evaluate-worker.ts';
import { discover, type Discovered } from '../discover.ts';
import { FUSELAGE, EXT } from '../fuselage.ts';
import { load, manifestErrors } from '../load.ts';
import { namesIndex, writeNames, writeTypeSetup } from '../names.ts';
import { seedPack } from '../seed.ts';
import { prepare_migrations } from '../migrations.ts';
import { sourceRules } from './source.ts';
import { workspaceEntry } from '../artifact/client-boundary.ts';

export type Stage =
	'discover' | 'bundle' | 'evaluate' | 'manifest' | 'names' | 'seed' | 'schema' | 'rules';
export type CheckResult = {
	/** The stages that ran, in order (test `compiler/check-order`). */
	stages: Stage[];
	errors: CheckDiagnostic[];
	/** What the author may want to know and need not fix; never fails a check or a build. */
	advice: CheckDiagnostic[];
	manifest?: EngineManifest;
	guest?: GuestProgram;
	/** The model transforms, per verb: `'<model>.create'`, `'<model>.update'`, `'<model>.delete'`. */
	transforms: string[];
	seed?: SeedPack;
};

const GUEST_BYTES = 8 * 1024 * 1024,
	EVAL_CPU_MS = 100,
	// the worker's reference workload's CPU on an unloaded fast core: the speed the evaluation budget is graded at
	REFERENCE_MS = 7,
	FROZEN = Date.UTC(2000, 0, 1);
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
 * `fuselage sync`'s stages, the front of every check: discover → bundle → evaluate → manifest → names. The type setup is
 * written first (the workspace tsconfig extends it); the names index is printed from the evaluated declarations, and an
 * evaluation or a model literal that fails keeps the last good index, so no body loses its types to a broken save.
 */
const front = Effect.fn('fuselage.front')(function* (
	root: string,
	stage: (s: Stage) => void,
	errors: CheckDiagnostic[],
	fuselage: string | undefined,
	timing = true
) {
	stage('discover');
	const { files, errors: layout } = yield* discover(root);
	errors.push(...layout);
	yield* writeTypeSetup(root);

	stage('bundle');
	const code = files.filter((f) => f.path.endsWith('.ts'));
	const guest = yield* bundle(root, code, errors);
	if (guest === undefined) return undefined;

	stage('evaluate');
	const evaluated = yield* evaluateTwice(guest, errors, timing);
	if (evaluated === undefined) return undefined;

	stage('manifest');
	const { roles, bodies } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Evaluated))(
		evaluated
	).pipe(Effect.mapError((cause) => new EvalError({ cause })));
	const { manifest, errors: text } = yield* load(
		root,
		files.filter((f) => !f.path.endsWith('.ts'))
	);
	errors.push(...text);
	for (const f of code) manifest[f.role][f.name] = roles[f.role]?.[f.name];
	errors.push(...manifestErrors(manifest, 'workspace', files));

	stage('names');
	const names = Result.try({
		try: () => namesIndex(files, manifest, fuselage),
		catch: (cause) => (cause instanceof Error ? cause.message : String(cause))
	});
	if (Result.isSuccess(names)) yield* writeNames(root, names.success);
	else
		errors.push({
			code: 'names/failed',
			path: 'src',
			message: `the names index keeps its last good text: ${names.failure}`
		});
	return { files, code, guest, manifest, bodies };
});

/** `fuselage sync`: evaluates the declarations at `root` and writes `.norbital/names.ts`; `fuselage` is the module it augments. */
export const sync = Effect.fn('fuselage.sync')(function* (
	dir: string,
	options: { fuselage?: string } = {}
) {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.realPath(dir);
	const stages: Stage[] = [],
		errors: CheckDiagnostic[] = [];
	yield* front(root, (s) => stages.push(s), errors, options.fuselage);
	return { stages, errors };
});

type CompilerOptions = {
	fuselage?: string;
	migrations?: 'generate' | 'verify';
	squash?: string;
	/** The evaluation CPU budget is a gate for `fuselage check` and CI; a test run on a busy machine measures load, not the workspace. */
	timing?: boolean;
	/** Run the whole-program type check here (default) or leave it to a warm host type service. */
	types?: boolean;
};
/** Shared declaration compilation; the diagnostic pass belongs to `fuselage check`. */
const workspace = Effect.fn('fuselage.workspace')(function* (
	dir: string,
	options: CompilerOptions,
	diagnostics: boolean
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

	const evaluated = yield* front(root, stage, errors, options.fuselage, options.timing ?? true);
	if (evaluated === undefined) return out;
	const { files, code, guest, manifest, bodies } = evaluated;
	out.guest = guest;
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
	if (diagnostics) {
		stage('seed');
		const { publicSeed } = yield* Effect.tryPromise({
			try: () => import('../artifact/seed.ts'),
			catch: (cause) => new EvalError({ cause })
		});
		const pack = yield* publicSeed(root, m, join(root, '.norbital', 'cache'), errors);
		// Identity rows are decoded by the identity area's seed path.
		if (pack !== undefined)
			out.seed = Object.fromEntries(Object.entries(pack).filter(([c]) => !c.startsWith('sys_')));
		// the test pack (`seed/test/`) decodes against the same manifest; it is never provisioned
		const test = Object.fromEntries(
			Object.entries(yield* seedPack(root, errors, 'test')).filter(([c]) => !c.startsWith('sys_'))
		);
		const decodedTest = Result.try({
			try: () => decode_seed(m, test),
			catch: (cause) => new EvalError({ cause })
		});
		if (Result.isFailure(decodedTest))
			errors.push({
				code: 'seed/decode',
				path: 'seed/test',
				message:
					decodedTest.failure.cause instanceof Error
						? decodedTest.failure.cause.message
						: String(decodedTest.failure.cause)
			});
	}

	stage('schema');
	const planned = yield* Effect.result(plan(null, m));
	if (Result.isFailure(planned)) {
		const e = planned.failure;
		errors.push({ code: `schema/${e.code}`, path: 'src/data', message: e.message });
	} else {
		const migrations = yield* Effect.result(
			prepare_migrations(root, m, options.migrations ?? 'verify', {
				...(options.squash === undefined ? {} : { squash: options.squash })
			})
		);
		if (Result.isFailure(migrations)) {
			const error = migrations.failure;
			errors.push({
				code: 'schema/migrations',
				path: 'migrations',
				message: error instanceof Error ? error.message : String(error)
			});
		}
	}

	if (diagnostics) {
		stage('rules');
		const { checkRules, checkAdvice } = yield* Effect.tryPromise({
			try: () => import('./rules.ts'),
			catch: (cause) => new EvalError({ cause })
		});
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
		errors.push(...sourceRules(m, sources, files));
		const { messageRules } = yield* Effect.tryPromise({
			try: () => import('./messages.ts'),
			catch: (cause) => new EvalError({ cause })
		});
		errors.push(...messageRules(files, sources, m));
	}
	if (errors.length === 0) {
		const runtime = yield* bundle(root, code, errors, true, bodies.models);
		if (runtime !== undefined) out.guest = runtime;
	}
	return out;
});

/** Every authoring diagnostic, runtime bundle validation included. */
export const check = (dir: string, options: CompilerOptions = {}) => workspace(dir, options, true);
/** Compiles the artifact inputs and migrations without running the authoring diagnostics. */
export const compile = (dir: string, options: CompilerOptions = {}) =>
	workspace(dir, options, false);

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
 * field's `check`, and an integration's `bodies.test`.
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

/** Native ES modules for full declaration evaluation or the runner's callback projection, with the guest import walls. */
const bundle = Effect.fn('fuselage.bundle')(function* (
	root: string,
	code: readonly Discovered[],
	errors: CheckDiagnostic[],
	runtime: boolean = false,
	models: readonly string[] = []
) {
	const byRole = Map.groupBy(code, (f) => f.role);

	const entry = runtime
		? runtimeEntry(root, code, models)
		: [
				...code.map((f, i) => `import r${i} from ${JSON.stringify(join(root, f.path))};`),
				...(byRole.has('sync') ? [WITH_SYNCS] : []),
				`export default { ${[...byRole].map(([role, fs]) => `${role}: { ${fs.map((f) => `${JSON.stringify(f.name)}: ${role === 'model' ? withSyncs(code, f, `r${code.indexOf(f)}`) : `r${code.indexOf(f)}`}`).join(', ')} }`).join(', ')} };`
			].join('\n');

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
					minify: 'oxc',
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
							minify: {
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
	if (Buffer.byteLength(source) > GUEST_BYTES)
		errors.push({
			code: 'guest/size',
			path: 'guest.mjs',
			message: `guest.mjs is over 8 MiB`
		});
	return {
		source,
		...(sourceMap === undefined ? {} : { source_map: sourceMap }),
		...(Object.keys(assets).length > 0 ? { assets } : {})
	};
});

// The evaluation context: a frozen clock and a seeded `Math.random` (mulberry32), installed before the module runs.
const FREEZE = `{ const T = ${FROZEN}, D = Date;
	globalThis.Date = class extends D { constructor(...a) { if (a.length === 0) super(T); else super(...a); } static now() { return T; } };
	let s = 0x2545f491; Math.random = () => { s = s + 0x6d2b79f5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }`;
// Declarations are data (functions drop out of JSON). A model's bodies (its merged syncs' included) become `true` markers in
// its literal (`split_model` reads them), a sync keeps only its declared names, and a policy's verdicts `verdict: true`; which write callbacks and automation bodies exist is
// read beside them. A ctx-bearing body must be a generator.
const SERIALIZE = `(() => { const d = globalThis.__ns.default, bodies = { transforms: [], automations: [], models: [] };
	const generator = (body) => {
		if (typeof body !== 'function') return;
		const original = body[Symbol.for('norbital.fuselage.generator')] ?? body;
		if (Object.prototype.toString.call(original) !== '[object GeneratorFunction]') throw new Error('a ctx-bearing body must be a generator function, function* (…): ' + String(original).slice(0, 120));
	};
	const mark = (o) => { for (const [k, v] of Object.entries(o ?? {})) if (typeof v === 'function') o[k] = true; else if (v !== null && typeof v === 'object') mark(v); };
	const hasBody = (o) => typeof o === 'function' || o !== null && typeof o === 'object' && Object.values(o).some(hasBody);
	for (const [n, m] of Object.entries(d.model ?? {})) {
		if (Object.hasOwn(m?.spec ?? {}, 'actions')) throw new Error('model ' + JSON.stringify(n) + ' cannot declare named actions');
		const b = m?.bodies ?? {};
		if (hasBody(b)) bodies.models.push(n);
		if (Object.hasOwn(m?.spec ?? {}, 'queries')) throw new Error('model ' + JSON.stringify(n) + ' cannot declare queries: read layers, then transform them in src/lib');
		for (const body of [b.create, b.update, b.delete, ...Object.values(b.effect ?? {})]) generator(body);
		for (const s of Object.values(b.syncs ?? {})) { generator(s?.read); generator(s?.write); for (const p of Object.values(s?.parse ?? {})) generator(p); }
		for (const verb of ['create', 'update', 'delete']) if (typeof b[verb] === 'function') bodies.transforms.push(n + '.' + verb);
		mark(m?.spec);
		d.model[n] = { name: m?.name, spec: m?.spec };
	}
	for (const [n, s] of Object.entries(d.sync ?? {})) d.sync[n] = { model: s?.model, name: s?.name };
	for (const [n, a] of Object.entries(d.automation ?? {})) { generator(a?.body); if (typeof a?.body === 'function') bodies.automations.push(n); }
	for (const i of Object.values(d.integration_definition ?? {})) { generator(i?.bodies?.test); if (typeof i?.spec?.test === 'function') i.spec.test = true; }
	for (const f of Object.values(d.custom_field ?? {})) if (typeof f?.check === 'function' && f.spec) f.spec.check = true; // the write path calls the guest's validate
	for (const p of Object.values(d.policy ?? {})) for (const g of Object.values(p?.grants ?? {})) for (const op of ['create', 'update', 'delete']) if (typeof g?.[op]?.verdict === 'function') { generator(g[op].verdict); g[op].verdict = true; }
	return JSON.stringify({ roles: d, bodies }); })()`;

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
	Effect.callback<{ json: string; cpuMs: number; referenceMs: number }, EvalError>((resume) => {
		const input: EvaluateInput = {
			prelude: PRELUDE,
			freeze: FREEZE,
			script,
			serialize: SERIALIZE,
			...(assets === undefined ? {} : { assets })
		};
		const worker = new Worker(WORKER, { workerData: input, stdout: true, stderr: true });
		const fail = (message: string) =>
			resume(Effect.fail(new EvalError({ cause: new Error(message) })));
		const guard = setInterval(() => {
			worker.cpuUsage().then(
				(used) => {
					if ((used.user + used.system) / 1000 <= 100 * EVAL_CPU_MS) return;
					clearInterval(guard);
					fail('module evaluation timed out');
					void worker.terminate();
				},
				() => {} // the worker already ended; its message or error answers
			);
		}, 250);
		worker.once('message', (message: unknown) => {
			clearInterval(guard);
			void worker.terminate();
			const output = Schema.decodeUnknownOption(EvaluateOutput)(message);
			if (Option.isNone(output)) fail('the evaluation answered nothing readable');
			else if ('error' in output.value) fail(output.value.error);
			else resume(Effect.succeed(output.value));
		});
		worker.once('error', (error: Error) => {
			clearInterval(guard);
			fail(error.message);
		});
		return Effect.sync(() => {
			clearInterval(guard);
			void worker.terminate();
		});
	});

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

const evaluateTwice = Effect.fn('fuselage.evaluateTwice')(function* (
	program: GuestProgram,
	errors: CheckDiagnostic[],
	timing: boolean
) {
	const runs = yield* Effect.try({
		try: () => module_script(program.source, missing),
		catch: (cause) =>
			new EvalError({ cause: cause instanceof Error ? cause : new Error(String(cause)) })
	}).pipe(
		Effect.flatMap((script) =>
			Effect.all([evaluate(script, program.assets), evaluate(script, program.assets)], {
				concurrency: 1
			})
		),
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
	if (a === undefined || b === undefined)
		return yield* Effect.fail(
			new EvalError({ cause: new Error('missing deterministic evaluation') })
		);
	if (sha256_hex(a.json) !== sha256_hex(b.json))
		errors.push({
			code: 'load/nondeterministic',
			path: 'src',
			message: 'two evaluations of the declarations gave different manifests'
		});
	// the cheaper of the two runs at reference speed: a busy machine only ever adds CPU time, never removes it
	if (
		timing &&
		Math.min(evaluationCpuMs(a.cpuMs, a.referenceMs), evaluationCpuMs(b.cpuMs, b.referenceMs)) >
			EVAL_CPU_MS
	)
		errors.push({
			code: 'guest/eval-cpu',
			path: 'guest.mjs',
			message: `module evaluation took over ${EVAL_CPU_MS} ms of CPU`
		});
	return a.json;
});
