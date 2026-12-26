/// <reference types="node" />
// The script checker: one compiler answers every workspace's scripts, holds none of their types between checks, lets no
// workspace fill its line, stops what takes too long and starts again after it, and reads nothing it was not given.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Schedule, Scope } from 'effect';
import type { ScriptCheckResult } from '../src/typing.ts';
import {
	makeScriptChecker,
	type ScriptChecker,
	type ScriptWorkspace
} from '../src/node/typing/checker.ts';
import { typing_port } from '../src/node/typing/port.ts';

const SCOPE = [
	'type CodeModeInput = { readonly files: readonly [] };',
	'type OrderRow = { readonly id: string; readonly customer: string; readonly total: number };',
	'declare const ctx: {',
	'  readonly query: { readonly orders: (read: { readonly name: "default"; readonly limit?: number }) => Promise<{ readonly rows: readonly OrderRow[] }> };',
	'  readonly create: { readonly orders: (rows: readonly { readonly customer: string; readonly total: number }[]) => Promise<{ readonly kind: "committed" }> };',
	'};'
].join('\n');
/** Every order of nine letters: far past any limit. */
const ENDLESS =
	"type Orders<T extends string, U extends string = T> = [T] extends [never] ? [] : T extends T ? [T, ...Orders<Exclude<U, T>>] : never; const all: Orders<'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i'> = []; return all;";
const script = (code: string) => ({ code, scopeDts: SCOPE });
const modules = (...moduleFiles: readonly (readonly [string, string])[]) => ({
	...script(''),
	moduleFiles
});
const codes = (result: ScriptCheckResult) =>
	result.ok ? [] : result.diagnostics.map((d) => d.code);

const written = (files: Readonly<Record<string, string>>) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const dir = mkdtempSync(join(tmpdir(), 'script-checker-'));
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
			return dir;
		}),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
	);
const PACKAGE = 'node_modules/@norbital-ai/fuselage';
/** The packages of a version that ships the small type file, whose `Release` names it. */
const shipped = (release: string) =>
	written({
		[`${PACKAGE}/build/script-types.d.ts`]: `declare module '@norbital-ai/fuselage' { export type Release = '${release}'; }\n`
	}).pipe(Effect.map((dir) => join(dir, 'node_modules')));
const workspace = (
	id: string,
	modulesDir: string,
	names = 'export {};\n',
	fuselage = 'one'
): ScriptWorkspace => ({
	id,
	fuselage,
	modules: modulesDir,
	types: new Map([['.norbital/names.ts', names]])
});
/** The process once it is another than `before`. */
const restarted = (checker: ScriptChecker, before?: number) =>
	Effect.sync(() => checker.compiler()?.pid).pipe(
		Effect.repeat({
			until: (pid) => pid !== undefined && pid !== before,
			schedule: Schedule.spaced('5 millis')
		})
	);

describe('the script checker', () => {
	it.live(
		'answers a script with its JavaScript or its errors, and a type with its whole shape',
		() =>
			Effect.gen(function* () {
				const at = yield* shipped('one');
				const port = typing_port(yield* makeScriptChecker(), () => workspace('a', at));
				const check = (code: string) => Effect.promise(() => port.check_script(script(code)));
				const good = yield* check(
					'const rows: readonly { customer: string; total: number }[] = [{ customer: "Acme", total: 10 }];\nreturn await ctx.create.orders(rows);'
				);
				expect(good).toMatchObject({ ok: true, js: expect.stringContaining('ctx.create.orders') });
				expect(good.ok && good.js).not.toContain('readonly {');
				expect(
					codes(
						yield* check(
							'await ctx.create.orders([{ customer: "Acme", total: "ten" }]);'
						)
					)
				).toContain('TS2322');
				const described = yield* Effect.promise(() =>
					port.describe_types({
						preamble:
							"import type { Release } from '@norbital-ai/fuselage';\ntype Order = { readonly customer: string; readonly total: number };",
						expressions: ['Order', 'Release', 'Missing', '(order: Order) => Promise<void>']
					})
				);
				expect(described).toMatchObject([
					{ ok: true, type: expect.stringContaining('customer: string') },
					{ ok: true, type: '"one"' },
					{ ok: false, error: expect.stringContaining('Missing') },
					{ ok: true, type: '(order: Order) => Promise<void>' }
				]);
			})
	);

	it.live('holds a script to the strict rules its workspace\'s source is held to, by the script\'s own lines', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const port = typing_port(yield* makeScriptChecker(), () => workspace('a', at));
			const check = (code: string, inputType?: string) =>
				Effect.promise(() => port.check_script({ ...script(code), ...(inputType === undefined ? {} : { inputType }) }));
			const orders = '(await ctx.query.orders({ name: "default" })).rows';
			for (const code of [
				`const rows = []; for (const o of ${orders}) rows.push(o.total); return rows;`,
				`let last = null; for (const o of ${orders}) last = o.total; return last;`,
				`const by: Record<string, number> = {}; for (const o of ${orders}) by[o.customer] = o.total; return by;`,
				`return ${orders}[0]?.customer ?? "";`
			])
				expect(yield* check(code), code).toMatchObject({ ok: true });
			for (const [code, said] of [
				['\nawait ctx.create.orders([{ customer: "Acme", total: "ten" }]);', { code: 'TS2322', line: 2 }],
				['const row = { customer: "Acme" };\nawait ctx.create.orders([row]);', { code: 'TS2741', line: 2 }],
				[`return ${orders}[0]?.worth;`, { code: 'TS2339', line: 1 }],
				[`return ${orders}[0].customer;`, { code: 'TS2532', line: 1 }],
				['const names = (rows) => rows.length; return names([]);', { code: 'TS7006', line: 1 }],
				[`const by = {}; for (const o of ${orders}) by[o.customer] = o.total; return by;`, { code: 'TS7053', line: 1 }],
				['try { await ctx.query.orders({ name: "default" }); } catch (e) { return e.message; }', { code: 'TS18046', line: 1 }]
			] as const)
				expect(yield* check(code), code).toMatchObject({ ok: false, diagnostics: [{ severity: 'error', ...said }] });
			// what it was given is held to its own type
			const given = 'return await ctx.create.orders(input.rows);';
			expect(yield* check(given, '{ readonly rows: readonly { readonly customer: string; readonly total: number }[] }')).toMatchObject({ ok: true });
			expect(yield* check(given, '{ readonly rows: readonly { readonly customer: string }[] }')).toMatchObject({ ok: false });
			expect(yield* check(given)).toMatchObject({ ok: false, diagnostics: [{ code: 'TS2339' }] });
		})
	);

	it.live('checks private modules as one graph, each error at its own file and line', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const checker = yield* makeScriptChecker();
			const check = (source: string) =>
				checker
					.check(
						workspace('a', at),
						modules(
							[
								'entry.ts',
								"import { value } from './lib/source.ts';\nexport default (): number => value;"
							],
							['lib/source.ts', source]
						)
					)
					.pipe(Effect.map(({ answer }) => answer));
			expect((yield* check('export const value = 4;')).ok).toBe(true);
			expect(yield* check("export const value = '4';")).toMatchObject({
				ok: false,
				diagnostics: [{ code: 'TS2322', message: expect.stringMatching(/^entry\.ts:2:\d+ /) }]
			});
		})
	);

	it.live('reads a version from its whole package where it ships no small type file', () =>
		Effect.gen(function* () {
			const dir = yield* written({
				[`${PACKAGE}/package.json`]: '{ "name": "@norbital-ai/fuselage", "types": "./index.d.ts" }',
				[`${PACKAGE}/index.d.ts`]: "export type Release = 'whole';\n"
			});
			const { answer } = yield* (yield* makeScriptChecker()).describe(
				workspace('a', join(dir, 'node_modules')),
				{
					preamble: "import type { Release } from '@norbital-ai/fuselage';",
					expressions: ['Release']
				}
			);
			expect(answer).toMatchObject([{ ok: true, type: '"whole"' }]);
		})
	);

	it.live(
		'holds one loaded version, not the 48 workspaces it answered, and at most two versions',
		() =>
			Effect.gen(function* () {
				const at = yield* shipped('one');
				const checker = yield* makeScriptChecker();
				// every workspace names its own type `Order`: each is answered on its own
				for (let n = 0; n < 48; n++) {
					const own = workspace(
						`w${n}`,
						at,
						`declare global { type Order = { readonly field${n}: number }; }\nexport {};\n`
					);
					const ask = (field: number) =>
						checker.check(own, script(`const order = {} as Order; return order.field${field};`));
					expect((yield* ask(n)).answer.ok).toBe(true);
					// no such property, and from `field10` on also "did you mean"
					if (n > 0) expect(codes((yield* ask(n - 1)).answer)[0]).toMatch(/^TS(2339|2551)$/);
				}
				const held = checker.compiler();
				expect(held?.projects).toHaveLength(1);
				for (const release of ['two', 'three']) {
					const { answer } = yield* checker.describe(
						workspace('w0', yield* shipped(release), undefined, release),
						{
							preamble: "import type { Release } from '@norbital-ai/fuselage';",
							expressions: ['Release']
						}
					);
					expect(answer).toMatchObject([{ ok: true, type: `"${release}"` }]);
				}
				expect(checker.compiler()).toMatchObject({ pid: held?.pid });
				expect(checker.compiler()?.projects).toHaveLength(2);
			})
	);

	it.live(
		'stops a check at its limit and gives the others their turns, one workspace after another',
		() =>
			Effect.gen(function* () {
				const at = yield* shipped('one');
				const seen: { readonly pid: number | undefined; readonly projects: number }[] = [];
				const checker: ScriptChecker = yield* makeScriptChecker({
					cpu: async () => {
						const now = checker.compiler();
						seen.push({ pid: now?.pid, projects: now?.projects.length ?? 0 });
						return 0n;
					}
				});
				yield* checker.check(workspace('a', at), script('return 1;'));
				const before = checker.compiler()?.pid;
				seen.length = 0;
				const answered: string[] = [];
				const ask = (name: string, code: string) =>
					checker.check(workspace(name.slice(0, 1), at), script(code)).pipe(
						Effect.map(({ answer }) => {
							answered.push(name);
							return answer;
						})
					);
				const [stopped, ...others] = yield* Effect.all(
					[
						ask('a1', ENDLESS),
						ask('a2', 'return 2;'),
						ask('a3', 'return 3;'),
						ask('b1', 'return 1;'),
						ask('b2', 'return 2;'),
						ask('c1', 'return 1;')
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
				expect(others.every((answer) => answer.ok)).toBe(true);
				expect(answered).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
				// what it spent is read once the next compiler has the version loaded again: that start is its own
				expect(seen[0]?.pid).toBe(before);
				expect(seen[1]?.pid).not.toBe(before);
				expect(seen[1]).toMatchObject({ pid: checker.compiler()?.pid, projects: 1 });
			})
	);

	it.live('starts again when its process dies, and asks again what was waiting', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const checker = yield* makeScriptChecker({ limitMs: 60_000 });
			const doomed = yield* checker
				.check(workspace('a', at), script(ENDLESS))
				.pipe(Effect.forkChild);
			const first = yield* restarted(checker);
			const waiting = yield* checker
				.check(workspace('b', at), script('return 1;'))
				.pipe(Effect.forkChild);
			if (first !== undefined) process.kill(first, 'SIGKILL');
			// its death may be anyone's doing: the check is asked once more, and not a third time
			const second = yield* restarted(checker, first);
			if (second !== undefined) process.kill(second, 'SIGKILL');
			expect(codes((yield* Fiber.join(doomed)).answer)).toEqual(['code-mode/check-stopped']);
			expect((yield* Fiber.join(waiting)).answer.ok).toBe(true);
			const third = checker.compiler()?.pid;
			if (third !== undefined) process.kill(third, 'SIGKILL');
			const after = yield* checker.check(workspace('a', at), script('return 1;'));
			expect(after.answer.ok).toBe(true);
			expect(after.cpuMs).toBeGreaterThanOrEqual(0);
			expect(new Set([first, second, third, checker.compiler()?.pid]).size).toBe(4);
		})
	);

	it.live('ends its process when it is idle and starts one at the next check', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const checker = yield* makeScriptChecker({ idleMs: 20 });
			expect(checker.compiler()).toBeUndefined();
			const check = checker.check(workspace('a', at), script('return 1;'));
			for (let turn = 0; turn < 2; turn++) {
				expect((yield* check).answer.ok).toBe(true);
				yield* Effect.sync(() => checker.compiler()).pipe(
					Effect.repeat({
						until: (now) => now === undefined,
						schedule: Schedule.spaced('5 millis')
					})
				);
			}
		})
	);

	it.live('what a check cost whose asker left is on the bill of the next', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one'),
				own = workspace('a', at),
				begun = yield* Deferred.make<void>(),
				counting = Promise.withResolvers<void>(),
				readings = [0n, 5_000n, 6_000n, 8_000n];
			const checker = yield* makeScriptChecker({
				cpu: async () => {
					Deferred.doneUnsafe(begun, Effect.void);
					await counting.promise;
					return readings.shift() ?? 0n;
				}
			});
			const left = yield* checker.check(own, script('return 1;')).pipe(Effect.forkChild);
			yield* Deferred.await(begun);
			yield* Fiber.interrupt(left);
			counting.resolve();
			expect((yield* checker.check(own, script('return 1;'))).cpuMs).toBe(7);
		}).pipe(Effect.scoped)
	);
	it.live('says what each answer cost, as its host counts it or as its process did', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const readings = [1_000n, 8_500n, 9_000n, 9_250n];
			const counted = yield* makeScriptChecker({ cpu: async () => readings.shift() ?? 0n });
			const own = workspace('a', at);
			expect((yield* counted.check(own, script('return 1;'))).cpuMs).toBe(7.5);
			expect((yield* counted.describe(own, { preamble: '', expressions: ['string'] })).cpuMs).toBe(
				0.25
			);
			const billed: number[] = [];
			const port = typing_port(yield* makeScriptChecker(), () => own, {
				onCpu: (cpuMs) => void billed.push(cpuMs)
			});
			yield* Effect.promise(() => port.check_script(script('return 1;')));
			expect(billed).toEqual([expect.any(Number)]);
			expect(billed[0]).toBeGreaterThan(0);
		})
	);

	it.live('reaches no file of its machine and no other workspace’s', () =>
		Effect.gen(function* () {
			const at = yield* shipped('one');
			const host = join(
				yield* written({ 'secret.d.ts': 'declare const HOST_SECRET: string;\n' }),
				'secret.d.ts'
			);
			const checker = yield* makeScriptChecker();
			const up = '../'.repeat(20);
			const own = workspace('a', at, 'export type Order = { readonly secret: true };\n');
			yield* checker.check(own, script('return 1;'));
			for (const path of [host, `${up}${host.slice(1)}`]) {
				const { answer } = yield* checker.check(own, {
					...script('return HOST_SECRET;'),
					scopeDts: `/// <reference path="${path}" />\n${SCOPE}`
				});
				expect(codes(answer)).toEqual(['TS2304']);
				const graph = yield* checker.check(
					own,
					modules([
						'entry.ts',
						`/// <reference path="${path}" />\nimport '${path}';\nexport default 1;`
					])
				);
				expect(graph.answer.ok).toBe(false);
				expect(JSON.stringify(graph.answer)).not.toContain('HOST_SECRET');
			}
			const [base] = checker.compiler()?.projects ?? [];
			const root = dirname(dirname(base ?? ''));
			const stranger = yield* checker.describe(workspace('b', at), {
				preamble: '',
				expressions: Array.from(
					{ length: 12 },
					(_, n) => `import('${root}/check-${n}/.norbital/names').Order`
				)
			});
			expect(stranger.answer.every((type) => !type.ok)).toBe(true);
			for (const name of [
				'../entry.ts',
				'/entry.ts',
				'a/../../entry.ts',
				'a\\entry.ts',
				'a//entry.ts',
				''
			]) {
				const refused = [
					checker.check(own, modules([name, 'export default 1;'])),
					checker.check({ ...own, types: new Map([[name, 'export {};']]) }, script('return 1;'))
				];
				for (const check of refused)
					expect(yield* Effect.flip(check)).toMatchObject({ reason: 'refused' });
			}
		})
	);

	it.live(
		'leaves the environment it starts its process from as it was, and refuses once it is closed',
		() =>
			Effect.gen(function* () {
				const at = yield* shipped('one');
				const scope = yield* Scope.make();
				const before = process.env['GOMEMLIMIT'];
				const checker = yield* makeScriptChecker().pipe(Scope.provide(scope));
				const check = checker.check(workspace('a', at), script('return 1;'));
				yield* check;
				expect(process.env['GOMEMLIMIT']).toBe(before);
				yield* Scope.close(scope, Exit.void);
				expect(checker.compiler()).toBeUndefined();
				expect(yield* Effect.flip(check)).toMatchObject({ reason: 'stopped' });
			})
	);
});
