import { guardBrowser } from './tests/support/browser-policy.ts';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { playwright } from '@vitest/browser-playwright';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/** Same-origin SSE for browser `EventSource` tests — not a second live server. */
function liveFixture(): Plugin {
	const hello = JSON.stringify({ t: 'hello', conn: 'browser', v: 0 });
	const patch = JSON.stringify({ t: 'delta', view: 'orders', v: 1, ops: [] });
	return {
		name: 'fuselage:live-fixture',
		configureServer(server) {
			const middleware = (
				req: { url?: string; method?: string; on(event: string, cb: () => void): void },
				res: {
					writeHead(code: number, headers: Record<string, string>): void;
					write(chunk: string): void;
					end(): void;
				},
				next: () => void
			) => {
				const path = (req.url ?? '').split('?')[0];
				if (path !== '/__fuselage/live' || req.method !== 'GET') {
					next();
					return;
				}
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					Connection: 'keep-alive',
					'Access-Control-Allow-Origin': '*'
				});
				res.write(`data: ${hello}\n\n`);
				res.write(`data: ${patch}\n\n`);
				const beat = setInterval(() => res.write(': keepalive\n\n'), 15_000);
				req.on('close', () => {
					clearInterval(beat);
					res.end();
				});
			};
			server.middlewares.use(middleware);
		}
	};
}

/** MapLibre from `node_modules` where a page loads it from its CDN: a test reaches nothing outside this machine. */
function localMapLibre(): Plugin {
	const ui = fileURLToPath(new URL('../ui/package.json', import.meta.url));
	const dist = dirname(createRequire(ui).resolve('maplibre-gl/dist/maplibre-gl.css'));
	return {
		name: 'fuselage:local-maplibre',
		enforce: 'pre',
		transform(code, id) {
			const file = id.split('?')[0];
			if (file?.endsWith('/ui/src/map/maplibre.ts'))
				return code.replace(
					'https://cdn.jsdelivr.net/npm/maplibre-gl@${VERSION}/dist',
					`/@fs${dist}`
				);
			if (file?.endsWith('/ui/src/map/basemap.ts'))
				return code.replace('https://tiles.openfreemap.org/planet', '/__fixture/missing-tiles');
		},
		configureServer(server) {
			server.middlewares.use('/__fixture/missing-tiles', (_req, res) => {
				res.writeHead(503).end();
			});
		}
	};
}

/** `@norbital-ai/fuselage` and its subpaths as this source: one copy of every module for the suite and fuselage-cli's source. */
const SOURCE = Object.entries({
	'': 'index',
	'/artifact': 'engine/artifact/index',
	'/engine': 'engine/index',
	'/errors': 'decl/errors',
	'/host-api': 'host-api',
	'/protocol': 'protocol/index',
	'/tooling': 'tooling/index'
}).map(([subpath, file]) => ({
	find: new RegExp(`^@norbital-ai/fuselage${subpath}$`),
	replacement: fileURLToPath(new URL(`./src/${file}.ts`, import.meta.url))
}));

/** What the browser tests import from `node_modules`, optimized before the first file runs. */
const BROWSER_DEPS = [
	'@codemirror/lang-javascript',
	'@codemirror/lang-json',
	'@codemirror/language',
	'@codemirror/state',
	'@codemirror/view',
	'@iconify/svelte',
	'@internationalized/date',
	'@lezer/highlight',
	'codemirror',
	'd3-scale',
	'd3-shape',
	'effect/Effect',
	'effect/Predicate',
	'layerchart',
	'marked',
	'qrcode',
	'tailwind-merge',
	'tailwind-variants'
].map((name) => (name === '@iconify/svelte' ? name : `@norbital-ai/ui > ${name}`));

// One Node project (a minute's hang guard) and the browser project
// (https://vitest.dev/guide/browser/): one headless Chromium browser shared by its files.
// Agent web browsing uses its separate Obscura fleet. Each project is self-contained
// (`extends: false`): none inherits the root's plugins or test options.

export default defineConfig({
	plugins: [liveFixture(), svelte()],
	resolve: { conditions: ['svelte', 'browser'] },
	test: {
		sequence: { concurrent: false },
		coverage: {
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.d.ts'],
			reporter: ['text', 'json-summary']
		},
		projects: [
			{
				extends: false,
				plugins: [svelte()],
				resolve: {
					conditions: ['svelte', 'browser'],
					// fuselage-cli's test databases and guest bundler, which the suite imports from source, read this source
					alias: SOURCE
				},
				test: {
					name: 'node',
					environment: 'node',
					// files share a worker (`isolate: false`): a stubbed global or env var must not reach the next file
					restoreMocks: true,
					unstubEnvs: true,
					unstubGlobals: true,
					// happy-dom 21 loads no stylesheet or iframe unless asked: the shell's asset readiness waits on one, a PDF preview on the other
					environmentOptions: {
						happyDOM: { settings: { enableCSSFileLoading: true, enableIframePageLoading: true } }
					},
					include: ['tests/*.test.ts'],
					exclude: ['build/**', '.norbital/**', 'tests/*.browser.test.ts'],
					pool: 'forks',
					execArgv: [
						'--preload',
						fileURLToPath(new URL('../fuselage-cli/test-offline.mjs', import.meta.url))
					],
					isolate: false,
					testTimeout: 60_000,
					hookTimeout: 60_000,
					sequence: { groupOrder: 0 }
				}
			},
			{
				extends: false,
				plugins: [liveFixture(), localMapLibre(), svelte(), tailwindcss()],
				resolve: { alias: SOURCE },
				// this project inherits nothing (`extends: false`): without the list a dependency found mid-run is
				// optimized late, Vite reloads, and every file after it fails to import
				optimizeDeps: {
					include: BROWSER_DEPS
				},
				test: {
					name: 'browser',
					include: ['tests/**/*.browser.{test,spec}.ts'],
					exclude: ['build/**', '.norbital/**'],
					setupFiles: ['tests/support/offline.ts', 'tests/support/desktop.ts'],
					sequence: { groupOrder: 1 },
					// a document per file: files that share one (`isolate: false`) share its listeners and loaded modules, so a
					// sheet opened in one file keeps the viewport bound for the next
					browser: {
						enabled: true,
						commands: { guardBrowser },
						provider: playwright({
							launchOptions: {
								args: [
									'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
								]
							}
						}),
						instances: [{ browser: 'chromium' }],
						headless: process.env['PLAYWRIGHT_HEADED'] !== '1'
					}
				}
			}
		]
	},
	optimizeDeps: { include: BROWSER_DEPS },
	server: { fs: { strict: true, allow: [fileURLToPath(new URL('../..', import.meta.url))] } }
});
