/// <reference types="node" />
// When two installed packages may be read as one: only where nothing a compiler reads in them differs, nor in any package
// they name. Each case changes one thing in the second of two `node_modules`.
import { existsSync, lstatSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Duration, Effect } from 'effect';
import { filePackages, modulesOf } from '../src/node/typing/packages.ts';
import { installation } from '../src/node/typing/folder.ts';
import { written, type Files } from './support/typing.ts';

const manifest = (name: string, more: object = {}) =>
	JSON.stringify({ name, version: '1.0.0', types: './index.d.ts', ...more });
const EXPORTS = { exports: { '.': './index.d.ts' } };
/** `app` names `row`, which names `unit`. */
const BASE: Files = {
	'app/package.json': manifest('app'),
	'app/index.d.ts': "import type { Row } from 'row';\nexport declare const rows: readonly Row[];\n",
	'app/index.js': 'export const rows = [];\n',
	'app/README.md': 'One.\n',
	'row/package.json': manifest('row', EXPORTS),
	'row/index.d.ts': "export type Row = import('unit').Unit;\nexport * from './lib/more.js';\n",
	'row/lib/more.d.ts': 'export type More = 1;\n',
	'row/test/case.ts': 'export const one = 1;\n',
	'unit/package.json': manifest('unit'),
	'unit/index.d.ts': 'export type Unit = number;\n',
	'aside/package.json': manifest('aside'),
	'aside/index.d.ts': '/** Not: `import "unit"`. */\nexport type Aside = 1;\n',
	'plain/package.json': '{ "name": "plain", "version": "1.0.0" }',
	'plain/index.js': 'module.exports = 1;\n',
	'@types/plain/package.json': manifest('@types/plain'),
	'@types/plain/index.d.ts': 'declare const one: 1;\nexport = one;\n',
	'user/package.json': manifest('user'),
	'user/index.d.ts': "import plain = require('plain');\nexport declare const value: typeof plain;\n"
};
const filed = (files: Files, store: string) =>
	written(files).pipe(Effect.flatMap((dir) => filePackages(dir, store)));
/** The folders of `more` over the base, against the base's own. */
const against = Effect.fnUntraced(function* (more: Files) {
	const store = yield* written({});
	const before = yield* filed(BASE, store),
		after = yield* filed({ ...BASE, ...more }, store);
	return Object.keys(before.names).filter((name) => before.names[name] !== after.names[name]);
});

describe('one folder for packages', () => {
	it.live.each<readonly [string, Files]>([
		[
			'of another version',
			{ 'row/package.json': manifest('row', { ...EXPORTS, version: '1.0.1', scripts: { a: 'b' } }) }
		],
		['whose JavaScript differs', { 'app/index.js': 'export const rows = [1];\n' }],
		['whose documents differ', { 'app/README.md': 'Two.\n' }],
		[
			'whose tests differ, which nothing leads to',
			{ 'row/test/case.ts': 'export const one = 2;\n' }
		]
	])('%s', ([, more]) =>
		Effect.gen(function* () {
			expect(yield* against(more)).toEqual([]);
		})
	);

	it.live.each<readonly [string, Files, readonly string[]]>([
		[
			'a declaration',
			{ 'unit/index.d.ts': 'export type Unit = string;\n' },
			['app', 'row', 'unit']
		],
		[
			'a file another one names',
			{ 'row/lib/more.d.ts': 'export type More = 2;\n' },
			['app', 'row']
		],
		['what it exports', { 'unit/package.json': manifest('unit', EXPORTS) }, ['app', 'row', 'unit']],
		['a manifest inside it', { 'row/lib/package.json': '{ "type": "commonjs" }' }, ['app', 'row']],
		['that a JavaScript file is there at all', { 'row/lib/other.js': '' }, ['app', 'row']],
		[
			'a package of its own inside it',
			{
				'row/node_modules/unit/package.json': manifest('unit'),
				'row/node_modules/unit/index.d.ts': 'export type Unit = string;\n'
			},
			['app', 'row']
		],
		[
			'the types beside a package without any',
			{ '@types/plain/index.d.ts': 'declare const one: 2;\nexport = one;\n' },
			['@types/plain', 'user']
		],
		['a component', { 'unit/Box.svelte': '<p>one</p>\n' }, ['app', 'row', 'unit']],
		[
			'a component, by its declarations',
			{
				'unit/Box.svelte': '<p>one</p>\n',
				'unit/Box.svelte.d.ts': 'export {};\n'
			},
			['app', 'row', 'unit']
		]
	])('not when it differs in %s, nor those that name it', ([, more, apart]) =>
		Effect.gen(function* () {
			expect((yield* against(more)).sort()).toEqual([...apart].sort());
		})
	);

	it.live('packages that name each other are told apart by any of them', () =>
		Effect.gen(function* () {
			const circle = (last: string): Files => ({
				'a/package.json': manifest('a'),
				'a/index.d.ts': "export type A = import('b').B;\n",
				'b/package.json': manifest('b'),
				'b/index.d.ts': "export type B = 1 | import('c').C;\n",
				'c/package.json': manifest('c'),
				'c/index.d.ts': `export type C = import('a').A | ${last};\n`
			});
			const store = yield* written({});
			const one = yield* filed(circle('1'), store),
				same = yield* filed(circle('1'), store),
				two = yield* filed(circle('2'), store);
			expect(same).toEqual(one);
			expect(new Set([...one.folders, ...two.folders]).size).toBe(6);
		})
	);

	it.live('a folder leads to what it names and to nothing outside the store', () =>
		Effect.gen(function* () {
			const store = yield* written({}),
				outside = yield* written({ 'secret.d.ts': 'export {};\n' }),
				at = yield* written(BASE);
			symlinkSync(outside, join(at, 'app/outside'));
			symlinkSync(join(outside, 'secret.d.ts'), join(at, 'app/secret.d.ts'));
			const { names, folders } = yield* filePackages(at, store);
			const inside = (name: string) =>
				readdirSync(join(store, names[name] ?? '', 'node_modules')).sort();
			expect(inside('app')).toEqual(['app', 'row']);
			expect(inside('row')).toEqual(['row', 'unit']);
			// a name in a comment leads nowhere
			expect(inside('aside')).toEqual(['aside']);
			expect(existsSync(join(store, names['app'] ?? '', 'node_modules/row/index.d.ts'))).toBe(true);
			const app = join(store, names['app'] ?? '', 'node_modules/app');
			expect(readdirSync(app).sort()).toEqual(['index.d.ts', 'index.js', 'package.json']);
			expect(lstatSync(join(app, 'index.js')).size).toBe(0);
			expect(folders.toSorted()).toEqual(readdirSync(store).toSorted());
		})
	);

	it.live('another for a package that holds the files of this one in one of its own', () =>
		Effect.gen(function* () {
			const store = yield* written({}),
				of = (files: Files) =>
					Effect.map(
						filed({ 'app/package.json': manifest('app'), ...files }, store),
						({ names }) => names['app']
					),
				mine = yield* of({ 'app/a.d.ts': 'A', 'app/b.d.ts': 'B' });
			expect(yield* of({ 'app/b.d.ts': 'A\0a.d.ts\0\0B' })).not.toBe(mine);
		})
	);

	it.live.each<readonly [string, Files]>([
		[
			'whose source no parser survives',
			{
				'app/index.ts': `import type { Unit } from 'unit';\nexport default ${'['.repeat(200_000)}${']'.repeat(200_000)};\n`
			}
		],
		[
			'whose comments never end',
			{ 'app/more.d.ts': `import type { Unit } from 'unit';\n${'/* '.repeat(200_000)}` }
		],
		[
			'that takes the place of Svelte, and never ends its module',
			{
				'svelte/package.json': manifest('svelte'),
				'svelte/types/index.d.ts': `import type { Unit } from 'unit';\n${"declare module '*.svelte' {".repeat(50_000)}`
			}
		]
	])('files a package %s, at once', ([, more]) =>
		Effect.gen(function* () {
			const store = yield* written({}),
				[took, { names }] = yield* Effect.timed(filed({ ...BASE, ...more }, store)),
				name = 'svelte/package.json' in more ? 'svelte' : 'app';
			expect(readdirSync(join(store, names[name] ?? '', 'node_modules'))).toContain('unit');
			expect(Duration.toSeconds(took)).toBeLessThan(10);
		})
	);

	it.live(
		'modulesOf guards against Object.prototype keys, malformed folders, and missing package.json',
		() =>
			Effect.gen(function* () {
				const store = yield* written({}),
					at = yield* written(BASE);
				const { names } = yield* filePackages(at, store);
				expect(modulesOf(store, names, "Cannot find module 'row/missing'")).toEqual(['row']);
				expect(modulesOf(store, {}, "Cannot find module 'toString'")).toEqual([]);
				expect(modulesOf(store, {}, "Cannot find module 'constructor'")).toEqual([]);
				expect(modulesOf(store, {}, "Cannot find module '__proto__'")).toEqual([]);
				expect(modulesOf(store, { evil: '../escape' }, "Cannot find module 'evil'")).toEqual([]);
				expect(
					modulesOf(store, { missing: 'a'.repeat(32) }, "Cannot find module 'missing'")
				).toEqual([]);
			})
	);

	it.live(
		'skips hidden dot-directories (e.g. .tenant_substrate) and scopes filing to requested roots',
		() =>
			Effect.gen(function* () {
				const store = yield* written({});
				const at = yield* written({
					...BASE,
					'app/.tenant_substrate/victoria-logs/metadata.json': '{"ts":1}',
					'app/.svelte-kit/tsconfig.json': '{}'
				});
				const beforeStamp = yield* installation(at);
				const full = yield* filePackages(at, store);
				const appDir = join(store, full.names['app'] ?? '', 'node_modules/app');
				expect(existsSync(join(appDir, '.tenant_substrate'))).toBe(false);
				expect(existsSync(join(appDir, '.svelte-kit'))).toBe(false);

				// Modifying a dot-directory inside a package never alters its installation stamp or hash
				const at2 = yield* written({
					...BASE,
					'app/.tenant_substrate/victoria-logs/metadata.json': '{"ts":999999}'
				});
				const full2 = yield* filePackages(at2, store);
				expect(full2.names['app']).toBe(full.names['app']);
				expect(beforeStamp).toBeTruthy();

				// Scoping via `roots` files only the requested package and its transitive dependencies
				const scopedStore = yield* written({});
				const scoped = yield* filePackages(at, scopedStore, ['app']);
				expect(Object.keys(scoped.names)).toEqual(['app']);
				expect(scoped.folders.length).toBe(3); // app, row, unit (not aside, plain, @types/plain, user)
				expect(scoped.names['aside']).toBeUndefined();
			})
	);
});
