/// <reference types="node" />
// Public pages render and resolve their initial reads inside one bounded guest invocation.
import { builtinModules } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { Effect, FileSystem } from 'effect';
import { cachedSvelte } from './svelte-cache.ts';
import { build, type Rolldown } from 'vite';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { public_page_keys } from '@norbital-ai/fuselage/artifact';
import { sha256_hex } from '@norbital-ai/store';
import { lower_guest_module } from '@norbital-ai/host-api/node/guest-hooks';
import type { Discovered } from '../discover.ts';
import { BuildError, graphSources } from './client.ts';
import { publicWrapper } from './public-wrapper.ts';
import { FUSELAGE, EXT } from '../fuselage.ts';

const SHELL = join(FUSELAGE, 'shell');
const ENTRY = 'virtual:fuselage-server-page';
const BYTES = '\0fuselage-page-bytes:';
const NODE = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const SCRIPT = /\.[cm]?[jt]sx?$/;
const GENERATOR = /\bfunction\s*\*|[{,]\s*\*\s*[\w$]+\s*\(/;
const key = JSON.stringify;
const edge = join(FUSELAGE, 'decl', 'runtime', `guest${EXT}`);

/** Compiles each public route in isolation, retaining only that component and its dependencies. */
export const buildServerPages = Effect.fn('fuselage.buildServerPages')(function* (
	directory: string,
	files: readonly Discovered[],
	m: EngineManifest,
	out: string,
	/** As `buildClient`'s: every workspace file the server pages bundle. */
	sources?: Set<string>
) {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.realPath(directory);
	const routes = public_page_keys(m);
	const pages: Record<
		string,
		{ file: string; sha256: string; script: string; script_sha256: string }
	> = {};
	if (routes.length === 0) return pages;
	const base = files.find((file) => file.role === 'messages');
	const locales = files.filter((file) => file.role === 'locale');
	for (const route of routes) {
		const name = route.slice(route.indexOf('/') + 1);
		const component = files.find((file) => file.role === 'page' && file.name === name);
		if (component === undefined)
			return yield* new BuildError({
				cause: new Error(`Public page ${route} requires its component`)
			});
		const wrapper = yield* publicWrapper(root, component, route);
		const entry = `import { install } from ${key(edge)};
import { attached } from ${key(join(FUSELAGE, 'decl', `body${EXT}`))};
import { render } from 'svelte/server';
import { framework_text, use_framework_zh } from ${key(join(SHELL, `i18n${EXT}`))};
import * as shellZh from ${key(join(SHELL, `i18n-zh${EXT}`))};
import * as uiZh from '@norbital-ai/ui/i18n-zh';
import { renderPublicPage } from ${key(join(SHELL, 'public', `server${EXT}`))};
import Page from ${key(wrapper)};
${base === undefined ? 'const base = {};' : `import base from ${key(join(root, base.path))};`}
${locales.map((file, index) => `import L${index} from ${key(join(root, file.path))};`).join('\n')}
const locales = { ${locales.map((file, index) => `${key(file.name.toLowerCase())}: L${index}`).join(', ')} };
install();
// a public page renders on the server in the workspace's locale, Chinese included
use_framework_zh(shellZh, uiZh);
export default { page: { ${key(route)}: { body: attached(function* (input, ctx) {
	const locale = input.boot.workspace.locale.toLowerCase();
	const messages = { ...framework_text(locale), ...base, ...(locales[locale] ?? locales[locale.split('-')[0]] ?? {}) };
	const boot = { ...input.boot, messages };
	const rendered = yield* renderPublicPage(
		boot,
		ctx.now,
		ctx.read,
		(context) => render(Page, { props: { boot, ctx: context } })
	);
	return { ...rendered, messages };
}, 1) } } };`;
		const assets: Record<string, Uint8Array> = {};
		let foreignAsyncHooks = false;
		// vite-plugin-svelte dedupes `svelte` to the build root, so the runtime bundled is the root's copy, not
		// necessarily the compiler's: its render context and crypto shims are whichever ones this build resolves.
		let renderContext: string | undefined;
		let svelteCrypto: string | undefined;
		const built = yield* Effect.tryPromise({
			try: (signal) =>
				build({
					root,
					configFile: false,
					logLevel: 'silent',
					define: { 'process.env.NODE_ENV': JSON.stringify('production') },
					resolve: {
						alias: [
							{ find: /^@norbital-ai\/fuselage$/, replacement: join(FUSELAGE, `index${EXT}`) }
						]
					},
					ssr: {
						target: 'webworker',
						noExternal: true,
						resolve: { conditions: ['svelte', 'module', 'production'] }
					},
					plugins: [
						{
							name: 'fuselage:server-page',
							enforce: 'pre',
							// repository-health:allow EFF3 -- Vite owns this asynchronous build hook.
							async buildStart() {
								const runtime = await this.resolve(
									'svelte/server',
									join(SHELL, 'public', `server${EXT}`),
									{
										skipSelf: true
									}
								);
								if (runtime !== null) {
									renderContext = join(dirname(runtime.id), '../internal/server/render-context.js');
									svelteCrypto = join(dirname(runtime.id), '../internal/server/crypto.js');
								}
							},
							// repository-health:allow EFF3 -- Vite owns this asynchronous resolver boundary.
							async resolveId(id, importer) {
								if (id === ENTRY) return `\0${ENTRY}`;
								if (id === 'svelte/internal/flags/async')
									throw new Error(
										'Public page SSR requires synchronous Svelte components. Read query state in markup.'
									);
								if (NODE.has(id)) {
									const from =
										importer === undefined
											? undefined
											: relative(root, importer.replace(/\?.*$/, ''));
									if (
										from !== undefined &&
										!from.startsWith('..') &&
										!from.split(sep).includes('node_modules')
									)
										throw new Error(
											`Public page ${route}: ${from} imports ${id}; its guest has no Node modules`
										);
									if (id === 'node:async_hooks' && importer !== renderContext)
										foreignAsyncHooks = true;
									// Resolve dependency builtins as real externals so standard tree shaking can remove unused
									// barrel exports. Any builtin remaining in the final program is refused below.
									return { id, external: true, moduleSideEffects: false };
								}
								if (id.endsWith('?bytes')) {
									const resolved = await this.resolve(id.slice(0, -'?bytes'.length), importer, {
										skipSelf: true
									});
									return resolved === null ? null : `${BYTES}${resolved.id}`;
								}
								// All components, including ui components, use the compiler's one Svelte runtime.
								if (
									id === 'svelte' ||
									id.startsWith('svelte/') ||
									id === '@norbital-ai/ui' ||
									id.startsWith('@norbital-ai/ui/')
								)
									return this.resolve(id, join(SHELL, 'public', `server${EXT}`), {
										skipSelf: true
									});
								return null;
							},
							transform(source, id) {
								if (id === renderContext) {
									return {
										code: source.replace(
											/import\(\s*['"]node:async_hooks['"]\s*\)/g,
											"Promise.reject(new Error('async SSR is disabled in guest'))"
										),
										map: null
									};
								}
								if (id === svelteCrypto) {
									return {
										code: source.replace(
											/import\([^)]*\)/g,
											"Promise.reject(new Error('dynamic import is disabled in guest'))"
										),
										map: null
									};
								}
								if (id.endsWith('/map/maplibre.js') || id.endsWith('/map/maplibre.ts')) {
									return {
										code: "export function load_maplibre() { return Promise.reject(new Error('maplibre is browser-only')); }",
										map: null
									};
								}
								const path = relative(root, id);
								if (
									id.startsWith('\0') ||
									path.startsWith('..') ||
									path.split(sep).includes('node_modules') ||
									!SCRIPT.test(id) ||
									!GENERATOR.test(source)
								)
									return null;
								return {
									code: `import { install as __fuselageEdge } from ${key(edge)}; __fuselageEdge();${source}`,
									map: null
								};
							},
							load(id) {
								if (id === `\0${ENTRY}`) return entry;
								if (id.endsWith('.css')) return '';
								if (!id.startsWith(BYTES)) return null;
								return readFile(id.slice(BYTES.length), { signal }).then((bytes) => {
									const hash = sha256_hex(bytes);
									assets[hash] = bytes;
									return `export default globalThis[Symbol.for('norbital.fuselage.asset')](${key(hash)});`;
								});
							}
						},
						cachedSvelte(
							{
								configFile: false,
								emitCss: false,
								compilerOptions: { dev: false, experimental: { async: false } }
							},
							join(root, '.norbital', 'cache', 'svelte')
						)
					],
					build: {
						ssr: true,
						write: false,
						minify: 'oxc',
						sourcemap: true,
						rolldownOptions: {
							platform: 'neutral',
							transform: { define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
							input: ENTRY,
							preserveEntrySignatures: 'strict',
							// Svelte uses its SSR target, while the program runs in an ECMAScript guest without Node's require.
							output: {
								format: 'es',
								codeSplitting: false,
								polyfillRequire: false,
								strictExecutionOrder: true,
								sourcemapExcludeSources: true
							}
						}
					}
				}),
			catch: (cause) => new BuildError({ cause })
		});
		const result = Array.isArray(built) ? built[0] : built;
		if (result === undefined || 'close' in result)
			return yield* new BuildError({ cause: new Error(`No server output for ${route}`) });
		const chunks = result.output.filter(
			(item): item is Rolldown.OutputChunk => item.type === 'chunk'
		);
		const chunk = chunks.find((item) => item.isEntry);
		if (sources !== undefined && chunk !== undefined) graphSources(root, chunk.moduleIds, sources);
		const runtimes = new Set(
			(chunk?.moduleIds ?? []).flatMap((id) => {
				const at = id.lastIndexOf('/node_modules/svelte/');
				return at < 0 ? [] : [id.slice(0, at)];
			})
		);
		if (runtimes.size > 1)
			return yield* new BuildError({
				cause: new Error(
					`Public page ${route} bundles ${runtimes.size} Svelte runtimes; one is required`
				)
			});
		if (chunk === undefined || chunks.length !== 1)
			return yield* new BuildError({
				cause: new Error(`Public page ${route} must emit one standalone server entry`)
			});
		// The only retained dynamic external is Svelte's sync-unreachable async renderer branch.
		// The isolate provides no module if that branch is reached.
		// Rolldown records inlined dynamic imports as references to this emitted chunk, not external modules.
		const external = [
			...chunk.imports,
			...chunk.dynamicImports.filter(
				(id) => id !== chunk.fileName && (id !== 'node:async_hooks' || foreignAsyncHooks)
			)
		];
		if (external.length !== 0)
			return yield* new BuildError({
				cause: new Error(`Public page ${route} requires unbundled modules: ${external.join(', ')}`)
			});
		if (Buffer.byteLength(chunk.code) > 8 * 1024 * 1024)
			return yield* new BuildError({
				cause: new Error(`Public page ${route} exceeds the 8 MiB guest program limit`)
			});
		const file = `server/${route}.mjs`;
		const scriptFile = `server/${route}.script.js`;
		const scriptCode = lower_guest_module(chunk.code);
		yield* fs.makeDirectory(dirname(join(out, file)), { recursive: true });
		yield* fs.writeFileString(join(out, file), chunk.code);
		yield* fs.writeFileString(join(out, scriptFile), scriptCode);
		if (chunk.map !== null && chunk.map !== undefined)
			yield* fs.writeFileString(join(out, `${file}.map`), chunk.map.toString());
		for (const [hash, bytes] of Object.entries(assets)) {
			yield* fs.makeDirectory(join(out, `server/${route}.assets`), { recursive: true });
			yield* fs.writeFile(join(out, `server/${route}.assets`, hash), bytes);
		}
		pages[route] = {
			file,
			sha256: sha256_hex(chunk.code),
			script: scriptFile,
			script_sha256: sha256_hex(scriptCode)
		};
	}
	return pages;
});
