/// <reference types="node" />
// When two installed packages may be read as one: only where nothing a compiler reads in them differs, nor in any package
// they name. Each case changes one thing in the second of two `node_modules`.
import { existsSync, lstatSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { filePackages } from '../src/node/typing/packages.ts';
import { written, type Files } from './support/typing.ts';

const manifest = (name: string, more: object = {}) =>
	JSON.stringify({ name, version: '1.0.0', types: './index.d.ts', ...more });
/** `app` names `row`, which names `unit`. */
const BASE: Files = {
	'app/package.json': manifest('app'),
	'app/index.d.ts': "import type { Row } from 'row';\nexport declare const rows: readonly Row[];\n",
	'app/index.js': 'export const rows = [];\n',
	'app/README.md': 'One.\n',
	'row/package.json': manifest('row'),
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
		['of another version', { 'row/package.json': manifest('row', { version: '1.0.1', scripts: { a: 'b' } }) }],
		['whose JavaScript differs', { 'app/index.js': 'export const rows = [1];\n' }],
		['whose documents differ', { 'app/README.md': 'Two.\n' }],
		['whose tests differ, which nothing leads to', {
			'row/package.json': manifest('row'),
			'row/index.d.ts': BASE['row/index.d.ts'] ?? '',
			'app/more.md': ''
		}]
	])('%s', ([, more]) =>
		Effect.gen(function* () {
			expect(yield* against(more)).toEqual([]);
		})
	);

	it.live.each<readonly [string, Files, readonly string[]]>([
		['a declaration', { 'unit/index.d.ts': 'export type Unit = string;\n' }, ['app', 'row', 'unit']],
		['a file another one names', { 'row/lib/more.d.ts': 'export type More = 2;\n' }, ['app', 'row']],
		['what it exports', { 'unit/package.json': manifest('unit', { exports: { '.': './index.d.ts' } }) }, ['app', 'row', 'unit']],
		['a manifest inside it', { 'row/lib/package.json': '{ "type": "commonjs" }' }, ['app', 'row']],
		['that a JavaScript file is there at all', { 'row/lib/other.js': '' }, ['app', 'row']],
		['a package of its own inside it', {
			'row/node_modules/unit/package.json': manifest('unit'),
			'row/node_modules/unit/index.d.ts': 'export type Unit = string;\n'
		}, ['app', 'row']],
		['the types beside a package without any', { '@types/plain/index.d.ts': 'declare const one: 2;\nexport = one;\n' }, ['@types/plain', 'user']],
		['a component', { 'unit/Box.svelte': '<p>one</p>\n' }, ['app', 'row', 'unit']],
		['a component, by its declarations', {
			'unit/Box.svelte': '<p>one</p>\n',
			'unit/Box.svelte.d.ts': 'export {};\n'
		}, ['app', 'row', 'unit']]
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
			const inside = (name: string) => readdirSync(join(store, names[name] ?? '', 'node_modules')).sort();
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
});
