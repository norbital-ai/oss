// The internal SPA's entry: the icons it registers and the route preloads its document carries for a host.
import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import type { ShellManifest } from '@norbital-ai/fuselage/tooling';
import { bundledIcons, demandPreloads, routePreloads } from '../src/compiler/artifact/client.ts';
import type { PlatformChunk } from '../src/compiler/artifact/platform.ts';

const placeholder = 'e("__FUSELAGE_ICON_COLLECTION__");';
const entry = { isEntry: true, fileName: 'assets/shell-1.js' };

it.effect(
	'registers every icon a module of the graph names, a component a page imports included',
	() =>
		Effect.gen(function* () {
			const { transform, renderChunk: render } = bundledIcons(['panel-left']);
			if (typeof transform !== 'object' || typeof render !== 'function')
				return yield* Effect.die(new Error('the plugin has no transform filter or chunk renderer'));
			expect(transform.filter).toEqual({ code: 'lucide:' });
			// the page names no icon of its own; the library component it imports does
			for (const [code, id] of [
				[
					"import ProductLink from '../../../lib/ui/product-link.svelte';",
					'/ws/src/app/trade/+orders.page.svelte'
				],
				[
					'Icon(node, { name: "lucide:link-2", class: "size-4" });',
					'/ws/src/lib/ui/product-link.svelte'
				]
			])
				Reflect.apply(transform.handler, undefined, [code, id]);
			const rendered = yield* Effect.promise(() =>
				Reflect.apply(render, undefined, [placeholder, entry])
			);
			const collection = /^e\((.*)\);$/.exec(String(rendered))?.[1];
			expect(JSON.parse(collection ?? 'null')).toMatchObject({
				prefix: 'lucide',
				icons: {
					'link-2': { body: expect.any(String) },
					'panel-left': { body: expect.any(String) }
				}
			});
			expect(JSON.parse(collection ?? 'null')).not.toHaveProperty(['icons', 'circle']);
			// only the entry registers the collection
			expect(
				yield* Effect.promise(() =>
					Reflect.apply(render, undefined, ['export {};', { ...entry, isEntry: false }])
				)
			).toBeNull();
		})
);

it.effect(
	'refuses an entry that registers no collection, instead of fetching every icon at runtime',
	() =>
		Effect.gen(function* () {
			const render = bundledIcons([]).renderChunk;
			if (typeof render !== 'function')
				return yield* Effect.die(new Error('the plugin renders no chunk'));
			const context = {
				error: (message: string) => {
					throw new Error(message);
				}
			};
			const failed = yield* Effect.tryPromise({
				try: () => Reflect.apply(render, context, ['export {};', entry]),
				catch: String
			}).pipe(Effect.flip);
			expect(failed).toContain('assets/shell-1.js registers no icon collection');
		})
);

const app = { title: 'Sales', description: 'Sales', icon: 'lucide:store' };
const shell: ShellManifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	apps: {
		sales: {
			...app,
			policies: ['staff'],
			pages: { orders: { title: 'Orders' }, sales: { title: 'Overview' } }
		},
		floor: {
			...app,
			shell: 'kiosk',
			policies: ['kiosk'],
			pages: { scan: { title: 'Scan' }, count: { title: 'Count' } }
		}
	}
};
const chunk = (fileName: string, imports: string[] = [], dynamicImports: string[] = []) =>
	[fileName, { fileName, imports, dynamicImports }] as const;
// a workspace chunk imports a layer module by its relative path; the layer's chunks import each other by file name
const graph = new Map<string, PlatformChunk>([
	chunk(
		'assets/shell-1.js',
		['./platform/shell-9.js'],
		['assets/orders-2.js', 'assets/overview-3.js', 'assets/scan-4.js', 'assets/count-5.js']
	),
	chunk('assets/orders-2.js', ['assets/product-link-6.js', './platform/shell-9.js']),
	chunk('assets/product-link-6.js', ['./platform/table-7.js']),
	chunk('assets/overview-3.js', [], ['assets/editor-8.js']),
	chunk('assets/editor-8.js'),
	chunk('assets/scan-4.js', ['./platform/table-7.js']),
	chunk('assets/count-5.js'),
	chunk('assets/platform/shell-9.js'),
	chunk('assets/platform/table-7.js', ['assets/platform/grid-10.js']),
	chunk('assets/platform/grid-10.js')
]);

it('maps every path of each page to its static graph beyond the entry, the layer included', () => {
	const map = routePreloads(shell, graph, 'assets/shell-1.js', [
		['sales/orders', 'assets/orders-2.js'],
		['sales/sales', 'assets/overview-3.js'],
		['kiosk/floor/scan', 'assets/scan-4.js'],
		['kiosk/floor/count', 'assets/count-5.js']
	]);
	const files = Object.fromEntries(
		Object.entries(map.routes).map(([path, indices]) => [path, indices.map((i) => map.chunks[i])])
	);
	const scan = ['assets/platform/grid-10.js', 'assets/platform/table-7.js', 'assets/scan-4.js'];
	expect(files).toEqual({
		// through the component it imports to the layer's chunks, past what the entry already preloads
		'/app/sales/orders': [
			'assets/orders-2.js',
			'assets/platform/grid-10.js',
			'assets/platform/table-7.js',
			'assets/product-link-6.js'
		],
		// the app's leaf page is at the app's own path alone; a lazy import is left to load when asked
		'/app/sales': ['assets/overview-3.js'],
		// a kiosk's first page is also at the kiosk's own path
		'/kiosk/floor': scan,
		'/kiosk/floor/scan': scan,
		'/kiosk/floor/count': ['assets/count-5.js']
	});
	expect(map.chunks).toEqual([...map.chunks].sort());
	expect(map.chunks).not.toContain('assets/platform/shell-9.js');
});

it('a page opened from another names every chunk it still needs, the layer’s included', () => {
	expect(demandPreloads(graph, 'assets/orders-2.js', 'assets/shell-1.js').toSorted()).toEqual([
		'assets/orders-2.js',
		'assets/platform/grid-10.js',
		'assets/platform/table-7.js',
		'assets/product-link-6.js'
	]);
	// a lazy import of its own is left to load when asked
	expect(demandPreloads(graph, 'assets/overview-3.js', 'assets/shell-1.js')).toEqual([
		'assets/overview-3.js'
	]);
});
