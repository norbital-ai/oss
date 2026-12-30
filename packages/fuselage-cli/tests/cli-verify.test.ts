// Formal verification mechanism & sensitivity/mutation proof tests for `fuselage verify`, `verifyManifest`,
// `lintVerifySpec`, `proveCompiledQueries`, and `TlaTsBackend`.
import { it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, FileSystem, Path } from 'effect';
import { describe, expect } from 'vitest';
import {
	TenantDb,
	migration_objects,
	migration_schema,
	type EngineManifest
} from '@norbital-ai/fuselage/engine';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import { build, executable } from '@norbital-ai/store';
import { manifest as baseManifest } from '../../fuselage/tests/engine-fixture.ts';
import {
	lintPureKernel,
	lintServiceVerifyCoverage,
	lintVerifySpec
} from '../src/verify/spec-lint.ts';
import { discover } from '../src/compiler/discover.ts';
import { load } from '../src/compiler/load.ts';
import { sourceAdvice, sourceRules } from '../src/compiler/check/source.ts';
import { verifyManifest } from '../src/verify/manifest-spec.ts';
import {
	formatCounterexampleTrace,
	makeTlaTsBackend,
	parseTlcOutput,
	resolveTlaBin
} from '../src/verify/backend.ts';
import { proveCompiledQueries } from '../src/compiler/proofs.ts';

const sampleManifest = (
	opts: {
		readonly unreachable?: boolean;
		readonly cycle?: boolean;
		readonly dropApprovedMove?: boolean;
		readonly triggerVerbs?: readonly [
			'create' | 'update' | 'delete',
			...('create' | 'update' | 'delete')[]
		];
	} = {}
): EngineManifest => ({
	...baseManifest,
	models: {
		order: {
			description: 'Customer order',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				amount: { kind: 'money' },
				status: {
					kind: 'state',
					initial: 'draft',
					states: {
						draft: { to: ['approved'] },
						approved: { to: ['paid'] },
						paid: {},
						...(opts.unreachable ? { ghost: { to: ['paid'] } } : {})
					}
				}
			}
		}
	},
	relationships: {},
	exposures: {
		order: {
			queries: { default: { order: { fields: ['code', 'amount', 'status'] } } }
		}
	},
	policies: {
		staff: {
			audience: 'system',
			description: 'Staff policy',
			grants: {
				order: {
					queries: { default: {} },
					create: { columns: { order: ['code', 'amount'] } },
					update: {
						columns: { order: ['code', 'amount', 'status'] },
						moves: {
							status: opts.dropApprovedMove
								? ['draft->approved']
								: ['draft->approved', 'approved->paid']
						}
					}
				}
			}
		}
	},
	automations: opts.cycle
		? {
				loop_a: {
					description: 'Write trigger',
					policies: ['staff'],
					on: [{ model: 'order', ...(opts.triggerVerbs ? { verbs: opts.triggerVerbs } : {}) }]
				}
			}
		: {}
});

describe('formal verification pipeline', () => {
	it('verifies manifest state reachability, policy liveness, Mermaid emission, and catches injected defects', () => {
		const healthy = verifyManifest(sampleManifest(), new Map());
		expect(healthy.ok).toBe(true);
		expect(healthy.errors).toEqual([]);
		expect(healthy.warnings).toEqual([]);
		expect(healthy.mermaid['order.status']).toContain('stateDiagram-v2');
		expect(healthy.mermaid['order.status']).toContain('draft --> approved');

		// Sensitivity proof: missing outgoing move from 'approved' fails with verify/policy-state-trap
		const trapped = verifyManifest(sampleManifest({ dropApprovedMove: true }), new Map());
		expect(trapped.ok).toBe(false);
		expect(
			trapped.errors.some(
				(e) => e.code === 'verify/policy-state-trap' && e.message.includes('approved')
			)
		).toBe(true);

		// Sensitivity proof 1: unreachable state fails with verify/state-unreachable and highlights broken state
		const unreachable = verifyManifest(sampleManifest({ unreachable: true }), new Map());
		expect(unreachable.ok).toBe(false);
		expect(unreachable.errors.some((e) => e.code === 'verify/state-unreachable')).toBe(true);
		expect(unreachable.mermaid['order.status']).toContain('class ghost broken');

		// Sensitivity proof 2: unguarded write-trigger cycle fails with verify/trigger-cycle
		const cyclic = verifyManifest(
			sampleManifest({ cycle: true }),
			new Map([
				[
					'loop_a',
					'export default automation({ body: function*(ctx) { yield* ctx.update.order([]); } });'
				]
			])
		);
		expect(cyclic.ok).toBe(false);
		expect(cyclic.errors.some((e) => e.code === 'verify/trigger-cycle')).toBe(true);

		// Verb-disjoint trigger (fires only on create, writes update) does NOT false-positive as a cycle
		const disjoint = verifyManifest(
			sampleManifest({ cycle: true, triggerVerbs: ['create'] }),
			new Map([
				[
					'loop_a',
					'export default automation({ body: function*(ctx) { yield* ctx.update.order([]); } });'
				]
			])
		);
		expect(disjoint.ok).toBe(true);
		expect(disjoint.errors).toEqual([]);

		// Overlapping verb trigger (fires on update, writes update) DOES trigger verify/trigger-cycle
		const overlapping = verifyManifest(
			sampleManifest({ cycle: true, triggerVerbs: ['update'] }),
			new Map([
				[
					'loop_a',
					'export default automation({ body: function*(ctx) { yield* ctx.update.order([]); } });'
				]
			])
		);
		expect(overlapping.ok).toBe(false);
		expect(overlapping.errors.some((e) => e.code === 'verify/trigger-cycle')).toBe(true);
	});

	it('lintVerifySpec enforces bounded params, purity, sibling imports, constant-invariant error, and export coverage', () => {
		const badSpec = `
			import { Effect } from 'effect';
			export let count = 0;
			export const add = (n: number, label: string) => { count += n; };
		`;
		const errors = lintVerifySpec('src/service/bad/+verify.tla.ts', badSpec);
		expect(errors.map((e) => e.code)).toEqual([
			'verify/unbounded-param',
			'verify/unbounded-param',
			'verify/impure-runtime-import',
			'verify/must-import-sibling-service'
		]);

		const goodSpec = `
			import type { Json } from '@norbital-ai/fuselage';
			import { atomicUpdate } from '@norbital-ai/fuselage/pure';
			import { stepLedger } from './+service.ts';
			export let state: 'open' | 'closed' = 'open';
			export const step = (delta: 0 | 1) => {
				void atomicUpdate;
				state = stepLedger(state, delta);
			};
			export const stateValid = () => state === 'open' || state === 'closed';
		`;
		expect(lintVerifySpec('src/service/ledger/+verify.tla.ts', goodSpec)).toEqual([]);

		// Constant-only invariant is now a hard error
		const constantInvSpec = `${goodSpec}\nexport const constantOnly = () => 1 + 1 === 2;\n`;
		expect(
			lintVerifySpec('src/service/ledger/+verify.tla.ts', constantInvSpec).map((e) => e.code)
		).toEqual(['verify/constant-invariant']);

		// Subfolder spec importing a different service fails verify/must-import-sibling-service
		const wrongSibling = `
			import { other } from '../other/+service.ts';
			export let s: 0 | 1 = 0;
			export const go = () => { s = other(s); };
			export const inv = () => s === 0 || s === 1;
		`;
		expect(
			lintVerifySpec('src/service/ledger/+verify.tla.ts', wrongSibling).map((e) => e.code)
		).toEqual(['verify/must-import-sibling-service']);

		// Cross-service root spec must import at least one src/service/*/+service.ts
		expect(
			lintVerifySpec(
				'src/service/+cross.verify.tla.ts',
				`import { x } from '../lib/x.ts';\nexport let s: 0 | 1 = 0;\nexport const inv = () => s === 0;`
			).map((e) => e.code)
		).toEqual(['verify/must-import-sibling-service']);
		expect(
			lintVerifySpec(
				'src/service/+cross.verify.tla.ts',
				`import { stepLedger } from './ledger/+service.ts';\nexport let s: 0 | 1 = 0;\nexport const go = () => { s = stepLedger(s); };\nexport const inv = () => s === 0 || s === 1;`
			)
		).toEqual([]);

		// Export coverage across union of sibling specs (void fn does not count as invoked)
		const serviceSrc = `
			export type Status = 'open' | 'closed';
			export const MAX = 5;
			export function stepLedger(s: Status) { return s; }
			export const summarize = (n: number) => n * 2;
		`;
		expect(
			lintServiceVerifyCoverage('src/service/ledger/+service.ts', serviceSrc, [
				{
					relPath: 'src/service/ledger/+verify.tla.ts',
					source: `import { stepLedger, summarize } from './+service.ts'; export const a = () => { void summarize; return stepLedger('open'); };`
				}
			]).map((e) => e.code)
		).toEqual(['verify/unverified-service-export']);
		expect(
			lintServiceVerifyCoverage('src/service/ledger/+service.ts', serviceSrc, [
				{
					relPath: 'src/service/ledger/+a.verify.tla.ts',
					source: `import { stepLedger } from './+service.ts'; export const a = () => stepLedger('open');`
				},
				{
					relPath: 'src/service/ledger/+b.verify.tla.ts',
					source: `import * as svc from './+service.ts'; export const b = () => svc.summarize(1);`
				}
			])
		).toEqual([]);

		// Pure kernel checks reject impure imports and non-deterministic APIs while allowing new Date(ms)
		const impureSvc = `
			import { Effect } from 'effect';
			export const bad = (a: string, b: string) => {
				void Effect;
				const t = Date.now();
				const d = new Date();
				const r = Math.random();
				const fmt = new Intl.NumberFormat('en');
				return t + d.getTime() + r + a.localeCompare(b) + Number(fmt.format(1));
			};
		`;
		const pureErrors = lintPureKernel('src/service/bad/+service.ts', impureSvc);
		expect(pureErrors.filter((e) => e.code === 'check/service-impure-import')).toHaveLength(1);
		expect(pureErrors.filter((e) => e.code === 'check/service-nondeterministic')).toHaveLength(5);

		const detSvc = `export const days = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();`;
		expect(lintPureKernel('src/service/dates/+service.ts', detSvc)).toEqual([]);
	});

	it.live(
		'discover, load, sourceRules, and sourceAdvice enforce colocated service/verify layout and shared logic boundaries',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const path = yield* Path.Path;
					const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-service-layout-' });
					const write = (rel: string, content: string) =>
						fs
							.makeDirectory(path.dirname(path.join(dir, rel)), { recursive: true })
							.pipe(Effect.andThen(fs.writeFileString(path.join(dir, rel), content)));

					yield* write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
					yield* write(
						'src/service/pricing/+service.ts',
						'export const price = (n: number) => n * 2;'
					);
					yield* write(
						'src/service/pricing/+verify.tla.ts',
						"import { price } from './+service.ts'; export let x: 0 | 1 = 0; export const go = () => { x = price(x) > 0 ? 1 : 0; }; export const ok = () => x === 0 || x === 1;"
					);
					yield* write('src/service/orphan/+service.ts', 'export const f = () => 1;');
					yield* write('src/service/ghost/+verify.tla.ts', 'export let x: 0 | 1 = 0;');
					yield* write(
						'src/service/+cross.verify.tla.ts',
						"import { price } from './pricing/+service.ts'; export let x: 0 | 1 = 0; export const go = () => { x = price(x) > 0 ? 1 : 0; }; export const ok = () => x === 0 || x === 1;"
					);

					const found = yield* discover(dir);
					expect(found.errors.map((e) => e.code)).toEqual([
						'discover/verify-without-service',
						'discover/service-without-verify'
					]);
					expect(found.files.filter((f) => f.role === 'service').map((f) => f.name)).toEqual([
						'orphan',
						'pricing'
					]);
					expect(found.files.filter((f) => f.role === 'verify').map((f) => f.name)).toEqual([
						'cross',
						'ghost',
						'pricing'
					]);

					// Non-manifest service/verify roles load cleanly without a default export
					const loaded = yield* load(
						dir,
						found.files.filter((f) => f.role !== 'workspace')
					);
					expect(loaded.errors).toEqual([]);
					expect(loaded.manifest.service['pricing']).toBe('src/service/pricing/+service.ts');
					expect(loaded.manifest.verify['cross']).toBe('src/service/+cross.verify.tla.ts');

					// sourceRules forbids server imports of src/lib/**, flags non-UI domain logic in src/lib/ and unverified pure files in src/service/, and allows UI-only src/lib/ & thin src/service/**/io.ts
					const sources = new Map<string, string>([
						[
							'src/app/main/+home.page.svelte',
							`<script>import { shared } from '../../lib/shared.ts'; import { uiOnly } from '../../lib/ui-only.ts'; import { clientDomain } from '../../lib/client-domain.ts';</script><p>{shared(1)}{uiOnly(1)}{clientDomain(1)}</p>`
						],
						[
							'src/automation/+run.automation.ts',
							`import { shared } from '../lib/shared.ts'; import { pureServer } from '../lib/pure-server.ts'; import { ctxGlue } from '../lib/ctx-glue.ts'; import { loadOrders } from '../service/orders/io.ts'; export default automation({ body: function*(ctx) { yield* ctxGlue(ctx); yield* loadOrders(ctx); return shared(pureServer(1)); } });`
						],
						['src/lib/shared.ts', 'export const shared = (n: number) => n + 1;'],
						['src/lib/pure-server.ts', 'export const pureServer = (n: number) => n * 2;'],
						['src/lib/client-domain.ts', 'export const clientDomain = (n: number) => n * 3;'],
						[
							'src/lib/ui-only.ts',
							'export const uiOnly = (n: number) => new Intl.NumberFormat("en").format(n);'
						],
						[
							'src/lib/ui-labels.ts',
							'import type { BadgeVariant } from "@norbital-ai/ui"; export const badgeOf = (ok: boolean): BadgeVariant => ok ? "success" : "outline";'
						],
						[
							'src/lib/ctx-glue.ts',
							'export function* ctxGlue(ctx: any) { return yield* ctx.query.order({ name: "default" }); }'
						],
						[
							'src/service/orders/io.ts',
							'export function* loadOrders(ctx: any) { return yield* ctx.query.order({ name: "default" }); }'
						],
						['src/service/orders/orphan-pure.ts', 'export const orphanPure = (n: number) => n + 5;']
					]);
					const syntheticFiles = [
						{ role: 'automation' as const, name: 'run', path: 'src/automation/+run.automation.ts' },
						{ role: 'page' as const, name: 'main/home', path: 'src/app/main/+home.page.svelte' }
					];
					const srcFindings = sourceRules(sampleManifest(), sources, syntheticFiles);
					const serverLib = srcFindings.filter((f) => f.code === 'check/server-imports-lib');
					expect(serverLib.map((f) => f.path).sort()).toEqual([
						'src/lib/ctx-glue.ts',
						'src/lib/pure-server.ts',
						'src/lib/shared.ts'
					]);
					const outside = srcFindings.filter(
						(f) => f.code === 'check/shared-logic-outside-service'
					);
					expect(outside.map((f) => f.path).sort()).toEqual([
						'src/lib/client-domain.ts',
						'src/service/orders/orphan-pure.ts'
					]);

					// sourceAdvice flags heavy inline branching/arithmetic in automation/model callbacks and service io.ts adapters, ignoring string concatenation
					const heavySources = new Map<string, string>([
						[
							'src/automation/+heavy.automation.ts',
							`export default automation({ body: function*(ctx) {
							let a = 1 + 2 + 3 + 4;
							if (a > 1) a = a + 1;
							if (a > 2) a = a + 2;
							if (a > 3) a = a + 3;
							if (a > 4) a = a + 4;
							if (a > 5) a = a + 5;
							return a > 0 && a < 100 ? a : 0;
						} });`
						],
						[
							'src/automation/+strings.automation.ts',
							`export default automation({ body: function*(ctx) {
							return 'a' + 'b' + 'c' + 'd' + 'e' + 'f' + 'g' + 'h' + 'i' + 'j' + 'k' + 'l' + 'm' + 'n' + 'o';
						} });`
						],
						[
							'src/service/orders/io.ts',
							`export function heavyIo(ctx: any, n: number) {
							let a = n + 1 + 2 + 3;
							if (a > 1) a = a + 1;
							if (a > 2) a = a + 2;
							if (a > 3) a = a + 3;
							if (a > 4) a = a + 4;
							if (a > 5) a = a + 5;
							return a > 0 && a < 100 ? a : 0;
						}`
						]
					]);
					const advice = sourceAdvice(heavySources, [
						{ role: 'automation', name: 'heavy', path: 'src/automation/+heavy.automation.ts' },
						{ role: 'automation', name: 'strings', path: 'src/automation/+strings.automation.ts' }
					]);
					expect(advice.map((a) => `${a.code}:${a.path}`).sort()).toEqual([
						'check/shell-complexity:src/automation/+heavy.automation.ts',
						'check/shell-complexity:src/service/orders/io.ts'
					]);
				}).pipe(Effect.provide(BunServices.layer))
			)
	);

	it('parseTlcOutput extracts state counts, multi-line Assert reasons, and shortest counterexample diff traces', () => {
		const violationOutput = [
			'Error: Invariant conservationHolds is violated.',
			'State 1: <Initial predicate>',
			'/\\ balance = 10',
			'/\\ reserved = 0',
			'/\\ status = "open"',
			'State 2: <debit>',
			'/\\ balance = -1',
			'/\\ reserved = 11',
			'/\\ status = "open"',
			'42 states generated, 17 distinct states found',
			'The depth of the complete state graph search is 2.'
		].join('\n');
		const parsed = parseTlcOutput('src/verify/ledger.tla.ts', violationOutput, 1, 12);
		expect(parsed.kind).toBe('violated');
		expect(parsed.ok).toBe(false);
		expect(parsed.statesGenerated).toBe(42);
		expect(parsed.distinctStates).toBe(17);
		if (parsed.kind !== 'violated') throw new Error('expected violated');
		expect(parsed.violation.invariant).toBe('conservationHolds');
		expect(parsed.violation.trace).toHaveLength(2);
		expect(parsed.violation.trace[1]?.assignments['balance']).toBe('-1');
		const formatted = formatCounterexampleTrace(parsed.violation);
		expect(formatted).toContain('1. Initial predicate: balance=10, reserved=0, status="open"');
		expect(formatted).toContain('2. debit: balance: 10 -> -1, reserved: 0 -> 11');
		expect(formatted).not.toContain('status: "open" -> "open"');

		const assertFailure = parseTlcOutput(
			'src/verify/intl.tla.ts',
			[
				'Error: The first argument of Assert evaluated to FALSE; the second argument was:',
				'"tla-ts can\'t model a value the host\'s Intl table leaves out"'
			].join('\n'),
			1,
			5
		);
		expect(assertFailure.kind).toBe('error');
		expect(assertFailure.ok).toBe(false);
		if (assertFailure.kind !== 'error') throw new Error('expected error');
		expect(assertFailure.error).toContain("tla-ts can't model a value");
	});

	it.live(
		'proveCompiledQueries proves valid SQL plans via EXPLAIN and catches broken physical columns (sensitivity proof)',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const manifest = sampleManifest();
					const schema = migration_schema(manifest);
					const declared = yield* build(schema);
					const native = yield* migration_objects(schema);
					const script = [...declared, ...native.flatMap((o) => o.create)]
						.map((s) => `${s.trim().replace(/;$/, '')};`)
						.join('\n');
					const db = TenantDb.typed(PgliteDb.make(yield* PgliteDb.open()));
					yield* db.write({ text: executable({ name: '0001_init.sql', sql: script }), params: [] });

					// Healthy schema + queries + policies pass EXPLAIN
					const cleanErrors = yield* proveCompiledQueries(db, manifest);
					expect(cleanErrors).toEqual([]);

					// Sensitivity proof: drop physical column `amount` and verify EXPLAIN catches the query break
					yield* db.write({ text: 'ALTER TABLE "order" DROP COLUMN "amount"', params: [] });
					const brokenErrors = yield* proveCompiledQueries(db, manifest);
					expect(brokenErrors.length).toBeGreaterThan(0);
					expect(brokenErrors[0]?.code).toBe('proof/sql');
				}).pipe(Effect.provide(Pristine.layer))
			)
	);

	it.live(
		'runs end-to-end tla-ts verification on pure domain logic and catches an injected conservation mutation',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const path = yield* Path.Path;
					const tlaBin = resolveTlaBin();
					if (tlaBin === undefined) {
						// Skip live TLC spawn only if no tla-ts binary is present in an isolated environment
						return;
					}
					const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-verify-spec-' });
					const goodPath = path.join(dir, 'ledger.tla.ts');
					yield* fs.writeFileString(
						goodPath,
						[
							'export let available: 0 | 1 | 2 | 3 = 3;',
							'export let reserved: 0 | 1 | 2 | 3 = 0;',
							'export function reserve(qty: 1 | 2) {',
							'  if (available >= qty) {',
							'    available = (available - qty) as 0 | 1 | 2 | 3;',
							'    reserved = (reserved + qty) as 0 | 1 | 2 | 3;',
							'  }',
							'}',
							'export function release(qty: 1 | 2) {',
							'  if (reserved >= qty) {',
							'    reserved = (reserved - qty) as 0 | 1 | 2 | 3;',
							'    available = (available + qty) as 0 | 1 | 2 | 3;',
							'  }',
							'}',
							'export function conservation() {',
							'  return available + reserved === 3 && available >= 0 && reserved >= 0;',
							'}'
						].join('\n')
					);
					const backend = makeTlaTsBackend(dir);
					const passOutcome = yield* backend.checkSpec(goodPath, {
						maxStates: 5_000,
						maxDepth: 15,
						timeoutMs: 10_000
					});
					expect(passOutcome.ok).toBe(true);
					expect(passOutcome.distinctStates).toBeGreaterThan(1);

					// Sensitivity / mutation proof: break conservation in `reserve` (forgets to decrement `available`)
					const badPath = path.join(dir, 'ledger-bug.tla.ts');
					yield* fs.writeFileString(
						badPath,
						[
							'export let available: 0 | 1 | 2 | 3 = 3;',
							'export let reserved: 0 | 1 | 2 | 3 = 0;',
							'export function reserve(qty: 1 | 2) {',
							'  if (available >= qty && reserved + qty <= 3) {',
							'    reserved = (reserved + qty) as 0 | 1 | 2 | 3;',
							'  }',
							'}',
							'export function conservation() {',
							'  return available + reserved === 3;',
							'}'
						].join('\n')
					);
					const failOutcome = yield* backend.checkSpec(badPath, {
						maxStates: 5_000,
						maxDepth: 15,
						timeoutMs: 10_000
					});
					expect(failOutcome.kind).toBe('violated');
					expect(failOutcome.ok).toBe(false);
					if (failOutcome.kind !== 'violated') throw new Error('expected violated');
					expect(failOutcome.violation.invariant).toBe('conservation');
					expect(failOutcome.violation.trace.length).toBeGreaterThanOrEqual(2);

					// Direct import of `@norbital-ai/fuselage/pure` (atomicUpdate + BigInt decimal math) stages and verifies cleanly
					const purePath = path.join(dir, 'pure-cas.tla.ts');
					yield* fs.writeFileString(
						purePath,
						[
							"import { addDecimal, atomicUpdate, getRow, parseDecimalUnsafe, type TableRow } from '@norbital-ai/fuselage/pure';",
							"let rows: Record<string, TableRow<{ readonly total: string }>> = { r1: { revision: 1, data: { total: '0' } } };",
							"export function deposit(amt: '1.50' | '2.50') {",
							"  const cur = getRow(rows, 'r1');",
							'  if (!cur || Number(cur.data.total) >= 5) return;',
							'  const next = { ...rows };',
							"  const res = atomicUpdate(next, 'r1', cur.revision, (d) => {",
							'    const sum = addDecimal(parseDecimalUnsafe(d.total), parseDecimalUnsafe(amt));',
							'    return { total: String(Number(sum.value) / 10 ** sum.scale) };',
							'  });',
							"  if (res.kind === 'committed') rows = next;",
							'}',
							'export function totalBounded() {',
							"  const cur = getRow(rows, 'r1');",
							'  return cur !== undefined && Number(cur.data.total) >= 0 && Number(cur.data.total) <= 7.5;',
							'}'
						].join('\n')
					);
					const pureOutcome = yield* backend.checkSpec(purePath, {
						maxStates: 5_000,
						maxDepth: 15,
						timeoutMs: 10_000
					});
					expect(pureOutcome.ok, pureOutcome.kind === 'error' ? pureOutcome.error : 'ok').toBe(
						true
					);
					expect(pureOutcome.distinctStates).toBeGreaterThan(1);
				}).pipe(Effect.provide(BunServices.layer))
			)
	);
});
