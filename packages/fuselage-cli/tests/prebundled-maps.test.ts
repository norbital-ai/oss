// `fuselage dev` serves its pre-bundled dependencies without source maps (`prebundledMaps`); a page's own modules keep theirs.
import { expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, FileSystem } from 'effect';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import { createServer } from 'vite';
import { prebundledMaps } from '../src/compiler/artifact/client.ts';

it.live('serves a pre-bundled dependency without its source map', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		// Vite resolves modules through the temporary directory's link and serves only what is under its root
		const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
		// `a` imports `b`: its chunk imports `b`'s, as the platform chunk imports Effect's
		const packages = {
			b: 'export const two = 2;\n',
			a: "import { two } from 'b';\nexport const three = () => two + 1;\n"
		};
		for (const [name, code] of Object.entries(packages)) {
			const dir = join(root, 'node_modules', name);
			const manifest = { name, version: '1.0.0', type: 'module', exports: './index.js' };
			yield* fs.makeDirectory(dir, { recursive: true });
			yield* fs.writeFileString(join(dir, 'package.json'), JSON.stringify(manifest));
			yield* fs.writeFileString(join(dir, 'index.js'), code);
		}
		yield* fs.writeFileString(
			join(root, 'main.js'),
			"import { three } from 'a';\nconsole.log(three());\n"
		);
		const vite = yield* Effect.acquireRelease(
			Effect.promise(() =>
				createServer({
					configFile: false,
					logLevel: 'silent',
					root,
					appType: 'custom',
					publicDir: false,
					plugins: [prebundledMaps],
					optimizeDeps: { include: ['a', 'b'], noDiscovery: true },
					server: { middlewareMode: true, ws: false, watch: null }
				})
			),
			(vite) => Effect.promise(() => vite.close())
		);
		const server = createHttpServer(vite.middlewares);
		yield* Effect.acquireRelease(
			Effect.callback<void>((resume) => {
				server.listen(0, '127.0.0.1', () => resume(Effect.void));
			}),
			() =>
				Effect.callback<void>((resume) => {
					server.closeAllConnections();
					server.close(() => resume(Effect.void));
				})
		);
		const address = server.address();
		const origin = `http://127.0.0.1:${address !== null && typeof address === 'object' ? address.port : 0}`;
		const get = (path: string) =>
			Effect.promise(() => fetch(origin + path).then((response) => response.text()));
		const main = yield* get('/main.js');
		expect(main).toContain('sourceMappingURL=data:');
		const imported = /"(\/node_modules\/\.vite\/deps\/a\.js\?v=\w+)"/.exec(main);
		expect(imported).not.toBeNull();
		const dependency = yield* get(imported?.[1] ?? '');
		expect(dependency).toContain('three');
		expect(dependency).not.toContain('sourceMappingURL');
	}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
