/// <reference types="node" />
import { Effect, Predicate, Schema } from 'effect';
import { appendFileSync, realpathSync } from 'node:fs';
import { availableParallelism, loadavg, totalmem } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { Plugin, PluginOption, UserConfig } from 'vite';
import type {} from 'vitest/config';
import type { Reporter, TestCase, TestModule } from 'vitest/node';
import { EDITOR_SINGLETONS } from '../compiler/editor-dependencies.ts';
import { EXT } from '../compiler/fuselage.ts';
import { lintTree } from '../test/lint.ts';
import type { TestFileResult } from '@norbital-ai/host-api';
import { writeTypeSetup } from '../compiler/names.ts';
import { AuthorErrors, ToolFailure } from './build.ts';

/** This copy of the kit (src or build). */
const own = (path: string) => join(dirname(fileURLToPath(import.meta.url)), '..', `${path}${EXT}`);
/** The machine's workers, one per core but one: `fuselage templates test` shares them with `--maxWorkers`. */
export const workers = Math.max(1, availableParallelism() - 1);
/** What a worker of the largest suite holds on average (at 3 GiB, `WORKER_MEMORY`, it closes databases). */
export const WORKER_SHARE = 2 * 1024 ** 3;
/**
 * One suite's default workers at the machine's load: the cores left free that half its memory holds, at least 4. A
 * worker's cold start (module graph, PGlite and its checkpoint, the guest compile: ~4 s of CPU) outweighs most files'
 * own work, so on a busy machine more workers only add cold starts to the load that starves every test past the hang
 * guard; and workers whose databases crowd the memory out finish no sooner than a third as many.
 */
export const suiteWorkers = (load: number) =>
	Math.min(
		workers,
		Math.max(4, Math.min(Math.floor(workers - load), Math.floor(totalmem() / 2 / WORKER_SHARE)))
	);

type Runner = Pick<typeof import('vitest/node'), 'createVitest' | 'parseCLI' | 'startVitest'>;
const Runner = Schema.declare<Runner>(
	(input): input is Runner =>
		Predicate.isObject(input) &&
		Predicate.isFunction(input['createVitest']) &&
		Predicate.isFunction(input['parseCLI']) &&
		Predicate.isFunction(input['startVitest'])
);
type Svelte = typeof import('@sveltejs/vite-plugin-svelte').svelte;
/** Vitest as `from` (a package.json or module) resolves it, and the Svelte compiler. */
const load = Effect.fnUntraced(function* (from: string) {
	const runner = yield* Effect.tryPromise({
		try: (): Promise<unknown> =>
			import(pathToFileURL(createRequire(from).resolve('vitest/node')).href),
		catch: (cause) => new ToolFailure({ message: 'fuselage test: vitest is not installed', cause })
	}).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(Runner)),
		Effect.mapError((cause) =>
			cause instanceof ToolFailure
				? cause
				: new ToolFailure({ message: 'The workspace Vitest entry is invalid.', cause })
		)
	);
	const { svelte } = yield* Effect.tryPromise({
		try: () => import('@sveltejs/vite-plugin-svelte'),
		catch: (cause) => new ToolFailure({ message: 'The Svelte compiler could not load.', cause })
	});
	return { runner, svelte };
});
/** Characters of one failure, and of one file's together: a line of results stays readable whatever a test prints. */
const FAILURE = 4_000;
const FAILURES = 64_000;
const TESTS = 2_000;
const NAME = 300;
/** Appends each finished file to `results` as one `TestFileResult` line, at once: a run that is stopped keeps them. */
const resultsReporter = (root: string, results: string): Reporter => ({
	onTestModuleEnd(module) {
		const state = module.state();
		// cancelled before its end: not a finished file
		if (state === 'pending' || state === 'queued') return;
		let room = FAILURES;
		const failure = (errors: ReturnType<TestModule['errors']>): { failure?: string } => {
			if (errors.length === 0) return {};
			const text = stripVTControlCharacters(
				errors
					.map(({ message, diff, stacks = [] }) =>
						[
							message,
							...(typeof diff === 'string' ? [diff] : []),
							...stacks.slice(0, 3).map((at) => `at ${relative(root, at.file)}:${at.line}`)
						].join('\n')
					)
					.join('\n\n')
			).slice(0, Math.min(FAILURE, room));
			room -= text.length;
			return { failure: text };
		};
		const outside = failure([
			...module.errors(),
			...[...module.children.allSuites()].flatMap((suite) => suite.errors())
		]);
		const all = [...module.children.allTests()];
		const failed = (test: TestCase) => test.result().state === 'failed';
		const kept =
			all.length <= TESTS
				? all
				: [...all.filter(failed), ...all.filter((test) => !failed(test))].slice(0, TESTS);
		const { collectDuration, duration } = module.diagnostic();
		const line: TestFileResult = {
			path: relative(root, module.moduleId),
			state,
			...outside,
			duration: Math.round(collectDuration + duration),
			tests: kept.map((test) => {
				const result = test.result();
				return {
					name: test.fullName.slice(0, NAME),
					state: result.state === 'pending' ? 'skipped' : result.state,
					duration: Math.round(test.diagnostic()?.duration ?? 0),
					...(result.state === 'failed' ? failure([...result.errors]) : {})
				};
			}),
			...(kept.length < all.length ? { omitted: all.length - kept.length } : {})
		};
		appendFileSync(results, `${JSON.stringify(line)}\n`);
	}
});
/** The kit's plugins for one Vite server: Svelte keeps per-server state, so each project gets its own. */
const plugins = (svelte: Svelte, root: string, reporter?: Reporter): Plugin[] => {
	const theirs = (config: UserConfig) => {
		const found = (plugin: PluginOption): boolean =>
			Array.isArray(plugin)
				? plugin.some(found)
				: typeof plugin === 'object' &&
					plugin !== null &&
					!(plugin instanceof Promise) &&
					'name' in plugin &&
					plugin.name === 'vite-plugin-svelte' &&
					!mine.includes(plugin);
		return (config.plugins ?? []).some(found);
	};
	// template pages compile in Svelte's async mode (`await` in markup), as the client build compiles them
	const mine: Plugin[] = svelte({ compilerOptions: { experimental: { async: true } } }).map(
		(plugin) => ({
			...plugin,
			apply: (config, environment) =>
				!theirs(config) &&
				(plugin.apply === undefined ||
					(typeof plugin.apply === 'function'
						? plugin.apply(config, environment)
						: plugin.apply === environment.command))
		})
	);
	const kit: Plugin = {
		name: 'fuselage:test',
		// beside the reporters the workspace or the command line chose; each project calls this once
		configureVitest({ vitest }) {
			if (reporter !== undefined && !vitest.config.reporters.includes(reporter))
				vitest.config.reporters.push(reporter);
		},
		config(config) {
			const setup = (config.test ??= {});
			// the realm's rules for every suite: forks, no per-file isolation, a minute's hang guard,
			// and every failure reported
			setup.testTimeout = 60_000;
			setup.hookTimeout = 60_000;
			delete setup.bail;
			// real-browser tests live only in Fuselage's own suite
			delete setup.browser;
			setup.fileParallelism = true;
			// Separate checkouts may share one physical node_modules directory.
			setup.fsModuleCachePath ??= join(root, '.norbital', 'cache', 'vitest');
			// a template with no mechanisms of its own (blank) has nothing to prove
			setup.passWithNoTests = true;
			setup.maxWorkers ??= suiteWorkers(loadavg()[0] ?? 0);
			setup.pool = 'forks';
			// a closed test database frees its WASM heap only when collected: the kit asks for it on close
			setup.execArgv = [...new Set([...(setup.execArgv ?? []), '--expose-gc'])];
			setup.isolate = false;
			setup.setupFiles = [...new Set([own('test/dom'), ...[setup.setupFiles ?? []].flat()])];
			((config.server ??= {}).fs ??= {}).strict ??= false;
			if (setup.projects !== undefined)
				setup.projects = setup.projects.map((project) =>
					typeof project === 'string' && !/[*?{[]/.test(project) && /\.[cm]?[jt]s$/.test(project)
						? { extends: project, plugins: [...mine, kit] }
						: typeof project === 'object' && project !== null && !(project instanceof Promise)
							? { ...project, plugins: [...(project.plugins ?? []), ...mine, kit] }
							: project
				);
			return {
				resolve: {
					dedupe: [
						'@iconify/svelte',
						'effect',
						'@effect/vitest',
						'vitest',
						'@effect/platform-node',
						'@effect/platform-node-shared',
						...EDITOR_SINGLETONS
					],
					alias: [
						{ find: /^@norbital-ai\/fuselage-cli\/test$/, replacement: own('test/index') }
					],
					conditions: ['svelte', 'browser']
				}
			};
		}
	};
	return [...mine, kit];
};
/** The workspace's Vitest and what `args` ask of it, in the workspace directory with its type setup written. */
const opened = Effect.fnUntraced(function* (dir: string, args: readonly string[]) {
	yield* Effect.tryPromise({
		try: () => import(new URL('../../test-offline.mjs', import.meta.url).href),
		catch: (cause) => new ToolFailure({message: 'Could not install the offline test guard.', cause})
	});
	const root = yield* Effect.try({
		try: () => realpathSync(dir),
		catch: (cause) => new ToolFailure({ message: 'The workspace directory could not open.', cause })
	});
	// A sandbox snapshot contains authored files, not the generated config their tsconfig extends.
	yield* writeTypeSetup(root);
	const { runner, svelte } = yield* load(join(root, 'package.json'));
	process.chdir(root);
	const { filter, options } = runner.parseCLI(['vitest', 'run', ...args]);
	return {
		root,
		runner,
		svelte,
		filter,
		options: {
			// a failure is read from its message alone: Chai's default clips each value to 40 characters
			chaiConfig: { truncateThreshold: 1000 },
			...options,
			watch: false,
			// Vitest appends cliExclude to the workspace's configured or default exclusions.
			cliExclude: [...(options.cliExclude ?? []), '.norbital/**'],
			root
		}
	};
});
/** `fuselage test --list`: the suite's test files (those `args` name, or all), relative to the workspace. Runs none. */
export const testFiles = Effect.fn('fuselage.test.files')(function* (
	dir: string,
	args: readonly string[]
) {
	const { root, runner, svelte, filter, options } = yield* opened(dir, args);
	const failure = (cause: unknown) =>
		new ToolFailure({ message: 'The workspace test files could not be listed.', cause });
	const found = yield* Effect.acquireUseRelease(
		Effect.tryPromise({
			// Vite's notes go to stdout, where the list is read
			try: () =>
				runner.createVitest('test', options, { plugins: plugins(svelte, root), logLevel: 'error' }),
			catch: failure
		}),
		(vitest) =>
			Effect.tryPromise({ try: () => vitest.globTestSpecifications(filter), catch: failure }),
		(vitest) => Effect.promise(() => vitest.close())
	);
	// two projects may both run one file
	return [...new Set(found.map(({ moduleId }) => relative(root, moduleId)))].toSorted();
});
/**
 * `fuselage test`: the workspace's vitest, in process, with the kit preconfigured: the type setup written, svelte compiled,
 * `@norbital-ai/fuselage-cli/test(/browser)` on the kit's copy, DOM environments resolving the browser builds, and
 * the realm's pool, hang guard and test lint. The workspace's own vitest config still loads, and wins
 * elsewhere. No real browser: those tests live only in Fuselage's own suite. With `results`, an absolute path, each
 * finished file is appended to it as one `TestFileResult` line.
 */
export const testWorkspace = Effect.fn('fuselage.test')(function* (
	dir: string,
	args: readonly string[],
	results?: string
) {
	const { root, runner, svelte, filter, options } = yield* opened(dir, args);
	// the test lint first, but the suite still runs: every failure is reported
	const lint = yield* lintTree(root, { template: true }).pipe(
		Effect.mapError(
			(cause) => new ToolFailure({ message: 'fuselage test: the test lint failed.', cause })
		)
	);
	yield* Effect.tryPromise({
		try: () =>
			runner.startVitest('test', filter, options, {
				plugins: plugins(
					svelte,
					root,
					results === undefined ? undefined : resultsReporter(root, results)
				)
			}),
		catch: (cause) => new ToolFailure({ message: 'The workspace test runner failed.', cause })
	});
	const code = Number(process.exitCode ?? 0);
	process.exitCode = 0;
	if (lint.length > 0)
		return yield* new AuthorErrors({
			message: `The workspace tests break the test lint:\n${lint.map((line) => `  ${line}`).join('\n')}`,
			errors: []
		});
	if (code === 0) return;
	return yield* Effect.fail(
		code === 1
			? new AuthorErrors({ message: 'The workspace tests failed.', errors: [] })
			: new ToolFailure({ message: 'The workspace test runner failed.' })
	);
});
