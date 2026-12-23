/// <reference types="node" />
// The editor of one workspace: the errors of its `.ts` and `.svelte` files, the language operations at a position in
// either, unsaved buffers, type queries, and a compiler that is replaced when it takes too long or dies.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { makeEditor } from '../src/node/typing/editor.ts';

const MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));
const GOOD = {
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			target: 'ES2022',
			module: 'ESNext',
			moduleResolution: 'bundler',
			strict: true,
			noEmit: true,
			skipLibCheck: true,
			verbatimModuleSyntax: true,
			types: []
		},
		include: ['src/**/*.ts', 'src/**/*.svelte']
	}),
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
/** One deliberate error each: a `.ts` file, a component's script, a component's markup. */
const WRONG = {
	'src/bad.ts': 'export const wrong: string = 1;\n',
	'src/Bad.svelte':
		'<script lang="ts">\n\tconst count: number = \'many\';\n</script>\n\n<p>{count}</p>\n',
	'src/BadUse.svelte':
		'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<Card title={42} />\n'
};
const EXPECTED = ['src/Bad.svelte:2:2322', 'src/BadUse.svelte:5:2322', 'src/bad.ts:1:2322'];
const tree = (more: Readonly<Record<string, string>> = {}) =>
	new Map(Object.entries({ ...GOOD, ...more }));
const open = (more?: Readonly<Record<string, string>>, limitMs?: number) =>
	makeEditor({
		files: tree(more),
		modules: MODULES,
		...(limitMs === undefined ? {} : { limitMs })
	});
const summary = (
	found: ReadonlyArray<{ path: string; line: number; code: number; category: string }>
) =>
	found
		.filter((d) => d.category === 'error')
		.map((d) => `${d.path}:${d.line}:${d.code}`)
		.sort();

describe('the editor', () => {
	it.live('reports the type errors of .ts files, component scripts and component markup', () =>
		Effect.gen(function* () {
			const editor = yield* open(WRONG);
			const each = yield* Effect.forEach(Object.keys(WRONG), (path) => editor.diagnose(path));
			expect(summary(each.flat())).toEqual(EXPECTED);
			expect(yield* editor.diagnose('src/use.ts')).toEqual([]);
			expect(summary(yield* editor.diagnoseAll)).toEqual(EXPECTED);
			expect(yield* (yield* open()).diagnoseAll).toEqual([]);
		})
	);

	it.live('hovers, follows and finds a symbol, outlines a file and answers its signature', () =>
		Effect.gen(function* () {
			const editor = yield* open();
			const at = { path: 'src/use.ts', line: 2, column: 20 };
			expect(yield* editor.hover(at)).toMatchObject({
				name: 'total',
				type: '(a: number, b: number) => number',
				docs: 'The sum of two amounts.',
				at: { path: 'src/total.ts', line: 2, column: 17 }
			});
			expect(yield* editor.definition(at)).toEqual({ path: 'src/total.ts', line: 2, column: 17 });
			expect((yield* editor.references(at)).map((r) => `${r.path}:${r.line}`)).toEqual(
				expect.arrayContaining(['src/total.ts:2', 'src/use.ts:1', 'src/use.ts:2'])
			);
			expect(yield* editor.outline('src/total.ts')).toEqual([
				{ kind: 'FunctionDeclaration', name: 'total', line: 2 }
			]);
			expect(yield* editor.signature(at)).toEqual(['(a: number, b: number) => number']);
			// inside a component as in a `.ts` file, and from a `.ts` file back to the components using it
			expect(yield* editor.hover({ path: 'src/Card.svelte', line: 3, column: 8 })).toMatchObject({
				name: 'size',
				type: 'number',
				at: { path: 'src/Card.svelte', line: 3, column: 8 }
			});
			const sum = yield* editor.references({ path: 'src/use.ts', line: 2, column: 14 });
			expect(sum.map((r) => `${r.path}:${r.line}`)).toEqual(
				expect.arrayContaining(['src/use.ts:2', 'src/Page.svelte:3', 'src/Page.svelte:6'])
			);
			expect(
				yield* Effect.flip(editor.hover({ path: 'src/none.ts', line: 1, column: 1 }))
			).toMatchObject({
				reason: 'refused'
			});
		})
	);

	it.live('answers unsaved buffers as typed, until they are taken back', () =>
		Effect.gen(function* () {
			const editor = yield* open();
			editor.change(
				tree({
					'src/use.ts':
						"import { total } from './total';\nexport const sum: string = total(1, 2);\nsum.\n"
				})
			);
			expect(summary(yield* editor.diagnose('src/use.ts'))).toContain('src/use.ts:2:2322');
			const completions = yield* editor.completions({ path: 'src/use.ts', line: 3, column: 5 });
			expect(completions.map((c) => c.name)).toContain('toUpperCase');
			editor.change(tree());
			expect(yield* editor.diagnose('src/use.ts')).toEqual([]);
		})
	);

	it.live('retains optional and rest parameters, constraints and overloads in signatures', () =>
		Effect.gen(function* () {
			const editor = yield* open({
				'src/contracts.ts': `type Choose = <T extends string>(value: T, fallback?: T, ...others: readonly T[]) => T; export declare const choose: Choose;
export declare function parse(value: string): string;
export declare function parse(value: number): number;
choose;
parse;
`
			});
			const signature = (line: number) =>
				editor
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
			const editor = yield* open();
			const imports = "import type { total } from '../src/total';";
			expect(
				yield* editor.type({ imports, type: '{ result: ReturnType<typeof total> }' })
			).toMatchObject({ type: '{ result: number; }' });
			for (const query of [
				{ imports: "import type { Missing } from '../src/missing';", type: 'Missing' },
				{
					imports: 'type Contract<T extends { id: string }> = T;',
					type: 'Contract<{ id: number }>'
				},
				{ imports: '', type: '{' }
			]) {
				const answer = yield* editor.type(query);
				expect(answer?.type).toBeUndefined();
				expect(answer?.diagnostics?.length).toBeGreaterThan(0);
			}
			expect(yield* editor.type({ imports, type: 'ReturnType<typeof total>' })).toMatchObject({
				type: 'number'
			});
			// a function's members are each call's parameters, under the parameter's name
			const members = (type: string, before = '') =>
				editor.type({ imports: before, type }).pipe(Effect.map((answer) => answer?.members));
			expect(
				yield* members(
					'Infer',
					'type Ask = { prompt: string }; interface Infer { (request: Ask): number; <const O extends string>(request: Ask & { output: O }): O }'
				)
			).toEqual(['request.prompt: string', 'request.output: O']);
			expect(yield* members('(to: string, payload?: { text: string }) => void')).toEqual([
				'to: string',
				'payload.text: string'
			]);
			expect(yield* members('(...args: [url: string]) => void')).toEqual([
				'...args: [url: string]'
			]);
		})
	);

	it.live('a component answers what it takes, and a name a module lacks the ones near it', () =>
		Effect.gen(function* () {
			const editor = yield* open({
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
			const ask = (type: string) => editor.type({ imports: '', type });
			for (const name of ['Chart', 'SeriesChart'])
				expect(yield* ask(`typeof import('../src/kit').${name}`)).toEqual({
					type: 'Component<{ of: string; x: string; }>',
					docs: 'Draws numbers.',
					members: ['of: string', 'x: string // The category.']
				});
			expect(yield* ask("import('../src/kit').Page")).toMatchObject({ type: '{ rows: string[]; }' });
			expect(yield* ask("import('../src/kit').ChartProps['of']")).toMatchObject({
				diagnostics: [{ code: 2694 }],
				near: ['typeof Chart', 'typeof chart_line', 'ChartSeries', 'typeof SeriesChart']
			});
			// a value asked for as a type is the nearest there is
			expect(yield* ask("import('../src/kit').chart_line")).toMatchObject({
				near: ['typeof chart_line', 'typeof Chart', 'ChartSeries', 'typeof SeriesChart']
			});
			expect(yield* ask("import('../src/kit').Ledger")).toEqual({
				diagnostics: [expect.objectContaining({ code: 2694 })]
			});
		})
	);

	it.live('preserves JSDoc parameters, returns, examples and deprecation through aliases', () =>
		Effect.gen(function* () {
			const editor = yield* open({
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
			const type = (expression: string) => editor.type({ imports: '', type: expression });
			for (const answer of [
				yield* editor.hover({ path: 'src/consumer.ts', line: 2, column: 2 }),
				yield* type("typeof import('../src/reexport').calculate")
			])
				for (const part of [
					'Adds a surcharge.',
					'@param amount The base amount.',
					'@returns The amount with its surcharge.',
					'surcharge(10) // 11',
					'@deprecated Use the rate calculator.'
				])
					expect(answer?.docs).toContain(part);
			expect((yield* type("import('../src/documented').API['calculate']"))?.docs).toContain(
				'Calculates the surcharge without I/O.'
			);
			expect((yield* type("typeof import('../src/total').total"))?.docs).toBe(
				'The sum of two amounts.'
			);
			expect(yield* type("typeof import('effect').Schema.NumberFromString")).toMatchObject({
				type: 'NumberFromString',
				docs: expect.stringContaining('NaN')
			});
		})
	);

	it.live('refuses files outside its workspace and its packages', () =>
		Effect.gen(function* () {
			const dir = yield* Effect.acquireRelease(
				Effect.sync(() => mkdtempSync(join(tmpdir(), 'editor-private-'))),
				(path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
			);
			const host = join(dir, 'private.ts');
			writeFileSync(host, 'export const secret = "synthetic-host-value" as const;');
			const answer = yield* (yield* open()).type({
				imports: `import { secret } from ${JSON.stringify(host)};`,
				type: 'typeof secret'
			});
			expect(answer?.diagnostics?.map((d) => d.code)).toContain(2307);
			expect(answer?.type).toBeUndefined();
		})
	);

	it.live('ends a request at its limit, and answers the next in a new process', () =>
		Effect.gen(function* () {
			const editor = yield* open({}, 1);
			for (let turn = 0; turn < 2; turn++)
				expect(yield* Effect.flip(editor.diagnoseAll)).toMatchObject({ reason: 'timeout' });
			const patient = yield* open();
			const given = new AbortController();
			const cut = Effect.runPromise(patient.diagnoseAll, { signal: given.signal });
			given.abort();
			yield* Effect.promise(() => expect(cut).rejects.toBeDefined());
			expect(yield* patient.diagnose('src/use.ts')).toEqual([]);
		})
	);
});
