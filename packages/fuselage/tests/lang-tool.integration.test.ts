/// <reference types="node" />
// `workspace_lang` over this checkout's declarations: the SDK's shapes as Norbius reads them before it writes a call.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { NAMES_INDEX, type Authority } from '@norbital-ai/host-api';
import { folderSources, installed, lang_tool } from '@norbital-ai/host-api/node';
import { docs } from '../src/docs/index.ts';
import { OSS_MODULES, scriptChecker } from './support/script-checker.ts';

const checker = scriptChecker();
const NAMES = `import '@norbital-ai/fuselage';
declare module '@norbital-ai/fuselage' {
	interface Names {
		models: {
			orders: {
				description: 'Sales orders';
				record_label: 'number';
				fields: {
					number: { kind: 'text' };
					status: { kind: 'enum'; values: ['draft', 'confirmed', 'closed'] };
					total: { kind: 'money'; currency: 'USD' };
					notes: { kind: 'text'; optional: true };
				};
			};
			payroll: {
				description: 'Confidential payroll';
				record_label: 'period';
				fields: {
					period: { kind: 'text' };
					gross: { kind: 'money'; currency: 'USD' };
				};
			};
		};
		exposures: {
			orders: {
				queries: { default: { orders: { fields: 'all' } } };
				create: { columns: { orders: readonly ['number', 'status', 'total', 'notes'] } };
				update: { columns: { orders: readonly ['number', 'status', 'total', 'notes'] } };
				delete: {};
			};
			payroll: {
				queries: { default: { payroll: { fields: 'all' } } };
			};
		};
		automations: {
			recalc_order: {
				spec: {
					description: 'Recalculate order totals';
					input: { order_id: { kind: 'ref'; target: 'orders' }; rush: { kind: 'bool'; optional: true } };
					output: { kind: 'int' };
				};
			};
		};
	}
}
`;
const FILES = new Map([
	[
		'tsconfig.json',
		JSON.stringify({
			compilerOptions: {
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'bundler',
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				verbatimModuleSyntax: true,
				types: []
			},
			include: ['src/**/*.ts', NAMES_INDEX]
		})
	],
	[NAMES_INDEX, NAMES],
	['src/data/model/orders/+model.ts', 'export const ordersMarker = 1;\n'],
	['src/data/model/payroll/+model.ts', 'export const payrollMarker = 2;\n']
]);
const person = (admin: boolean): Authority => ({
	admin,
	models: {
		orders: {
			read: { default: { orders: [{ policy: 'sales', where: { t: 'const', value: true } }] } }
		}
	},
	actor: { kind: 'member', id: 'u1', email: null, phone: null, external: false, admin }
});
/** The answer to a call's one type expression. */
const answered = (answer: object) => ({ answers: [{ type: expect.any(String), answer }] });
const Answers = Schema.Struct({
	answers: Schema.Array(
		Schema.Struct({
			type: Schema.String,
			answer: Schema.Struct({ type: Schema.String, docs: Schema.String })
		})
	)
});

describe('workspace_lang over the SDK', () => {
	it.live(
		'answers its shapes exactly, with no any or unknown, and none of a model its reader may not see',
		() =>
			Effect.gen(function* () {
				const types = yield* checker,
					source = Effect.map(installed(OSS_MODULES), (packages) =>
						folderSources()('lang-sdk', FILES, packages)
					);
				const asker = (authority: Authority) => (input: Schema.Json) =>
					Effect.promise((signal) =>
						lang_tool(types, source, authority).call(
							input,
							{
								actor: authority.actor,
								conversation: 'conversation',
								turn: 'turn',
								call_id: 'call',
								attach: () => {}
							},
							signal
						)
					);
				const admin = asker(person(true)),
					member = asker(person(false));
				const queries = [
					"Row<'orders'>",
					"Where<'orders'>",
					"WriteInput<'orders.create'>",
					"UpdateInput<'orders'>",
					"StartInput<'recalc_order'>"
				];
				const { answers } = Schema.decodeUnknownSync(Answers)(
					yield* admin({ op: 'type', type: queries })
				);
				expect(answers.map(({ type }) => type)).toEqual(queries);
				for (const { answer } of answers) expect(answer.type).not.toMatch(/\b(any|unknown)\b/);
				const [row, , create, , start] = answers.map(({ answer }) => answer.type);
				expect(row).toContain('status:');
				expect(row).toContain('"draft"');
				expect(create).toContain('number: string');
				expect(create).toContain('"confirmed"');
				expect(start).toContain('order_id');

				// a bare generic is told what it takes, and never answered for `any`
				const bare = yield* admin({ op: 'type', type: ['Row'] });
				expect(bare).toMatchObject(
					answered({
						code: 'invalid_type',
						hint: expect.stringContaining('explicit type argument')
					})
				);
				expect(JSON.stringify(bare)).not.toMatch(/\bany\b/);

				const own = JSON.stringify(yield* member({ op: 'type', type: ["Row<'orders'>"] }));
				expect(own).toContain('orders');
				expect(own).not.toMatch(/payroll|\b(any|unknown)\b/);
				expect(yield* member({ op: 'type', type: ["Row<'payroll'>"] })).toEqual(
					answered({ error: 'No type you may see.' })
				);
			})
	);
	it.live(
		'finds every type of the SDK, with the documentation of what a workspace declares and calls',
		() =>
			Effect.gen(function* () {
				const types = yield* checker,
					packages = yield* installed(OSS_MODULES);
				const at = (text: string) =>
					folderSources()(
						'lang-docs',
						new Map([
							...FILES,
							['src/lib/at.ts', `import type * as Fuselage from '@norbital-ai/fuselage';\n${text}`]
						]),
						packages
					);
				const offered = yield* types.completions(at('type Contract = Fuselage.\n'), {
					path: 'src/lib/at.ts',
					line: 2,
					column: 26
				});
				const sdk = (yield* docs).namespace('fuselage')?.symbols ?? [];
				expect(sdk).not.toHaveLength(0);
				expect(offered.map(({ name }) => name)).toEqual(
					expect.arrayContaining(
						sdk
							.filter(({ kind }) => kind === 'type' || kind === 'interface')
							.map(({ name }) => name)
					)
				);
				const documented = (type: string) =>
					types.type(at(''), { imports: '', type }).pipe(
						Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ docs: Schema.String }))),
						Effect.map(({ docs }) => docs)
					);
				const workspace = yield* documented("typeof import('@norbital-ai/fuselage').workspace");
				for (const part of ['src/+workspace.ts', '@example', "tz: 'Asia/Singapore'", '@param spec'])
					expect(workspace).toContain(part);
				expect(
					yield* documented("import('@norbital-ai/fuselage/page').PageFuselage['transaction']")
				).toContain('Several writes in one commit');
				const chart = yield* documented("typeof import('@norbital-ai/ui').Chart");
				for (const part of ['@example', '<Chart']) expect(chart).toContain(part);
			})
	);
});
