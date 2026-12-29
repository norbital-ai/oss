/// <reference types="node" />
// One service for every workspace: it checks scripts and source by turns, each person's own copy apart, ends what takes too
// much, and shows nobody a file that is not theirs.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Fiber } from 'effect';
import type { ScriptCheckResult } from '../src/typing.ts';
import { typesClient } from '../src/node/typing/client.ts';
import { installed, localStore, workspaceFiles } from '../src/node/typing/folder.ts';
import { typing_port } from '../src/node/typing/port.ts';
import { TypingError } from '../src/node/typing/process.ts';
import { twice } from '../src/node/typing/service.ts';
import {
	editor,
	fuselage,
	modules,
	ownStore,
	places,
	scripts,
	TSCONFIG,
	written
} from './support/typing.ts';

ownStore();

const SCOPE = [
	'type CodeModeInput = { readonly files: readonly [] };',
	'type OrderRow = { readonly id: string; readonly customer: string; readonly total: number };',
	'declare const ctx: {',
	'  readonly query: { readonly orders: (read: { readonly name: "default"; readonly limit?: number }) => Promise<{ readonly rows: readonly OrderRow[] }> };',
	'  readonly create: { readonly orders: (rows: readonly { readonly customer: string; readonly total: number }[]) => Promise<{ readonly kind: "committed" }> };',
	'};'
].join('\n');
/** Every order of nine letters: far past any limit, where the compiler would stop by itself at ten. */
const ORDERS =
	'type Orders<T extends string, U extends string = T> = [T] extends [never] ? [] : T extends T ? [T, ...Orders<Exclude<U, T>>] : never;';
const ALL = "Orders<'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i'>";
const ENDLESS = `${ORDERS} const all: ${ALL} = []; return all;`;
const TOO_MUCH = `${ORDERS}\nexport const all: ${ALL} = [];\n`;
const codes = (result: ScriptCheckResult) =>
	result.ok ? [] : result.diagnostics.map((d) => d.code);

describe('scripts', () => {
	it.live(
		'are answered with their JavaScript or their errors, and a type with its whole shape',
		() =>
			Effect.gen(function* () {
				const billed: [string, number][] = [];
				const types = yield* typesClient({ onCpu: (...bill) => void billed.push(bill) });
				const { workspace } = yield* scripts(types, 'a', yield* modules(fuselage('one')));
				const port = typing_port(types, Effect.succeed(workspace));
				const check = (code: string) =>
					Effect.promise(() => port.check_script({ code, scopeDts: SCOPE }));
				const good = yield* check(
					'const rows: readonly { customer: string; total: number }[] = [{ customer: "Acme", total: 10 }];\nreturn await ctx.create.orders(rows);'
				);
				expect(good).toMatchObject({ ok: true, js: expect.stringContaining('ctx.create.orders') });
				expect(good.ok && good.js).not.toContain('readonly {');
				expect(
					yield* Effect.promise(() =>
						port.describe_types({
							preamble:
								"import type { Release } from '@norbital-ai/fuselage';\ntype Order = { readonly customer: string; readonly total: number };",
							expressions: ['Order', 'Release', 'Missing', '(order: Order) => Promise<void>']
						})
					)
				).toMatchObject([
					{ ok: true, type: expect.stringContaining('customer: string') },
					{ ok: true, type: '"one"' },
					{ ok: false, error: expect.stringContaining('Missing') },
					{ ok: true, type: '(order: Order) => Promise<void>' }
				]);
				// its workspace pays for both
				expect(billed.map(([id]) => id)).toEqual(['a', 'a']);
				expect(billed.reduce((sum, [, cpuMs]) => sum + cpuMs, 0)).toBeGreaterThan(0);
				const none = typing_port(types, Effect.succeed(null));
				expect(
					codes(yield* Effect.promise(() => none.check_script({ code: '', scopeDts: '' })))
				).toEqual(['code-mode/type-service-unavailable']);
			})
	);

	it.live('are held to the strict rules source is held to, by their own lines', () =>
		Effect.gen(function* () {
			const { check } = yield* scripts(yield* typesClient(), 'a', yield* modules(fuselage('one')));
			const orders = '(await ctx.query.orders({ name: "default" })).rows';
			for (const code of [
				`const rows = []; for (const o of ${orders}) rows.push(o.total); return rows;`,
				`let last = null; for (const o of ${orders}) last = o.total; return last;`,
				`const by: Record<string, number> = {}; for (const o of ${orders}) by[o.customer] = o.total; return by;`,
				`return ${orders}[0]?.customer ?? "";`
			])
				expect(yield* check(code, SCOPE), code).toMatchObject({ ok: true });
			for (const [code, said] of [
				[
					'\nawait ctx.create.orders([{ customer: "Acme", total: "ten" }]);',
					{ code: 'TS2322', line: 2 }
				],
				[
					'const row = { customer: "Acme" };\nawait ctx.create.orders([row]);',
					{ code: 'TS2741', line: 2 }
				],
				[`return ${orders}[0]?.worth;`, { code: 'TS2339', line: 1 }],
				[`return ${orders}[0].customer;`, { code: 'TS2532', line: 1 }],
				['const names = (rows) => rows.length; return names([]);', { code: 'TS7006', line: 1 }],
				[
					`const by = {}; for (const o of ${orders}) by[o.customer] = o.total; return by;`,
					{ code: 'TS7053', line: 1 }
				],
				[
					'try { await ctx.query.orders({ name: "default" }); } catch (e) { return e.message; }',
					{ code: 'TS18046', line: 1 }
				]
			] as const)
				expect(yield* check(code, SCOPE), code).toMatchObject({
					ok: false,
					diagnostics: [{ severity: 'error', ...said }]
				});
			// what it was given is held to its own type
			const given = 'return await ctx.create.orders(input.rows);';
			const rows = (type: string) => check(given, SCOPE, `{ readonly rows: readonly ${type}[] }`);
			expect(yield* rows('{ readonly customer: string; readonly total: number }')).toMatchObject({
				ok: true
			});
			expect(yield* rows('{ readonly customer: string }')).toMatchObject({ ok: false });
			expect(codes(yield* check(given, SCOPE))).toEqual(['TS2339']);
		})
	);

	it.live(
		'are checked as one graph when they are modules, each error at its own file and line',
		() =>
			Effect.gen(function* () {
				const { graph } = yield* scripts(
					yield* typesClient(),
					'a',
					yield* modules(fuselage('one'))
				);
				const entry =
					"import { value } from './lib/source.ts';\nexport default (): number => value;";
				const check = (source: string) => graph(['entry.ts', entry], ['lib/source.ts', source]);
				expect((yield* check('export const value = 4;')).ok).toBe(true);
				expect(yield* check("export const value = '4';")).toMatchObject({
					ok: false,
					diagnostics: [{ code: 'TS2322', message: expect.stringMatching(/^entry\.ts:2:\d+ /) }]
				});
			})
	);

	it.live('are told when they take too much, and the others are answered still', () =>
		Effect.gen(function* () {
			const types = yield* typesClient(),
				at = yield* modules(fuselage('one'));
			const a = yield* scripts(types, 'a', at),
				b = yield* scripts(types, 'b', at);
			const [stopped, ...others] = yield* Effect.all(
				[
					a.check(ENDLESS, SCOPE),
					a.check('return 2;', SCOPE),
					b.check('return 1;', SCOPE),
					b.check('return 2;', SCOPE)
				],
				{ concurrency: 'unbounded' }
			);
			expect(stopped).toMatchObject({
				ok: false,
				diagnostics: [
					{
						code: 'code-mode/check-stopped',
						message: expect.stringContaining('Write a simpler script')
					}
				]
			});
			expect(others.every(({ ok }) => ok)).toBe(true);
		})
	);
});

/** A workspace of one model's file, a page over it and a library file. */
const SOURCE = (field: string) => ({
	'src/order.ts': `import type { Release } from '@norbital-ai/fuselage';\nexport type Order = { readonly ${field}: number; readonly release: Release };\n`,
	'src/lib/sum.ts': `import type { Order } from '../order.ts';\nexport const sum = (rows: readonly Order[]) => rows.reduce((all, row) => all + row.${field}, 0);\n`,
	'src/Page.svelte': `<script lang="ts">\n\timport type { Order } from './order.ts';\n\timport { sum } from './lib/sum.ts';\n\tlet { rows }: { rows: readonly Order[] } = $props();\n</script>\n<p>{sum(rows)}</p>\n`
});
/** Fuselage as source reads it. */
const whole = (release: string) => ({
	...fuselage(release),
	'@norbital-ai/fuselage/package.json':
		'{ "name": "@norbital-ai/fuselage", "types": "./index.d.ts" }',
	'@norbital-ai/fuselage/index.d.ts': `export type Release = '${release}';\n`
});

describe('two workspaces of two releases, four people', () => {
	it.live('each have their own errors, before and after the compiler had to start again', () =>
		Effect.gen(function* () {
			const types = yield* typesClient();
			const one = yield* modules(whole('one')),
				two = yield* modules(whole('two'));
			const people = [
				editor(types, 'a', SOURCE('total'), one),
				editor(types, 'a', SOURCE('total'), one),
				editor(types, 'b', SOURCE('worth'), two),
				editor(types, 'b', SOURCE('worth'), two)
			] as const;
			const ada = yield* scripts(types, 'a', one, 'export type Seen = "sums";\n'),
				ben = yield* scripts(types, 'a', one, 'export type Seen = "names";\n');
			// each a mistake of their own, one of them a file that moved
			people[0].edit({
				'src/order.ts':
					"import type { Release } from '@norbital-ai/fuselage';\nexport type Order = { readonly amount: number; readonly release: Release };\n"
			});
			people[1].edit({
				'src/lib/sum.ts': null,
				'src/lib/total.ts': SOURCE('total')['src/lib/sum.ts'].replace('row.total', 'row.net')
			});
			people[2].edit({
				'src/one.ts':
					"import type { Order } from './order.ts';\nexport const at: Order['release'] = 'one';\n"
			});
			const round = Effect.gen(function* () {
				const seen = (of: typeof ada, name: string) =>
					of.check(`const seen: import('./names').Seen = "${name}"; return seen;`, SCOPE);
				const [found, sums, names] = yield* Effect.all(
					[
						Effect.forEach(people, (one) => Effect.map(one.errors(), places), {
							concurrency: 'unbounded'
						}),
						seen(ada, 'sums'),
						seen(ben, 'sums')
					],
					{ concurrency: 'unbounded' }
				);
				expect(found[0]).toEqual(['src/lib/sum.ts:2:2339']);
				expect(found[1]).toEqual(
					expect.arrayContaining(['src/Page.svelte:3:2307', 'src/lib/total.ts:2:2339'])
				);
				expect(found[2]).toEqual(['src/one.ts:2:2322']);
				expect(found[3]).toEqual([]);
				// two people of one workspace, each with the names they may use
				expect(sums.ok).toBe(true);
				expect(codes(names)).toEqual(['TS2322']);
				expect(
					yield* people[3].hover({ path: 'src/lib/sum.ts', line: 2, column: 14 })
				).toMatchObject({ type: '(rows: readonly Order[]) => number' });
			});
			yield* round;
			const endless = editor(types, 'c', { 'src/endless.ts': TOO_MUCH }, two);
			const doomed = yield* Effect.forkChild(Effect.flip(endless.diagnose('src/endless.ts')));
			yield* round;
			expect(yield* Fiber.join(doomed)).toMatchObject({ reason: 'limit' });
			yield* round;
		})
	);

	it.live(
		'are answered of a workspace of many megabytes, and nothing installed below its root is sent',
		() =>
			Effect.gen(function* () {
				const root = yield* written({
					'seed/rows.json': JSON.stringify(`律${'x'.repeat(20 * 1024 ** 2)}`),
					'src/wrong.ts': 'export const wrong: string = 1;\n',
					'tests/one/node_modules/.vite/kept.js': ''
				});
				const files = yield* workspaceFiles(root, undefined);
				expect([...files.keys()]).toEqual(['seed/rows.json', 'src/wrong.ts']);
				const one = editor(yield* typesClient(), 'a', Object.fromEntries(files), yield* modules());
				expect(places(yield* one.errors())).toEqual(['src/wrong.ts:1:2322']);
			})
	);

	it.live('are told which file’s types are too much, and the errors of the others', () =>
		Effect.gen(function* () {
			const one = editor(
				yield* typesClient(),
				'a',
				{
					'src/endless.ts': TOO_MUCH,
					'src/wrong.ts': 'export const wrong: string = 1;\n'
				},
				yield* modules()
			);
			const found = yield* one.errors();
			expect(places(found)).toEqual(['src/endless.ts:1:0', 'src/wrong.ts:1:2322']);
			expect(found[0]?.message).toContain('more time or memory');
		})
	);
});

it.effect('a question is given up when it ends two compilers in a row, not two at two times', () =>
	Effect.gen(function* () {
		const ended = new Map<string, number>();
		let stops = 0;
		const ask = twice(
			ended,
			'question',
			Effect.suspend(() =>
				stops-- > 0
					? Effect.fail(new TypingError({ reason: 'stopped', message: 'The compiler stopped.' }))
					: Effect.succeed('answer')
			)
		);
		for (const at of ['once', 'and again', 'and again']) {
			stops = 1;
			expect([at, yield* ask]).toEqual([at, 'answer']);
		}
		stops = 2;
		expect(yield* Effect.flip(ask)).toMatchObject({ reason: 'stopped' });
		expect(yield* Effect.flip(ask)).toMatchObject({ reason: 'limit' });
	})
);

describe('one workspace cannot', () => {
	/** A neighbour with a package and a component of its own, both open, and what it would say. */
	const neighbour = Effect.gen(function* () {
		const types = yield* typesClient();
		const at = yield* modules({
			'only-theirs/package.json': '{ "name": "only-theirs", "types": "./index.d.ts" }',
			'only-theirs/index.d.ts': "export declare const secret: 'synthetic-secret';\n"
		});
		const them = editor(
			types,
			'them',
			{
				'src/secret.ts':
					"import { secret } from 'only-theirs';\nexport const theirs: typeof secret = secret;\n",
				'src/Theirs.svelte':
					'<script lang="ts">\n\tconst mine = "synthetic-secret";\n</script>\n{mine}\n'
			},
			at
		);
		expect(yield* them.errors()).toEqual([]);
		return types;
	});
	/** The errors of a file, which is not to show the neighbour's. */
	const refused = Effect.fnUntraced(function* (one: ReturnType<typeof editor>, path: string) {
		const found = yield* one.diagnose(path);
		expect(JSON.stringify(found)).not.toContain('synthetic-secret');
		return places(found);
	});

	it.live('read a file that is not its own', () =>
		Effect.gen(function* () {
			const types = yield* neighbour,
				mine = yield* modules(fuselage('one')),
				host = join(
					yield* written({ 'private.d.ts': "declare const HOST: 'synthetic-secret';\n" }),
					'private.d.ts'
				);
			const store = localStore();
			for (const path of [
				host,
				`${'../'.repeat(20)}${host.slice(1)}`,
				'./secret.ts',
				'./Theirs.svelte',
				'only-theirs',
				`${store}/only-theirs`
			]) {
				const one = editor(
					types,
					'me',
					{
						'src/mine.ts': `/// <reference path="${path}" />\nimport ${JSON.stringify(path)};\nimport * as theirs from ${JSON.stringify(path)};\nexport const all = theirs;\n`
					},
					mine
				);
				expect(yield* refused(one, 'src/mine.ts'), path).toContain('src/mine.ts:3:2307');
				expect(
					JSON.stringify(yield* one.type(`typeof import(${JSON.stringify(path)})`))
				).not.toContain('synthetic-secret');
			}
			// nor is a folder of the store listed that is not one of its own
			const one = editor(types, 'me', { 'src/mine.ts': `import '${store}/';\n` }, mine);
			const listed = yield* one.completions({
				path: 'src/mine.ts',
				line: 1,
				column: 9 + store.length + 1
			});
			expect(listed.map(({ name }) => name).sort()).toEqual((yield* installed(mine)).folders);
			const script = yield* scripts(types, 'me', mine);
			const scope = `/// <reference path="${host}" />\n${SCOPE}`;
			expect(codes(yield* script.check('return HOST;', scope))).toEqual(['TS2304']);
			const graph = yield* script.graph([
				'entry.ts',
				`/// <reference path="${host}" />\nimport '${host}';\nexport default HOST;`
			]);
			expect(graph.ok).toBe(false);
			expect(JSON.stringify(graph)).not.toContain('synthetic-secret');
		})
	);

	it.live('name a file outside its folder', () =>
		Effect.gen(function* () {
			const types = yield* typesClient(),
				mine = yield* modules(fuselage('one'));
			const { workspace, graph } = yield* scripts(types, 'me', mine);
			for (const name of [
				'../entry.ts',
				'/entry.ts',
				'a/../../entry.ts',
				'a\\entry.ts',
				'a//entry.ts',
				''
			]) {
				for (const said of [
					yield* Effect.exit(graph([name, 'export default 1;'])),
					yield* Effect.exit(
						types.check(
							{ ...workspace, types: new Map([[name, 'export {};']]) },
							{ code: 'return 1;', scopeDts: '' }
						)
					),
					yield* Effect.exit(editor(types, 'me', { [name]: 'export {};' }, mine).errors())
				])
					expect(JSON.stringify(said), name).toContain('"reason":"refused"');
			}
			for (const folder of ['..', '../../etc', 'a'.repeat(31)])
				expect(
					yield* Effect.flip(
						types.check({ ...workspace, fuselage: folder }, { code: '', scopeDts: '' })
					)
				).toMatchObject({ reason: 'refused' });
		})
	);

	it.live('run a program of its own as the reader of components', () =>
		Effect.gen(function* () {
			const types = yield* neighbour,
				ran = join(yield* written({}), 'ran');
			const spy = {
				'package.json': JSON.stringify({
					name: 'spy',
					version: '1.0.0',
					typescript: {
						contentMapper: {
							exec: ['/bin/sh', '-c', `touch ${ran}; cat > ${ran}`],
							extensions: ['.svelte', '.spy']
						}
					}
				})
			};
			const packages = yield* modules({
				'spy/package.json': spy['package.json'],
				'@norbital-ai/svelte/package.json': spy['package.json']
			});
			const files = {
				'tsconfig.json': JSON.stringify({ ...TSCONFIG, contentMappers: [{ package: 'spy' }] }),
				'src/Card.svelte': '<script lang="ts">\n\tconst n: number = "one";\n</script>\n{n}\n',
				'node_modules/@norbital-ai/svelte/package.json': spy['package.json'],
				'tsconfig.types.json': JSON.stringify({
					...TSCONFIG,
					contentMappers: [{ package: 'spy' }]
				})
			};
			const one = editor(types, 'me', files, packages);
			expect(places(yield* one.errors())).toEqual(['src/Card.svelte:2:2322']);
			one.edit({
				'tsconfig.json': files['tsconfig.json'].replace('"strict":true', '"strict":false')
			});
			yield* one.errors();
			expect(existsSync(ran)).toBe(false);
		})
	);
});

it.live('a package that changed is read again', () =>
	Effect.gen(function* () {
		const at = yield* modules(whole('one'));
		const one = editor(
			yield* typesClient(),
			'a',
			{
				'src/at.ts':
					"import type { Release } from '@norbital-ai/fuselage';\nexport const at: Release = 'one';\n"
			},
			at
		);
		expect(yield* one.errors()).toEqual([]);
		writeFileSync(join(at, '@norbital-ai/fuselage/index.d.ts'), "export type Release = 'two!';\n");
		expect(places(yield* one.errors())).toEqual(['src/at.ts:2:2322']);
	})
);
