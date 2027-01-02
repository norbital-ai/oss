// Shared Vitest runner for colocated platform kernel TLA+ specifications (`src/**/*.verify.tla.ts`).
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	describe as defaultDescribe,
	expect as defaultExpect,
	it as defaultIt
} from '@effect/vitest';
import { Effect } from 'effect';
import { makeTlaTsBackend, resolveTlaBin } from './backend.ts';
import { lintVerifySpec } from './spec-lint.ts';

/** One discovered platform verification specification under a package's `src/` tree. */
export interface PlatformTlaSpec {
	/** Package-relative POSIX path of the specification (`src/…/.verify.tla.ts`). */
	readonly name: string;
	/** Absolute filesystem path of the specification. */
	readonly path: string;
}

/** Optional test-runner hooks when invoking from a standalone package with its own Vitest instance. */
export interface PlatformTlaSuiteApi {
	/** Suite registration function (`describe`). */
	readonly describe: typeof defaultDescribe;
	/** Assertion function (`expect`). */
	readonly expect: typeof defaultExpect;
	/** Effect-aware test registration function (`it`). */
	readonly it: typeof defaultIt;
}

/** Configuration for `describePlatformTlaSpecs`. */
export interface PlatformTlaSpecsOptions {
	/** Human-readable package label used in suite and discovery test names. */
	readonly label: string;
	/** Calling test file's `import.meta.url` (resolves `packageRoot` as its parent directory unless `packageRoot` is given). */
	readonly testFileUrl: string;
	/** Optional explicit package root directory; defaults to the parent of `testFileUrl`. */
	readonly packageRoot?: string | undefined;
	/** Minimum number of colocated `.verify.tla.ts` specs expected to be discovered under `src/` (default `1`), whatever `part` this file checks. */
	readonly minSpecs?: number | undefined;
	/**
	 * The share of the package's specs this file checks, `[index, of]` from 1, where all of them in one file outlast a CI
	 * shard: a file is the least a shard can take. The files are `tla-specs.<index>.test.ts`, and each checks that the
	 * others are there.
	 */
	readonly part?: readonly [index: number, of: number] | undefined;
	/** Maximum distinct states explored per spec (default `200_000`). */
	readonly maxStates?: number | undefined;
	/** Maximum BFS depth per spec (default `30`). */
	readonly maxDepth?: number | undefined;
	/** Per-spec verifier time limit in milliseconds (default `15_000`). */
	readonly specTimeoutMs?: number | undefined;
	/** Per-test Vitest time limit in milliseconds (default `20_000`). */
	readonly caseTimeoutMs?: number | undefined;
	/** Optional test-runner hooks override for standalone packages outside the main workspace root. */
	readonly suite?: PlatformTlaSuiteApi | undefined;
}

/** Recursively discovers every `*.verify.tla.ts` file under `srcDir`, sorted in code-unit order. */
export function collectVerifySpecs(
	srcDir: string,
	packageRoot: string
): readonly PlatformTlaSpec[] {
	const found: PlatformTlaSpec[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith('.verify.tla.ts')) {
				found.push({ name: relative(packageRoot, full).replaceAll('\\', '/'), path: full });
			}
		}
	};
	walk(srcDir);
	return found.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Part `index` (from 1) of a sorted list shared by `of` files: every `of`-th entry, so each is in one part alone and a folder's costly specs are spread. */
export function specsOfPart<A>(
	specs: readonly A[],
	[index, of]: readonly [index: number, of: number]
): readonly A[] {
	return specs.filter((_, at) => at % of === index - 1);
}

/**
 * Registers a Vitest suite that discovers every colocated `.verify.tla.ts` spec under a platform
 * package's `src/` tree, runs AST spec lint (`lintVerifySpec`), and exhaustively model-checks each spec with `tla-ts`.
 * A spec fails where an action throws, and where it exports a function the checker never calls or whose answer it drops.
 * @param options Package root, discovery bounds, and optional verifier limits.
 */
export function describePlatformTlaSpecs(options: PlatformTlaSpecsOptions): void {
	const packageRoot =
		options.packageRoot ?? resolve(dirname(fileURLToPath(options.testFileUrl)), '..');
	const srcDir = join(packageRoot, 'src');
	const specFiles = collectVerifySpecs(srcDir, packageRoot);
	const { part } = options;
	const minSpecs = options.minSpecs ?? 1;
	const maxStates = options.maxStates ?? 200_000;
	const maxDepth = options.maxDepth ?? 30;
	const specTimeoutMs = options.specTimeoutMs ?? 15_000;
	const caseTimeoutMs = options.caseTimeoutMs ?? Math.max(specTimeoutMs + 5_000, 20_000);
	const suiteDescribe = options.suite?.describe ?? defaultDescribe;
	const suiteExpect = options.suite?.expect ?? defaultExpect;
	const suiteIt = options.suite?.it ?? defaultIt;

	suiteDescribe(
		`${options.label} formal verification specifications (src/**/*.verify.tla.ts)${part === undefined ? '' : `, part ${part[0]} of ${part[1]}`}`,
		() => {
			suiteIt(
				`discovers ${options.label} TLA+ specifications and locates the tla-ts backend`,
				() => {
					suiteExpect(specFiles.length).toBeGreaterThanOrEqual(minSpecs);
					suiteExpect(resolveTlaBin()).toBeDefined();
				}
			);

			if (part !== undefined)
				suiteIt(`has a test file for each part of ${options.label}'s specifications`, () => {
					const [index, of] = part;
					const testFile = fileURLToPath(options.testFileUrl);
					const files = Array.from({ length: of }, (_, at) => `tla-specs.${at + 1}.test.ts`);
					suiteExpect(basename(testFile)).toBe(files[index - 1]);
					suiteExpect(
						readdirSync(dirname(testFile))
							.filter((name) => /^tla-specs(?:\.\d+)?\.test\.ts$/.test(name))
							.toSorted()
					).toEqual(files.toSorted());
				});

			for (const spec of part === undefined ? specFiles : specsOfPart(specFiles, part)) {
				suiteIt.live(
					`verifies ${spec.name}`,
					() =>
						Effect.gen(function* () {
							const source = readFileSync(spec.path, 'utf8');
							const lintErrors = lintVerifySpec(spec.name, source, { absPath: spec.path });
							suiteExpect(lintErrors, lintErrors.map((d) => d.message).join('\n')).toEqual([]);

							const backend = makeTlaTsBackend(packageRoot);
							const outcome = yield* backend.checkSpec(spec.path, {
								maxStates,
								maxDepth,
								timeoutMs: specTimeoutMs
							});
							const detail =
								outcome.kind === 'violated'
									? outcome.violation.summary
									: outcome.kind === 'error'
										? outcome.error
										: 'ok';
							suiteExpect(outcome.kind, `${spec.name}: ${detail}`).toBe('passed');
							suiteExpect(outcome.distinctStates).toBeGreaterThan(1);
						}),
					caseTimeoutMs
				);
			}
		}
	);
}
