/// <reference types="node" />
import { Effect, Predicate, Schema } from 'effect';
import { realpathSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Plugin, PluginOption, UserConfig } from 'vite';
import type {} from 'vitest/config';
import { EDITOR_SINGLETONS } from '../compiler/editor-dependencies.ts';
import { EXT } from '../compiler/fuselage.ts';
import { lintTree } from '../test/lint.ts';
import { writeTypeSetup } from '../compiler/names.ts';
import { AuthorErrors, ToolFailure } from './build.ts';

/** This copy of the kit (src or build). */
const own = (path: string) => join(dirname(fileURLToPath(import.meta.url)), '..', `${path}${EXT}`);
/** The machine's workers, one per core but one: `fuselage templates test` shares them with `--maxWorkers`. */
export const workers = Math.max(1, availableParallelism() - 1);
/**
 * One suite's default workers at the machine's load: the cores left free, at least 4. A worker's cold start (module
 * graph, PGlite and its checkpoint, the guest compile: ~4 s of CPU) outweighs most files' own work, so on a busy machine
 * more workers only add cold starts to the load that starves every test past the hang guard.
 */
export const suiteWorkers = (load: number) =>
	Math.min(workers, Math.max(4, Math.floor(workers - load)));

type Runner = Pick<typeof import('vitest/node'), 'parseCLI' | 'startVitest'>;
const Runner = Schema.declare<Runner>(
	(input): input is Runner =>
		Predicate.isObject(input) &&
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
/** The kit's plugins for one Vite server: Svelte keeps per-server state, so each project gets its own. */
const plugins = (svelte: Svelte, root: string): Plugin[] => {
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
/**
 * `fuselage test`: the workspace's vitest, in process, with the kit preconfigured: the type setup written, svelte compiled,
 * `@norbital-ai/fuselage-cli/test(/browser)` on the kit's copy, DOM environments resolving the browser builds, and
 * the realm's pool, hang guard and test lint. The workspace's own vitest config still loads, and wins
 * elsewhere. No real browser: those tests live only in Fuselage's own suite.
 */
export const testWorkspace = Effect.fn('fuselage.test')(function* (
	dir: string,
	args: readonly string[]
) {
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
	// the test lint first, but the suite still runs: every failure is reported
	const lint = yield* lintTree(root, { template: true }).pipe(
		Effect.mapError(
			(cause) => new ToolFailure({ message: 'fuselage test: the test lint failed.', cause })
		)
	);
	yield* Effect.tryPromise({
		try: () =>
			runner.startVitest(
				'test',
				filter,
				// a failure is read from its message alone: Chai's default clips each value to 40 characters
				{
					chaiConfig: { truncateThreshold: 1000 },
					...options,
					// Vitest appends cliExclude to the workspace's configured or default exclusions.
					cliExclude: [...(options.cliExclude ?? []), '.norbital/**'],
					root
				},
				{
					plugins: plugins(svelte, root)
				}
			),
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
