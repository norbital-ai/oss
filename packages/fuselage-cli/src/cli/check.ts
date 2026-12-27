/// <reference types="node" />
/**
 * `fuselage check`, the one diagnosis entry point: the compiler's checks, then the type check and the type-assertion lint.
 * A repository's CI runs it on each template, and the sandbox's check job runs it once per tree. The type errors are the
 * type service's, asked of the workspace on disk with the names index this check has just made: every package, `svelte`
 * included, is the workspace's own. The audit is the host's, never part of a check.
 */
import { Effect, FileSystem, Option, Path, Schema } from 'effect';
import { createRequire } from 'node:module';
import { type CheckDiagnostic, NAMES_INDEX } from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import { check } from '../compiler/check/index.ts';
import { FRESH, type Kept, keptAnswers } from '../compiler/check/kept.ts';
import { Finding } from '../compiler/check/rules.ts';
import { asserted } from '../test/lint.ts';
import { ToolFailure } from './build.ts';

/** The type service's errors and warnings over `root`. */
const typeDiagnostics = Effect.fn('fuselage.typeDiagnostics')(function* (
	root: string,
	files: ReadonlyMap<string, string>
) {
	const { folderSources, installed, typeErrors, typesClient } = yield* node;
	const types = yield* typesClient();
	const source = folderSources()(root, files, yield* installed(`${root}/node_modules`));
	return typeErrors(yield* types.errors(source));
}, Effect.scoped);
/** (a build needs neither: loaded only when a check asks) */
const node = Effect.tryPromise({
	try: () => import('@norbital-ai/host-api/node'),
	catch: (cause) => new ToolFailure({ message: `the type check: ${String(cause)}` })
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
const Findings = Schema.Array(Finding);
type Compiler = { readonly compile: (source: string, options: object) => unknown };
/** `ctx` is one object for as long as a page is mounted, so reading it once is right. */
const CTX_READ_ONCE = /^This reference only captures the initial value of `ctx`/;
/**
 * The Svelte compiler's warnings (a11y, unused CSS, runes misuse) for every component, from the workspace's own
 * `svelte`: the type check sees types only. A component that does not compile is the type stage's `types/svelte` error,
 * not repeated here.
 */
const svelteWarnings = Effect.fn('fuselage.svelteWarnings')(function* (
	root: string,
	files: ReadonlyMap<string, string>,
	kept: Kept
) {
	const components = [...files].filter(([rel]) => rel.endsWith('.svelte'));
	if (components.length === 0) return [];
	const { compile } = yield* Effect.try({
		// (`import` finds no name in this build of it, which is one file and not two hundred)
		try: (): Compiler => createRequire(`${root}/package.json`)('svelte/compiler'),
		catch: (cause) =>
			new ToolFailure({ message: `the workspace's svelte compiler: ${String(cause)}` })
	});
	const warnings = (rel: string, source: string) => {
		const compiled = Option.liftThrowable(compile)(source, {
			filename: rel,
			generate: false,
			experimental: { async: true }
		});
		if (Option.isNone(compiled)) return [];
		return Schema.decodeUnknownSync(SvelteWarnings)(compiled.value)
			.warnings.filter(({ message }) => !CTX_READ_ONCE.test(message))
			.map(({ code, message, start }) => ({
				code: `svelte/${code}`,
				path: rel,
				line: start?.line ?? 1,
				message: `${rel}:${start?.line ?? 1}:${(start?.column ?? 0) + 1}: ${message}`
			}));
	};
	return components.flatMap(([rel, source]) =>
		kept.answer(Findings, ['svelte', rel, sha256_hex(source)], () => warnings(rel, source))
	);
});
/** The type-assertion lint (`test/assertions.ts`) over the authored modules: each cast or non-null assertion an error. */
const assertionDiagnostics = Effect.fn('fuselage.assertionDiagnostics')(function* (
	files: ReadonlyMap<string, string>,
	kept: Kept
) {
	const { lintAssertions } = yield* Effect.tryPromise({
		try: () => import('../test/assertions.ts'),
		catch: (cause) => new ToolFailure({ message: `the assertion lint: ${String(cause)}` })
	});
	return [...files]
		.filter(([rel]) => asserted(rel))
		.flatMap(([rel, text]) =>
			kept.answer(Findings, ['assertions', rel, sha256_hex(text)], () =>
				lintAssertions(rel, text).map(({ line, message }) => ({
					code: 'types/assertion',
					path: rel,
					line,
					message: `${rel}:${line}: ${message}`
				}))
			)
		);
});
/**
 * The type stage over a checked workspace, `names` its names index. A host whose own service gives the type errors leaves
 * them out here (`tsTypes: false`) and takes the index from `.norbital/names.ts` to ask it with.
 */
export const types = Effect.fn('fuselage.types')(function* (
	root: string,
	names: string,
	{ tsTypes = true, kept = FRESH }: { readonly tsTypes?: boolean; readonly kept?: Kept } = {}
) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	const none: { readonly errors: readonly CheckDiagnostic[]; readonly advice: readonly CheckDiagnostic[] } =
		{ errors: [], advice: [] };
	if (!(yield* fs.exists(path.join(root, 'tsconfig.json')))) return none;
	if (!tsTypes) yield* fs.writeFileString(path.join(root, NAMES_INDEX), names);
	const { workspaceFiles } = yield* node;
	const files = yield* workspaceFiles(root, names);
	return {
		errors: [
			...(tsTypes ? yield* typeDiagnostics(root, files) : []),
			...(yield* assertionDiagnostics(files, kept))
		],
		advice: yield* svelteWarnings(root, files, kept)
	};
}, Effect.catchTag('TypingError', ({ message }) =>
	Effect.fail(new ToolFailure({ message: `the type check: ${message}` }))
));
/** Every diagnostic of `root`: the compiler's checks, then (once they pass far enough to name the models) the types. */
export const diagnose = Effect.fn('fuselage.diagnose')(function* (
	root: string,
	options: { readonly types?: boolean; readonly tsTypes?: boolean } = {}
) {
	const { kept, save } = yield* keptAnswers(root);
	const { stages, errors, advice, names } = yield* check(root, { kept });
	const typed =
		names === undefined || options.types === false
			? undefined
			: yield* types(root, names, { ...options, kept });
	if (typed !== undefined) yield* save;
	return {
		stages,
		errors: [...errors, ...(typed?.errors ?? [])],
		advice: [...advice, ...(typed?.advice ?? [])]
	};
});
