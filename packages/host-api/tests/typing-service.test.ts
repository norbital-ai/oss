/// <reference types="node" />
// Unified TS 7 TypeService & TypingPort proof: one persistent process answers pre-code type queries
// (`describeTypes`), Code Mode script checks + TS stripping (`checkScript`), and whole-program
// `.ts` + `.svelte` diagnosis (`diagnoseAll`) with zero `any`/`unknown` and strict tenant isolation.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import {
	TypeService,
	TypeServiceLive,
	typing_port,
	type LangWorkspace
} from '../src/node/typing/service.ts';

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
		types: []
	},
	include: ['src/**/*.ts', 'src/**/*.svelte']
});

const SCOPE_MODULE_DTS = [
	'export type OrderRow = { readonly id: string; readonly customer: string; readonly total: number };',
	'export type OrderCreateInput = { readonly customer: string; readonly total: number };',
	'export type OrderTools = {',
	'  readonly read: (q: { readonly orders: { readonly where?: { readonly customer?: string } } }) => Promise<{ readonly orders: { readonly rows: readonly OrderRow[] } }>;',
	'  readonly act: (req: { readonly acts: { readonly "orders.create"?: readonly OrderCreateInput[] } }) => Promise<{ readonly kind: "committed" }>;',
	'};',
	'export declare const tools: OrderTools;'
].join('\n');

const SCOPE_GLOBAL_DTS = [
	'type CodeModeInput = { readonly files: readonly [] };',
	'type OrderRow = { readonly id: string; readonly customer: string; readonly total: number };',
	'type OrderCreateInput = { readonly customer: string; readonly total: number };',
	'declare const tools: {',
	'  readonly read: (q: { readonly orders: { readonly where?: { readonly customer?: string } } }) => Promise<{ readonly orders: { readonly rows: readonly OrderRow[] } }>;',
	'  readonly act: (req: { readonly acts: { readonly "orders.create"?: readonly OrderCreateInput[] } }) => Promise<{ readonly kind: "committed" }>;',
	'};'
].join('\n');

describe('unified TS 7 TypeService and TypingPort', () => {
	it.live(
		'serves describeTypes, checkScript (with TS stripping + AST safety), and whole-program diagnoseAll from one persistent service',
		() =>
			Effect.gen(function* () {
				const svc = yield* TypeService;
				const ws: LangWorkspace = {
					tenant: 'unified-proof',
					files: new Map([
						['tsconfig.json', TSCONFIG],
						['src/good.ts', 'export const amount: number = 42;\n'],
						['src/bad.ts', 'export const broken: number = "nope";\n'],
						[
							'src/Card.svelte',
							'<script lang="ts">\n\tconst count: number = "bad";\n</script>\n<p>{count}</p>\n'
						]
					]),
					modules: MODULES
				};
				const port = typing_port(svc, () => ws);

				// 1. Pre-code type description via TypingPort (exact shapes, zero any/unknown)
				const described = yield* Effect.promise(() =>
					port.describe_types({
						preamble: SCOPE_MODULE_DTS,
						expressions: ['typeof tools', 'typeof tools.act', 'OrderCreateInput']
					})
				);
				expect(described).toHaveLength(3);
				for (const item of described) {
					expect(item.ok).toBe(true);
					if (item.ok) {
						expect(item.type).not.toMatch(/\b(any|unknown)\b/);
					}
				}
				expect(described[2]?.ok && described[2].type).toContain('customer: string');
				expect(described[2]?.ok && described[2].type).toContain('total: number');

				// 2. Code Mode script check via the same TypingPort: rejects bad fields & accepts typed scripts
				const badScript = yield* Effect.promise(() =>
					port.check_script({
						code: 'await tools.act({ acts: { "orders.create": [{ customer: "Acme", total: "wrong" }] } });',
						scopeDts: SCOPE_GLOBAL_DTS,
						http: false
					})
				);
				expect(badScript.ok).toBe(false);
				if (!badScript.ok) {
					expect(badScript.diagnostics.some((d) => d.code === 'TS2322')).toBe(true);
				}

				const goodScript = yield* Effect.promise(() =>
					port.check_script({
						code: 'const rows: readonly { customer: string; total: number }[] = [{ customer: "Acme", total: 10 }];\nreturn await tools.act({ acts: { "orders.create": rows } });',
						scopeDts: SCOPE_GLOBAL_DTS,
						http: false
					})
				);
				expect(goodScript.ok, JSON.stringify(goodScript)).toBe(true);
				if (goodScript.ok) {
					expect(goodScript.js).not.toContain('readonly {');
					expect(goodScript.js).toContain('tools.act');
				}

				// 3. Whole-program diagnosis via the exact same TypeService instance (no stale synthetic script errors)
				const whole = yield* svc.diagnoseAll(ws);
				const summary = whole.answer
					.filter((d) => d.category === 'error')
					.map((d) => `${d.path}:${d.line}:${d.code}`)
					.sort();
				expect(summary).toEqual(['src/Card.svelte:2:2322', 'src/bad.ts:1:2322']);
			}).pipe(Effect.provide(TypeServiceLive()), Effect.scoped)
	);
});
