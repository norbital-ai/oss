// The platform layer carries one svelte and one ui, the shell's: a workspace import of either resolves to the shell's
// copy; the shell's own imports and every other package resolve as they are.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	SHELL,
	PLATFORM,
	lucideNames,
	barrelOrigin,
	cachedPlatformLayer,
	layerLines,
	platformConfig,
	preparedLayer,
	shellRuntime,
	type PlatformChunk,
	type PlatformLayer
} from '../src/compiler/artifact/platform.ts';
import { clientStyles, shellIcons } from '../src/compiler/artifact/client.ts';
import { memoTreeHash, pagesKey } from '../src/compiler/artifact/index.ts';
import { it as effectIt } from '@effect/vitest';
import { Effect, FileSystem } from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
import { randomUUID } from 'node:crypto';
import { scratchPath } from '../../../scripts/lib/scratch.ts';

const page = '/workspace/src/app/main/+home.page.svelte';

effectIt.live(
	'scans authored class sources without walking the installed packages or build cache',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped();
			const modules = yield* fs.makeTempDirectoryScoped();
			yield* fs.symlink(modules, join(root, 'node_modules'));
			for (const name of ['src', 'shared', '.norbital', 'dist'])
				yield* fs.makeDirectory(join(root, name));
			const css = yield* clientStyles(root, join(root, '.norbital', 'bundle'), '');
			expect(css.split('\n').filter((line) => line.startsWith('@source "'))).toEqual(
				[SHELL, join(SHELL, '..', 'page'), join(root, 'shared'), join(root, 'src')].map(
					(path) => `@source ${JSON.stringify(path)};`
				)
			);
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

effectIt.live('keys the public pages by the bytes of their graph, and nothing else', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped();
			yield* fs.writeFileString(join(root, 'page.svelte'), 'one');
			yield* fs.writeFileString(join(root, 'model.ts'), 'outside the graph');
			const key = () => pagesKey(root, 'client', ['page.svelte', 'gone.svelte']);
			const first = yield* key();
			yield* fs.writeFileString(join(root, 'model.ts'), 'edited');
			expect(yield* key()).toBe(first);
			yield* fs.writeFileString(join(root, 'page.svelte'), 'two');
			expect(yield* key()).not.toBe(first);
			yield* fs.writeFileString(join(root, 'page.svelte'), 'one');
			expect(yield* pagesKey(root, 'other', ['page.svelte', 'gone.svelte'])).not.toBe(first);
		})
	).pipe(Effect.provide(BunServices.layer))
);

effectIt.live(
	'reuses only a workspace’s SDK layer and invalidates changed or incomplete toolchains',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* scratchPath(`platform-cache-${randomUUID()}`);
				yield* fs.makeDirectory(root, { recursive: true });
				yield* Effect.addFinalizer(() =>
					fs.remove(root, { recursive: true, force: true }).pipe(Effect.orDie)
				);
				const cache = join(root, 'one', 'cache');
				let builds = 0;
				const build = (out: string, code: string) =>
					Effect.gen(function* () {
						builds++;
						yield* fs.makeDirectory(join(out, PLATFORM), { recursive: true });
						yield* fs.writeFileString(join(out, PLATFORM, 'sdk.js'), code);
						return {
							modules: new Map([['svelte', './platform/sdk.js']]),
							chunks: new Map([
								[
									'assets/platform/sdk.js',
									{ fileName: 'assets/platform/sdk.js', imports: [], dynamicImports: [] }
								]
							]),
							css: [],
							icons: ['menu'],
							startupCss: []
						} satisfies PlatformLayer;
					});
				const first = join(root, 'first'),
					next = join(root, 'next');
				yield* cachedPlatformLayer(cache, 'sdk-v1', first, build(first, 'sdk one'));
				const reused = yield* cachedPlatformLayer(cache, 'sdk-v1', next, build(next, 'wrong'));
				expect(builds).toBe(1);
				expect(reused.icons).toEqual(['menu']);
				expect(reused.modules.get('svelte')).toBe('./platform/sdk.js');
				expect(yield* fs.readFileString(join(next, PLATFORM, 'sdk.js'))).toBe('sdk one');
				yield* cachedPlatformLayer(cache, 'sdk-v2', next, build(next, 'sdk two'));
				expect(builds).toBe(2);
				const other = join(root, 'other');
				yield* cachedPlatformLayer(
					join(other, 'cache'),
					'sdk-v2',
					other,
					build(other, 'private other')
				);
				expect(yield* fs.readFileString(join(cache, 'files', 'sdk.js'))).toBe('sdk two');
				yield* fs.remove(join(cache, 'files'), { recursive: true });
				yield* cachedPlatformLayer(cache, 'sdk-v2', next, build(next, 'repaired'));
				expect(builds).toBe(4);
				// a build over a prepared layer leaves its files out and hashes as if they were there
				const prepared = yield* preparedLayer(cache);
				expect(prepared.layer.modules.get('svelte')).toBe('./platform/sdk.js');
				const whole = join(root, 'whole');
				yield* fs.makeDirectory(join(whole, 'client', PLATFORM), { recursive: true });
				yield* fs.writeFileString(join(whole, 'client', 'entry.js'), 'entry');
				yield* fs.writeFileString(join(whole, 'client', PLATFORM, 'sdk.js'), 'repaired');
				const expected = yield* memoTreeHash(whole);
				yield* fs.remove(join(whole, 'client', PLATFORM), { recursive: true });
				expect(yield* memoTreeHash(whole, layerLines(prepared, 'client'))).toBe(expected);
			})
		).pipe(Effect.provide(BunServices.layer))
);

effectIt.live('misses a layer entry that does not decode and rebuilds it', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped();
			const cache = join(root, 'cache'),
				out = join(root, 'out');
			yield* fs.makeDirectory(join(cache, 'files'), { recursive: true });
			yield* fs.writeFileString(join(cache, 'files', 'sdk.js'), 'old');
			yield* fs.writeFileString(
				join(cache, 'layer.json'),
				JSON.stringify({ key: 'sdk', modules: [], chunks: [], css: ['old.css'], digests: [] })
			);
			let builds = 0;
			const build = Effect.gen(function* () {
				builds++;
				yield* fs.makeDirectory(join(out, PLATFORM), { recursive: true });
				yield* fs.writeFileString(join(out, PLATFORM, 'sdk.js'), 'new');
				return {
					modules: new Map<string, string>(),
					chunks: new Map<string, PlatformChunk>(),
					css: ['all.css', 'start.css'],
					icons: [],
					startupCss: ['start.css']
				} satisfies PlatformLayer;
			});
			const rebuilt = yield* cachedPlatformLayer(cache, 'sdk', out, build);
			expect(rebuilt.startupCss).toEqual(['start.css']);
			expect(builds).toBe(1);
			expect(yield* fs.readFileString(join(cache, 'files', 'sdk.js'))).toBe('new');
			const reused = yield* cachedPlatformLayer(cache, 'sdk', out, build);
			expect(reused.startupCss).toEqual(['start.css']);
			expect(builds).toBe(1);
		})
	).pipe(Effect.provide(BunServices.layer))
);

describe('shellRuntime', () => {
	it('sends a workspace import of svelte or ui to the shell', () => {
		for (const id of ['svelte', 'svelte/store', '@norbital-ai/ui', '@norbital-ai/ui/layout'])
			expect(shellRuntime(id, page), id).toBe(true);
	});

	it('leaves the shell, entries and other packages alone', () => {
		expect(shellRuntime('svelte', join(SHELL, 'mount.ts'))).toBe(false);
		expect(shellRuntime('svelte', undefined)).toBe(false);
		for (const id of ['effect', 'svelte-check', '@norbital-ai/uikit'])
			expect(shellRuntime(id, page), id).toBe(false);
	});
});

import { clientImportBoundary } from '../src/compiler/artifact/client-boundary.ts';

it('imports the platform runtime without asking workspace-root resolution for another copy', async () => {
	const plugin = clientImportBoundary(
		'/workspace',
		[],
		new Map([['svelte/internal/client', './platform/client.js']])
	);
	const hook = plugin.resolveId;
	if (typeof hook !== 'function') throw new Error('Expected the client resolution hook');
	// No resolver context: a known platform entry must return before consulting Vite's dedupe resolver.
	const resolved = await Reflect.apply(hook, undefined, ['svelte/internal/client', page, {}]);
	expect(resolved).toEqual({ id: './platform/client.js', external: true });
});

effectIt.effect(
	'a barrel binding resolves to the module that defines it, through nested barrels and namespaces',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const dir = yield* fs.makeTempDirectoryScoped({
				directory: yield* scratchPath(),
				prefix: 'fuselage-barrel-'
			});
			yield* fs.makeDirectory(join(dir, 'primitives'));
			yield* fs.writeFileString(
				join(dir, 'index.js'),
				[
					"/** A table. */\nexport { default as Table } from './table/Table.svelte';",
					"export {\n/** A button. */\nButton, cn as classes } from './primitives/index.js';",
					"export * as Effect from './Effect.js';",
					"export * from './errors.js';",
					'export const local = 1;'
				].join('\n')
			);
			yield* fs.writeFileString(
				join(dir, 'errors.js'),
				"export class Failure {}\nexport * from './deeper.js';"
			);
			yield* fs.writeFileString(join(dir, 'deeper.js'), 'function deep() {}\nexport { deep };');
			yield* fs.writeFileString(
				join(dir, 'primitives', 'index.js'),
				"export { default as Button } from './button.svelte';\nexport { cn } from './cn.js';"
			);
			yield* fs.writeFileString(join(dir, 'primitives', 'cn.js'), 'export const cn = () => "";');
			const index = join(dir, 'index.js');
			expect(barrelOrigin(index, 'Table')).toEqual({
				file: join(dir, 'table', 'Table.svelte'),
				name: 'default'
			});
			expect(barrelOrigin(index, 'Button')).toEqual({
				file: join(dir, 'primitives', 'button.svelte'),
				name: 'default'
			});
			expect(barrelOrigin(index, 'classes')).toEqual({
				file: join(dir, 'primitives', 'cn.js'),
				name: 'cn'
			});
			expect(barrelOrigin(index, 'Effect')).toEqual({ file: join(dir, 'Effect.js'), name: '*' });
			// behind `export * from`, however deep
			expect(barrelOrigin(index, 'Failure')).toEqual({
				file: join(dir, 'errors.js'),
				name: 'Failure'
			});
			expect(barrelOrigin(index, 'deep')).toEqual({ file: join(dir, 'deeper.js'), name: 'deep' });
			// defined by the barrel itself, or found nowhere: the barrel keeps it
			expect(barrelOrigin(index, 'local')).toEqual({ file: index, name: 'local' });
			expect(barrelOrigin(index, 'missing')).toEqual({ file: index, name: 'missing' });
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

effectIt.effect(
	'shares only the effect modules two copies could not share; every other module is tree-shaken where it is used',
	() =>
		Effect.gen(function* () {
			const config = yield* platformConfig(
				join(SHELL, 'unused-out'),
				join(SHELL, 'unused-cache'),
				new Map()
			);
			const input = config.build?.rolldownOptions?.input;
			const effects = (Array.isArray(input) ? input : []).flatMap((id) => {
				const at = id.split('/effect/dist/')[1];
				return at === undefined ? [] : [at];
			});
			// the fiber runtime, a random-hash cache, an exported sentinel, the scheduler a `let` holds
			for (const shared of ['internal/effect.js', 'internal/core.js', 'Hash.js', 'Scheduler.js'])
				expect(effects).toContain(shared);
			// stateless modules, constant tables included
			for (const copied of ['Schema.js', 'Array.js', 'Codegen.js', 'index.js'])
				expect(effects).not.toContain(copied);
		}).pipe(Effect.provide(BunServices.layer))
);

effectIt.effect('bundles just the referenced shell icons and the originals behind aliases', () =>
	Effect.gen(function* () {
		const names = lucideNames([
			'lucide:panel-left lucide:chevron-left',
			'lucide:panel-left other:circle lucide:circle-alert'
		]);
		expect(names).toEqual(['chevron-left', 'circle-alert', 'panel-left']);
		const { icons, aliases } = yield* shellIcons(names);
		for (const name of names) expect(icons[aliases[name]?.parent ?? name]?.body).toBeTruthy();
		expect(icons).not.toHaveProperty('circle');
	})
);
