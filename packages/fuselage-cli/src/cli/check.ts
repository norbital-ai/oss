/// <reference types="node" />
/**
 * `fuselage check`, the one diagnosis entry point: the compiler's checks, then the type check and the type-assertion lint. A repository's CI runs it
 * on each template, and the sandbox's check job runs it once per tree. The type check is one `tsc --api`
 * whole-program diagnose ("Check: one type service for every tenant") over the workspace on disk:
 * every package, `svelte` and svelte2tsx's shims included, resolves from the workspace's own `node_modules`, so a
 * component and the shims type against one copy. The audit is the host's, never part of a check.
 */
import { Effect, FileSystem, Option, Path, Schema } from 'effect';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { check } from '../compiler/check/index.ts';
import { Diagnostic } from '@norbital-ai/host-api';
import { writeTypeSetup } from '../compiler/names.ts';
import { asserted } from '../test/lint.ts';
import { ToolFailure } from './build.ts';

const SKIPPED = new Set(['node_modules', '.norbital', '.git', '.svelte-kit', 'dist']);
/** The generated type setup the workspace's `tsconfig.json` extends and includes. */
const GENERATED = ['.norbital/tsconfig.json', '.norbital/names.ts', '.norbital/fuselage.d.ts'];
const TEXT = /\.(ts|mts|cts|svelte|json|js|mjs)$/;
/** Every text file the checker reads, by workspace-relative path: the authored tree and the generated type setup. */
export const workspaceFiles = Effect.fn('fuselage.workspaceFiles')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	// the heavy and derived folders sit at the root; everything else is the workspace's own
	const rels = [...GENERATED];
	for (const name of yield* fs.readDirectory(root)) {
		if (SKIPPED.has(name)) continue;
		const at = path.join(root, name);
		if ((yield* fs.stat(at)).type === 'File') rels.push(name);
		else
			for (const inner of yield* fs.readDirectory(at, { recursive: true }))
				if ((yield* fs.stat(path.join(at, inner))).type === 'File')
					rels.push(path.join(name, inner));
	}
	const files = new Map<string, string>();
	for (const rel of rels.filter((rel) => TEXT.test(rel)).toSorted())
		if (yield* fs.exists(path.join(root, rel)))
			files.set(rel, yield* fs.readFileString(path.join(root, rel)));
	return files;
});
/**
 * The whole program's errors and warnings over `root` (the compiler's `--fail-on-warnings` bar). The last check's state,
 * kept beside the type cache, lets one after an edit recheck only the changed files and the files reaching them.
 */
const typeDiagnostics = Effect.fn('fuselage.typeDiagnostics')(function* (
	root: string,
	files: ReadonlyMap<string, string>,
	basis: string
) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		kept = path.join(root, '.norbital', 'cache', 'types-state.json');
	// a build needs no checker: load its TypeScript 7 API only when a check asks for it
	const { type_service, DiagnosisState } = yield* Effect.tryPromise({
		try: () => import('@norbital-ai/host-api/node'),
		catch: (cause) => new ToolFailure({ message: `the type check: ${String(cause)}` })
	});
	const prior = (yield* fs.exists(kept))
		? yield* fs.readFileString(kept).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DiagnosisState))),
				Effect.tapCause((cause) =>
					Effect.logWarning(`a full type check: ${kept} is unreadable`, cause)
				),
				Effect.option,
				Effect.map(Option.getOrUndefined)
			)
		: undefined;
	const answer = yield* type_service
		.check_workspace(files, `${root}/node_modules`, {
			basis,
			...(prior === undefined ? {} : { prior })
		})
		.pipe(Effect.mapError((e) => new ToolFailure({ message: `the type check: ${e.message}` })));
	yield* fs.makeDirectory(path.dirname(kept), { recursive: true });
	yield* fs.writeFileString(kept, JSON.stringify(answer.state));
	return answer.found
		.filter((d) => d.category === 'error' || d.category === 'warning')
		.map((d) => ({
			code: d.code === 0 ? 'types/svelte' : `types/TS${d.code}`,
			path: d.path,
			line: d.line,
			message: `${d.path}:${d.line}:${d.column}: ${d.message}`
		}));
});
/** The Svelte compiler's own shape, as far as the check reads it (the workspace's version, decoded once). */
const SvelteWarnings = Schema.Struct({
	warnings: Schema.Array(
		Schema.Struct({
			code: Schema.String,
			message: Schema.String,
			start: Schema.optionalKey(Schema.Struct({ line: Schema.Number, column: Schema.Number }))
		})
	)
});
/**
 * The Svelte compiler's warnings (a11y, unused CSS, runes misuse) for every component, from the workspace's own
 * `svelte`: the type service sees types only, and a warning fails a check as it always has. A component that does not
 * compile is the type stage's `types/svelte` error, not repeated here.
 */
const svelteWarnings = Effect.fn('fuselage.svelteWarnings')(function* (
	root: string,
	files: ReadonlyMap<string, string>
) {
	const components = [...files].filter(([rel]) => rel.endsWith('.svelte'));
	if (components.length === 0) return [];
	const compiler = yield* Effect.tryPromise({
		try: async (): Promise<{ compile: (source: string, options: object) => unknown }> =>
			import(pathToFileURL(createRequire(`${root}/package.json`).resolve('svelte/compiler')).href),
		catch: (cause) =>
			new ToolFailure({ message: `the workspace's svelte compiler: ${String(cause)}` })
	});
	const decode = Schema.decodeUnknownOption(SvelteWarnings);
	const warned = yield* Effect.forEach(components, ([rel, source]) =>
		Effect.try(() =>
			compiler.compile(source, {
				filename: rel,
				generate: false,
				experimental: { async: true }
			})
		).pipe(
			Effect.option,
			Effect.map((compiled) =>
				Option.match(Option.flatMap(compiled, decode), {
					onNone: () => [],
					onSome: ({ warnings }) =>
						warnings.map((w) => ({
							code: `svelte/${w.code}`,
							path: rel,
							line: w.start?.line ?? 1,
							message: `${rel}:${w.start?.line ?? 1}:${(w.start?.column ?? 0) + 1}: ${w.message}`
						}))
				})
			)
		)
	);
	return warned.flat();
});
/** The type-assertion lint (`test/assertions.ts`) over the authored modules: each cast or non-null assertion an error. */
const assertionDiagnostics = Effect.fn('fuselage.assertionDiagnostics')(function* (
	files: ReadonlyMap<string, string>
) {
	const { lintAssertions } = yield* Effect.tryPromise({
		try: () => import('../test/assertions.ts'),
		catch: (cause) => new ToolFailure({ message: `the assertion lint: ${String(cause)}` })
	});
	return [...files]
		.filter(([rel]) => asserted(rel))
		.flatMap(([rel, text]) =>
			lintAssertions(rel, text).map(({ line, message }) => ({
				code: 'types/assertion',
				path: rel,
				line,
				message: `${rel}:${line}: ${message}`
			}))
		);
});
const TypeCache = Schema.Struct({ key: Schema.String, diagnostics: Schema.Array(Diagnostic) });
/** The files of a package that decide what the checker sees: its manifest, declarations and components. */
const JUDGED = /(^|\/)package\.json$|\.d\.ts$|\.svelte$/;
/**
 * What the type stage stands on besides the workspace's files: the content of each judging package's manifest,
 * declarations and components (a same-version republish or a relink rewrites them in place).
 */
const packagesKey = Effect.fn('fuselage.packagesKey')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		hash = createHash('sha256');
	const modules = path.join(root, 'node_modules'),
		scope = path.join(modules, '@norbital-ai');
	const judges = [
		...((yield* fs.exists(scope))
			? (yield* fs.readDirectory(scope)).map((n) => `@norbital-ai/${n}`)
			: []),
		'svelte'
	].toSorted();
	for (const name of judges) {
		const dir = path.join(modules, name);
		if (!(yield* fs.exists(path.join(dir, 'package.json')))) continue;
		const real = yield* fs.realPath(dir);
		const judged = (yield* fs.readDirectory(real, { recursive: true }))
			.filter((file) => JUDGED.test(file) && !file.split(path.sep).includes('node_modules'))
			.toSorted();
		hash.update(`\0${name}\0`);
		for (const file of judged)
			hash.update(`\0${file}\0`).update(yield* fs.readFile(path.join(real, file)));
	}
	return hash.digest('hex');
});
const keyOf = (files: ReadonlyMap<string, string>, packages: string) => {
	const hash = createHash('sha256');
	for (const [file, text] of files) hash.update(`\0${file}\0`).update(text);
	return hash.update(`\0${packages}`).digest('hex');
};
/** What the type stage judges: every file the checker reads, and the judging packages' content. */
export const typeKey = Effect.fn('fuselage.typeKey')(function* (
	root: string,
	files: ReadonlyMap<string, string>
) {
	return keyOf(files, yield* packagesKey(root));
});
/** The type stage: unchanged sources and judging packages answer from the cache. */
export const types = Effect.fn('fuselage.types')(function* (
	root: string,
	options: { readonly types?: boolean; readonly tsTypes?: boolean } = {}
) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path,
		dir = path.join(root, '.norbital', 'cache'),
		file = path.join(dir, 'types.json');
	if (!(yield* fs.exists(path.join(root, 'tsconfig.json')))) return [];
	yield* writeTypeSetup(root);
	// when the caller skips the whole type stage (`--no-types`), return after writing type setup
	if (options.types === false) return [];
	const files = yield* workspaceFiles(root);
	// when the warm host TS 7 service owns whole-program TS/Svelte type checking (`--no-ts-types`),
	// still run Svelte compiler warnings and type-assertion lint in the sandbox without spawning a cold TS 7 process
	if (options.tsTypes === false)
		return [...(yield* svelteWarnings(root, files)), ...(yield* assertionDiagnostics(files))];
	const packages = yield* packagesKey(root),
		key = keyOf(files, packages);
	const hit = yield* fs
		.readFileString(file)
		.pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(TypeCache))),
			Effect.option,
			Effect.map(Option.filter((entry) => entry.key === key))
		);
	if (Option.isSome(hit)) return [...hit.value.diagnostics];
	const diagnostics = [
		...(yield* Effect.scoped(typeDiagnostics(root, files, packages))),
		...(yield* svelteWarnings(root, files)),
		...(yield* assertionDiagnostics(files))
	];
	yield* fs.makeDirectory(dir, { recursive: true });
	yield* fs.writeFileString(file, JSON.stringify({ key, diagnostics }));
	return diagnostics;
});
/** Every diagnostic of `root`: the compiler's checks, then (once they pass far enough to read a manifest) the types. */
export const diagnose = Effect.fn('fuselage.diagnose')(function* (
	root: string,
	options: { readonly types?: boolean; readonly tsTypes?: boolean } = {}
) {
	const result = yield* check(root);
	return {
		stages: result.stages,
		advice: result.advice,
		errors: [
			...result.errors,
			...(result.manifest === undefined ? [] : yield* types(root, options))
		]
	};
});
