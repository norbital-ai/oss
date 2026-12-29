/// <reference types="node" />
// The eight questions an editor asks of a workspace, and all errors of it: in `.ts` and `.svelte` files, over unsaved text.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { typesClient } from '../src/node/typing/client.ts';
import { editor, modules, ownStore, places, TSCONFIG, type Files } from './support/typing.ts';

ownStore();

const GOOD = {
	'src/total.ts':
		'/** The sum of two amounts. */\nexport function total(a: number, b: number): number {\n\treturn a + b;\n}\n',
	'src/use.ts': "import { total } from './total';\nexport const sum = total(1, 2);\n",
	'src/Card.svelte':
		'<script lang="ts">\n\tlet { title }: { title: string } = $props();\n\tconst size: number = title.length;\n</script>\n\n<h1>{title} ({size})</h1>\n',
	'src/Async.svelte':
		'<script lang="ts">\n\tconst title: string = await Promise.resolve("Ready");\n</script>\n<p>{title}</p>\n',
	'src/Page.svelte':
		"<script lang=\"ts\">\n\timport Card from './Card.svelte';\n\timport { sum } from './use';\n</script>\n\n<Card title={`total ${sum}`} />\n"
};
const open = (more: Files = {}) =>
	Effect.gen(function* () {
		return editor(yield* typesClient(), 'one', { ...GOOD, ...more }, yield* modules());
	});

describe('the editor’s questions', () => {
	it.live('reports the type errors of .ts files, component scripts and component markup', () =>
		Effect.gen(function* () {
			// one deliberate error each
			const wrong = {
				'src/bad.ts': 'export const wrong: string = 1;\n',
				'src/Bad.svelte':
					'<script lang="ts">\n\tconst count: number = \'many\';\n</script>\n\n<p>{count}</p>\n',
				'src/BadUse.svelte':
					'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<Card title={42} />\n'
			};
			const expected = ['src/Bad.svelte:2:2322', 'src/BadUse.svelte:5:2322', 'src/bad.ts:1:2322'];
			const one = yield* open(wrong);
			const each = yield* Effect.forEach(Object.keys(wrong), (path) => one.diagnose(path));
			expect(places(each.flat())).toEqual(expected);
			expect(yield* one.diagnose('src/use.ts')).toEqual([]);
			expect(places(yield* one.errors())).toEqual(expected);
			expect(yield* (yield* open()).errors()).toEqual([]);
		})
	);

	it.live('hovers, follows and finds a symbol, outlines a file and answers its signature', () =>
		Effect.gen(function* () {
			const one = yield* open();
			const at = { path: 'src/use.ts', line: 2, column: 20 };
			expect(yield* one.hover(at)).toMatchObject({
				name: 'total',
				type: '(a: number, b: number) => number',
				docs: 'The sum of two amounts.',
				at: { path: 'src/total.ts', line: 2, column: 17 }
			});
			expect(yield* one.definition(at)).toEqual({ path: 'src/total.ts', line: 2, column: 17 });
			expect((yield* one.references(at)).map((r) => `${r.path}:${r.line}`)).toEqual(
				expect.arrayContaining(['src/total.ts:2', 'src/use.ts:1', 'src/use.ts:2'])
			);
			expect(yield* one.outline('src/total.ts')).toEqual([
				{ kind: 'FunctionDeclaration', name: 'total', line: 2 }
			]);
			expect(yield* one.signature(at)).toEqual(['(a: number, b: number) => number']);
			// inside a component as in a `.ts` file, and from a `.ts` file back to the components using it
			expect(yield* one.hover({ path: 'src/Card.svelte', line: 3, column: 8 })).toMatchObject({
				name: 'size',
				type: 'number',
				at: { path: 'src/Card.svelte', line: 3, column: 8 }
			});
			const sum = yield* one.references({ path: 'src/use.ts', line: 2, column: 14 });
			expect(sum.map((r) => `${r.path}:${r.line}`)).toEqual(
				expect.arrayContaining(['src/use.ts:2', 'src/Page.svelte:3', 'src/Page.svelte:6'])
			);
			// a component's attribute is what the component takes
			const title = { path: 'src/Page.svelte', line: 6, column: 8 };
			expect(yield* one.hover(title)).toMatchObject({ name: 'title', type: 'string' });
			expect((yield* one.references(title)).map((r) => `${r.path}:${r.line}`)).toEqual(
				expect.arrayContaining(['src/Card.svelte:2', 'src/Page.svelte:6'])
			);
			expect(
				yield* Effect.flip(one.hover({ path: 'src/none.ts', line: 1, column: 1 }))
			).toMatchObject({ reason: 'refused' });
		})
	);

	it.live(
		'has no answer for a word that names nothing, and says a value’s type where it has no name',
		() =>
			Effect.gen(function* () {
				const one = yield* open({
					'src/loose.ts': 'export const loose: any = JSON.parse("1");\n'
				});
				const use = (line: number, column: number) =>
					one.hover({ path: 'src/use.ts', line, column });
				// `import`, `from`, `export` and `const` are the language's own words
				for (const [line, column] of [
					[1, 1],
					[1, 18],
					[2, 1],
					[2, 8]
				] as const)
					expect(yield* use(line, column)).toBeNull();
				expect(yield* use(2, 26)).toMatchObject({ type: '1' });
				expect(yield* one.hover({ path: 'src/loose.ts', line: 1, column: 14 })).toMatchObject({
					name: 'loose',
					type: 'any'
				});
			})
	);

	it.live('answers unsaved text as typed, until it is taken back', () =>
		Effect.gen(function* () {
			const one = yield* open();
			one.edit({
				'src/use.ts':
					"import { total } from './total';\nexport const sum: string = total(1, 2);\nsum.\n"
			});
			expect(places(yield* one.diagnose('src/use.ts'))).toContain('src/use.ts:2:2322');
			const completions = yield* one.completions({ path: 'src/use.ts', line: 3, column: 5 });
			expect(completions.map((c) => c.name)).toContain('toUpperCase');
			one.edit(GOOD);
			expect(yield* one.diagnose('src/use.ts')).toEqual([]);
		})
	);

	it.live('retains optional and rest parameters, constraints and overloads in signatures', () =>
		Effect.gen(function* () {
			const one = yield* open({
				'src/contracts.ts': `type Choose = <T extends string>(value: T, fallback?: T, ...others: readonly T[]) => T; export declare const choose: Choose;
export declare function parse(value: string): string;
export declare function parse(value: number): number;
choose;
parse;
`
			});
			const signature = (line: number) =>
				one
					.signature({ path: 'src/contracts.ts', line, column: 2 })
					.pipe(Effect.map((each) => each.join('\n')));
			const choose = yield* signature(4);
			for (const part of ['extends string', 'fallback?:', '...others:'])
				expect(choose).toContain(part);
			const parse = yield* signature(5);
			for (const part of ['(value: string)', '(value: number)']) expect(parse).toContain(part);
		})
	);

	it.live('evaluates a type over the workspace, or answers the errors of asking it', () =>
		Effect.gen(function* () {
			const one = yield* open();
			const imports = "import type { total } from '../src/total';";
			expect(yield* one.type('{ result: ReturnType<typeof total> }', imports)).toMatchObject({
				type: '{ result: number; }'
			});
			for (const [type, before] of [
				['Missing', "import type { Missing } from '../src/missing';"],
				['Contract<{ id: number }>', 'type Contract<T extends { id: string }> = T;'],
				['{', '']
			] as const) {
				const answer = yield* one.type(type, before);
				expect(answer).not.toHaveProperty('type');
				expect(answer).toHaveProperty('diagnostics.0');
			}
			expect(yield* one.type('ReturnType<typeof total>', imports)).toMatchObject({
				type: 'number'
			});
			// a function's members are each call's parameters, under the parameter's name
			for (const [type, members, before] of [
				[
					'Infer',
					['request.prompt: string', 'request.output: O'],
					'type Ask = { prompt: string }; interface Infer { (request: Ask): number; <const O extends string>(request: Ask & { output: O }): O }'
				],
				[
					'(to: string, payload?: { text: string }) => void',
					['to: string', 'payload.text: string'],
					''
				],
				['(...args: [url: string]) => void', ['...args: [url: string]'], '']
			] as const)
				expect(yield* one.type(type, before)).toMatchObject({ members });
		})
	);

	it.live('a component answers what it takes, and a name a module lacks the ones near it', () =>
		Effect.gen(function* () {
			const one = yield* open({
				'src/kit.ts': [
					"import type { Component } from 'svelte';",
					'type ChartProps = {\n\tof: string;\n\t/** The category. */\n\tx: string;\n};',
					'/** Draws numbers. */',
					'export declare const Chart: Component<ChartProps>;',
					'export type ChartSeries = { label: string };',
					'export const chart_line = (at: number) => `${at}`;',
					"export { Chart as SeriesChart } from './kit.ts';",
					'export type Page = { rows: string[] };'
				].join('\n')
			});
			for (const name of ['Chart', 'SeriesChart'])
				expect(yield* one.type(`typeof import('../src/kit').${name}`)).toEqual({
					type: 'Component<{ of: string; x: string; }>',
					docs: 'Draws numbers.',
					members: ['of: string', 'x: string // The category.']
				});
			expect(yield* one.type("import('../src/kit').Page")).toMatchObject({
				type: '{ rows: string[]; }'
			});
			expect(yield* one.type("import('../src/kit').ChartProps['of']")).toMatchObject({
				diagnostics: [{ code: 2694 }],
				near: ['typeof Chart', 'typeof chart_line', 'ChartSeries', 'typeof SeriesChart']
			});
			// a value asked for as a type is the nearest there is
			expect(yield* one.type("import('../src/kit').chart_line")).toMatchObject({
				near: ['typeof chart_line', 'typeof Chart', 'ChartSeries', 'typeof SeriesChart']
			});
			expect(yield* one.type("import('../src/kit').Ledger")).toEqual({
				diagnostics: [expect.objectContaining({ code: 2694 })]
			});
		})
	);

	it.live('preserves JSDoc parameters, returns, examples and deprecation through aliases', () =>
		Effect.gen(function* () {
			const one = yield* open({
				'src/documented.ts': `/** Adds a surcharge.
 * @param amount The base amount.
 * @returns The amount with its surcharge.
 * @example
 * surcharge(10) // 11
 * @deprecated Use the rate calculator.
 */
export function surcharge(amount: number): number { return amount * 1.1; }
export interface API {
  /** Calculates the surcharge without I/O. */
  calculate: typeof surcharge;
}
`,
				'src/reexport.ts': "export { surcharge as calculate } from './documented';\n",
				'src/consumer.ts': "import { calculate } from './reexport';\ncalculate(10);\n"
			});
			for (const answer of [
				yield* one.hover({ path: 'src/consumer.ts', line: 2, column: 2 }),
				yield* one.type("typeof import('../src/reexport').calculate")
			])
				for (const part of [
					'Adds a surcharge.',
					'@param amount The base amount.',
					'@returns The amount with its surcharge.',
					'surcharge(10) // 11',
					'@deprecated Use the rate calculator.'
				])
					expect(answer).toMatchObject({ docs: expect.stringContaining(part) });
			for (const [type, docs] of [
				["import('../src/documented').API['calculate']", 'Calculates the surcharge without I/O.'],
				["typeof import('../src/total').total", 'The sum of two amounts.'],
				["typeof import('effect').Schema.NumberFromString", 'NaN']
			] as const)
				expect(yield* one.type(type)).toMatchObject({ docs: expect.stringContaining(docs) });
		})
	);
});

/** Edits one after another, each with the files in error after it. */
const EDITS: readonly (readonly [
	string,
	Readonly<Record<string, string | null>>,
	readonly string[]
])[] = [
	['a body edit', { 'src/alone.ts': 'export const alone: string = 2;\n' }, ['src/alone.ts']],
	[
		'a changed export breaks what imports it, through another file too',
		{ 'src/a.ts': 'export const amount: string = "1";\nexport type Kind = "y";\n' },
		['src/alone.ts', 'src/b.ts', 'src/c.ts', 'src/lazy.ts']
	],
	[
		'the fix clears them',
		{ 'src/a.ts': 'export const amount: number = 1;\nexport type Kind = "x" | "y";\n' },
		['src/alone.ts']
	],
	[
		"a component's props break the page using it",
		{
			'src/Card.svelte':
				'<script lang="ts">\n\tlet { title }: { title: number } = $props();\n</script>\n\n<p>{title}</p>\n'
		},
		['src/Page.svelte', 'src/alone.ts']
	],
	[
		// only its own error: what uses it is told nothing false of it
		'a component that does not parse',
		{ 'src/Card.svelte': '<script lang="ts">\n\tlet x = 1;\n</script>\n{#if x}\n' },
		['src/Card.svelte', 'src/alone.ts']
	],
	['the component as it was', { 'src/Card.svelte': GOOD['src/Card.svelte'] }, ['src/alone.ts']],
	[
		'an import of a missing file',
		{
			'src/c.ts':
				"import { doubled } from './b.ts';\nimport { extra } from './extra.ts';\nexport const total: number = doubled + extra;\n"
		},
		['src/alone.ts', 'src/c.ts']
	],
	['the file created', { 'src/extra.ts': 'export const extra: number = 3;\n' }, ['src/alone.ts']],
	['and deleted again', { 'src/extra.ts': null }, ['src/alone.ts', 'src/c.ts']],
	[
		'a global declaration',
		{ 'src/global.d.ts': 'declare const LIMIT: string;\n' },
		['src/alone.ts', 'src/c.ts', 'src/limit.ts']
	],
	[
		'an addition to another module',
		{
			'src/more.ts':
				"declare module './a.ts' { interface Extra { readonly size: string } }\nexport {};\n"
		},
		['src/alone.ts', 'src/c.ts', 'src/limit.ts', 'src/size.ts']
	],
	[
		'a config',
		{
			'tsconfig.json': JSON.stringify({
				...TSCONFIG,
				compilerOptions: { ...TSCONFIG.compilerOptions, noUnusedLocals: true }
			})
		},
		['src/alone.ts', 'src/c.ts', 'src/limit.ts', 'src/size.ts', 'src/unused.ts']
	]
];

describe('all errors of a workspace', () => {
	it.live('after each edit, those a first check finds', () =>
		Effect.gen(function* () {
			const one = yield* open({
				'src/a.ts':
					'export const amount: number = 1;\nexport type Kind = "x" | "y";\nexport interface Extra {}\n',
				'src/b.ts':
					"import { amount, type Kind } from './a.ts';\nexport const doubled = amount;\nexport const kind: Kind = 'x';\n",
				'src/c.ts':
					"import { doubled } from './b.ts';\nexport const total: number = doubled + 1;\n",
				'src/lazy.ts':
					"export const later: Promise<number> = import(/* when asked */ './a.ts').then((a) => a.amount);\n",
				'src/alone.ts': 'export const alone: string = "fine";\n',
				'src/unused.ts': 'const unused = 1;\nexport {};\n',
				'src/global.d.ts': 'declare const LIMIT: number;\n',
				'src/limit.ts': 'export const limit: number = LIMIT;\n',
				'src/more.ts':
					"declare module './a.ts' { interface Extra { readonly size: number } }\nexport {};\n",
				'src/size.ts':
					"import type { Extra } from './a.ts';\nexport const size: Extra['size'] = 1;\n"
			});
			expect(yield* one.errors()).toEqual([]);
			for (const [what, edit, failing] of EDITS) {
				one.edit(
					// `a.ts` keeps what `more.ts` adds to
					'src/a.ts' in edit
						? { 'src/a.ts': `${edit['src/a.ts']}export interface Extra {}\n` }
						: edit
				);
				const found = yield* one.errors();
				expect([...new Set(found.map(({ path }) => path))].sort(), what).toEqual(failing);
				expect(yield* one.errors(true), what).toEqual(found);
			}
		})
	);
});
