import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { Effect, FileSystem } from 'effect';
import { join } from 'node:path';
import { expect, it } from '@effect/vitest';
import { lintAssertions } from '../src/test/assertions.ts';
import { asserted, lintCrossBrowser, lintTest, lintTree } from '../src/test/lint.ts';

it('refuses non-null assertions and casts, but not `as const`, in TypeScript and Svelte scripts', () => {
	expect(
		lintAssertions('a.ts', 'const a = [1] as const;\nconst b = x!.y;\nconst c = y as string;')
	).toEqual([
		{ line: 2, message: 'a non-null assertion' },
		{ line: 3, message: 'a type assertion: decode it or fix the producer' }
	]);
	expect(
		lintAssertions('A.svelte', '<div>Hi!</div>\n<script lang="ts">\n\tconst v = w!;\n</script>')
	).toEqual([{ line: 3, message: 'a non-null assertion' }]);
});

it('reads modules and components, never declarations, fixtures or generated output', () => {
	const paths = [
		'src/a.ts',
		'src/A.svelte',
		'src/a.d.ts',
		'tests/fixtures/a.ts',
		'.norbital/names.ts',
		'a.js'
	];
	expect(paths.filter(asserted)).toEqual(['src/a.ts', 'src/A.svelte']);
});

it('rejects testTimeout/hookTimeout, Bun.sleep, 1-arg numeric setTimeout, and Bun.spawn while allowing zero-delay macrotask yields', () => {
	const sample = [
		`it('a', () => { vi.setConfig({ testTimeout: 60_000 }); });`,
		`it('b', () => { vi.setConfig({ hookTimeout: 30_000 }); });`,
		`it('c', async () => { await Bun.sleep(50); });`,
		`it('d', async () => { await setTimeout(500); });`,
		`it('e', () => { Bun.spawn(['echo', 'hi']); });`,
		`it('f', async () => { await new Promise((r) => setTimeout(r, 0)); await setTimeout(0); });`
	].join('\n');
	expect(lintTest('sample.test.ts', sample)).toEqual([
		'sample.test.ts:1 a timeout option: heavy is not allowed, never raise a limit',
		'sample.test.ts:2 a timeout option: heavy is not allowed, never raise a limit',
		'sample.test.ts:3 a wall-clock wait: use TestClock or wait on the event itself',
		'sample.test.ts:4 a wall-clock wait: use TestClock or wait on the event itself',
		'sample.test.ts:5 a spawned process'
	]);
});

it('rejects cross-OS/browser CSS and Svelte regressions while allowing canonical gated patterns', () => {
	expect(
		lintCrossBrowser(
			'packages/ui/src/base.css',
			[
				'::-webkit-scrollbar { width: 8px; }',
				'.bounded { scrollbar-width: none; }',
				'@supports not selector(::-webkit-scrollbar) {',
				'  * { scrollbar-width: thin; scrollbar-color: transparent transparent; }',
				'}',
				'/* scrollbar-gutter: stable in a comment is ignored */',
				'.bad { scrollbar-width: thin; }',
				'.bad2 { scrollbar-color: red transparent; }'
			].join('\n')
		)
	).toEqual([
		'packages/ui/src/base.css:7 ungated scrollbar-width/scrollbar-color disables ::-webkit-scrollbar in Chromium 121+: gate with @supports not selector(::-webkit-scrollbar) or use scrollbar-width: none',
		'packages/ui/src/base.css:8 ungated scrollbar-width/scrollbar-color disables ::-webkit-scrollbar in Chromium 121+: gate with @supports not selector(::-webkit-scrollbar) or use scrollbar-width: none'
	]);

	expect(
		lintCrossBrowser(
			'apps/website/src/app.css',
			'.code::-webkit-scrollbar { height: 8px; }\n.box { scrollbar-gutter: stable; height: 80vh; }'
		)
	).toEqual([
		'apps/website/src/app.css:1 custom ::-webkit-scrollbar belongs only in @norbital-ai/ui/src/base.css',
		'apps/website/src/app.css:2 scrollbar-gutter: stable reserves a classic gutter on Windows/Chrome that macOS overlay scrollbars do not',
		'apps/website/src/app.css:2 legacy vh/h-screen ignores dynamic mobile browser chrome: use dvh or svh'
	]);

	expect(
		lintCrossBrowser(
			'apps/website/src/Page.svelte',
			'<div class="min-h-svh max-h-[80dvh]"><button>☀</button></div>\n<div class="min-h-screen [scrollbar-gutter:stable] transition-all"></div>'
		)
	).toEqual([
		'apps/website/src/Page.svelte:1 raw Unicode symbol renders differently across OS fonts: use an SVG <Icon>',
		'apps/website/src/Page.svelte:2 scrollbar-gutter: stable reserves a classic gutter on Windows/Chrome that macOS overlay scrollbars do not',
		'apps/website/src/Page.svelte:2 legacy vh/h-screen ignores dynamic mobile browser chrome: use dvh or svh',
		'apps/website/src/Page.svelte:2 transition-all animates unintended properties off-GPU: list exact properties (e.g. transition-colors, transition-transform)'
	]);
});

it('flags empty catch blocks universally and respects reasoned allow comments', () => {
	const msg =
		'empty catch block: handle or log the error, or annotate with // fuselage-check:allow empty-catch -- <reason>';
	expect(
		lintAssertions(
			'src/a.ts',
			[
				'try { a(); } catch {}',
				'try { b(); } catch (err) {}',
				'try { c(); } catch (err) { log(err); }',
				'// fuselage-check:allow empty-catch -- best-effort temp cleanup',
				'try { d(); } catch {}',
				'try { e(); } catch /* fuselage-check:allow empty-catch -- socket already closed */ {}',
				'try { f(); } catch {',
				'  // repository-health:allow empty-catch -- ignored during shutdown',
				'}',
				'// fuselage-check:allow empty-catch',
				'try { g(); } catch {}',
				'// fuselage-check:allow empty-catch --   ',
				'try { h(); } catch {}',
				'/* fuselage-check:allow empty-catch -- */',
				'try { i(); } catch {}',
				'// fuselage-check:allow empty-catch -- separated by blank line',
				'',
				'try { j(); } catch {}',
				'const s = "// fuselage-check:allow empty-catch -- inside string"; try { k(); } catch {}'
			].join('\n')
		)
	).toEqual([
		{ line: 1, message: msg },
		{ line: 2, message: msg },
		{ line: 11, message: msg },
		{ line: 13, message: msg },
		{ line: 15, message: msg },
		{ line: 18, message: msg },
		{ line: 19, message: msg }
	]);

	// Universal: still flagged inside test files
	expect(lintAssertions('tests/a.test.ts', 'try { a(); } catch {}')).toEqual([
		{ line: 1, message: msg }
	]);
});

it('flags void run(...) universally and ignores fork(...) or other calls', () => {
	const msg =
		'void run(...): use fork(...) so runtime disposal interruptions do not become unhandled rejections';
	expect(
		lintAssertions(
			'src/Page.svelte',
			[
				'<script lang="ts">',
				'void run(effect);',
				'fork(effect);',
				'void other(effect);',
				'void runner.run(effect);',
				'// fuselage-check:allow void-run -- fire-and-forget telemetry',
				'void run(telemetry);',
				'// fuselage-check:allow void-run',
				'void run(missingReason);',
				'</script>'
			].join('\n')
		)
	).toEqual([
		{ line: 2, message: msg },
		{ line: 9, message: msg }
	]);

	// Universal: still flagged inside test files
	expect(lintAssertions('src/a.spec.ts', 'void run(effect);')).toEqual([{ line: 1, message: msg }]);
});

it('flags throw inside Effect generators in source only, never inside nested plain callbacks', () => {
	const msg =
		'throw inside Effect generator produces an unchecked defect: yield* Effect.fail(...) instead';
	const source = [
		'const a = Effect.gen(function* () {',
		'  throw new Error("boom");',
		'});',
		'const b = Effect.fn("op")(function* () {',
		'  throw new Error("boom");',
		'});',
		'const c = Effect.fnUntraced(function* () {',
		'  throw new Error("boom");',
		'});',
		'const d = Effect.fnUntracedEager(function* () {',
		'  throw new Error("boom");',
		'});',
		'const safe = Effect.gen(function* () {',
		'  yield* Effect.try(() => { throw new Error("caught"); });',
		'  const filter = Schema.makeFilter((x) => { if (!x) throw new Error("bad"); return true; });',
		'  return filter;',
		'});',
		'function plain() { throw new Error("ok"); }',
		'const allowed = Effect.gen(function* () {',
		'  // fuselage-check:allow throw-in-effect -- unreachable invariant',
		'  throw new Error("allowed");',
		'});',
		'const unreasoned = Effect.gen(function* () {',
		'  // fuselage-check:allow throw-in-effect --',
		'  throw new Error("rejected");',
		'});'
	].join('\n');

	expect(lintAssertions('src/workflow.ts', source)).toEqual([
		{ line: 2, message: msg },
		{ line: 5, message: msg },
		{ line: 8, message: msg },
		{ line: 11, message: msg },
		{ line: 25, message: msg }
	]);
	expect(lintAssertions('tests/workflow.ts', source)).toEqual([]);
	expect(lintAssertions('src/workflow.test.ts', source)).toEqual([]);
});

it('flags unlogged silent failure swallows unless logged/tapped first or narrowed with catchTag', () => {
	const msg =
		'unlogged silent failure swallow: propagate the error, narrow with Effect.catchTag, or log via Effect.tapCause/tapError first';
	const source = [
		'const a = eff.pipe(Effect.ignore);',
		'const b = eff.pipe(Effect.ignore());',
		'const c = Effect.ignore(eff);',
		'const d = eff.pipe(Effect.orElseSucceed(() => null));',
		'const e = Effect.orElseSucceed(eff, () => null);',
		'const f = eff.pipe(Effect.catch(() => Effect.void));',
		'const g = eff.pipe(Effect.catch(() => Effect.succeed(null)));',
		'const h = eff.pipe(Effect.catch((_err) => Effect.succeed(fallback)));',
		'const i = eff.pipe(Effect.catch((_e) => { return Effect.void; }));',
		'const j = eff.pipe(Effect.ignore, Effect.tapError(Effect.logError));',
		'const k = Effect.gen(function* () { yield* Effect.logInfo("start"); return 1; }).pipe(Effect.ignore);',
		'const safe1 = eff.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);',
		'const safe2 = eff.pipe(Effect.tapError((err) => Effect.logError(err)), Effect.orElseSucceed(() => null));',
		'const safe3 = eff.pipe(Effect.logDebug("swallow"), Effect.catch(() => Effect.void));',
		'const safe4 = Effect.tapError(eff, Effect.logError).pipe(Effect.ignore);',
		'const safe5 = Effect.ignore(Effect.tapCause(eff, Effect.logWarning));',
		'const safe6 = eff.pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));',
		'const safe7 = eff.pipe(Effect.catch((err) => Effect.succeed(err.message)));',
		'const safe8 = eff.pipe(Effect.catch((err) => Effect.logError(err).pipe(Effect.as(null))));',
		'const allowed = eff.pipe(',
		'  // repository-health:allow unlogged-swallow -- best-effort probe',
		'  Effect.ignore',
		');',
		'const unreasoned = eff.pipe(',
		'  // fuselage-check:allow unlogged-swallow',
		'  Effect.ignore',
		');'
	].join('\n');

	expect(lintAssertions('src/service.ts', source)).toEqual([
		{ line: 1, message: msg },
		{ line: 2, message: msg },
		{ line: 3, message: msg },
		{ line: 4, message: msg },
		{ line: 5, message: msg },
		{ line: 6, message: msg },
		{ line: 7, message: msg },
		{ line: 8, message: msg },
		{ line: 9, message: msg },
		{ line: 10, message: msg },
		{ line: 11, message: msg },
		{ line: 26, message: msg }
	]);
	expect(lintAssertions('src/service.test.ts', source)).toEqual([]);
});

it('flags Promise.withResolvers only in source modules importing from effect', () => {
	const msg = 'Promise.withResolvers in Effect module: use Deferred.make instead';
	const effectFile = [
		'import { Effect } from "effect";',
		'const a = Promise.withResolvers<void>();',
		'// fuselage-check:allow promise-with-resolvers -- host callback bridge',
		'const b = Promise.withResolvers<void>();',
		'// fuselage-check:allow promise-with-resolvers',
		'const c = Promise.withResolvers<void>();'
	].join('\n');

	expect(lintAssertions('src/runtime.ts', effectFile)).toEqual([
		{ line: 2, message: msg },
		{ line: 6, message: msg }
	]);
	expect(
		lintAssertions(
			'src/subpath.ts',
			'import * as Deferred from "effect/Deferred";\nconst d = Promise.withResolvers();'
		)
	).toEqual([{ line: 2, message: msg }]);
	expect(lintAssertions('src/plain.ts', 'const d = Promise.withResolvers<void>();')).toEqual([]);
	expect(lintAssertions('tests/runtime.ts', effectFile)).toEqual([]);
});

it('flags Date.now() and JSON.parse() inside Effect workflows in source only', () => {
	const dateMsg =
		'Date.now() inside Effect workflow: use Clock.currentTimeMillis for deterministic TestClock support';
	const jsonMsg = 'JSON.parse inside Effect workflow: decode with Schema.fromJsonString instead';
	const source = [
		'const a = Effect.gen(function* () {',
		'  const now = Date.now();',
		'  const parsed = JSON.parse(raw);',
		'  return { now, parsed };',
		'});',
		'const b = Effect.fn("op")(function* () { return Date.now(); });',
		'const c = Effect.fnUntraced(function* () { return JSON.parse(raw); });',
		'const d = Effect.fnUntracedEager(function* () { return Date.now(); });',
		'const safe = Effect.gen(function* () {',
		'  const parsed = yield* Effect.try(() => JSON.parse(raw));',
		'  const now = yield* Effect.sync(() => Date.now());',
		'  return { parsed, now };',
		'});',
		'function outside() { return [Date.now(), JSON.parse(raw)]; }',
		'const stackedAllow = Effect.gen(function* () {',
		'  // fuselage-check:allow date-now -- perf metric',
		'  // fuselage-check:allow raw-json-parse -- trusted cache',
		'  return [Date.now(), JSON.parse(raw)];',
		'});',
		'const unreasoned = Effect.gen(function* () {',
		'  // fuselage-check:allow date-now',
		'  return Date.now();',
		'});'
	].join('\n');

	expect(lintAssertions('src/clock.ts', source)).toEqual([
		{ line: 2, message: dateMsg },
		{ line: 3, message: jsonMsg },
		{ line: 6, message: dateMsg },
		{ line: 7, message: jsonMsg },
		{ line: 8, message: dateMsg },
		{ line: 22, message: dateMsg }
	]);
	expect(lintAssertions('src/clock.spec.ts', source)).toEqual([]);
});

it('flags Effect.sleep inside loops within the same function body', () => {
	const msg =
		'Effect.sleep inside loop: use Effect.retry(Schedule...) or Effect.repeat(Schedule...) instead';
	const source = [
		'const a = Effect.gen(function* () {',
		'  for (let i = 0; i < 3; i++) { yield* Effect.sleep("100 millis"); }',
		'  for (const x of items) { yield* Effect.sleep("100 millis"); }',
		'  for (const k in obj) { yield* Effect.sleep("100 millis"); }',
		'  while (retry) { yield* Effect.sleep("100 millis"); }',
		'  do { yield* Effect.sleep("100 millis"); } while (retry);',
		'  yield* Effect.sleep("100 millis");',
		'  for (const x of items) { handlers.push(() => Effect.sleep("100 millis")); }',
		'  while (allowed) {',
		'    /*\n     * fuselage-check:allow sleep-retry-loop -- deliberate pacing loop\n     */',
		'    yield* Effect.sleep("100 millis");',
		'  }',
		'  while (rejected) {',
		'    // fuselage-check:allow sleep-retry-loop --',
		'    yield* Effect.sleep("100 millis");',
		'  }',
		'});'
	].join('\n');

	expect(lintAssertions('src/retry.ts', source)).toEqual([
		{ line: 2, message: msg },
		{ line: 3, message: msg },
		{ line: 4, message: msg },
		{ line: 5, message: msg },
		{ line: 6, message: msg },
		{ line: 17, message: msg }
	]);
	expect(lintAssertions('tests/retry.ts', source)).toEqual([]);
});

it('flags 4+ coupled lifecycle $state flags in a Svelte script', () => {
	const msg =
		'4+ coupled lifecycle $state flags: model as an explicit discriminated union or use async_action';
	expect(
		lintAssertions(
			'src/Dialog.svelte',
			[
				'<script lang="ts">',
				'let isLoading = $state(false);',
				'let saving = $state(false);',
				'let hasError = $state<string | null>(null);',
				'let open = $state.raw(false);',
				'let busy = $state(false);',
				'</script>'
			].join('\n')
		)
	).toEqual([{ line: 5, message: msg }]);

	// Safe: only 3 lifecycle flags + unrelated state + nested function flags
	expect(
		lintAssertions(
			'src/Safe.svelte',
			[
				'<script module lang="ts">',
				'let loading = $state(false);',
				'let saving = $state(false);',
				'</script>',
				'<script lang="ts">',
				'let open = $state(false);',
				'let ready = $state(false);',
				'let error = $state<string | null>(null);',
				'let title = $state("");',
				'let count = $state(0);',
				'function local() {',
				'  let busy = $state(false);',
				'  let pending = $state(false);',
				'}',
				'</script>'
			].join('\n')
		)
	).toEqual([]);

	// Safe in non-Svelte .ts files
	expect(
		lintAssertions(
			'src/state.ts',
			[
				'let loading = $state(false);',
				'let saving = $state(false);',
				'let error = $state(null);',
				'let open = $state(false);'
			].join('\n')
		)
	).toEqual([]);

	// Reasoned allow suppresses; unreasoned allow still flags
	expect(
		lintAssertions(
			'src/Allowed.svelte',
			[
				'<script lang="ts">',
				'let loading = $state(false);',
				'let saving = $state(false);',
				'let error = $state(null);',
				'// fuselage-check:allow coupled-state -- incremental refactor',
				'let open = $state(false);',
				'</script>'
			].join('\n')
		)
	).toEqual([]);
	expect(
		lintAssertions(
			'src/Unreasoned.svelte',
			[
				'<script lang="ts">',
				'let loading = $state(false);',
				'let saving = $state(false);',
				'let error = $state(null);',
				'// fuselage-check:allow coupled-state',
				'let open = $state(false);',
				'</script>'
			].join('\n')
		)
	).toEqual([{ line: 6, message: msg }]);
});

it('flags flat optional bags with a literal-union discriminator and 5+ optional fields', () => {
	const msg =
		'discriminated type with 5+ optional fields allows illegal states: split into a discriminated union';
	const source = [
		'type BadBag = {',
		'  status: "idle" | "loading" | "error";',
		'  a?: string;',
		'  b?: number;',
		'  c?: boolean;',
		'  d?: string;',
		'  e?: string;',
		'};',
		'interface BadInterface {',
		'  phase: "draft" | "sent";',
		'  a?: string;',
		'  b?: string;',
		'  c?: string;',
		'  d?: string;',
		'  e?: string;',
		'}',
		'type BoolBag = {',
		'  state: true | false;',
		'  a?: string; b?: string; c?: string; d?: string; e?: string;',
		'};',
		'type FourOptionalIsSafe = {',
		'  kind: "a" | "b";',
		'  a?: string; b?: string; c?: string; d?: string;',
		'};',
		'type NonLiteralDiscriminatorIsSafe = {',
		'  mode: string;',
		'  a?: string; b?: string; c?: string; d?: string; e?: string;',
		'};',
		'type ProperUnion = { type: "idle" } | { type: "done"; value: string };',
		'// fuselage-check:allow flat-optional-bag -- third-party wire DTO',
		'interface AllowedDto {',
		'  type: "a" | "b";',
		'  a?: string; b?: string; c?: string; d?: string; e?: string;',
		'}',
		'// fuselage-check:allow flat-optional-bag',
		'type UnreasonedBag = {',
		'  kind: "x" | "y";',
		'  a?: string; b?: string; c?: string; d?: string; e?: string;',
		'};'
	].join('\n');

	expect(lintAssertions('src/types.ts', source)).toEqual([
		{ line: 1, message: msg },
		{ line: 9, message: msg },
		{ line: 17, message: msg },
		{ line: 36, message: msg }
	]);
	expect(lintAssertions('src/types.test.ts', source)).toEqual([]);
});

it.live('enforces sibling verification coverage on platform *.kernel.ts exports in lintTree', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-lint-kernel-' });
			yield* fs.makeDirectory(join(dir, 'src'), { recursive: true });
			yield* fs.writeFileString(
				join(dir, 'src/demo.kernel.ts'),
				'export const a = (n: number) => n + 1;\nexport const b = (n: number) => n + 2;\n'
			);
			yield* fs.writeFileString(
				join(dir, 'src/demo.verify.tla.ts'),
				"import { a } from './demo.kernel.ts';\nlet x: 0 | 1 = 0;\nexport const step = () => { x = a(x) > 0 ? 1 : 0; };\nexport const ok = () => x === 0 || x === 1;\n"
			);
			const missing = yield* lintTree(dir);
			expect(missing.some((line) => line.includes("exported service function 'b'"))).toBe(true);

			yield* fs.writeFileString(
				join(dir, 'src/demo.verify.tla.ts'),
				"import { a, b } from './demo.kernel.ts';\nlet x: 0 | 1 = 0;\nexport const step = () => { x = a(x) + b(x) > 0 ? 1 : 0; };\nexport const ok = () => x === 0 || x === 1;\n"
			);
			const covered = yield* lintTree(dir);
			expect(covered).toEqual([]);
		}).pipe(Effect.provide(BunFileSystem.layer))
	)
);
