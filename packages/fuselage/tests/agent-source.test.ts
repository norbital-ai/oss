// The source tools over a small workspace, as a caller whose host offers no search of its own reaches them: an ordinary
// pattern finds its lines, and a glob reads as ripgrep's does.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import { bindSourceTools } from '../src/engine/agent/tools/source.ts';
import { toolTable } from '../src/engine/agent/tools/table.ts';

const PAGE = 'src/app/orders/+page.svelte',
	MESSAGES = 'src/i18n/+zh.messages.ts',
	SERVICE = 'src/service/orders/+service.ts',
	LONG = 'src/data/long.ts';
const files: Readonly<Record<string, string>> = {
	[PAGE]: [
		'<script lang="ts">',
		"\timport { Button } from '@norbital-ai/ui';",
		"\tconst open = ctx.query.orders({ name: 'open', limit: 20 });",
		'</script>',
		'<Button variant="outline" onclick={() => save()} disabled={busy}>Save</Button>',
		'<div class="flex items-center gap-2">{open.current.length}</div>'
	].join('\n'),
	[MESSAGES]: ['export default {', "\t'orders.title': '订单',", '};'].join('\n'),
	[SERVICE]: [
		"import { round } from '../money/+service.ts';",
		'export const total = (lines: readonly Line[]) => round(lines);',
		'export const Totals = {',
		'\tcurrency: 1.5',
		'};'
	].join('\n'),
	[LONG]: `export const long = '${'x'.repeat(5000)} needle';`
};
const table = toolTable({
	audience: 'staff',
	child: false,
	delegation: false,
	workspace: undefined,
	draft: { files: async () => [], read: async () => null },
	engine: {}
});
bindSourceTools(
	{
		authority: {
			actor: {
				kind: 'member',
				id: 'u1',
				admin: false,
				email: null,
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				party: null
			},
			admin: false,
			key: 'u1',
			policies: [],
			models: {},
			automations: [],
			capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
			limits: [],
			teamTree: []
		},
		search: undefined
	},
	{ files: async () => Object.keys(files), read: async (path) => files[path] ?? null },
	table.add
);
const call = (name: string, input: Json) =>
	Effect.map(table.run(name, input, 'call'), (answer) =>
		'result' in answer && Schema.is(Schema.String)(answer.result) ? answer.result : answer
	);
/** The lines a search finds, as `path:line`; what it answers instead, where it is no list of hits. */
const found = (pattern: string) =>
	Effect.map(call('workspace_grep', { pattern }), (answer) => {
		if (typeof answer !== 'string') return answer;
		let path = '';
		return answer.split('\n').flatMap((line) => {
			const hit = /^ {2}Line (\d+): /.exec(line);
			if (hit !== null) return [`${path}:${hit[1]}`];
			path = line.replace(/:$/, '');
			return [];
		});
	});

describe('workspace_grep', () => {
	it.effect.each([
		['an import', "import .* from '.*'", [`${PAGE}:2`, `${SERVICE}:1`]],
		['a component with an event among its props', '<Button.*onclick.*>', [`${PAGE}:5`]],
		['a key of an object', '\\s+\\w+\\s*:\\s*', [`${PAGE}:3`, `${SERVICE}:4`]],
		['an import by its names', 'import\\s*\\{[^}]*\\bround\\b[^}]*\\}\\s*from', [`${SERVICE}:1`]],
		['a component with its props', '<Button\\s+.*variant="\\w+".*disabled=.*>', [`${PAGE}:5`]],
		['a key and its text', "'[\\w.]+'\\s*:\\s*'.*'", [`${MESSAGES}:2`]],
		['a query of a model', 'ctx\\.query\\.\\w+\\(\\s*\\{.*name:\\s*.open', [`${PAGE}:3`]],
		['a CSS class', 'class="[^"]*\\bgap-\\d+[^"]*"', [`${PAGE}:6`]],
		['a word', '\\btotal\\b', [`${SERVICE}:2`]],
		[
			'one of several',
			'(export|import)\\s+(const|default|type)\\s+(total|Totals|long)\\b',
			[`${LONG}:1`, `${SERVICE}:2`, `${SERVICE}:3`]
		],
		['a repeated group', '(?:\\w+\\.)+\\w+\\(', [`${PAGE}:3`]],
		['a dot', '\\d+\\.\\d+', [`${SERVICE}:4`]],
		['a class of Unicode', '\\p{Script=Han}+', [`${MESSAGES}:2`]],
		['the end of a long line', 'needle', [`${LONG}:1`]]
	] as const)('finds %s', ([, pattern, lines]) =>
		Effect.gen(function* () {
			const hits = yield* found(pattern);
			expect(Array.isArray(hits) ? hits.toSorted() : hits).toEqual([...lines].toSorted());
		})
	);

	it.effect('says what is wrong with a pattern that is none', () =>
		Effect.gen(function* () {
			expect(yield* call('workspace_grep', { pattern: '(' })).toMatchObject({
				result: { error: expect.stringContaining('Invalid regex pattern') }
			});
		})
	);
});

describe('workspace_glob', () => {
	it.effect.each([
		['*.svelte', [PAGE]],
		['src/**/*.{ts,svelte}', [PAGE, LONG, MESSAGES, SERVICE]],
		['src/{service,i18n}/**', [MESSAGES, SERVICE]],
		['+{page,{zh.messages,service}}.*', [PAGE, MESSAGES, SERVICE]],
		['src/*.ts', []],
		// a brace left open closes at the end
		['*.{css,svelte', [PAGE]]
	] as const)('%s', ([pattern, paths]) =>
		Effect.gen(function* () {
			const answer = yield* call('workspace_glob', { pattern }),
				listed = Object.keys(files).filter((path) => paths.some((one) => one === path));
			expect(answer).toBe(listed.length === 0 ? 'No files found' : listed.join('\n'));
		})
	);
});
