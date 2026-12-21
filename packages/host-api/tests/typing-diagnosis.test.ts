/// <reference types="node" />
// A whole-program diagnosis kept by content: after an edit only the changed files and the files importing them are
// checked again, by the warm service and by a cold check given the last state, and each answer is a cold check's.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { TypeService, TypeServiceLive } from '../src/node/typing/service.ts';
import { check_workspace, type DiagnosisState } from '../src/node/typing/workspace.ts';

const MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));
const TSCONFIG = JSON.stringify({
	compilerOptions: {
		target: 'ES2024',
		module: 'ESNext',
		moduleResolution: 'bundler',
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		verbatimModuleSyntax: true,
		allowImportingTsExtensions: true,
		types: []
	},
	include: ['src/**/*.ts', 'src/**/*.svelte']
});
const TREE: Readonly<Record<string, string>> = {
	'tsconfig.json': TSCONFIG,
	'src/a.ts': 'export const amount: number = 1;\nexport type Kind = "x" | "y";\n',
	'src/b.ts':
		"import { amount, type Kind } from './a.ts';\nexport const doubled = amount;\nexport const kind: Kind = 'x';\n",
	'src/c.ts': "import { doubled } from './b.ts';\nexport const total: number = doubled + 1;\n",
	'src/alone.ts': 'export const alone: string = "fine";\n',
	'src/global.d.ts': 'declare const LIMIT: number;\n',
	'src/limit.ts': 'export const limit: number = LIMIT;\n',
	'src/Card.svelte':
		'<script lang="ts">\n\tlet { title }: { title: string } = $props();\n</script>\n\n<p>{title}</p>\n',
	'src/Page.svelte':
		'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<Card title="hello" />\n',
	// files no edit reaches: past half the program, a diagnosis checks it whole
	...Object.fromEntries(
		Array.from({ length: 8 }, (_, n) => [
			`src/unit/${n}.ts`,
			`export const unit${n}: number = ${n};\n`
		])
	)
};
/** Each tree after the first: one edit, whether a diagnosis from the last state checks every file, the files in error. */
const EDITS: ReadonlyArray<
	readonly [string, Readonly<Record<string, string | null>>, boolean, readonly string[]]
> = [
	['a body edit', { 'src/alone.ts': 'export const alone: string = 2;\n' }, false, ['src/alone.ts']],
	[
		'a changed export breaks what imports it, transitively',
		{ 'src/a.ts': 'export const amount: string = "1";\nexport type Kind = "y";\n' },
		false,
		['src/alone.ts', 'src/b.ts', 'src/c.ts']
	],
	['the fix clears them', { 'src/a.ts': TREE['src/a.ts'] ?? '' }, false, ['src/alone.ts']],
	[
		"a component's props break the page using it",
		{
			'src/Card.svelte':
				'<script lang="ts">\n\tlet { title }: { title: number } = $props();\n</script>\n\n<p>{title}</p>\n'
		},
		false,
		['src/Page.svelte', 'src/alone.ts']
	],
	[
		'an import of a missing file',
		{
			'src/c.ts':
				"import { doubled } from './b.ts';\nimport { extra } from './extra.ts';\nexport const total: number = doubled + extra;\n"
		},
		false,
		['src/Page.svelte', 'src/alone.ts', 'src/c.ts']
	],
	[
		'the file created',
		{ 'src/extra.ts': 'export const extra: number = 3;\n' },
		false,
		['src/Page.svelte', 'src/alone.ts']
	],
	[
		'and deleted again',
		{ 'src/extra.ts': null },
		false,
		['src/Page.svelte', 'src/alone.ts', 'src/c.ts']
	],
	[
		'a global declaration',
		{ 'src/global.d.ts': 'declare const LIMIT: string;\n' },
		true,
		['src/Page.svelte', 'src/alone.ts', 'src/c.ts', 'src/limit.ts']
	],
	[
		'a config',
		{ 'tsconfig.json': TSCONFIG.replace('"strict":true', '"strict":false') },
		true,
		['src/Page.svelte', 'src/alone.ts', 'src/c.ts', 'src/limit.ts']
	]
];
const summary = (
	found: ReadonlyArray<{ path: string; line: number; code: number; message: string }>
) => found.map((d) => `${d.path}:${d.line}:${d.code} ${d.message.split('\n')[0]}`);

describe('incremental whole-program diagnosis', () => {
	it.live(
		'answers every edit as a cold check does, rechecking only what the edit reaches',
		() =>
			Effect.gen(function* () {
				const service = yield* TypeService;
				let tree = new Map(Object.entries(TREE));
				let state: DiagnosisState;
				const cold = yield* check_workspace(tree, MODULES);
				expect(cold.full).toBe(true);
				expect(cold.found).toEqual([]);
				expect(
					summary(
						(yield* service.diagnoseAll({ tenant: 'kept', files: tree, modules: MODULES })).answer
					)
				).toEqual(summary(cold.found));
				state = cold.state;
				for (const [what, edit, full, failing] of EDITS) {
					const next = new Map(tree);
					for (const [path, text] of Object.entries(edit))
						if (text === null) next.delete(path);
						else next.set(path, text);
					tree = next;
					const fresh = yield* check_workspace(tree, MODULES);
					const kept = yield* check_workspace(tree, MODULES, { prior: state });
					const warm = yield* service.diagnoseAll({
						tenant: 'kept',
						files: tree,
						modules: MODULES
					});
					expect(kept.full, what).toBe(full);
					expect(summary(kept.found), what).toEqual(summary(fresh.found));
					expect(summary(warm.answer), what).toEqual(summary(fresh.found));
					expect([...new Set(fresh.found.map((d) => d.path))].sort(), what).toEqual(failing);
					state = kept.state;
				}
			}).pipe(Effect.provide(TypeServiceLive()), Effect.scoped),
		60_000
	);
});
