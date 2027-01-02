/**
 * `workspace_lang`: the compiler's answers at an editor's positions; a non-admin sees no type, location or message naming
 * a model it may not read; refusals are answers.
 */
import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import type { Authority } from '../src/authority.ts';
import type { HostTool, HostToolContext } from '../src/tools.ts';
import { typesClient, type Source, type Types } from '../src/node/typing/client.ts';
import { folderSources, installed } from '../src/node/typing/folder.ts';
import { diagnosticText, lang_tool, located } from '../src/node/typing/lang-tool.ts';
import { packageText } from '../src/node/typing/packages.ts';
import { TypingError } from '../src/node/typing/process.ts';
import { fuselage, modules, ownStore, TSCONFIG } from './support/typing.ts';

ownStore();

class ToolFailure extends Schema.TaggedError<ToolFailure>()('Test.LangToolFailure', {
	cause: Schema.Defect()
}) {}
const readable: Authority['models'][string] = {
	read: { default: { rfis: [{ policy: 'p', where: { t: 'const', value: true } }] } }
};
const member = (admin: boolean): Authority => ({
	admin,
	models: { rfis: readable },
	actor: {
		kind: 'member',
		id: 'u1',
		email: null,
		phone: null,
		external: false,
		admin
	}
});
const TREE = new Map([
	['src/data/model/rfis/+model.ts', 'export default 1;\n'],
	['src/data/model/payroll/+model.ts', 'export default 2;\n'],
	['src/lib/digest.ts', 'export const x = 1;\n']
]);
/** Answers from fixed values, counting the questions. */
const fake = (asked: string[], fail: boolean): Types => {
	const answered = <A>(op: string, answer: A) =>
		Effect.suspend(() => {
			asked.push(op);
			return fail
				? Effect.fail(new TypingError({ reason: 'limit', message: 'took too long' }))
				: Effect.succeed(answer);
		});
	return {
		hover: (_, at) =>
			answered(
				'hover',
				at.line === 1
					? { name: 'rows', type: 'readonly ListRow<"rfis">[]', docs: '' }
					: { name: 'pay', type: 'readonly ListRow<"payroll">[]', docs: '' }
			),
		definition: () =>
			answered('definition', { path: 'src/data/model/payroll/+model.ts', line: 1, column: 1 }),
		references: () =>
			answered('references', [
				{ path: 'src/lib/digest.ts', line: 1, column: 14 },
				{ path: 'src/data/model/payroll/+model.ts', line: 1, column: 1 }
			]),
		outline: () => answered('outline', [{ kind: 'VariableStatement', name: 'x', line: 1 }]),
		completions: () => answered('completions', [{ name: 'read' }, { name: 'payroll' }]),
		signature: () =>
			answered('signature', ['(model: "rfis") => void', '(model: "payroll") => void']),
		diagnose: () =>
			answered(
				'diagnose',
				['src/lib/digest.ts', 'src/data/model/payroll/+model.ts'].map((path) => ({
					path,
					line: 1,
					column: 1,
					code: 2322,
					category: 'error' as const,
					message: 'bad'
				}))
			),
		type: () => answered('type', { type: '{ id: Id<"rfis">; }', docs: '' }),
		errors: () => answered('errors', []),
		check: () => answered('check', { ok: true, js: '', warnings: [] }),
		describe: () => answered('describe', [])
	};
};
const context = (authority: Authority): HostToolContext => ({
	actor: authority.actor,
	conversation: 'conversation',
	turn: 'turn',
	call_id: 'call',
	attach: () => {}
});
const asker = (tool: HostTool, authority: Authority) => (input: Schema.Json) =>
	Effect.tryPromise({
		try: (signal) => tool.call(input, context(authority), signal),
		catch: (cause) => new ToolFailure({ cause })
	});
const setup = (admin: boolean, o: { fail?: boolean; answers?: Partial<Types> } = {}) => {
	let reads = 0;
	const asked: string[] = [],
		authority = member(admin);
	const source: Source = {
		id: 't1',
		base: 'b1',
		changed: new Map(),
		read: Effect.succeed({ files: TREE, packages: { names: {}, folders: [] } })
	};
	const tool = lang_tool(
		{ ...fake(asked, o.fail === true), ...o.answers },
		Effect.sync(() => {
			reads++;
			return source;
		}),
		authority
	);
	return { call: asker(tool, authority), asked, tool, reads: () => reads };
};

/** The answer to a call's one type expression. */
const answered = (answer: object) => ({ answers: [{ type: expect.any(String), answer }] });

describe('workspace_lang', () => {
	it.effect('reads a single source snapshot for a batch of type questions', () =>
		Effect.gen(function* () {
			const { call, reads, asked } = setup(true);
			const batch = { op: 'type', type: ['string', 'number'] };
			yield* call(batch);
			expect(reads()).toBe(1);
			expect(asked).toHaveLength(2);
			yield* call(batch);
			expect(reads()).toBe(2);
		})
	);
	it("keeps a long diagnostic's head and the end of its chain, where a type error says why", () => {
		const chain = [
			`Type '[{ target: ${'{ id: Id<"enrollment">; revision: number; }; '.repeat(12)}}]' is not assignable to type 'readonly [...]'.`,
			"  Types of property 'set' are incompatible.",
			"    Object literal may only specify known properties, and 'step_index' does not exist in type 'UpdateInput<\"enrollment\">'."
		].join('\n');
		const shown = diagnosticText(chain);
		expect(shown).toHaveLength(600 + ' … '.length);
		expect(shown.startsWith("Type '[{ target:")).toBe(true);
		expect(
			shown.endsWith("'step_index' does not exist in type 'UpdateInput<\"enrollment\">'.")
		).toBe(true);
		expect(diagnosticText("Cannot find name 'x'.")).toBe("Cannot find name 'x'.");
	});
	it('names an installed package by package and module, never the store or a node_modules path', () => {
		expect(
			packageText(
				"Property 'catchAll' does not exist on type 'typeof import(\"/srv/norbital/staging/colony/studio/.packages/registry-v5/data/modules/5773/node_modules/effect/dist/Effect\")'."
			)
		).toBe("Property 'catchAll' does not exist on type 'typeof import(\"effect/dist/Effect\")'.");
		expect(
			located({
				path: 'node_modules/@norbital-ai/fuselage/build/decl/runtime/automation.d.ts',
				line: 169,
				column: 5
			})
		).toMatchObject({
			package: '@norbital-ai/fuselage',
			module: 'build/decl/runtime/automation.d.ts',
			line: 169
		});
		expect(located({ path: 'src/a.ts', line: 1, column: 1 })).toEqual({
			path: 'src/a.ts',
			line: 1,
			column: 1
		});
	});
	it.effect('pages every visible completion deterministically and filters before counting', () =>
		Effect.gen(function* () {
			const { call } = setup(false, {
				answers: {
					completions: () =>
						Effect.succeed([
							{ name: 'payroll' },
							...Array.from({ length: 245 }, (_, index) => ({
								name: `Contract${String(244 - index).padStart(3, '0')}`
							}))
						])
				}
			});
			const position = { op: 'completions', path: 'src/lib/digest.ts', line: 1, column: 1 };
			const page = Schema.decodeUnknownSync(
				Schema.Struct({
					completions: Schema.Array(Schema.Struct({ name: Schema.String })),
					total: Schema.Number,
					next: Schema.NullOr(Schema.Number)
				})
			);
			const names: string[] = [];
			let offset: number | null = 0;
			while (offset !== null) {
				const result = page(yield* call({ ...position, offset }));
				expect(result.total).toBe(245);
				expect(result.completions.length).toBeLessThanOrEqual(50);
				names.push(...result.completions.map((entry) => entry.name));
				offset = result.next;
			}
			expect(names).toHaveLength(245);
			expect(new Set(names).size).toBe(245);
			expect(names).toEqual([...names].sort());
			expect(page(yield* call({ ...position, prefix: 'Contract24' }))).toMatchObject({
				total: 5,
				next: null
			});
			expect(page(yield* call({ ...position, offset: 999 }))).toEqual({
				completions: [],
				total: 245,
				next: null
			});
			expect(page(yield* call({ ...position, prefix: 'pay' }))).toEqual({
				completions: [],
				total: 0,
				next: null
			});
		})
	);
	it.effect(
		'reports invalid type queries with actor-filtered diagnostics and refuses a clipped type',
		() =>
			Effect.gen(function* () {
				const invalid = setup(false, {
					answers: {
						type: () =>
							Effect.succeed({
								diagnostics: [
									{
										path: '.norbital/query.ts',
										line: 1,
										column: 1,
										code: 2304,
										category: 'error',
										message: 'Unknown contract'
									},
									{
										path: 'src/data/model/payroll/+model.ts',
										line: 1,
										column: 1,
										code: 2304,
										category: 'error',
										message: 'payroll is unavailable'
									}
								]
							})
					}
				});
				const refused = yield* invalid.call({ op: 'type', type: ['Unknown'] });
				expect(refused).toMatchObject(
					answered({
						code: 'invalid_type',
						diagnostics: [expect.objectContaining({ code: 2304, message: 'Unknown contract' })]
					})
				);
				expect(JSON.stringify(refused)).not.toContain('payroll');
				const value = setup(true, {
					answers: {
						type: () =>
							Effect.succeed({
								diagnostics: [
									{
										path: 'src/x.ts',
										line: 1,
										column: 1,
										code: 2749,
										category: 'error',
										message: "'automation' refers to a value, but is being used as a type here."
									}
								]
							})
					}
				});
				expect(
					yield* value.call({ op: 'type', type: ["import('@norbital-ai/fuselage').automation"] })
				).toMatchObject(
					answered({ code: 'invalid_type', hint: expect.stringContaining('typeof') })
				);
				const valueInNamespace = setup(true, {
					answers: {
						type: () =>
							Effect.succeed({
								diagnostics: [
									{
										path: '.norbital/query.ts',
										line: 2,
										column: 1,
										code: 2694,
										category: 'error',
										message: `Namespace '"@acme/kit"' has no exported member 'make'.`
									}
								]
							})
					}
				});
				const namespaceAnswer = yield* valueInNamespace.call({
					op: 'type',
					type: ["import('@acme/kit').make"]
				});
				expect(namespaceAnswer).toMatchObject(
					answered({
						code: 'invalid_type',
						hint: expect.stringContaining("typeof import('package').make")
					})
				);
				expect(JSON.stringify(namespaceAnswer)).not.toContain('is not exported by');
				const guessedName = setup(false, {
					answers: {
						type: () =>
							Effect.succeed({
								diagnostics: [
									{
										path: '.norbital/query.ts',
										line: 2,
										column: 1,
										code: 2694,
										category: 'error',
										message: `Namespace '"@acme/kit"' has no exported member 'ChartProps'.`
									}
								],
								near: ['Chart', 'typeof chart_line', 'payroll']
							})
					}
				});
				const nearAnswer = yield* guessedName.call({
					op: 'type',
					type: ["import('@acme/kit').ChartProps"]
				});
				expect(nearAnswer).toMatchObject(
					answered({
						hint: expect.stringContaining("exports: Chart, typeof import('package').chart_line.")
					})
				);
				expect(JSON.stringify(nearAnswer)).not.toMatch(/payroll/i);
				const large = setup(true, {
					answers: { type: () => Effect.succeed({ type: 'x'.repeat(5000), docs: '' }) }
				});
				expect(yield* large.call({ op: 'type', type: ['Large'] })).toMatchObject(
					answered({
						code: 'type_too_large',
						characters: 5000,
						type: expect.stringContaining('xxxx')
					})
				);
			})
	);
	it.effect(
		'offers required arguments per operation and refuses an incomplete call before asking',
		() =>
			Effect.gen(function* () {
				const { tool, call, asked } = setup(true);
				// one flat shape: the handler refuses an operation without its own arguments
				expect(tool.input).toMatchObject({
					type: 'object',
					properties: {
						path: { anyOf: [{ type: 'string' }, { type: 'array', minItems: 1, maxItems: 8 }] },
						line: { type: 'integer' },
						column: { type: 'integer' },
						// a list alone: offered either, a model writes its list inside a string
						type: { type: 'array', minItems: 1 }
					},
					required: ['op']
				});
				for (const op of [
					'hover',
					'definition',
					'references',
					'completions',
					'signature',
					'outline'
				]) {
					expect(yield* call({ op })).toMatchObject({ error: expect.stringContaining('needs') });
				}
				expect(
					yield* call({ op: 'hover', path: 'src/lib/digest.ts', line: 0, column: 1 })
				).toMatchObject({ error: expect.any(String) });
				expect(yield* call({ op: 'type' })).toMatchObject({
					error: expect.stringContaining('type needs type')
				});
				expect(asked).toEqual([]);
			})
	);

	it.effect('answers at a position', () =>
		Effect.gen(function* () {
			const { call } = setup(true);
			const answer = yield* call({ op: 'hover', path: 'src/lib/digest.ts', line: 1, column: 14 });
			expect(answer).toEqual({ name: 'rows', type: 'readonly ListRow<"rfis">[]', docs: '' });
			// an administrator sees every model
			expect(
				yield* call({ op: 'hover', path: 'src/lib/digest.ts', line: 2, column: 1 })
			).toMatchObject({
				type: 'readonly ListRow<"payroll">[]'
			});
		})
	);

	it.effect("answers one file's type errors, hiding those that name a model it may not read", () =>
		Effect.gen(function* () {
			expect(
				yield* setup(true).call({ op: 'diagnostics', path: 'src/lib/digest.ts' })
			).toMatchObject({
				diagnostics: [{ path: 'src/lib/digest.ts' }, { path: 'src/data/model/payroll/+model.ts' }]
			});
			const member = setup(false);
			expect(yield* member.call({ op: 'diagnostics', path: 'src/lib/digest.ts' })).toEqual({
				diagnostics: [
					{
						path: 'src/lib/digest.ts',
						line: 1,
						column: 1,
						code: 2322,
						category: 'error',
						message: 'bad'
					}
				]
			});
			const path = 'src/lib/digest.ts';
			const hidden = 'src/data/model/payroll/+model.ts';
			const batch = yield* member.call({ op: 'diagnostics', path: [path, hidden, path] });
			expect(batch).toEqual({
				answers: [
					{ path, answer: yield* member.call({ op: 'diagnostics', path }) },
					{ path: hidden, answer: yield* member.call({ op: 'diagnostics', path: hidden }) }
				]
			});
			expect(yield* member.call({ op: 'diagnostics', path: Array(9).fill(path) })).toMatchObject({
				error: expect.stringContaining('1–8 filenames')
			});
			// the whole program is the full check's
			expect(yield* member.call({ op: 'diagnostics' })).toEqual({
				error: expect.stringContaining('diagnostics needs path')
			});
		})
	);

	it.effect('shows a non-admin nothing that names a model it may not read', () =>
		Effect.gen(function* () {
			const { call, asked } = setup(false);
			expect(
				yield* call({ op: 'hover', path: 'src/lib/digest.ts', line: 1, column: 1 })
			).toMatchObject({
				type: 'readonly ListRow<"rfis">[]'
			});
			expect(yield* call({ op: 'hover', path: 'src/lib/digest.ts', line: 2, column: 1 })).toEqual({
				error: 'No type you may see at that position.'
			});
			expect(yield* call({ op: 'outline', path: 'src/data/model/payroll/+model.ts' })).toEqual({
				error: "No file 'src/data/model/payroll/+model.ts' you may see."
			});
			expect(
				yield* call({ op: 'definition', path: 'src/lib/digest.ts', line: 1, column: 1 })
			).toEqual({
				error: 'No declaration you may see.'
			});
			expect(
				yield* call({ op: 'references', path: 'src/lib/digest.ts', line: 1, column: 1 })
			).toEqual({
				references: [{ path: 'src/lib/digest.ts', line: 1, column: 14 }]
			});
			expect(
				yield* call({ op: 'completions', path: 'src/lib/digest.ts', line: 1, column: 1 })
			).toEqual({
				completions: [{ name: 'read' }],
				total: 1,
				next: null
			});
			expect(
				yield* call({ op: 'signature', path: 'src/lib/digest.ts', line: 1, column: 1 })
			).toEqual({
				signatures: ['(model: "rfis") => void']
			});
			expect(yield* call({ op: 'type', type: ["Row<'payroll'>"] })).toEqual(
				answered({ error: 'No type you may see.' })
			);
			expect(yield* call({ op: 'type', type: ["Row<'rfis'>"] })).toEqual(
				answered({ type: '{ id: Id<"rfis">; }', docs: '' })
			);
			// the refused path and the refused type never reached the compiler
			expect(asked).toHaveLength(7);
		})
	);

	it.effect("answers refusals and the compiler's failures as the tool's answer", () =>
		Effect.gen(function* () {
			const { call } = setup(true);
			expect(yield* call({ op: 'hover', path: 'src/lib/digest.ts' })).toEqual({
				error: expect.stringContaining('needs path, line and column')
			});
			expect(yield* call({ op: 'rename' })).toMatchObject({
				error: expect.stringContaining('op is one of')
			});
			expect(yield* call({ op: 'outline', path: 'src/lib/digest.ts' })).toEqual({
				items: [{ kind: 'VariableStatement', name: 'x', line: 1 }]
			});
			const failing = setup(true, { fail: true });
			expect(yield* failing.call({ op: 'outline', path: 'src/lib/digest.ts' })).toEqual({
				error: 'took too long'
			});
		})
	);

	it.effect('says so where the source does not read', () =>
		Effect.gen(function* () {
			const admin = member(true),
				outline = { op: 'outline', path: 'src/lib/digest.ts' };
			const unread = new TypingError({ reason: 'failed', message: 'no such folder' });
			const broken = lang_tool(fake([], false), Effect.fail(unread), admin);
			expect(yield* asker(broken, admin)(outline)).toEqual({ error: 'no such folder' });
		})
	);
});
describe('workspace_lang over a real compiler', () => {
	it.live(
		"answers a guessed module and a file that is not there from the workspace's own packages",
		() =>
			Effect.gen(function* () {
				const packages = yield* modules({
					...fuselage('1'),
					'@acme/kit/package.json': JSON.stringify({
						name: '@acme/kit',
						version: '1.0.0',
						exports: {
							'.': './index.d.ts',
							'./table': './table.d.ts',
							'./theme.css': './theme.css',
							'./icons/*': './icons/*.d.ts'
						}
					}),
					'@acme/kit/index.d.ts': 'export type Kit = 1;',
					// (what a type expression may name without importing it comes from Fuselage)
					'@norbital-ai/fuselage/build/script-types.d.ts': [
						"declare module '@norbital-ai/fuselage' {",
						...[
							...['CreateInput', 'ImportInput', 'InputOf', 'Names', 'OrderBy', 'QueryAnswer'],
							...['QueryRead', 'QueryRow', 'Row', 'StartInput', 'StartOutput', 'StoredRow'],
							...['UpdateInput', 'ValueOf', 'Where', 'WriteInput', 'WriteOutput', 'ModelLiteral']
						].map((name) => `export type ${name} = 1;`),
						'export function query(): void;',
						'}'
					].join('\n'),
					'@acme/kit/table.d.ts': 'export type Table = 1;'
				});
				const files = new Map([
					['tsconfig.json', JSON.stringify(TSCONFIG)],
					['src/a.ts', "import type { Kit } from '@acme/kit';\nexport const kit: Kit = 2;\n"]
				]);
				const types = yield* typesClient(),
					source = Effect.map(installed(packages), (set) =>
						folderSources()('lang-tool', files, set)
					);
				const admin = member(true),
					call = asker(lang_tool(types, source, admin), admin);
				expect(
					yield* call({ op: 'type', type: ["import('@acme/kit/tables').Table"] })
				).toMatchObject(
					answered({
						hint: 'No such module. @acme/kit exports exactly: @acme/kit, @acme/kit/table.'
					})
				);
				// a name no one imported is told what the SDK has near it, and how each is named
				expect(yield* call({ op: 'type', type: ['QueryTree'] })).toMatchObject(
					answered({
						code: 'invalid_type',
						hint: "No type is called 'QueryTree' here. Near it import('@norbital-ai/fuselage') has: typeof import('package').query, QueryRow, QueryRead, QueryAnswer."
					})
				);
				expect(yield* call({ op: 'type', type: ['ModelLiteral'] })).toMatchObject(
					answered({
						hint: expect.stringContaining("import('@norbital-ai/fuselage') has: ModelLiteral")
					})
				);
				expect(yield* call({ op: 'diagnostics', path: ['src/a.ts', 'src/none.ts'] })).toMatchObject(
					{
						answers: [
							{ answer: { diagnostics: [{ path: 'src/a.ts', line: 2, code: 2322 }] } },
							{ answer: { error: 'src/none.ts is not a file of this workspace' } }
						]
					}
				);
			})
	);
});
