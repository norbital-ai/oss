// File runs' host half ("Running a file"): Node's resolution over a tree and the bundler's process — a
// bundle asked again is not built again, every error is at the author's file and line.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { resolver } from '../../host-api/src/node/bundler/resolver.ts';
import { local_bundler, machine_bundler } from '@norbital-ai/host-api/node';
import { is_off, tree_digest, type Bundled, type BundlerPort } from '@norbital-ai/host-api';
import { BROKEN, files_of, RENDER, REPORT, type Tree } from './support/run-file-trees.ts';

const mounted = (tree: Tree) =>
	new Map(files_of(tree).map(([path, bytes]) => [`/app/${path}`, bytes] as const));
const request = (tree: Tree, entry: string) => {
	const files = files_of(tree);
	return { digest: tree_digest(files), entry, files };
};
const errorsOf = (bundled: Bundled) => ('errors' in bundled ? bundled.errors : []);

describe('the file-run resolver', () => {
	it('resolves by Node’s rules inside the tree only', () => {
		const resolve = resolver(
			mounted({
				...REPORT,
				...RENDER,
				'scripts/addon.node': 'x',
				'scripts/math.ts': 'export const n: number = 42;',
				'scripts/lib/index.ts': 'export {};',
				'scripts/lib/summarize.ts': 'export {};',
				'scripts/data/index.json': '{}'
			})
		);
		const from = '/app/scripts/report.js';
		expect(resolve('./math', from, 'import')).toEqual({ path: '/app/scripts/math.ts' });
		expect(resolve('./lib', from, 'import')).toEqual({ path: '/app/scripts/lib/index.ts' });
		expect(resolve('./lib/summarize', from, 'import')).toEqual({
			path: '/app/scripts/lib/summarize.js'
		});
		expect(resolve('./lib/summarize', from, 'require')).toEqual({
			path: '/app/scripts/lib/summarize.js'
		});
		expect(resolve('../../shared', '/app/scripts/lib/summarize.js', 'require')).toEqual({
			path: '/app/shared/index.js'
		});
		expect(resolve('./data', from, 'require')).toEqual({ path: '/app/scripts/data/index.json' });
		expect(resolve('dayjs', from, 'require')).toEqual({
			path: '/app/node_modules/dayjs/dayjs.min.js'
		});
		expect(resolve('mdlite', '/app/scripts/render.mjs', 'import')).toEqual({
			path: '/app/node_modules/mdlite/index.mjs'
		});
		// the ES-module-only package has no require condition
		expect(resolve('mdlite', from, 'require')).toEqual({ error: "Cannot find module 'mdlite'" });
		expect(resolve('node:fs/promises', from, 'import')).toEqual({ builtin: 'fs/promises' });
		expect(resolve('buffer', from, 'require')).toEqual({ builtin: 'buffer' });
		expect(resolve('node:child_process', from, 'import')).toEqual({
			error: "'node:child_process' is not available in run_js"
		});
		expect(resolve('zlib', from, 'require')).toEqual({
			error: "'zlib' is not available in run_js"
		});
		expect(resolve('../../../etc/passwd', from, 'require')).toEqual({
			error: "'../../../etc/passwd' is outside the file's tree"
		});
		expect(resolve('/etc/hosts', from, 'import')).toEqual({
			error: "'/etc/hosts' is outside the file's tree"
		});
		expect(resolve('./addon.node', from, 'require')).toEqual({
			error: "'./addon.node' is a native addon; not available in run_js"
		});
		expect(resolve('left-pad', from, 'require')).toEqual({
			error: "Cannot find module 'left-pad'"
		});
	});
});

describe('the bundler', () => {
	it.live(
		'bundles a CommonJS script and an ES module as written, each once per tree, entry and version',
		() =>
			Effect.gen(function* () {
				const port = yield* machine_bundler();
				const report = yield* Effect.promise((signal) =>
					port.bundle(request(REPORT, 'scripts/report.js'), signal)
				);
				expect(errorsOf(report)).toEqual([]);
				if (!('code' in report)) return;
				// one module that imports nothing, mapped to the tree's own paths
				expect(report.code).not.toMatch(/^\s*import\s/m);
				expect(report.code).toMatch(/\.builtin\(["']fs["']\)/);
				expect(JSON.parse(report.map).sources).toEqual(
					expect.arrayContaining([
						'scripts/report.js',
						'scripts/lib/summarize.js',
						'shared/index.js',
						'node_modules/dayjs/dayjs.min.js'
					])
				);
				const render = yield* Effect.promise((signal) =>
					port.bundle(request(RENDER, 'scripts/render.mjs'), signal)
				);
				expect(errorsOf(render)).toEqual([]);
				// a repeat is answered by the tree's digest: its files are not read again
				const again = yield* Effect.promise((signal) =>
					port.bundle({ ...request(REPORT, 'scripts/report.js'), files: [] }, signal)
				);
				expect(again).toEqual(report);
			})
	);
	it.live('fails a bundle at the author’s file, line and column', () =>
		Effect.gen(function* () {
			const port = yield* machine_bundler();
			const errors = (entry: string) =>
				Effect.promise((signal) => port.bundle(request(BROKEN, entry), signal)).pipe(
					Effect.map((bundled) => errorsOf(bundled)[0] ?? '')
				);
			expect(yield* errors('scripts/broken.mjs')).toMatch(/^scripts\/lib\/bad\.mjs:3:\d+: /);
			expect(yield* errors('scripts/missing.mjs')).toBe(
				"scripts/missing.mjs:2:25: Cannot find module './lib/nowhere.mjs'\n    import { nothing } from './lib/nowhere.mjs';"
			);
			expect(yield* errors('scripts/no-export.mjs')).toMatch(
				/^scripts\/no-export\.mjs:1:\d+: "subtitle" is not exported by "scripts\/lib\/title\.mjs"/
			);
			expect(yield* errors('scripts/escape.mjs')).toBe(
				"scripts/escape.mjs:1:19: '../../../../../etc/hosts' is outside the file's tree\n    import hosts from '../../../../../etc/hosts';"
			);
			expect(yield* errors('scripts/spawn.mjs')).toBe(
				"scripts/spawn.mjs:1:26: 'node:child_process' is not available in run_js\n    import { execSync } from 'node:child_process';"
			);
			expect(yield* errors('scripts/nowhere.js')).toBe("Cannot find module 'scripts/nowhere.js'");
			// a require() that cannot resolve bundles, and throws when it is called
			const os = yield* Effect.promise((signal) =>
				port.bundle(request(BROKEN, 'scripts/os.js'), signal)
			);
			expect('code' in os && os.code).toContain(
				"'os' is not available in run_js (required by scripts/os.js)"
			);
		})
	);
	it.live('takes no path out of the tree and no tree past its limit', () =>
		Effect.gen(function* () {
			const port = yield* machine_bundler();
			const bundle = (path: string, bytes: Uint8Array) =>
				Effect.promise((signal) =>
					port.bundle({ digest: path, entry: 'main.ts', files: [[path, bytes]] }, signal)
				).pipe(Effect.map(errorsOf));
			for (const path of [
				'../main.ts',
				'/etc/main.ts',
				'a/../../main.ts',
				'a\\main.ts',
				'a//main.ts'
			])
				expect(yield* bundle(path, new Uint8Array())).toEqual([
					'the bundler failed: a path is not inside the tree'
				]);
			expect(yield* bundle('main.ts', new Uint8Array(16 * 1024 * 1024 + 1))).toEqual([
				'the bundler failed: the tree is over 16 MiB'
			]);
		})
	);
	it.live('goes on after a caller gave up on its bundle', () =>
		Effect.gen(function* () {
			const port = yield* machine_bundler();
			const caller = new AbortController();
			const given = port.bundle(request(RENDER, 'scripts/render.mjs'), caller.signal);
			const next = port.bundle(request(REPORT, 'scripts/report.js'), new AbortController().signal);
			caller.abort();
			yield* Effect.promise(() => expect(given).rejects.toBeDefined());
			expect(errorsOf(yield* Effect.promise(() => next))).toEqual([]);
		})
	);
	it.live('bundles the same under the system’s confinement, where the system has one', () =>
		Effect.gen(function* () {
			const port = yield* local_bundler();
			if (is_off(port)) return;
			const bundle = (from: BundlerPort) =>
				Effect.promise((signal) => from.bundle(request(REPORT, 'scripts/report.js'), signal));
			expect(yield* bundle(port)).toEqual(yield* bundle(yield* machine_bundler()));
		})
	);
});
