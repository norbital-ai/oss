/// <reference types="node" />
// The artifact's `client/**`: an internal SPA whose main-thread module graph initializes before admission, and a
// shared Vite/Svelte multi-entry graph for server-rendered public routes. Each public entry reaches its requested
// page and shared wrapper; the internal shell, agent and session registry remain in the private SPA.
// The SPA imports the shell, Fuselage's page entries, ui, svelte and effect from the platform layer (`platform.ts`, under
// `client/assets/platform/`), the same bytes in every artifact on this Fuselage, and bundles only the workspace's code.
// There is no template Vite config (`vite.config.ts` is deleted with no successor). Runtime assets live in the
// workspace `assets/` directory, which the artifact ships as `assets/**` and hosts serve at `/assets/*` after the
// client's own chunks; a page reaches a file there by that path, or imports one through Vite's `?url` / `?worker`,
// which this build fingerprints into `client/assets/`. A file or folder there whose name starts with a dot is neither
// shipped nor served.
import { Effect, FileSystem, Schema, Result } from 'effect';
import { cp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { Server } from 'node:http';
import {
	build,
	createServer,
	type Connect,
	type InlineConfig,
	type Plugin,
	type Rolldown
} from 'vite';
import { page_route_key, public_page_keys } from '@norbital-ai/fuselage/artifact';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import {
	page_chunk_key,
	preboot_script,
	route,
	type ShellManifest
} from '@norbital-ai/fuselage/tooling';
import type { Discovered } from '../discover.ts';
import { EDITOR_SINGLETONS } from '../editor-dependencies.ts';
import { clientImportBoundary } from './client-boundary.ts';
import {
	PLATFORM,
	lucideNames,
	platformConfig,
	platformLayer,
	cachedPlatformLayer,
	directImports,
	shellRuntime,
	SHELL,
	type PlatformLayer,
	type PlatformChunk
} from './platform.ts';
import { publicWrapper } from './public-wrapper.ts';
import { isHidden, sourceEntries } from './sources.ts';
import { cachedSvelte } from './svelte-cache.ts';
import { FUSELAGE, FUSELAGE_PACKAGE, EXT } from '../fuselage.ts';
import { sha256_hex } from '@norbital-ai/store';

const FUSELAGE_INDEX = join(FUSELAGE, `index${EXT}`);
/** The modules the SPA's entry and pages reach Fuselage by path: `fuselage dev` pre-bundles each (`fuselage:prebundled-platform`). */
const PREBUNDLED = [
	join(SHELL, `mount${EXT}`),
	FUSELAGE_INDEX,
	join(FUSELAGE, 'page', `index${EXT}`)
];
const ENTRY = 'virtual:fuselage-client';
const ViteManifest = Schema.Record(
	Schema.String,
	Schema.Struct({
		file: Schema.String,
		isEntry: Schema.optionalKey(Schema.Boolean),
		imports: Schema.optionalKey(Schema.Array(Schema.String)),
		css: Schema.optionalKey(Schema.Array(Schema.String))
	})
);
const key = JSON.stringify;
const PLATFORM_CACHE_VERSION = 8;
const escape = (text: string) =>
	text.replace(/[<&"]/g, (c) => (c === '<' ? '&lt;' : c === '&' ? '&amp;' : '&quot;'));
export class BuildError extends Schema.TaggedError<BuildError>()('BuildError', {
	cause: Schema.Defect()
}) {}
/** The workspace files in the internal SPA's module graph, and in the public pages' (browser and server) graphs. */
export type Graphs = { readonly spa: Set<string>; readonly pages: Set<string> };
/** Adds each module id under `root` (outside its `.norbital/`) to `into`, root-relative. */
export const graphSources = (root: string, ids: readonly string[], into: Set<string>) => {
	for (const id of ids) {
		const file = id.split('?', 1)[0] ?? '';
		if (file.startsWith(`${root}/`) && !file.startsWith(`${root}/.norbital/`))
			into.add(file.slice(root.length + 1));
	}
};
/** One Vite build's output: a watcher or an empty result is a failure. */
const bundle = Effect.fnUntraced(function* (config: InlineConfig) {
	const built = yield* Effect.tryPromise({
		try: () => build(config),
		catch: (cause) => new BuildError({ cause })
	});
	const result = Array.isArray(built) ? built[0] : built;
	if (result === undefined || 'close' in result)
		return yield* new BuildError({ cause: new Error('the client bundler returned no output') });
	return result;
});
const version = Effect.fnUntraced(function* (pkg: string) {
	const fs = yield* FileSystem.FileSystem;
	const decoded = yield* fs
		.readFileString(pkg)
		.pipe(
			Effect.flatMap(
				Schema.decodeUnknownEffect(
					Schema.fromJsonString(Schema.Struct({ version: Schema.optionalKey(Schema.String) }))
				)
			),
			Effect.result
		);
	return Result.isSuccess(decoded) ? (decoded.success.version ?? null) : null;
});

/** The layer's build into `out`, emptied first: a function of this Fuselage install alone. */
const buildLayer = (out: string, cache: string) =>
	Effect.gen(function* () {
		const specifiers = new Map<string, string>();
		return platformLayer(yield* bundle(yield* platformConfig(out, cache, specifiers)), specifiers);
	});
/** `fuselage platform`: this install's layer under `dir`, for every build on it to read (`preparedLayer`). */
export const prepareLayer = Effect.fn('fuselage.prepareLayer')(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	const out = join(dir, '.out'),
		cache = join(dir, '.cache');
	yield* cachedPlatformLayer(
		dir,
		`prepared-${PLATFORM_CACHE_VERSION}`,
		out,
		buildLayer(out, cache)
	);
	for (const scratch of [out, cache]) yield* fs.remove(scratch, { recursive: true, force: true });
});

/** ui's brand icons, copied beside the client's chunks under names a workspace's own `assets/` does not take. */
const ICONS = {
	'fuselage-favicon.ico': 'favicon.ico',
	'fuselage-favicon-32.png': 'favicon-32x32.png',
	'fuselage-apple-icon.png': 'apple-icon.png'
} as const;
/** The document's route preloads (`routePreloads`), which a host replaces with the links of the path it serves. */
export const ROUTE_PRELOADS = 'fuselage-route-preloads';
/** Every chunk a page path preloads, and each path's by index into them. */
export type RoutePreloads = {
	readonly chunks: readonly string[];
	readonly routes: Readonly<Record<string, readonly number[]>>;
};
/**
 * The chunks `entry` reaches in `graph` (the build's chunks and the layer's), itself included; `dynamic: false` follows
 * static imports alone, what the browser loads before the entry runs.
 */
export const reach = (graph: ReadonlyMap<string, PlatformChunk>, entry: string, dynamic = true) => {
	const reached = new Set<string>();
	const visit = (name: string): void => {
		if (reached.has(name)) return;
		const item = graph.get(name);
		if (item === undefined) return;
		reached.add(name);
		// a chunk names the chunks it imports by file name, and the layer's modules by their relative import
		for (const imported of dynamic ? [...item.imports, ...item.dynamicImports] : item.imports)
			visit(imported.startsWith('.') ? posix.join(posix.dirname(name), imported) : imported);
	};
	visit(entry);
	return reached;
};
/** What a chunk loaded on demand needs that the chunk asking for it does not hold: all of it is fetched at once. */
export const demandPreloads = (
	graph: ReadonlyMap<string, PlatformChunk>,
	file: string,
	importer: string
): string[] => {
	const held = reach(graph, importer, false);
	return [...reach(graph, file, false)].filter((name) => !held.has(name));
};
/**
 * Each internal page's paths (every one `route` opens it at) and the chunks its module reaches by static imports that
 * `entry` does not: the page's whole graph, the layer's chunks included. A host serving the document at one of those
 * paths adds them as `modulepreload` links, so the browser fetches the page with the shell instead of discovering it one
 * import level at a time. `pages` names each page's chunk by the name the shell loads it by (`page_chunk_key`).
 */
export const routePreloads = (
	shell: ShellManifest,
	graph: ReadonlyMap<string, PlatformChunk>,
	entry: string,
	pages: ReadonlyArray<readonly [name: string, chunk: string]>
): RoutePreloads => {
	const initial = reach(graph, entry, false);
	const paths: [string, string[]][] = [];
	for (const [name, chunk] of pages) {
		const files = [...reach(graph, chunk, false)].filter((file) => !initial.has(file)).sort();
		const owner = name.slice(0, name.lastIndexOf('/'));
		// `/app/<app>/<page>` and the app's leaf `/app/<app>`; `/kiosk/<kiosk>/<page>` and its first page `/kiosk/<kiosk>`
		for (const path of [`/app/${name}`, `/app/${owner}`, `/${name}`, `/${owner}`]) {
			const url = new URL(path, 'http://x');
			if (page_chunk_key(route(shell, url)) === name) paths.push([url.pathname, files]);
		}
	}
	const chunks = [...new Set(paths.flatMap(([, files]) => files))].sort();
	const index = new Map(chunks.map((file, at) => [file, at]));
	return {
		chunks,
		routes: Object.fromEntries(
			paths
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([path, files]) => [path, files.flatMap((file) => index.get(file) ?? [])])
		)
	};
};
/**
 * The document every non-`/__fuselage` path answers with. Staging's head: the brand icons, the light/dark theme colour, an
 * edge-to-edge viewport and the home-screen app meta, and the viewer's theme (`fuselage.theme`, else the system's) applied
 * before paint, so a dark page never flashes light (`shell/theme.ts` keeps it after); and the caller's boot and live
 * stream, started before any module loads (`preboot_script`), for the shell to take.
 */
const document = (
	title: string,
	entry: string,
	css: readonly string[],
	preloads: readonly string[],
	native_modules: readonly string[],
	accessStyles: string,
	routes?: RoutePreloads
) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="#fdfdfc" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#08090a" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="${escape(title)}">
<title>${escape(title)}</title>
<link rel="icon" href="/assets/fuselage-favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/assets/fuselage-favicon-32.png">
<link rel="apple-touch-icon" href="/assets/fuselage-apple-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<script>(function(){var t;try{t=localStorage.getItem('fuselage.theme')}catch(e){}var d=t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark');document.documentElement.style.colorScheme=d?'dark':'light';var c=d?'#08090a':'#fdfdfc',ms=document.querySelectorAll('meta[name="theme-color"]'),mt=ms[0];for(var i=1;i<ms.length;i++)ms[i].remove();if(mt){mt.removeAttribute('media');mt.setAttribute('content',c)}})()</script>
<script>${preboot_script()}</script>
<style>
html,body{margin:0;background-color:var(--background,#fdfdfc)}
html.dark,html.dark body{background-color:var(--background,#08090a)}
${accessStyles}
#fuselage-loading{position:fixed;inset:0;z-index:1;overflow:auto}
</style>
${css.map((c) => `<link rel="stylesheet" href="/${c}">`).join('\n')}
<script>(function(){var m=document.querySelector('meta[name="fuselage-base"]'),b=(m&&m.getAttribute('content'))||'',c;try{c=localStorage.getItem('fuselage.workspace.theme:'+b)}catch(e){}if(c){var s=document.createElement('style');s.id='fuselage-runtime-theme';s.textContent=c;document.head.appendChild(s)}var bg=getComputedStyle(document.documentElement).getPropertyValue('--background').trim();if(bg){var mt=document.querySelector('meta[name="theme-color"]');if(mt){mt.removeAttribute('media');mt.setAttribute('content',bg)}}})()</script>
${preloads.map((file) => `<link rel="modulepreload" href="/${file}">`).join('\n')}
<script type="application/json" id="fuselage-initial-modules">${key({ css, native_modules }).replaceAll('<', '\\u003c')}</script>
<script type="module" src="/${entry}"></script>
${routes === undefined ? '' : `<script type="application/json" id="${ROUTE_PRELOADS}">${key(routes).replaceAll('<', '\\u003c')}</script>\n`}</head>
<body><div id="fuselage"></div><div id="fuselage-loading" role="status" aria-live="polite" aria-busy="true" class="access-frame"><main class="access-loading-content"><div class="access-loading-cluster"><img class="access-loading-mark" src="/assets/fuselage-apple-icon.png" alt=""><h1 class="access-loading-name">${escape(title)}</h1><p class="access-loading-status">Opening workspace…</p><div class="access-loading-track" aria-hidden="true"></div></div></main></div></body>
</html>
`;

/**
 * `fuselage dev`'s pre-bundled dependencies without source maps. Vite's optimizer writes each chunk's map beside it and the
 * dev server inlines it, every source read back in, as a data URL: ~33 MB for the platform chunk. An empty map
 * (`mappings: ''`) has Vite inline none, not even its fallback. Vite keeps the written map only for code no transform
 * changed; import analysis rewrites every chunk's import of Rolldown's runtime chunk, which strict execution order has
 * each chunk import. The workspace's own modules keep their maps.
 */
export const prebundledMaps: Plugin = {
	name: 'fuselage:prebundled-maps',
	transform(code, id) {
		const optimizer = this.environment.mode === 'dev' ? this.environment.depsOptimizer : undefined;
		return optimizer?.isOptimizedDepFile(id) === true ? { code, map: { mappings: '' } } : null;
	}
};

/**
 * Whether a page dev server is asked for a name with a leading dot in its workspace, which no host serves. Under
 * `node_modules` such a name is a package's or Vite's own (`node_modules/.vite` holds what it pre-bundles).
 */
export const asksHidden = (root: string, base: string, url: string): boolean => {
	const path = Result.getOrElse(
		Result.try(() => decodeURIComponent(url.split('?', 1)[0] ?? '')),
		() => ''
	);
	const asked = path.slice(path.startsWith(base) ? base.length : 1);
	// Vite also takes a file by its own path: `/@fs/<path>`, and `/@id/<path>` for a module
	const whole = /^@(?:fs|id\/(?:__x00__)?)(\/.*)$/.exec(asked)?.[1];
	const file = relative(root, whole ?? join(root, asked))
		.split(sep)
		.join('/');
	return !file.startsWith('../') && isHidden(file.split('node_modules/', 1)[0] ?? '');
};
/**
 * `fuselage dev`'s internal SPA served from source: a Vite dev server in middleware mode under `base` whose hot updates ride
 * `server`'s upgrades at `base`, and the document that loads it. `refresh` regenerates the entry after a rebuild (a
 * changed manifest or page list) and reloads open pages when it changed. A page edit reaches the browser by hot update,
 * with no build.
 */
export const clientDevServer = Effect.fn('fuselage.clientDevServer')(function* (
	root: string,
	files: readonly Discovered[],
	m: EngineManifest,
	out: string,
	title: string,
	server: Server,
	base: string
) {
	const fs = yield* FileSystem.FileSystem;
	// modules load as the browser asks, so no graph is known up front: the entry registers every name the source spells out
	const devEntry = Effect.fnUntraced(function* (files: readonly Discovered[], m: EngineManifest) {
		const src = join(root, 'src');
		const sources = yield* Effect.forEach(
			(yield* fs.readDirectory(src, { recursive: true }))
				.filter((file) => /\.(?:svelte|[cm]?[jt]s)$/.test(file))
				.sort(),
			(file) => fs.readFileString(join(src, file)),
			{ concurrency: 8 }
		);
		const icons = [...(platform?.layer.icons ?? []), ...lucideNames([key(m), ...sources])];
		return (yield* spaEntry(root, files, m, out, title, key(yield* shellIcons(icons)))).entry;
	});
	let source = yield* devEntry(files, m);
	const vite = yield* Effect.acquireRelease(
		Effect.tryPromise({
			// Vite derives `isProduction` from the process's NODE_ENV, which its first `vite build` here set to production, and
			// a production dev server compiles no hot updates. Fuselage reads no env: a first plugin resolves this server as
			// development before Svelte's plugin reads it, and `define` gives the pages the same mode.
			try: () => {
				const config = graphConfig(root, files, () => source, false);
				return createServer({
					...config,
					base,
					mode: 'development',
					define: { 'process.env.NODE_ENV': JSON.stringify('development') },
					plugins: [
						{
							// the shell and Fuselage's page entries are imported by path, which Vite serves module by module (~200 requests a
							// load on HTTP/1.1); each is pre-bundled with svelte, ui and effect instead, so they share one copy of
							// every runtime, and only the workspace's own modules (hot-updated) remain separate requests
							name: 'fuselage:prebundled-platform',
							enforce: 'pre',
							// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
							async resolveId(id, importer, options) {
								const optimizer =
									this.environment.mode === 'dev' ? this.environment.depsOptimizer : undefined;
								if (optimizer === undefined) return null;
								const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
								// the scan itself resolves through here: it must not wait on its own end
								const scanning = 'scan' in options && options.scan === true;
								// a dependency's path carries Vite's version query
								const file = resolved?.id.split('?', 1)[0] ?? '';
								if (resolved === null || scanning || !PREBUNDLED.includes(file)) return resolved;
								await optimizer.scanProcessing;
								const metadata = optimizer.metadata;
								const info =
									metadata.optimized[file] ??
									metadata.discovered[file] ??
									optimizer.registerMissingImport(file, file);
								return optimizer.getOptimizedDepId(info);
							}
						},
						{
							// Vite marks dependency modules immutable for a year under a version keyed by the lockfile, which a local package
							// overlay never changes: a browser would keep the old packages. Revalidated instead (an unchanged module is a
							// 304); the overlay restarts this server, so what it serves is current.
							name: 'fuselage:revalidate-dependencies',
							configureServer: (dev) => {
								dev.middlewares.use((_request, response, next) => {
									const setHeader = response.setHeader.bind(response);
									response.setHeader = (name, value) =>
										name.toLowerCase() === 'cache-control' && String(value).includes('immutable')
											? setHeader(name, 'no-cache')
											: setHeader(name, value);
									next();
								});
							}
						},
						prebundledMaps,
						{
							name: 'fuselage:development',
							enforce: 'pre',
							// `order: 'pre'` as Svelte's own configResolved, which reads `isProduction`; first in the list, it runs first
							configResolved: {
								order: 'pre',
								handler: (resolved) => {
									Object.assign(resolved, {
										isProduction: false,
										env: { ...resolved.env, DEV: true, PROD: false }
									});
								}
							}
						},
						...config.plugins
					],
					appType: 'custom',
					publicDir: false,
					optimizeDeps: {
						// every Svelte file up front: a dependency found only when a lazy page loads re-bundles the others under a new
						// version, and the open page then holds two Svelte runtimes (`effect_orphan`)
						entries: ['src/**/*.svelte'],
						// ui's CommonJS dependencies: Vite never crawls a package's Svelte files, so it would not find them to pre-bundle
						include: [...PREBUNDLED, '@norbital-ai/ui > qrcode'],
						// the platform's packages in one chunk, not dozens, each entry a facade over it; other packages split as
						// imported (a lazy editor or map stays lazy). Strict order: a module in it runs when imported, not when the
						// chunk loads (`svelte/internal` throws when run). Effect is its own chunk, listed first so the platform chunk
						// does not pull it in: that chunk carries Vite's HMR client, which throws in a Web Worker that imports Effect
						rolldownOptions: {
							output: {
								strictExecutionOrder: true,
								codeSplitting: {
									groups: [
										{ name: 'effect', test: /node_modules\/effect\// },
										{
											name: 'platform',
											test: /node_modules\/(?:svelte|@norbital-ai|esm-env|clsx)\//
										}
									]
								}
							}
						}
					},
					// the build rewrites `.norbital/` on every save: none of it is a page's source
					server: { middlewareMode: true, ws: { server }, watch: { ignored: ['**/.norbital/**'] } }
				});
			},
			catch: (cause) => new BuildError({ cause })
		}),
		(vite) => Effect.promise(() => vite.close())
	);
	const accessStyles = yield* fs.readFileString(
		createRequire(import.meta.url).resolve('@norbital-ai/ui/brand/access.css')
	);
	// the entry and Vite's client under `base`; the icons and manifest stay the host's (the release's own files)
	const html = document(title, `${base.slice(1)}@id/${ENTRY}`, [], [], [], accessStyles).replace(
		'</head>',
		`<script type="module" src="${base}@vite/client"></script>\n</head>`
	);
	const refresh = Effect.fn('fuselage.clientDevServer.refresh')(function* (
		files: readonly Discovered[],
		m: EngineManifest
	) {
		const next = yield* devEntry(files, m);
		if (next === source) return;
		source = next;
		const module = vite.moduleGraph.getModuleById(`\0${ENTRY}`);
		if (module !== undefined) vite.moduleGraph.invalidateModule(module);
		vite.ws.send({ type: 'full-reload' });
	});
	const middlewares = (...[request, response, next]: Parameters<Connect.NextHandleFunction>) =>
		asksHidden(root, base, request.url ?? '/') ? next() : vite.middlewares(request, response, next);
	return { middlewares, document: html, refresh };
});

/** Lucide's icon set, loaded when first asked. */
const lucide = () => import('@iconify-json/lucide/index.js').then(({ icons }) => icons);
/** The named icons out of `source`, and the originals behind aliases. Dynamic names still use Iconify's normal lookup. */
const iconSet = (source: Awaited<ReturnType<typeof lucide>>, names: Iterable<string>) => {
	const icons: typeof source.icons = {};
	const aliases: NonNullable<typeof source.aliases> = {};
	const selected = new Set([...names].sort());
	for (const name of selected) {
		const icon = source.icons[name];
		if (icon && Object.hasOwn(source.icons, name)) icons[name] = icon;
		const alias = source.aliases?.[name];
		if (alias && source.aliases && Object.hasOwn(source.aliases, name)) {
			aliases[name] = alias;
			selected.add(alias.parent);
		}
	}
	return { prefix: source.prefix, width: source.width, height: source.height, icons, aliases };
};
/** The collection an entry registers for `names`. */
export const shellIcons = Effect.fn('fuselage.shellIcons')(function* (names: readonly string[]) {
	return iconSet(yield* Effect.promise(lucide), names);
});
/** Where the internal SPA's entry registers its icons: `bundledIcons` writes the collection there. */
const ICON_COLLECTION = '__FUSELAGE_ICON_COLLECTION__';
/**
 * Every Lucide name a module of the graph spells out (a page, a component or library it imports, a renderer, the manifest
 * the entry carries) beside the layer's own, written into the entry's collection: no literal icon reaches Iconify's API at
 * runtime. Names are collected as modules transform; chunks render once the whole graph has, so the entry sees them all.
 */
export const bundledIcons = (layer: readonly string[]): Plugin => {
	const names = new Set(layer);
	return {
		name: 'fuselage:icons',
		transform: {
			filter: { code: 'lucide:' },
			handler: (code) => {
				for (const name of lucideNames([code])) names.add(name);
				return null;
			}
		},
		// repository-health:allow EFF3 -- Vite renders chunks through its Promise plugin ABI.
		async renderChunk(code, chunk) {
			if (!chunk.isEntry) return null;
			const placeholder = new RegExp(`(["'\`])${ICON_COLLECTION}\\1`);
			if (!placeholder.test(code)) this.error(`${chunk.fileName} registers no icon collection`);
			const collection = key(iconSet(await lucide(), names));
			return code.replace(placeholder, () => collection);
		}
	};
};

// A recursive @source at the root follows the sandbox's node_modules link.
// Register authored entries separately so helpers outside src still contribute classes.
export const clientStyles = Effect.fn('fuselage.clientStyles')(function* (
	root: string,
	out: string,
	theme: string = ''
) {
	const sources = (yield* sourceEntries(root)).map((entry) => join(root, entry));
	return [
		`@import ${key(createRequire(import.meta.url).resolve('@norbital-ai/ui/base.css'))};`,
		...[SHELL, join(FUSELAGE, 'page'), ...sources].map((path) => `@source ${key(path)};`),
		`@source not ${key(out)};`,
		...(theme === '' ? [] : [theme])
	].join('\n');
});

/**
 * The internal SPA's generated entry module, registering `icons` (the collection's source text), its pages by the name the
 * shell loads each by (`page_chunk_key`), and the workspace's public page files: what the build and `fuselage dev`'s dev
 * server load.
 */
const spaEntry = Effect.fn('fuselage.spaEntry')(function* (
	root: string,
	files: readonly Discovered[],
	m: EngineManifest,
	out: string,
	title: string,
	icons: string
) {
	const fs = yield* FileSystem.FileSystem;
	const public_routes = new Set(public_page_keys(m));
	const pageFiles = files.filter((file) => file.role === 'page');
	const publicFiles = pageFiles.filter((file) => public_routes.has(page_route_key(m, file.name)));
	const named = pageFiles.map((file) => {
		const at = page_route_key(m, file.name);
		return [at.startsWith('app/') ? file.name : at, file] as const;
	});
	const pages = named.map(
		([name, file]) => `${key(name)}: () => import(${key(join(root, file.path))})`
	);
	const sessions = files.filter((f) => f.role === 'session');
	const workspaceSettings = m.workspace;
	const shell: ShellManifest = {
		workspace: workspaceSettings,
		apps: m.apps,
		groups: m.groups ?? {}
	};
	// the client stylesheet: ui's tokens + Tailwind, scanning the shell and the workspace's pages
	// generated inputs sit at a fixed path under the workspace, so a rebuild is byte for byte the same
	const gen = join(root, '.norbital', 'cache', 'client'),
		styles = join(gen, 'client.css');
	yield* fs.makeDirectory(gen, { recursive: true });
	yield* fs.writeFileString(styles, yield* clientStyles(root, out));
	// the messages: the base (`+messages.ts`) under the workspace's matching `+<locale>.messages.ts`
	const reps = files
		.filter((f) => f.role === 'representation')
		.map((f) => `${key(f.name)}: () => import(${key(join(root, f.path))})`);
	const loading = (f: (typeof files)[number]) => `() => import(${key(join(root, f.path))})`;
	// what each definition draws of its own: its pairing, its settings and its tabs, each loaded when it first shows
	const integration_uis = files
		.filter((f) => f.role === 'integration_definition')
		.flatMap(({ name }) => {
			const own = (role: 'integration_setup' | 'integration_settings') =>
				files.find((f) => f.role === role && f.name === name);
			const setup = own('integration_setup'),
				settings = own('integration_settings'),
				views = files.filter((f) => f.role === 'integration_view' && f.name.startsWith(`${name}.`));
			const parts = [
				...(setup === undefined ? [] : [`setup: ${loading(setup)}`]),
				...(settings === undefined ? [] : [`settings: ${loading(settings)}`]),
				...(views.length === 0
					? []
					: [
							`views: { ${views.map((f) => `${key(f.name.slice(name.length + 1))}: ${loading(f)}`).join(', ')} }`
						])
			];
			return parts.length === 0 ? [] : [`${key(name)}: { ${parts.join(', ')} }`];
		});
	// custom fields: the manifest's shape, and the renderer, loaded the first time a field shows (never with the entry)
	const renderers = files.filter((f) => f.role === 'renderer');
	const custom_fields = Object.entries(m.custom_fields).map(([name, spec]) => {
		const r = renderers.find((f) => f.name === name);
		return `${key(name)}: { shape: ${key(spec.shape)}${typeof spec.label === 'string' ? `, label: ${key(spec.label)}` : ''}${r === undefined ? '' : `, renderer: () => import(${key(join(root, r.path))})`} }`;
	});
	// the base plus every locale catalog: the shell selects by the viewer's choice
	const base = files.find((f) => f.role === 'messages'),
		locales = files.filter((f) => f.role === 'locale');
	// the account menu's versions: the workspace's, this Fuselage's and the building Node's. The
	// entry sets them: the shared platform layer (Nav's module) carries nothing of one workspace or build host. A
	// Fuselage outside any node_modules is a checkout, and one `env link` copied in carries `.norbital-overlay`: either
	// is the local build, whatever its version says
	const versions = {
		workspace: yield* version(join(root, 'package.json')),
		fuselage: yield* version(join(FUSELAGE_PACKAGE, 'package.json')),
		local:
			!FUSELAGE_PACKAGE.split(sep).includes('node_modules') ||
			(yield* fs.exists(join(FUSELAGE_PACKAGE, '.norbital-overlay'))),
		bun: process.versions.bun ?? process.versions.node
	};
	const entry = `import ${key(styles)};
import { addCollection } from '@iconify/svelte';
addCollection(${icons});
import { initialize_shell_assets, load_active_locale, mount_shell } from ${key(join(SHELL, `mount${EXT}`))};
${base === undefined ? 'const base = {};' : `import base from ${key(join(root, base.path))};`}
const locale_loaders = { ${locales.map((f) => `${key(f.name.toLowerCase())}: () => import(${key(join(root, f.path))})`).join(', ')} };
${sessions.map((s, i) => `import S${i} from ${key(join(root, s.path))};`).join('\n')}
globalThis.__FUSELAGE_BUILD__ = ${key(versions)};
const ready = initialize_shell_assets(import.meta.url);
Promise.all([ready, load_active_locale(${key(workspaceSettings.locale)}, locale_loaders)]).then(([, locales]) => mount_shell(document.getElementById('fuselage'), { ready, workspace_name: ${key(title)}, public_routes: ${key([...public_routes])}, manifest: ${key(shell)}, pages: { ${pages.join(', ')} },
	sessions: { ${sessions.map((s, i) => `${key(s.name)}: S${i}`).join(', ')} },
	messages: { ...base },
	locales, locale_loaders,
	integration_uis: { ${integration_uis.join(', ')} }, representations: { ${reps.join(', ')} }, custom_fields: { ${custom_fields.join(', ')} } })).catch((cause) => {
	const status = document.querySelector('#fuselage-loading p');
	if (status !== null) { status.textContent = 'The workspace could not finish loading. Reload to try again.'; status.setAttribute('role', 'alert'); }
	console.error(cause);
});`;
	return { entry, publicFiles, gen, shell, pages: named };
});
/**
 * One client graph's Vite config without its `build`: `layer` (the internal SPA) imports its modules from the platform
 * layer already built into the destination. `source` is the entry module's text, or the public entries by route.
 */
const graphConfig = (
	root: string,
	files: readonly Discovered[],
	source: () => string | Record<string, string>,
	publicPage: boolean,
	layer?: PlatformLayer
) =>
	({
		configFile: false,
		logLevel: 'silent',
		root,
		// relative: chunks and assets resolve from their importer, so the host may serve the workspace under a path
		base: './',
		resolve: {
			dedupe: EDITOR_SINGLETONS,
			alias: [{ find: /^@norbital-ai\/fuselage$/, replacement: FUSELAGE_INDEX }]
		},
		plugins: [
			clientImportBoundary(root, files, layer?.modules),
			...(layer === undefined ? [] : [directImports(layer.modules)]),
			{
				name: 'fuselage:client',
				enforce: 'pre',
				// repository-health:allow EFF3 -- Vite resolves through its Promise plugin ABI.
				async resolveId(id, importer) {
					if (id === ENTRY) return `\0${id}`;
					// The page and its controls share the shell's Svelte and UI runtime.
					if (shellRuntime(id, importer))
						return this.resolve(id, join(SHELL, `mount${EXT}`), { skipSelf: true });
					return null;
				},
				load: (id) => {
					const text = source();
					return id === `\0${ENTRY}` && typeof text === 'string' ? text : null;
				}
			},
			// template pages compile in Svelte's async mode (`await` in markup); a public page hydrates its synchronous SSR
			cachedSvelte(
				{ configFile: false, compilerOptions: { experimental: { async: !publicPage } } },
				join(root, '.norbital', 'cache', 'svelte')
			),
			import('@tailwindcss/vite').then(({ default: tailwindcss }) => tailwindcss())
		]
	}) satisfies InlineConfig;

/** The platform layer this process last built, and where. */
let platform: { readonly out: string; readonly layer: PlatformLayer } | undefined;
export const buildClient = Effect.fn('fuselage.buildClient')(function* (
	root: string,
	files: readonly Discovered[],
	m: EngineManifest,
	out: string,
	title: string,
	/** Collects every workspace file each graph bundles (root-relative): the build is reused while none changes. */
	sources?: Graphs,
	/** The layer this graph's host prepared: read, never built. */
	prepared?: PlatformLayer,
	/** The public pages' output is the caller's: only the internal SPA is built. */
	internalOnly: boolean = false,
	/** Each public route's stylesheet sources in the last build. */
	publicSources?: Readonly<Record<string, readonly string[]>>
) {
	const fs = yield* FileSystem.FileSystem;
	const sourceRoot = yield* fs.realPath(root);
	const compile = Effect.fn('fuselage.buildClient.bundle')(function* (
		source: string | Record<string, string>,
		destination: string,
		publicPage: boolean,
		layer?: PlatformLayer
	) {
		const config = graphConfig(root, files, () => source, publicPage, layer);
		// the chunks as emitted, the layer's beside them: Vite sees the layer's as externals, and would list none of them
		const emitted = new Map<string, PlatformChunk>(layer?.chunks);
		const result = yield* bundle({
			...config,
			// the internal SPA's entry registers every icon its graph, the layer and the manifest name
			plugins:
				layer === undefined
					? config.plugins
					: [
							...config.plugins,
							bundledIcons([...layer.icons, ...lucideNames([key(m)])]),
							{
								name: 'fuselage:emitted-chunks',
								generateBundle(_options, output) {
									for (const item of Object.values(output))
										if (item.type === 'chunk') emitted.set(item.fileName, item);
								}
							}
						],
			// maps name their sources but carry none: an asset's placeholder id in a source's text follows emission order, so an
			// embedded source made two builds of one workspace differ (the artifact is byte for byte)
			build: {
				outDir: destination,
				emptyOutDir: layer === undefined,
				sourcemap: false,
				...(publicPage ? { manifest: true, cssCodeSplit: true } : {}),
				// a page opened from another asks for its chunks at once, instead of discovering the layer's one import level,
				// one round trip, at a time
				...(layer === undefined
					? {}
					: {
							modulePreload: {
								resolveDependencies: (file, _deps, { hostId }) =>
									demandPreloads(emitted, file, hostId)
							}
						}),
				rolldownOptions: {
					input: typeof source === 'string' ? { shell: ENTRY } : source,
					output: { entryFileNames: 'assets/[name]-[hash].js' }
				}
			}
		});
		const chunk = result.output.find(
			(o): o is Rolldown.OutputChunk => o.type === 'chunk' && o.isEntry
		);
		if (chunk === undefined)
			return yield* Effect.fail(
				new BuildError({ cause: new Error('the client bundler emitted no entry') })
			);
		const css = result.output
			.filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'))
			.map((o) => o.fileName)
			.sort();
		const chunks = new Map(
			result.output
				.filter((item): item is Rolldown.OutputChunk => item.type === 'chunk')
				.map((item) => [item.fileName, item])
		);
		if (sources !== undefined)
			for (const item of chunks.values())
				graphSources(sourceRoot, item.moduleIds, publicPage ? sources.pages : sources.spa);
		const graph = new Map<string, PlatformChunk>([...(layer?.chunks ?? []), ...chunks]);
		// Mobile readiness must not download every lazy page, editor and optional feature before first paint.
		const native_modules = reach(graph, chunk.fileName, false);
		native_modules.delete(chunk.fileName);
		const preloads = reach(graph, chunk.fileName, false);
		preloads.delete(chunk.fileName);
		const sourcesFor = (entry: string) => {
			const reached = reach(graph, entry);
			return [
				...new Set(
					[...reached]
						.flatMap((name) => {
							const chunk = chunks.get(name);
							return chunk === undefined ? [] : Object.entries(chunk.modules);
						})
						.filter(([, module]) => module.renderedLength > 0)
						.map(([id]) => id.split('?', 1)[0] ?? '')
						.filter(
							(id) =>
								isAbsolute(id) &&
								(id.startsWith(`${sourceRoot}/`) || id.startsWith(SHELL)) &&
								/\.(?:svelte|[cm]?[jt]sx?)$/.test(id)
						)
				)
			].sort();
		};
		const manifest: typeof ViteManifest.Type = publicPage
			? yield* fs.readFileString(join(destination, '.vite', 'manifest.json')).pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ViteManifest))),
					Effect.mapError((cause) => new BuildError({ cause }))
				)
			: {};
		return {
			entry: chunk.fileName,
			css,
			immutable: [...chunks.keys(), ...css],
			preloads: [...preloads],
			native_modules: [...native_modules].sort(),
			chunks,
			graph,
			sourcesFor,
			manifest
		};
	});
	const publicEntry = Effect.fnUntraced(function* (
		bundle: Effect.Success<ReturnType<typeof compile>>,
		route: string
	) {
		const entries = [...bundle.chunks.values()].filter((chunk) => chunk.isEntry);
		const matches = entries.filter((chunk) => chunk.name === route);
		const chunk = matches[0];
		if (matches.length !== 1 || chunk === undefined)
			return yield* new BuildError({
				cause: new Error(
					`Public page ${route} has no unique Vite input entry: ${key(entries.slice(0, 20).map(({ name, fileName, facadeModuleId }) => ({ name, fileName, facadeModuleId })))}`
				)
			});
		// Vite owns manifest keys (which can reflect canonical path aliases); the emitted filename is authoritative.
		const projections = Object.entries(bundle.manifest).filter(
			([, page]) => page.isEntry === true && page.file === chunk.fileName
		);
		const projection = projections[0];
		if (projections.length !== 1 || projection === undefined)
			return yield* new BuildError({
				cause: new Error(
					`Public page ${route} has no unique Vite manifest entry for ${chunk.fileName}: ${key(
						Object.entries(bundle.manifest)
							.slice(0, 20)
							.map(([name, page]) => ({ name, file: page.file, isEntry: page.isEntry }))
					)}`
				)
			});
		return { chunk, name: projection[0], page: projection[1] };
	});
	// the layer first: it empties `out`, and the workspace's own chunks are written beside it. It is a function of this
	// Fuselage install alone, so a rebuild into the same `out` (which `writeArtifact` left holding it) reuses it
	const layerBuild = buildLayer(out, join(root, '.norbital', 'cache', 'platform'));
	// Published graphs are immutable; local overlays write a new stamp. Source-mode builds stay uncached.
	const lock =
		EXT === '.js' && (yield* fs.exists(join(root, 'bun.lock')))
			? yield* fs.readFileString(join(root, 'bun.lock'))
			: undefined;
	const overlay = yield* fs
		.readFileString(join(root, '.norbital', 'overlay.stamp'))
		.pipe(
			Effect.catchTag('PlatformError', (error) =>
				error.reason._tag === 'NotFound' ? Effect.succeed('') : Effect.fail(error)
			)
		);
	const layer =
		prepared ??
		(platform?.out === out && (yield* fs.exists(join(out, PLATFORM)))
			? platform.layer
			: lock === undefined
				? yield* layerBuild
				: yield* cachedPlatformLayer(
						join(root, '.norbital', 'cache', 'platform-layer'),
						sha256_hex(JSON.stringify([PLATFORM_CACHE_VERSION, import.meta.url, lock, overlay])),
						out,
						layerBuild
					));
	platform = { out, layer };
	const { entry, publicFiles, gen, shell, pages } = yield* spaEntry(
		root,
		files,
		m,
		out,
		title,
		key(ICON_COLLECTION)
	);
	const internal = yield* compile(entry, out, false, layer);
	const chunks = [...internal.chunks.values()];
	const pageChunks = yield* Effect.forEach(pages, ([name, file]) =>
		Effect.gen(function* () {
			const id = yield* fs.realPath(join(root, file.path));
			const chunk = chunks.find((item) => item.moduleIds.includes(id));
			if (chunk === undefined)
				return yield* new BuildError({ cause: new Error(`Page ${name} has no chunk`) });
			return [name, chunk.fileName] as const;
		})
	);
	const routes = routePreloads(shell, internal.graph, internal.entry, pageChunks);
	const css = [...layer.startupCss, ...internal.css];
	const immutable = [...layer.chunks.keys(), ...layer.css, ...internal.immutable];
	const require = createRequire(import.meta.url);
	for (const [name, source] of Object.entries(ICONS))
		yield* fs.copyFile(
			require.resolve(`@norbital-ai/ui/assets/favicon/${source}`),
			join(out, 'assets', name)
		);
	// the workspace's own `assets/**` (app banners, kiosk models, media) served at `/assets/<path>`, beside the shell's chunks
	const assets = join(root, 'assets');
	if (yield* fs.exists(assets))
		yield* Effect.tryPromise({
			try: () =>
				cp(assets, join(out, 'assets'), {
					recursive: true,
					filter: (at) => !isHidden(relative(assets, at).split(sep).join('/'))
				}),
			catch: (cause) => new BuildError({ cause })
		});
	const accessStyles = yield* fs.readFileString(
		require.resolve('@norbital-ai/ui/brand/access.css')
	);
	const baseDoc = document(
		title,
		internal.entry,
		css,
		internal.preloads,
		internal.native_modules,
		accessStyles
	);
	const headClose = baseDoc.indexOf('</head>');
	const indexHtml = document(
		title,
		internal.entry,
		css,
		internal.preloads,
		internal.native_modules,
		accessStyles,
		routes
	);
	const routeHeads = {
		index_sha256: sha256_hex(indexHtml),
		prefix: baseDoc.slice(0, headClose),
		suffix: baseDoc.slice(headClose),
		routes: Object.fromEntries(
			Object.entries(routes.routes).map(([path, indices]) => [
				path,
				indices
					.flatMap((index) => routes.chunks[index] ?? [])
					.map((file) => `<link rel="modulepreload" href="/${file}">\n`)
					.join('')
			])
		)
	};
	yield* fs.writeFileString(join(out, 'index.html'), indexHtml);
	const publicPages: Record<string, { entry: string; css: string[] }> = {};
	let discoveredSources: Readonly<Record<string, readonly string[]>> = {};
	const publicEntries: Record<string, string> = {};
	const publicStylesheets = new Map<string, string>();
	for (const file of internalOnly ? [] : publicFiles) {
		const route = page_route_key(m, file.name);
		const publicStyles = join(gen, `${encodeURIComponent(route)}.css`);
		yield* fs.writeFileString(
			publicStyles,
			`@import ${key(require.resolve('@norbital-ai/ui/base.css'))};\n@source ${key(join(root, file.path))};\n@source ${key(join(SHELL, 'public', 'PublicPage.svelte'))};\n`
		);

		const wrapper = yield* publicWrapper(root, file, route);
		const browser = join(gen, 'public', `${route}.ts`);
		yield* fs.makeDirectory(dirname(browser), { recursive: true });
		yield* fs.writeFileString(
			browser,
			`import ${key(publicStyles)};
import { Effect } from 'effect';
import Page from ${key(wrapper)};
import { hydrate_public_page } from ${key(join(SHELL, 'public', `client${EXT}`))};
Effect.runPromise(hydrate_public_page(Page, ${key(route)})).catch((cause) => {
	console.error('Public page could not hydrate', cause);
	const status = document.createElement('p'); status.setAttribute('role', 'alert'); status.textContent = 'This page could not become interactive. Reload to try again.'; document.getElementById('fuselage')?.append(status);
});`
		);
		publicEntries[route] = browser;
		publicStylesheets.set(route, publicStyles);
	}
	if (!internalOnly && publicFiles.length > 0) {
		// Tailwind's sources are transitive, and a whole-public-graph pass finds them without rebuilding each route. The
		// last build's list starts the first pass, so an edit that leaves the graph as it was needs only that one pass.
		const destination = join(out, 'public');
		const styled = Effect.fnUntraced(function* (route: string, sources: readonly string[]) {
			const styles = publicStylesheets.get(route);
			if (styles === undefined)
				return yield* new BuildError({
					cause: new Error(`Public page ${route} has no generated stylesheet`)
				});
			yield* fs.writeFileString(
				styles,
				`@import ${key(require.resolve('@norbital-ai/ui/base.css'))};\n${sources
					.map((path) => `@source ${key(path)};`)
					.join('\n')}\n`
			);
		});
		for (const [route, sources] of Object.entries(publicSources ?? {}))
			if (publicStylesheets.has(route)) yield* styled(route, sources);
		let built = yield* compile(publicEntries, destination, true);
		const found: Record<string, readonly string[]> = {};
		for (const route of Object.keys(publicEntries))
			found[route] = built.sourcesFor((yield* publicEntry(built, route)).chunk.fileName);
		if (key(found) !== key(publicSources ?? {})) {
			for (const [route, sources] of Object.entries(found)) yield* styled(route, sources);
			built = yield* compile(publicEntries, destination, true);
		}
		discoveredSources = found;
		immutable.push(...built.immutable.map((file) => `public/${file}`));
		for (const route of Object.keys(publicEntries)) {
			const { name, page } = yield* publicEntry(built, route);
			const seen = new Set<string>(),
				css = new Set<string>();
			let missing: string | undefined;
			// Match Vite's static import CSS order; Vite's preload helper owns dynamically imported JS and CSS.
			const collect = (name: string): void => {
				if (seen.has(name)) return;
				seen.add(name);
				const chunk = built.manifest[name];
				if (chunk === undefined) {
					missing = name;
					return;
				}
				for (const imported of chunk.imports ?? []) collect(imported);
				for (const file of chunk.css ?? []) css.add(`public/${file}`);
			};
			collect(name);
			if (missing !== undefined)
				return yield* new BuildError({
					cause: new Error(`Public page ${route} has an incomplete Vite manifest: ${missing}`)
				});
			const assets = { entry: `public/${page.file}`, css: [...css] };
			publicPages[route] = assets;
			const prefix = `public/${route}`;
			yield* fs.makeDirectory(join(out, prefix), { recursive: true });
			yield* fs.writeFileString(
				join(out, prefix, 'index.html'),
				`<!doctype html>
<html lang="__FUSELAGE_PUBLIC_LOCALE__"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content"><meta name="fuselage-release" content="__FUSELAGE_PUBLIC_RELEASE__"><title>${escape(title)}</title>
${assets.css.map((css) => `<link rel="stylesheet" href="/${css}">`).join('\n')}
<!--fuselage-public-head--><script type="module" src="/${assets.entry}"></script></head><body><div id="fuselage"><!--fuselage-public-body--></div><script type="application/json" id="fuselage-public-hydration">__FUSELAGE_PUBLIC_HYDRATION__</script></body></html>`
			);
		}
	}
	return {
		entry: internal.entry,
		css,
		immutable: [...new Set(immutable)].sort(),
		pages: publicPages,
		publicSources: discoveredSources,
		routeHeads
	};
});
