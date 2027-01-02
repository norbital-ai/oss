// The forms Norbius fills in: an unused key sent empty is one left out, every offered schema is an object at its root,
// and what a tool says names only what is there.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Predicate, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HostTool } from '@norbital-ai/host-api';
import { lang_tool, type Types, TypingError, web_search_tool } from '@norbital-ai/host-api/node';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import { CLIENT_CALLS, leftBy, notOffered } from '../src/engine/agent/client-calls.ts';
import { bindTask, bindUpdatePlan } from '../src/engine/agent/tools/conversation.ts';
import * as definitions from '../src/engine/agent/tools/definitions.ts';
import { ok, readQueries } from '../src/engine/agent/tools/helpers.ts';
import { toolTable } from '../src/engine/agent/tools/table.ts';
import type { AddTool, ToolContext, ToolDefinition } from '../src/engine/agent/tools/types.ts';
import { layered } from '../src/engine/manifest.ts';
import { SYSTEM } from '../src/system/index.ts';
import { manifest } from './catalogue-fixture.ts';

type Fields = { readonly [key: string]: Json };
const isFields = (value: unknown): value is Fields => Predicate.isObject(value);
const fields = (value: unknown): Fields => (isFields(value) ? value : {});
const arms = (schema: Fields): readonly Fields[] => [
	schema,
	...(Array.isArray(schema['anyOf']) ? schema['anyOf'].map(fields) : [])
];
/** The keys a schema offers, those of every form of a union. */
const keysOf = (schema: Fields): Fields =>
	Object.assign({}, ...arms(schema).map((arm) => fields(arm['properties'])));

/** The ways a model leaves a key of `schema` unused: null, and the empty value of the key's own kind. */
const EMPTIES: readonly ((schema: Fields) => Json)[] = [
	() => null,
	(schema) => {
		const kinds = arms(schema).map((arm) => arm['type']);
		if (kinds.includes('string')) return '';
		if (kinds.includes('array')) return [];
		if (kinds.includes('boolean') && schema['default'] !== true) return false;
		return schema['minimum'] === 1 ? 0 : null;
	}
];
/** `call` with each key it leaves out sent empty, but for one that takes any JSON value: there an empty one is a value. */
const filled = (schema: Fields, call: Fields, empty: (schema: Fields) => Json): Fields => {
	const unused = Object.entries(keysOf(schema))
		.filter(([key, of]) => !Object.hasOwn(call, key) && fields(of)['$ref'] === undefined)
		.map(([key, of]): [string, Json] => [key, empty(fields(of))]);
	const used = Object.entries(call).map(([key, value]): [string, Json] => {
		const of = fields(keysOf(schema)[key]),
			items = fields(arms(of).find((arm) => isFields(arm['items']))?.['items']);
		const inner = (one: Json): Json =>
			isFields(one) ? filled(Array.isArray(value) ? items : of, one, empty) : one;
		return [key, Array.isArray(value) ? value.map(inner) : inner(value)];
	});
	return Object.fromEntries([...unused, ...used]);
};

/** A call each tool takes, with the keys it must have alone. */
const CALLS: { readonly [tool: string]: readonly Fields[] } = {
	describe_workspace: [{}],
	connect: [{ request: { instance: 'i1' } }],
	walkthrough: [{}],
	notify_me: [{}],
	update_plan: [{ body: 'The plan' }, { patch: { old: 'one', new: '' } }],
	skill: [{ name: 'records' }],
	history: [{ query: 'invoice' }],
	memory: [
		{},
		{ search: 'invoice' },
		{ created: {} },
		{ save: [{ scope: 'personal', title: 'Tea', text: 'Green' }] },
		{ forget: [{ scope: 'personal', title: 'Tea' }] }
	],
	read_messages: [{}],
	read_file: [{ id: 'f1' }, { name: 'a.pdf' }],
	read_output: [{ call: 'c1' }],
	workspace_read: [{ path: 'src/a.ts' }],
	workspace_grep: [{ pattern: 'one' }],
	workspace_glob: [{ pattern: '*.ts' }],
	workspace_list_dir: [{}],
	task: [{ action: 'start', prompt: 'Look' }, { action: 'read' }],
	view_page: [{}, { workspace: { environment: 'live' } }],
	ffmpeg: [{ args: ['-i', 'f1'] }],
	run_js: [
		{ code: 'return 1' },
		{ stored_script: 'records/run.ts' },
		{ code: 'return 1', input: [] }
	],
	ask: [{ question: 'Which?' }, { questions: [{ prompt: 'Which?' }] }],
	wait: [{}],
	mcp: [{ server: 'docs', tool: 'list' }]
};

const everything: readonly unknown[] = Object.values(definitions);
const TOOLS: readonly ToolDefinition<unknown>[] = [
	...everything.filter(
		(one): one is ToolDefinition<unknown> =>
			Predicate.isObject(one) && 'decode' in one && 'caller' in one
	),
	definitions.runJsTool({ bundler: 'module', http: 'send', files: true })
];
const offeredTo = (audience: 'staff' | 'member' | 'channel' | 'system') =>
	definitions
		.fixedTools(audience, false, { source: true, delegation: true })
		.filter(({ caller }) => caller === 'direct');
const OFFERED = offeredTo('staff');

/** A staff step's table with what `bind` adds to it, and a call of it. */
const calling = (bind: (add: AddTool) => void) => {
	const table = toolTable({
		audience: 'staff',
		child: false,
		delegation: true,
		workspace: { files: async () => [], read: async () => null },
		engine: {}
	});
	bind(table.add);
	return (name: string, input: Json) =>
		Effect.map(table.run(name, input, 'call'), (answer) =>
			'result' in answer ? answer.result : answer
		);
};
const asJson = Schema.decodeUnknownSync(Schema.Json);
/** A call of `tool` that answers the input its handler is given. */
const given = (tool: ToolDefinition<unknown>) =>
	calling((add) =>
		add(tool, function* (input) {
			return yield* Effect.succeed(ok({ given: asJson(input) }));
		})
	);

describe('an unused key sent empty', () => {
	it.effect('is one left out, in every tool on offer', () =>
		Effect.gen(function* () {
			const names = new Set(OFFERED.map(({ name }) => name));
			expect(Object.keys(CALLS).toSorted()).toEqual([...names].toSorted());
			for (const tool of TOOLS.filter(({ name }) => names.has(name)))
				for (const call of CALLS[tool.name] ?? []) {
					const run = given(tool),
						plain = yield* run(tool.name, call);
					expect(plain, tool.name).toHaveProperty('given');
					for (const empty of EMPTIES) {
						const sent = filled(fields(tool.input), call, empty);
						expect(yield* run(tool.name, sent), `${tool.name} ${JSON.stringify(sent)}`).toEqual(
							plain
						);
					}
				}
		})
	);
	it.effect('is one left out in web_search and workspace_lang', () =>
		Effect.gen(function* () {
			const asked: string[] = [];
			const client = HttpClient.make((request) => {
				asked.push(JSON.stringify(request.body));
				return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ results: [] })));
			});
			const none = () => Effect.fail(new TypingError({ reason: 'failed', message: 'never asked' }));
			const types: Types = {
				hover: none,
				definition: none,
				references: none,
				outline: none,
				completions: none,
				signature: none,
				diagnose: none,
				type: none,
				errors: none,
				check: none,
				describe: none
			};
			const source = Effect.fail(new TypingError({ reason: 'failed', message: 'read the source' }));
			const actor = {
				kind: 'member',
				id: 'u1',
				email: null,
				phone: null,
				external: false,
				admin: true
			} as const;
			const run = (tool: HostTool, input: Json) =>
				Effect.promise((signal) =>
					tool.call(
						input,
						{ actor, conversation: 'c', turn: 't', call_id: 'call', attach: () => {} },
						signal
					)
				);
			const place = { path: 'src/a.ts', line: 1, column: 1 };
			for (const [tool, calls] of [
				[web_search_tool({ credential: 'k', client }), [{ query: 'annual leave' }]],
				[
					lang_tool(types, source, { actor, admin: true, models: {} }),
					[
						{ op: 'completions', ...place },
						{ op: 'hover', ...place },
						{ op: 'outline', path: 'src/a.ts' },
						{ op: 'type', type: ["Row<'products'>"] }
					]
				]
			] as const)
				for (const call of calls) {
					const plain = yield* run(tool, call);
					expect(plain, tool.name).toEqual(
						tool.name === 'web_search' ? { results: [] } : { error: 'read the source' }
					);
					for (const empty of EMPTIES)
						expect(yield* run(tool, filled(fields(tool.input), call, empty))).toEqual(plain);
				}
			expect(new Set(asked).size).toBe(1);
		})
	);
	it.effect(
		'stays where it is a value, where the key must be given, and where no form has the key',
		() =>
			Effect.gen(function* () {
				const grep = given(definitions.grepSource),
					script = given(definitions.runJsTool({ bundler: 'off', http: 'off', files: false }));
				expect(yield* grep('workspace_grep', { pattern: 'a', caseSensitive: false })).toEqual({
					given: { pattern: 'a', caseSensitive: false }
				});
				expect(yield* script('run_js', { code: 'return input', input: '' })).toEqual({
					given: { code: 'return input', input: '' }
				});
				expect(yield* grep('workspace_grep', { pattern: '' })).toHaveProperty('error');
				expect(yield* grep('workspace_grep', { pattern: 'a', folder: '' })).toHaveProperty('error');
			})
	);
	it.effect('never erases a plan that a patch changes', () =>
		Effect.gen(function* () {
			const saved: string[] = [];
			const run = calling((add) =>
				bindUpdatePlan(
					{
						conv: {
							plan: {
								revision: 2,
								body: 'The whole plan',
								status: 'draft',
								checkpoint: 0,
								verdicts: 0
							}
						},
						setPlan: (body) => Effect.sync(() => void saved.push(body))
					},
					add
				)
			);
			yield* run('update_plan', { body: '', patch: { old: 'whole', new: 'short' } });
			expect(saved).toEqual(['The short plan']);
		})
	);
});

describe('what a tool takes', () => {
	it('is an object at the root of every schema on offer', () => {
		for (const audience of ['staff', 'member', 'channel', 'system'] as const)
			for (const { name, input } of offeredTo(audience))
				expect(input, name).toMatchObject({ type: 'object' });
	});
	it.effect('is an envoy by its name, and no id for a sub-agent it starts', () =>
		Effect.gen(function* () {
			const started: string[] = [],
				told: string[][] = [];
			const unused = () => Effect.die('not asked');
			const subagent: ToolContext['subagent'] = {
				start: ({ agent }) =>
					Effect.sync(() => {
						started.push(agent);
						return { id: 't1' };
					}),
				tell: (task, prompt) =>
					Effect.sync(() => {
						told.push([task, prompt]);
						return { running: true };
					}),
				read: unused,
				list: unused,
				owns: unused,
				stop: unused,
				running: unused,
				report: unused
			};
			const run = calling((add) =>
				bindTask({ envoys: [{ id: 'e1', name: 'Front desk' }], subagent }, add)
			);
			const start = (input: { readonly [key: string]: Json }) =>
				run('task', { action: 'start', ...input });
			yield* start({ prompt: 'Greet', subagent_type: 'Front desk' });
			yield* start({ prompt: 'Look', subagent_type: '' });
			expect(started).toEqual(['e1', 'general']);
			expect(yield* start({ prompt: 'Look', subagent_type: 'desk' })).toEqual({
				error: expect.stringContaining('general, Front desk')
			});
			// a model names the one it starts: the form of a start has no such field, and it starts
			expect(yield* start({ prompt: 'List the faults', task_id: 'fault-logs' })).toContain(
				'<task id="t1" state="running">'
			);
			expect(started).toEqual(['e1', 'general', 'general']);
			// and what goes to one that is there is told to it
			expect(told).toEqual([]);
			expect(yield* run('task', { action: 'tell', task_id: 't1', prompt: 'And dates' })).toContain(
				'<task id="t1" state="running">'
			);
			expect(told).toEqual([['t1', 'And dates']]);
			expect(yield* run('task', { action: 'tell', prompt: 'And dates' })).toEqual({
				error: "task action 'tell' requires task_id."
			});
		})
	);
	it.effect('makes no connection: connect pairs one that is there', () =>
		Effect.gen(function* () {
			for (const tool of [definitions.connectTool, definitions.pairTool])
				expect(
					yield* given(tool)('connect', { request: { integration: 'mcp', owner: 'workspace' } })
				).toHaveProperty('error');
		})
	);
	it.effect('shows the longest note memory keeps, and refuses a longer one', () =>
		Effect.gen(function* () {
			const note = fields(
				fields(fields(fields(definitions.memoryTool.input)['properties'])['save'])['items']
			);
			const run = given(definitions.memoryTool);
			for (const key of ['title', 'text']) {
				const most = fields(fields(note['properties'])[key])['maxLength'];
				if (typeof most !== 'number') throw new Error(`${key} shows no length`);
				const save = (length: number) =>
					run('memory', {
						save: [{ scope: 'personal', title: 'Tea', text: 'Green', [key]: 'a'.repeat(length) }]
					});
				expect(yield* save(most)).toHaveProperty('given');
				expect(yield* save(most + 1)).toHaveProperty('error');
			}
		})
	);
});

describe('what a tool says', () => {
	const WRITTEN = ['query', 'create', 'update', 'delete', 'import', 'erase', 'transaction'];
	const members = Object.keys(CLIENT_CALLS);
	/** The calls of `ctx` a text names that a script does not have. */
	const strangers = (text: string) =>
		[...text.matchAll(/\bctx\.([a-z_]+)(?:\.([A-Za-z_]+))?/g)].flatMap(
			([path, group = '', name]) =>
				WRITTEN.includes(group) ||
				members.some((member) =>
					name === undefined ? member.split('.')[0] === group : member === `${group}.${name}`
				)
					? []
					: [path]
		);
	const textsOf = (node: Json): readonly string[] => {
		if (Array.isArray(node)) return node.flatMap(textsOf);
		if (!isFields(node)) return [];
		return Object.entries(node).flatMap(([key, value]) =>
			key === 'description' && typeof value === 'string' ? [value] : textsOf(value)
		);
	};
	const namesIn = (schema: Fields): readonly string[] =>
		arms(schema).flatMap((arm) =>
			Object.entries(fields(arm['properties'])).flatMap(([key, of]) => [
				key,
				...namesIn(fields(of))
			])
		);

	it('names only tools on offer and calls a script has', () => {
		const known = new Set([
			...OFFERED.map(({ name }) => name),
			// every host gives an author this one (`lang_tool`)
			'workspace_lang',
			...OFFERED.flatMap(({ input }) => namesIn(fields(input))),
			...Object.keys(SYSTEM.models),
			...members.flatMap((member) => member.split('.'))
		]);
		for (const { name, description, input } of OFFERED)
			for (const text of [description, ...textsOf(input)]) {
				expect(strangers(text), name).toEqual([]);
				const words = text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
				expect(
					words.filter((word) => !known.has(word)),
					name
				).toEqual([]);
			}
	});
	it('answers a call of what only a script has with each call there is, and any other with the tools on offer', () => {
		for (const { name, caller } of TOOLS)
			if (caller === 'client') {
				const said = notOffered(name, {}, OFFERED);
				expect(said).toContain('runs inside run_js: await ctx.');
				expect(strangers(said), name).toEqual([]);
			}
		const browser = notOffered('browser', { workspace: { environment: 'live' } }, OFFERED);
		for (const member of members.filter((one) => one.startsWith('browser.')))
			expect(browser).toContain(`ctx.${member}(`);
		expect(notOffered('browser', { member: 'browser.navigate' }, OFFERED)).toBe(
			"'browser' runs inside run_js: await ctx.browser.navigate(…)."
		);
		expect(notOffered('find_rows', {}, OFFERED)).toBe(
			`No tool 'find_rows'. Yours are ${OFFERED.map(({ name }) => name).join(', ')}.`
		);
	});
	it('names what a write left beside its answer by the call that left it', () => {
		const write = { acts: { 'products.create': [{ name: 'Tea' }] } };
		expect(leftBy('act', write, { stored: {} })).toEqual([
			{ call: 'ctx.create.products', stored: {} }
		]);
		expect(leftBy('act', write, {})).toEqual([]);
	});
});

it.effect('an administrator reads the envoys and their channels by a query', () =>
	Effect.gen(function* () {
		const actor: EngineActor = {
			kind: 'member',
			id: 'u1',
			email: null,
			phone: null,
			external: false,
			teams: [],
			team_path: [],
			admin: true,
			party: null
		};
		// (as the engine holds it, with the built-in models)
		const m = layered(manifest),
			authority = yield* compile_authority(m, { actor, policies: [], admin: true }, 'k');
		for (const model of ['sys_envoy', 'sys_envoy_channel'])
			expect(readQueries(m, authority, model)).toEqual(['default']);
	})
);
