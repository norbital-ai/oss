// Code Mode v1 unit & integration tests:
// - TypeScript + AST static analysis of generated scripts before isolate execution
// - Post-execution result lint (empty return, non-finite numbers, nested errors; size is the transcript's bound)
// - Each tool in one place: direct tools in `tools[]`, script tools in the Code Mode API
// - Pause-and-ask permission from inside `run_js` + session-scoped "allow similar" grants
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result, Schema, Stream } from 'effect';
import { where } from '@norbital-ai/store';
import type { AiEvent, AiRequest, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import { exposed } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import { decodeAutomationInput, decodeInput } from '../src/engine/callables/decode.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { layered, type EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { importPlan } from '../src/engine/write/import.ts';
import {
	checkerDts as checkerDtsOf,
	codeModeApi,
	expandPermissionScope,
	formatCodeModeFailure,
	formatCodeModeSuccess,
	lintCodeModeResult,
	permissionScopeOf,
	permissionScopesOf,
	scopeMatches,
	workspaceTypes,
	type WorkspaceScope
} from '../src/engine/agent/code-mode-lint.ts';
import { sessionScoped } from '../src/protocol/schema.ts';
import type { AgentTool } from '../src/engine/agent/tools/types.ts';
import {
	explainInputBlockCollision,
	parseInputBlocks
} from '../src/engine/agent/code-mode-input-blocks.ts';
import { hiddenEditToolsForModel, usesPatchModel } from '../src/engine/agent/model-policy.ts';
import { transcriptRow } from '../src/engine/agent/schema.ts';
import { stepView } from '../src/shell/agent/view.ts';
import { createTsCodeModeLinter } from '../src/node/code-mode-ts-lint.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';

const linter = createTsCodeModeLinter();
/** A manifest with every output, write, automation and file sync in reach, its system models' included. */
const everything = (manifest: EngineManifest): WorkspaceScope => ({
	outputs: (model) => Object.keys(layered(manifest).exposures[model]?.outputs ?? {}),
	writable: (model, verb) => new Set(layered(manifest).exposures[model]?.[verb]?.columns[model] ?? []),
	acts: new Set(
		Object.entries(layered(manifest).exposures).flatMap(([model, exposure]) => [
			...(exposure.create === undefined ? [] : [`${model}.create`, `${model}.import`]),
			...(exposure.update === undefined ? [] : [`${model}.update`]),
			...(exposure.delete === undefined ? [] : [`${model}.delete`])
		])
	),
	automations: new Set(Object.keys(manifest.automations ?? {})),
	syncs: new Set(
		Object.entries(manifest.exposures).flatMap(([model, exposure]) =>
			Object.entries(exposure.syncs ?? {}).flatMap(([sync, entry]) => (entry.with === 'file' ? [`${model}.${sync}`] : []))
		)
	)
});
/** The checker's `.d.ts` for a tool list's script tools, typed by a manifest when one is given. */
const checkerFor = (
	tools: readonly AgentTool[],
	manifest?: EngineManifest,
	options: { readonly http: boolean; readonly files: boolean } = { http: false, files: true }
) =>
	checkerDtsOf(
		tools.filter((tool) => tool.caller === 'script'),
		manifest === undefined ? undefined : workspaceTypes(manifest, everything(manifest)),
		options
	);

describe('code-mode static script & result linter', () => {
	const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
	const checkerDts = checkerFor(sampleTools);

	it('transpiles valid TypeScript code-mode scripts and allows cursor pagination', () => {
		const res = linter(
			`
			interface Summary { count: number; names: string[]; }
			let after: string | undefined = undefined;
			const names: string[] = [];
			while (true) {
				const page = await tools.read({ request: { quotes: { fields: ['title'], limit: 10, ...(after ? { after } : {}) } } });
				for (const row of page.quotes.rows) names.push(String(row.title));
				if (!page.quotes.next) break;
				after = page.quotes.next;
			}
			const out: Summary = { count: names.length, names };
			return out;
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.warnings).toHaveLength(0);
			expect(res.js).not.toContain('interface Summary');
		}
	});

	it("types a host tool's answer by the output it declares, so the script never guesses its shape", () => {
		const api = codeModeApi(
			[
				{
					name: 'look_up',
					description: 'Looks a thing up.',
					input: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
					output: {
						type: 'object',
						properties: { results: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
						required: ['results']
					}
				}
			],
			{ http: false }
		);
		expect(api).toMatch(/look_up: \(input: \{ q: string \}\) => Promise<\{ results: /);
		expect(api).not.toMatch(/look_up: .*Promise<any>/);
	});

	it('refuses http() before running when its run_js call did not enable HTTP', () => {
		const granted = checkerFor(sampleTools, undefined, { http: true, files: true });
		const code = `const r = await http({ url: 'https://example.com' }); return r.status;`;
		const off = linter(code, { sdkDts: granted, http: false });
		expect(!off.ok && off.diagnostics.some((d) => d.code === 'code-mode/http-not-enabled')).toBe(true);
		expect(linter(code, { sdkDts: granted, http: true }).ok).toBe(true);
	});

	it("holds only the API to its types: a script's own untyped values run as written", () => {
		const loose = linter(
			`const out = {}; out.count = 1; const v: unknown = JSON.parse('{"n":1}'); const vals: unknown[] = [1, 2]; let sum = 0; for (const x of vals) sum = sum + x; return { out, n: v.n, sum };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(loose.ok).toBe(true);
		// arithmetic over the script's own mixed literals runs as written; a string the API returns is still held
		const pairs = linter(
			`const top = [['a', 14.5], ['b', 12]]; const shares = top.map(([n, v]) => ({ n, share: v / 26.5 })); const sum = top.reduce((a, [, v]) => a + v, 0); return { shares, sum };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(pairs.ok).toBe(true);
		const text = linter(
			`const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); return r.quotes.rows.map((q) => q.title * 2);`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(!text.ok && text.diagnostics.some((d) => d.code === 'TS2362')).toBe(true);
		// spreading the script's own untyped value runs as written; spreading a number the API returns is still held
		const spread = linter(
			`const byClass = {}; for (const n of [1, 2]) byClass[n] ??= { n, dates: new Set() }; return Object.entries(byClass).map(([k, v]) => ({ k, ...v, dates: [...v.dates] }));`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(spread.ok ? [] : spread.diagnostics).toEqual([]);
		const number = linter(
			`const r = await tools.read({ request: { quotes: { fields: ['amount'] } } }); return r.quotes.rows.map((q) => ({ ...q.amount }));`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(!number.ok && number.diagnostics.some((d) => d.code === 'TS2698')).toBe(true);
		// a variable named `input` redeclares the script's own input: one refusal says so, not the errors that follow
		const shadowed = linter(`const input = JSON.parse('{"a":1}'); return input.a;`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(!shadowed.ok && shadowed.diagnostics).toEqual([
			expect.objectContaining({
				code: 'TS2300',
				message: expect.stringContaining('call your variable something else')
			})
		]);
		const wrong = linter(`return await tools.read({ request: { quotes: { limit: 'ten' } } });`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(wrong.ok).toBe(false);
		// the common guess at a sort key is refused naming its wrong key, not a union arm
		const guessed = linter(
			`return await tools.read({ request: { quotes: { order_by: { field: 'title', direction: 'desc' } } } });`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(!guessed.ok && guessed.diagnostics.some((d) => d.message.includes("'field' does not exist"))).toBe(true);
		// a root named for its meaning, not a model, is refused naming that root
		const aliased = linter(
			`return await tools.read({ request: { quotes: { aggregate: { count: true } }, pending: { fields: ['id'], limit: 1 } } });`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(!aliased.ok && aliased.diagnostics.some((d) => d.message.includes('pending is not a model'))).toBe(true);
		// a request declared apart from its call widens its literals; the refusal says so and how to keep them
		const apart = linter(
			`const req = { quotes: { fields: ['title'] } }; return await tools.read({ request: req });`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(!apart.ok && apart.diagnostics.some((d) => d.message.includes('declared apart from its call'))).toBe(true);
		// a field a run row lacks is no widened literal: its refusal names the row's fields and nothing more
		const missing = linter(
			`const r = await tools.read({ request: { $runs: { limit: 1 } } }); return r.$runs.rows[0]?.trigger;`,
			{ sdkDts: checkerFor(sampleTools, manifest), http: false }
		);
		expect(missing.ok ? [] : missing.diagnostics.map((d) => [d.code, d.message.includes('declared apart')])).toEqual([
			['TS2339', false]
		]);
	});

	it('rejects unknown tools methods, floating calls, forbidden globals, empty catch, silent dead script, and loop/multi mutations', () => {
		const badUnknown = linter(`return await tools.does_not_exist({});`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(badUnknown.ok).toBe(false);
		if (!badUnknown.ok) expect(badUnknown.diagnostics.some((d) => d.code === 'TS2339')).toBe(true);

		const badFloat = linter(`tools.read({ request: { quotes: {} } }); return { ok: true };`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(badFloat.ok).toBe(false);
		if (!badFloat.ok)
			expect(badFloat.diagnostics.some((d) => d.code === 'code-mode/no-floating-sdk-call')).toBe(true);

		const badLoopMutation = linter(
			`
			for (const t of ['a', 'b']) {
				await tools.act({ acts: { 'quotes.create': [{ title: t }] } });
			}
			return { done: true };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badLoopMutation.ok).toBe(false);
		if (!badLoopMutation.ok)
			expect(badLoopMutation.diagnostics.some((d) => d.code === 'code-mode/no-mutation-in-loop')).toBe(
				true
			);

		// Default allows sequential multi-tool mutations (each unapproved scope pauses at the bridge),
		// while opt-in `allowMultiMutation: false` still rejects them.
		const multiAllowed = linter(
			`
			await tools.act({ acts: { 'quotes.create': [{ title: 'a' }] } });
			await tools.act({ acts: { 'quotes.create': [{ title: 'b' }] } });
			return { done: true };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(multiAllowed.ok).toBe(true);

		const badMultiMutation = linter(
			`
			await tools.act({ acts: { 'quotes.create': [{ title: 'a' }] } });
			await tools.act({ acts: { 'quotes.create': [{ title: 'b' }] } });
			return { done: true };
			`,
			{ sdkDts: checkerDts, http: false, allowMultiMutation: false }
		);
		expect(badMultiMutation.ok).toBe(false);
		if (!badMultiMutation.ok)
			expect(
				badMultiMutation.diagnostics.some((d) => d.code === 'code-mode/single-mutation-per-script')
			).toBe(true);

		const badGlobal = linter(`const r = await fetch('https://example.com'); return r;`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(badGlobal.ok).toBe(false);
		if (!badGlobal.ok)
			expect(badGlobal.diagnostics.some((d) => d.code === 'code-mode/forbidden-global')).toBe(true);

		const badCatch = linter(`try { await tools.read({ request: { quotes: {} } }); } catch {} return { ok: true };`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(badCatch.ok).toBe(false);
		if (!badCatch.ok)
			expect(badCatch.diagnostics.some((d) => d.code === 'code-mode/no-empty-catch')).toBe(true);

		// OpenCode semantics: log-only and implicit final expression scripts are valid; silent declaration-only scripts fail
		const logOnly = linter(`const x = await tools.read({ request: { quotes: {} } }); console.log(x);`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(logOnly.ok).toBe(true);

		const implicitFinal = linter(`const x = await tools.read({ request: { quotes: {} } }); ({ length: x.quotes.rows.length });`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(implicitFinal.ok).toBe(true);
		if (implicitFinal.ok) expect(implicitFinal.js).toContain('return (');

		const deadSilent = linter(`const x = 1;`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(deadSilent.ok).toBe(false);
		if (!deadSilent.ok)
			expect(deadSilent.diagnostics.some((d) => d.code === 'code-mode/must-return')).toBe(true);
	});

	it('blocks /// <reference path> and import host filesystem traversal and isolates tenants across calls', () => {
		const dir = mkdtempSync(join(tmpdir(), 'code-mode-lint-sec-'));
		const secretDts = join(dir, 'secret.d.ts');
		writeFileSync(secretDts, 'declare const HOST_SECRET_TOKEN: string;\n', 'utf8');
		try {
			// 1. /// <reference path="/etc/hosts" /> and /// <reference path="<host file>" /> cannot read host files
			const refHosts = linter(
				`/// <reference path="/etc/hosts" />\nreturn { ok: true };`,
				{ sdkDts: checkerDts, http: false }
			);
			if (!refHosts.ok) {
				const joined = refHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const refSecretInCode = linter(
				`/// <reference path="${secretDts}" />\nreturn HOST_SECRET_TOKEN;`,
				{ sdkDts: checkerDts, http: false }
			);
			expect(refSecretInCode.ok).toBe(false);
			if (!refSecretInCode.ok) {
				// HOST_SECRET_TOKEN must remain unresolved (TS2304), proving secret.d.ts was never loaded
				expect(refSecretInCode.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			const refSecretInDts = linter(`return HOST_SECRET_TOKEN;`, {
				sdkDts: `/// <reference path="${secretDts}" />\n${checkerDts}`,
				http: false
			});
			expect(refSecretInDts.ok).toBe(false);
			if (!refSecretInDts.ok) {
				expect(refSecretInDts.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 2. import "/etc/hosts" and import "<host file>" cannot read host files or leak file contents
			const importHosts = linter(
				`import "/etc/hosts";\nreturn { ok: true };`,
				{ sdkDts: checkerDts, http: false }
			);
			expect(importHosts.ok).toBe(false);
			if (!importHosts.ok) {
				const joined = importHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const importSecret = linter(
				`import "${secretDts}";\nreturn HOST_SECRET_TOKEN;`,
				{ sdkDts: checkerDts, http: false }
			);
			expect(importSecret.ok).toBe(false);
			if (!importSecret.ok) {
				expect(importSecret.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 3. Cross-tenant isolation: shared linter instance retains no previous tenant's sdk.d.ts AST/program
			const sharedLinter = createTsCodeModeLinter();
			const tenantA = sharedLinter(`return TENANT_A_ONLY;`, {
				sdkDts: `${checkerDts}\ndeclare const TENANT_A_ONLY: string;`,
				http: false
			});
			expect(tenantA.ok).toBe(true);

			const tenantB = sharedLinter(`return TENANT_A_ONLY;`, {
				sdkDts: checkerDts,
				http: false
			});
			expect(tenantB.ok).toBe(false);
			if (!tenantB.ok) {
				expect(tenantB.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('parses input blocks, formats results, routes edit tools by model policy, and keeps file edits direct-only', () => {
		const parsed = parseInputBlocks(
			[
				"// @input: report <<'END'",
				'# Summary',
				'Line with ${interpolation}',
				'C:\\work\\file',
				'END',
				'await tools.document({ to: "pdf", name: "report.pdf", markdown: inputs.report });'
			].join('\n')
		);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.inputs?.['report']).toBe(
				'# Summary\nLine with ${interpolation}\nC:\\work\\file'
			);
			// Block lines are replaced with empty lines so line 6 stays line 6
			expect(parsed.code.split('\n')).toHaveLength(6);
			expect(parsed.code.split('\n')[5]).toBe(
				'await tools.document({ to: "pdf", name: "report.pdf", markdown: inputs.report });'
			);
		}

		// Each tool lives in one place: a direct tool is never on `tools.*` inside `run_js`, a script tool is never in `tools[]`.
		const direct = [
			'workspace_read',
			'workspace_grep',
			'workspace_glob',
			'workspace_list_dir',
			'workspace_lang',
			'workspace_write',
			'workspace_edit',
			'workspace_patch',
			'workspace_move',
			'workspace_diagnose',
			'workspace_test'
		];
		const fakeTools: AgentTool[] = [...direct, 'read', 'act'].map((name) => ({
			name,
			description: `${name} tool`,
			input: { type: 'object', properties: {} },
			caller: direct.includes(name) ? 'direct' : 'script',
			behavior: {}
		}));
		const dts = checkerFor(fakeTools);
		const api = codeModeApi(fakeTools.filter((tool) => tool.caller === 'script'), { http: false });
		for (const name of direct) {
			expect(dts).not.toContain(`readonly ${name}:`);
			expect(api).not.toContain(`readonly ${name}:`);
		}
		for (const name of ['read', 'act']) {
			expect(dts).toContain(`readonly ${name}:`);
			expect(api).toContain(`readonly ${name}:`);
		}
		// a script tool's declaration carries its description as its doc
		expect(api).toContain('  /** act tool */\n  readonly act:');

		const dup = parseInputBlocks("// @input: a <<'E'\nx\nE\n// @input: a <<'E'\ny\nE\nreturn inputs.a;");
		expect(dup.ok).toBe(false);

		const collided = parseInputBlocks("// @input: a <<'END'\nx\nEND\nconst y = 1;\nEND");
		expect(collided.ok).toBe(true);
		if (collided.ok) {
			expect(collided.collision).toEqual({ line: 5, opener: 1 });
			expect(explainInputBlockCollision(collided, 'SyntaxError: Unexpected token')).toContain(
				'Line 5 equals the tag of the input block opened at line 1'
			);
		}

		expect(formatCodeModeSuccess({ value: { ok: true } })).toBe('{"ok":true}');
		expect(formatCodeModeSuccess({ value: 'Edited src/a.ts (1 replacement)' })).toBe(
			'Edited src/a.ts (1 replacement)'
		);
		expect(formatCodeModeSuccess({ value: null, logs: ['done'] })).toBe('Logs:\ndone');
		expect(
			formatCodeModeFailure({
				error: 'act: refused',
				trace: [
					{ tool: 'read', args: '{"request":{}}', ok: true },
					{ tool: 'act', args: '{"acts":{}}', ok: false }
				]
			})
		).toBe(
			"act: refused\n\nFailed call: act({\"acts\":{}})\nOther calls completed: 1. A failed script doesn't undo them."
		);

		expect(usesPatchModel('gpt-5')).toBe(true);
		expect(usesPatchModel('openai/gpt-5.4')).toBe(true);
		expect(usesPatchModel('gpt-4o')).toBe(false);
		expect(usesPatchModel('gpt-oss-120b')).toBe(false);
		expect(usesPatchModel('claude-sonnet-4-5')).toBe(false);
		expect([...hiddenEditToolsForModel('gpt-5')].sort()).toEqual([
			'workspace_edit',
			'workspace_write'
		]);
		expect([...hiddenEditToolsForModel('claude-sonnet-4-5')]).toEqual(['workspace_patch']);
		expect([...hiddenEditToolsForModel('default')]).toEqual([]);

		// Static type check of `inputs`: rejects undeclared `inputs` when no block exists, accepts declared block keys, rejects typos
		const noBlock = linter(`return inputs.patch;`, { sdkDts: checkerDts, http: false });
		expect(noBlock.ok).toBe(false);
		const withBlock = linter(`return inputs.patch;`, {
			sdkDts: checkerDts,
			http: false,
			inputNames: ['patch']
		});
		expect(withBlock.ok).toBe(true);
		const typoBlock = linter(`return inputs.ptach;`, {
			sdkDts: checkerDts,
			http: false,
			inputNames: ['patch']
		});
		expect(typoBlock.ok).toBe(false);
	});

	it('lints empty returns but never sizes or clips a result, and derives tight permission scopes', () => {
		const empty = lintCodeModeResult(null);
		expect(empty.ok).toBe(false);

		// size is the transcript's bound: a large answer passes whole, its long strings unclipped
		const rows = Array.from({ length: 300 }, (_, i) => ({ id: `row-${i}`, blob: 'x'.repeat(200) }));
		expect(lintCodeModeResult(rows)).toEqual({ ok: true, value: rows, warnings: [] });
		const long = { summary: 'ok', raw: 'a'.repeat(100_000) };
		expect(lintCodeModeResult(long)).toEqual({ ok: true, value: long, warnings: [] });

		expect(permissionScopeOf('act', { acts: { 'quotes.create': [{ title: 'A' }] } })).toBe(
			'act:quotes.create'
		);
		expect(permissionScopeOf('act', { acts: { 'b.update': [], 'a.create': [] } })).toBe(
			'act:a.create,b.update'
		);
		expect(permissionScopesOf('act', { acts: { 'b.update': [], 'a.create': [] } })).toEqual([
			'act:a.create',
			'act:b.update'
		]);
		const granted = new Set(expandPermissionScope('act:a.create,b.update'));
		expect(scopeMatches(granted, 'act', { acts: { 'a.create': [] } })).toBe(true);
		expect(scopeMatches(granted, 'act', { acts: { 'b.update': [] } })).toBe(true);
		expect(scopeMatches(granted, 'act', { acts: { 'a.create': [], 'b.update': [] } })).toBe(true);
		expect(scopeMatches(granted, 'act', { acts: { 'c.delete': [] } })).toBe(false);
		expect(scopeMatches(granted, 'act', { acts: { 'b.update': [], 'c.delete': [] } })).toBe(false);
		expect(permissionScopeOf('run', { automation: 'recalc' })).toBe('run:recalc');
		// "allow similar" never covers an automation start: the person confirms every one
		expect(expandPermissionScope('run:recalc')).toEqual([]);
		expect(scopeMatches(new Set(expandPermissionScope('run:recalc')), 'run', { automation: 'recalc' })).toBe(false);
		// nor a settings change or a write to teams, envoys, their channels, connections or the workspace, alone or in a batch
		expect(permissionScopeOf('settings', { op: 'assign_team', input: { id: 'u', team: null } })).toBe('settings:assign_team');
		for (const scope of [
			'settings:assign_team',
			'act:sys_team.update',
			'act:sys_envoy.create',
			'act:sys_envoy_channel.delete',
			'act:sys_integration.update',
			'act:sys_workspace.update',
			'act:quotes.create,sys_team.create'
		]) {
			expect(sessionScoped(scope)).toBe(false);
			expect(expandPermissionScope(scope)).toEqual([]);
		}
		expect(scopeMatches(new Set(expandPermissionScope('act:sys_team.update')), 'act', { acts: { 'sys_team.update': [] } })).toBe(false);
		expect(sessionScoped('act:quotes.create')).toBe(true);
		expect(sessionScoped('act:sys_user.update')).toBe(true);
	});

	it('enforces manifest-strict model names, field names, and callable shapes at static lint time', () => {
		const strict = checkerFor(sampleTools, manifest);

		// Valid read + valid fields + valid update shape pass cleanly
		const ok = linter(
			`
			const got = await tools.read({ request: { quotes: { fields: ['id', 'revision', 'title', 'amount'], limit: 5 } } });
			const first = got.quotes.rows[0];
			if (first) {
				await tools.act({ acts: { 'quotes.update': [{ target: { id: first.id, revision: first.revision }, set: { title: 'Updated' } }] } });
			}
			return { count: got.quotes.rows.length };
			`,
			{ sdkDts: strict, http: false }
		);
		expect(ok.ok).toBe(true);

		// Hallucinated model name rejected before execution
		const badModel = linter(
			`const got = await tools.read({ request: { ghost_quotes: { limit: 5 } } }); return got;`,
			{ sdkDts: strict, http: false }
		);
		expect(badModel.ok).toBe(false);

		// Hallucinated field name rejected before execution
		const badField = linter(
			`const got = await tools.read({ request: { quotes: { fields: ['nonexistent_col'] } } }); return got;`,
			{ sdkDts: strict, http: false }
		);
		expect(badField.ok).toBe(false);

		// Hallucinated callable name rejected before execution
		const badCallable = linter(
			`return await tools.act({ acts: { 'quote.create': [{ title: 'Oops singular' }] } });`,
			{ sdkDts: strict, http: false }
		);
		expect(badCallable.ok).toBe(false);

		// Wrong update payload (flat row instead of { target, set }) rejected before execution
		const badUpdateShape = linter(
			`return await tools.act({ acts: { 'quotes.update': [{ id: 'q1', title: 'Flat wrong' }] } });`,
			{ sdkDts: strict, http: false }
		);
		expect(badUpdateShape.ok).toBe(false);
	});

	it('types where by kind, an aggregate root by its measures, and only the writes and answers the tools have', () => {
		const ranged: EngineManifest = {
			...manifest,
			models: {
				...manifest.models,
				employments: {
					description: 'An employment',
					record_label: 'record.title',
					fields: {
						title: { kind: 'text' },
						effective_range: { kind: 'period', of: 'date' },
						salary: { kind: 'money', currency: 'currency' },
						currency: { kind: 'currency' }
					}
				},
				payslips: {
					description: 'A payslip',
					record_label: 'record.title',
					fields: { title: { kind: 'text' } }
				}
			},
			relationships: {
				'payslips.employment_id': { to: 'employments', on_delete: 'restrict', inverse: 'payslips' }
			},
			exposures: {
				...manifest.exposures,
				employments: {
					outputs: { default: { employments: { fields: 'all' } } },
					delete: {}
				},
				payslips: { outputs: { default: { payslips: { fields: 'all' } } } }
			}
		};
		const dts = checkerFor(sampleTools, ranged);
		const lint = (code: string) => linter(code, { sdkDts: dts, http: false });
		// a period field takes its own operators; a range's bounds are no operators of it, at the root or through a link
		expect(
			lint(
				`const r = await tools.read({ request: { employments: { where: { effective_range: { contains: '2026-12-08' } } }, payslips: { where: { employment_id: { is: { effective_range: { overlaps: { from: '2026-01-01', to: null } } } } } } } }); return r.employments.rows.length + r.payslips.rows.length;`
			).ok
		).toBe(true);
		expect(
			lint(
				`return await tools.read({ request: { payslips: { where: { employment_id: { is: { effective_range: { from: { lte: '2026-12-08' } } } } } } } });`
			).ok
		).toBe(false);
		expect(
			lint(`return await tools.read({ request: { employments: { where: { effective_range: { lte: '2026-12-08' } } } } });`)
				.ok
		).toBe(false);
		// a link still filters by id
		expect(
			lint(`return await tools.read({ request: { payslips: { where: { employment_id: { in: ['a', 'b'] } } } } });`).ok
		).toBe(true);
		// an aggregate root answers its measures (sums as decimal text), grouped by `by` its buckets
		expect(
			lint(
				`const r = await tools.read({ request: { employments: { aggregate: { sum: ['salary'], by: ['currency'] } }, payslips: { aggregate: { count: true, max: ['employment_id.title'] } } } }); const sums: Array<string | null | undefined> = r.employments.rows.map((b) => b.sum?.salary); return { sums, n: r.payslips.count };`
			).ok
		).toBe(true);
		expect(
			lint(
				`const r = await tools.read({ request: { payslips: { aggregate: { count: true } } } }); return r.payslips.rows.length;`
			).ok
		).toBe(false);
		// `erase` is no write the agent has; a document answers the files it made
		expect(
			lint(`return await tools.act({ acts: { 'employments.erase': { target: [{ id: 'e1' }] } } });`).ok
		).toBe(false);
		expect(
			lint(
				`const made = await tools.document({ to: 'pdf', name: 'a.pdf', markdown: '# A' }); return made.files[0]?.id;`
			).ok
		).toBe(true);
	});

	it('blocks sandbox-escape patterns, dynamic import, unbounded loops, and hostile result payloads (fuzz)', () => {
		const hostileScripts = [
			{ name: 'globalThis.eval', code: `return globalThis.eval('1+1');`, expected: 'code-mode/forbidden-global' },
			{ name: 'globalThis["Function"]', code: `return globalThis['Function']('return 1')();`, expected: 'code-mode/forbidden-global' },
			{ name: 'window.process', code: `return window.process;`, expected: 'code-mode/forbidden-global' },
			{ name: 'self["fetch"]', code: `return self['fetch']('https://evil.test');`, expected: 'code-mode/forbidden-global' },
			{ name: 'constructor.constructor', code: `const F = ({}).constructor.constructor; return F('return 1')();`, expected: 'code-mode/forbidden-global' },
			{ name: 'dynamic import', code: `const fs = await import('node:fs'); return { ok: Boolean(fs) };`, expected: 'code-mode/no-dynamic-import' },
			{ name: 'while(true) unbounded', code: `let x = 0; while (true) { x++; } return { x };`, expected: 'code-mode/no-unbounded-loop' },
			{ name: 'for(;;) unbounded', code: `let x = 0; for (;;) { x++; } return { x };`, expected: 'code-mode/no-unbounded-loop' },
			{ name: 'mutation inside .map()', code: `await Promise.all(['a','b'].map((t) => tools.act({ acts: { 'quotes.create': [{ title: t }] } }))); return { ok: true };`, expected: 'code-mode/no-mutation-in-loop' }
		];

		for (const c of hostileScripts) {
			const res = linter(c.code, { sdkDts: checkerDts, http: false });
			expect(res.ok, `${c.name} must be rejected`).toBe(false);
			if (!res.ok) {
				expect(
					res.diagnostics.some((d) => d.code === c.expected),
					`${c.name} diagnostics: ${res.diagnostics.map((d) => d.code).join(', ')}`
				).toBe(true);
			}
		}

		// Result linter fuzzing: NaN / Infinity / deep nesting / hostile strings
		const nonFinite = lintCodeModeResult({
			total: Number.NaN,
			ratio: 'Infinity'
		});
		expect(nonFinite.ok).toBe(true);
		if (nonFinite.ok) {
			expect(nonFinite.warnings.some((d) => d.code === 'result/non-finite-number')).toBe(true);
		}
		let deep: import('../src/decl/values.ts').Json = { leaf: 'ok' };
		for (let i = 0; i < 12; i++) deep = { child: deep };
		expect(lintCodeModeResult(deep).ok).toBe(true);
	});

	it('statically rejects invalid ledger filter keys ($runs.state, $logs.fields) and allows many:true file arrays in tools.act', () => {
		const quotesModel = manifest.models['quotes'];
		const quotesExp = manifest.exposures['quotes'];
		if (quotesModel === undefined || quotesExp === undefined) throw new Error('missing quotes model');
		const multiFileManifest: EngineManifest = {
			...manifest,
			models: {
				quotes: {
					...quotesModel,
					fields: {
						...quotesModel.fields,
						attachments: { kind: 'file', many: true, accept: ['application/pdf'], max: '10MB' }
					}
				}
			},
			exposures: {
				quotes: {
					...quotesExp,
					create: { columns: { quotes: ['title', 'amount', 'attachments'] } }
				}
			}
		};
		const checkerDts = checkerFor(sampleTools, multiFileManifest);
		const api = codeModeApi(sampleTools.filter((tool) => tool.caller === 'script'), { http: false });

		const badRuns = linter(
			`const r = await tools.read({ request: { "$runs": { state: "failed" } } }); return { n: r["$runs"].rows.length };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badRuns.ok).toBe(false);
		if (!badRuns.ok) {
			expect(badRuns.diagnostics.some((d) => d.code === 'code-mode/ledger-filter' && d.message.includes('status'))).toBe(true);
			expect(badRuns.diagnostics.some((d) => d.code === 'TS2322' && d.message.includes("type 'never'"))).toBe(false);
		}

		const badLedgerWhere = linter(
			`const r = await tools.read({ request: { "$runs": { where: { automation: { eq: "x" } } } } }); return { n: r["$runs"].rows.length };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badLedgerWhere.ok).toBe(false);
		if (!badLedgerWhere.ok) {
			expect(
				badLedgerWhere.diagnostics.some(
					(d) => d.code === 'code-mode/ledger-filter' && d.message.includes("'$runs'") && d.message.includes("'where'")
				)
			).toBe(true);
		}

		const badLogs = linter(
			`const r = await tools.read({ request: { "$logs": { fields: ["event"], limit: 10 } } }); return { n: r["$logs"].rows.length };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badLogs.ok).toBe(false);
		if (!badLogs.ok) {
			expect(badLogs.diagnostics.some((d) => d.code === 'code-mode/ledger-filter' && d.message.includes("'$logs'"))).toBe(true);
		}

		const goodLedgersAndFiles = linter(
			`
			const r = await tools.read({ request: { "$runs": { status: "failed", limit: 10 }, "$logs": { level: "error", limit: 20 } } });
			const w = await tools.act({ acts: { "quotes.create": [{ title: "X", attachments: ["file-uuid-1", "file-uuid-2"] }] } });
			return { runs: r["$runs"].rows.length, logs: r["$logs"].rows.length, kind: w.kind };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(goodLedgersAndFiles.ok).toBe(true);
		// each rule has one home: the read grammar and the ledger filters in `read`'s declaration, crops in `read_file`'s
		expect(api).toContain('each root once');
		expect(api).toContain('type CodeModeLedgerRuns = {');
		expect(api).toContain('state?: never');
		expect(api).toContain('crops');
	});

	it('statically enforces declared output relation layers, exposed nested fields, and aggregate-vs-fields exclusivity', () => {
		const relManifest: EngineManifest = {
			...manifest,
			models: {
				companies: {
					description: 'A company',
					record_label: 'record.name',
					fields: {
						name: { kind: 'text' },
						stage: { kind: 'enum', values: ['lead', 'client'] }
					}
				},
				projects: {
					description: 'A project',
					record_label: 'record.title',
					fields: {
						title: { kind: 'text' },
						status: { kind: 'text' }
					}
				}
			},
			relationships: {
				'projects.company': { to: 'companies', on_delete: 'restrict', inverse: 'projects' }
			},
			exposures: {
				companies: {
					outputs: { default: { companies: { fields: 'all' } } }
				},
				projects: {
					outputs: {
						default: {
							projects: { fields: ['title', 'status'] },
							'projects.company': { fields: ['name'] }
						}
					}
				}
			}
		};
		const checkerDts = checkerFor(sampleTools, relManifest);

		// Undeclared nested relation ("signatory") rejected at static lint time
		const badRel = linter(
			`const r = await tools.read({ request: { projects: { fields: ["title"], signatory: { fields: ["name"] } } } }); return { n: r.projects.rows.length };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badRel.ok).toBe(false);

		// Unexposed nested field ("stage" on projects.company, which only exposes ["name"]) rejected at static lint time
		const badNestedField = linter(
			`const r = await tools.read({ request: { projects: { fields: ["title"], company: { fields: ["stage"] } } } }); return { n: r.projects.rows.length };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badNestedField.ok).toBe(false);

		// Combining fields + aggregate on the same layer rejected at static lint time
		const badAggFields = linter(
			`const r = await tools.read({ request: { projects: { fields: ["title"], aggregate: { count: true } } } }); return { agg: r.projects.aggregate };`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(badAggFields.ok).toBe(false);

		// Valid declared nested relation + separate aggregate read both pass
		const good = linter(
			`
			const r = await tools.read({
				request: {
					projects: { fields: ["title", "status"], company: { fields: ["name"] }, limit: 10 },
					companies: { aggregate: { count: true } }
				}
			});
			return { projects: r.projects.rows.length, companies: r.companies.count };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(good.ok).toBe(true);

		// When a model exposes `fields: 'all'`, own FK columns (e.g. `finding_id`) are valid in `fields`,
		// while inverse/many relations (`law_changes`) are still rejected.
		const fkAllManifest: EngineManifest = {
			...relManifest,
			models: {
				...relManifest.models,
				findings: {
					description: 'A finding',
					record_label: 'record.title',
					fields: { title: { kind: 'text' } }
				},
				changes: {
					description: 'A change',
					record_label: 'record.effective_from',
					fields: { effective_from: { kind: 'date' } }
				}
			},
			relationships: {
				...relManifest.relationships,
				'changes.finding_id': { to: 'findings', on_delete: 'cascade', inverse: 'law_changes' }
			},
			exposures: {
				...relManifest.exposures,
				findings: { outputs: { default: { findings: { fields: 'all' } } } },
				changes: {
					outputs: {
						default: {
							changes: { fields: 'all' },
							'changes.finding_id': { fields: ['title'] }
						}
					}
				}
			}
		};
		const fkDts = checkerFor(sampleTools, fkAllManifest);
		const exposedChanges = exposed(fkAllManifest, 'changes', 'changes', 'changes', 'default');
		expect(exposedChanges).toContain('finding_id');
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ${JSON.stringify(exposedChanges)}, limit: 10 } } }); return { n: r.changes.rows.length, fk: r.changes.rows[0]?.finding_id };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
		// order_by names what the store sorts by: of the system columns the id and its times
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ["effective_from"], order_by: [{ updated_at: "desc" }, { id: "asc" }], limit: 5 } } }); return r.changes.rows;`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
		const unsorted = linter(
			`const r = await tools.read({ request: { changes: { fields: ["effective_from"], order_by: [{ updated_at: "desc" }, { revision: "desc" }], limit: 5 } } }); return r.changes.rows;`,
			{ sdkDts: fkDts, http: false }
		);
		expect(unsorted.ok).toBe(false);
		// a reference a read may expand is declared open (`string | Record<string, any>`): reading its keys runs as written,
		// while a key read off a plain string is still held
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ["effective_from", "finding_id"], limit: 10 } } }); return r.changes.rows.map((c) => c.finding_id && (c.finding_id.id || c.finding_id));`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
		const plain = linter(
			`const r = await tools.read({ request: { findings: { fields: ["title"], limit: 10 } } }); return r.findings.rows.map((f) => f.title.id);`,
			{ sdkDts: fkDts, http: false }
		);
		expect(!plain.ok && plain.diagnostics.some((d) => d.code === 'TS2339')).toBe(true);
		expect(
			linter(
				`const r = await tools.read({ request: { findings: { fields: ["title", "law_changes"], limit: 10 } } }); return { n: r.findings.rows.length };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(false);
		// System models also derive their fields from `tables_of` + `exposed`
		const exposedTeam = exposed(fkAllManifest, 'sys_team', 'sys_team', 'sys_team', 'default');
		expect(
			linter(
				`const r = await tools.read({ request: { sys_team: { fields: ${JSON.stringify(exposedTeam)}, limit: 10 } } }); return { n: r.sys_team.rows.length };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
		// Cached oldProgram reuse stays strictly isolated across valid/invalid/valid calls and distinct inputNames
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ["effective_from"], limit: 5 } } }); return { ok: r.changes.rows.length, x: inputs.note };`,
				{ sdkDts: fkDts, http: false, inputNames: ['note'] }
			).ok
		).toBe(true);
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ["not_a_real_col"], limit: 5 } } }); return { ok: r.changes.rows.length };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ["effective_from"], limit: 5 } } }); return { ok: r.changes.rows.length };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
	});
});

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
	models: {
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				amount: { kind: 'number', default: 0 }
			}
		}
	},
	relationships: {},
	exposures: {
		quotes: {
			outputs: { default: { quotes: { fields: 'all' } } },
			create: { columns: { quotes: ['title', 'amount'] } },
			update: { columns: { quotes: ['title', 'amount'] } },
			delete: {}
		}
	},
	policies: {},
	agent: { internal: 'Staff brief.', external: 'Customer brief.', skills: {} },
	integrations: {},
	automations: {},
	mcp: {},
	apps: {},
	custom_fields: {}
};

const replyWith = (content: string, toolCalls: AiResponse['tool_calls'] = []): AiResponse => ({
	content,
	tool_calls: toolCalls,
	finish: toolCalls.length > 0 ? 'tool' : 'stop',
	usage: { input: 100, output: 50 }
});

describe('code-mode v1 agent loop: minimal tools, pause-for-permission, session scope', () => {
	it.live(
		'exposes only direct code-mode tools, pauses run_js on sweep act, resumes on approve, and honors session scope for related calls only',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const seenRequests: AiRequest[] = [];
					const queue: AiResponse[] = [
						// Turn 1, Step 1: batch create 2 quotes inside run_js -> triggers confirm pause (scope: act:quotes.create)
						replyWith('', [
							{
								id: 'call-1',
								name: 'run_js',
								input: {
									code: `
										const res = await tools.act({
											acts: {
												'quotes.create': [
													{ title: 'Alpha', amount: 10 },
													{ title: 'Beta', amount: 20 }
												]
											}
										});
										return { kind: res.kind, count: res.records?.length ?? 0 };
									`
								}
							}
						]),
						// Turn 1, Step 2 (after approve with session: true): reply done
						replyWith('Created Alpha and Beta.'),
						// Turn 2, Step 1: ANOTHER batch create on quotes.create -> should NOT pause because session scope was granted!
						replyWith('', [
							{
								id: 'call-2',
								name: 'run_js',
								input: {
									code: `
										const res = await tools.act({
											acts: {
												'quotes.create': [
													{ title: 'Gamma', amount: 30 },
													{ title: 'Delta', amount: 40 }
												]
											}
										});
										return { kind: res.kind, count: res.records?.length ?? 0 };
									`
								}
							}
						]),
						// Turn 2, Step 2: now attempt a DIFFERENT scope (quotes.delete) -> MUST pause again!
						replyWith('', [
							{
								id: 'call-3',
								name: 'run_js',
								input: {
									code: `
										const found = await tools.read({ request: { quotes: { fields: ['id', 'revision', 'title'], limit: 1 } } });
										const row = found.quotes.rows[0];
										const del = await tools.act({ acts: { 'quotes.delete': [{ target: { id: row.id, revision: row.revision } }] } });
										return { deleted: del.kind };
									`
								}
							}
						]),
						// Turn 2, Step 3 (after declining delete): done
						replyWith('Kept all quotes.')
					];

					const aiLayer = Layer.succeed(Ai, {
						ask: respond_system_1,
						maxChoices: undefined,
						models: ['default'],
						deciders: Effect.succeed({ models: [], default: '' }),
						catalog: Port.unavailable('ai.catalog'),
						embed: () => Port.unavailable('ai.embed'),
						infer: (req) =>
							Stream.unwrap(
								Effect.sync(() => {
									seenRequests.push(req);
									const next = queue.shift() ?? replyWith('done');
									return Stream.fromIterable<AiEvent>([{ _tag: 'Response', response: next }]);
								})
							)
					});

					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							ports: aiLayer,
							now: new Date().toISOString(),
							host: {
								agent: {
									codeModeLinter: linter
								}
							}
						})
					);
					const t = Context.get(context, TestWorkspace);
					const agent = Context.get(context, Agents);

					const adminId = randomUUID();
					yield* t.db.write({
						text: 'INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,$2,$3,$4,$5)',
						params: [adminId, 'admin@x.test', 'Admin', true, 'staff']
					});
					const admin = yield* new Authorities(manifest, 'test').member(t.db, 'bootstrap', adminId);
					if (admin === null) throw new Error('expected admin');
					const adminAuth = admin;

					const countQuotes = () =>
						t.db
							.rows(Schema.Struct({ id: Schema.String }), {
								text: 'SELECT id FROM quotes',
								params: []
							})
							.pipe(Effect.map((r) => r.length));

					// 1. Start turn 1 -> pauses for confirmation on run_js
					const conv = yield* agent.start({ owner: adminId });
					yield* agent.post({
						conversation: conv,
						as: { member: adminId },
						text: 'Create Alpha and Beta'
					});
					const turn1 = yield* agent.drain(conv);
					expect(turn1.reply).toBeNull(); // paused on confirmation card!

					// request 0 offers only direct tools: each tool lives in one place
					const offeredNames = (seenRequests[0]?.tools ?? []).map((tool) => tool.name);
					expect(offeredNames.length).toBeGreaterThan(0);
					const scriptNames = fixedTools('staff', false, { source: true, delegation: true })
						.filter((tool) => tool.caller === 'script')
						.map((tool) => tool.name);
					for (const name of offeredNames) expect(scriptNames).not.toContain(name);
					expect(offeredNames).toContain('run_js');
					expect(offeredNames).toContain('describe_workspace');
					expect(offeredNames).not.toContain('read');
					expect(offeredNames).not.toContain('act');

					// Verify the pending confirm card carries the exact inner `act` call and `act:quotes.create` scope
					const rowsBeforeApprove = yield* agent.transcript(conv);
					const confirmRow = rowsBeforeApprove.find((r) => r.state === 'confirm');
					if (confirmRow === undefined) throw new Error('expected confirm row');
					expect(confirmRow.meta?.tag).toBe('confirm');
					if (confirmRow.meta?.tag === 'confirm') {
						expect(confirmRow.meta.inner?.name).toBe('act');
						expect(confirmRow.meta.scope).toBe('act:quotes.create');
					}
					// Wire projection shows the inner business `act` call (never raw JS) on the confirmation card
					const confirmWire = transcriptRow(confirmRow, true, false);
					expect(confirmWire?.call?.name).toBe('act');

					// Zero quotes exist before approval
					expect(yield* countQuotes()).toBe(0);

					// Approve with `session: true` (allow similar `act:quotes.create` for this session)
					const afterApprove = yield* agent.confirm(confirmRow.id, true, adminAuth, {
						session: true
					});
					expect(afterApprove.reply?.text).toBe('Created Alpha and Beta.');
					expect(yield* countQuotes()).toBe(2);

					// Verify host-side trace[] persisted on the resumed run_js row, projected to wire, stripped from LLM context, and rendered cleanly by stepView
					const settledRows = yield* agent.transcript(conv);
					const settledRunJs = settledRows.find((r) => r.id === confirmRow.id);
					if (settledRunJs === undefined) throw new Error('expected settled run_js');
					expect(settledRunJs.role).toBe('tool');
					const settledWire = transcriptRow(settledRunJs, true, false);
					expect(settledWire?.tool?.trace).toHaveLength(1);
					expect(settledWire?.tool?.trace?.[0]?.tool).toBe('act');
					expect(settledWire?.tool?.trace?.[0]?.ok).toBe(true);
					expect(settledWire?.tool?.trace?.[0]?.summary).toContain('committed');
					const humanHeading = stepView(
						'run_js',
						{ code: 'return 1;' },
						undefined,
						settledWire?.tool?.trace
					);
					expect(humanHeading.verb).toBe('Ran action');
					expect(humanHeading.icon).toBe('lucide:zap');

					// Verify `trace` is stripped from tool messages sent back to the LLM (0 token cost)
					const followUpReq = seenRequests[1];
					const toolMsg = followUpReq?.messages.find((m) => m.role === 'tool');
					expect(JSON.stringify(toolMsg ?? {})).not.toContain('"trace"');

					// 2. Turn 2: call-2 creates 2 more quotes (SAME scope `act:quotes.create`) WITHOUT pausing,
					//    then call-3 tries `quotes.delete` (DIFFERENT scope `act:quotes.delete`) and MUST pause!
					yield* agent.post({
						conversation: conv,
						as: { member: adminId },
						text: 'Create Gamma and Delta then delete one'
					});
					const turn2 = yield* agent.drain(conv);
					expect(turn2.reply).toBeNull(); // paused on call-3 (delete), NOT call-2!
					expect(yield* countQuotes()).toBe(4); // Gamma & Delta committed without re-asking!

					// Decline the delete confirmation card
					const rowsOnDelete = yield* agent.transcript(conv);
					const deleteConfirm = rowsOnDelete.find((r) => r.state === 'confirm');
					if (deleteConfirm === undefined) throw new Error('expected delete confirm');
					if (deleteConfirm.meta?.tag === 'confirm') {
						expect(deleteConfirm.meta.scope).toBe('act:quotes.delete');
					}
					const afterDecline = yield* agent.confirm(deleteConfirm.id, false, adminAuth);
					expect(afterDecline.reply?.text).toBe('Kept all quotes.');
					expect(yield* countQuotes()).toBe(4);
					// Declined run_js preserves its pre-pause read trace on the settled row
					const declinedRows = yield* agent.transcript(conv);
					const declinedRow = declinedRows.find((r) => r.id === deleteConfirm.id);
					if (declinedRow === undefined) throw new Error('expected declined row');
					const declinedWire = transcriptRow(declinedRow, true, false);
					expect(declinedWire?.tool?.trace).toHaveLength(1);
					expect(declinedWire?.tool?.trace?.[0]?.tool).toBe('read');
				})
			)
	);

	it.live(
		'executes frozen inner payload deterministically on one-time Approve even with Date.now()/Math.random() and merges pre-pause read + settled write traces',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const queue: AiResponse[] = [
						replyWith('', [
							{
								id: 'nondet-1',
								name: 'run_js',
								input: {
									code: `
										const existing = await tools.read({ request: { quotes: { fields: ['id', 'title'], limit: 5 } } });
										const dynamicTitle = 'Quote-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
										const res = await tools.act({
											acts: {
												'quotes.create': [
													{ title: dynamicTitle + '-A', amount: existing.quotes.rows.length + 100 },
													{ title: dynamicTitle + '-B', amount: existing.quotes.rows.length + 200 }
												]
											}
										});
										return { created: dynamicTitle, kind: res.kind };
									`
								}
							}
						]),
						replyWith('Created deterministic quote.')
					];

					const aiLayer = Layer.succeed(Ai, {
						ask: respond_system_1,
						maxChoices: undefined,
						models: ['default'],
						deciders: Effect.succeed({ models: [], default: '' }),
						catalog: Port.unavailable('ai.catalog'),
						embed: () => Port.unavailable('ai.embed'),
						infer: () =>
							Stream.fromIterable<AiEvent>([
								{ _tag: 'Response', response: queue.shift() ?? replyWith('done') }
							])
					});

					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							ports: aiLayer,
							now: new Date().toISOString(),
							host: { agent: { codeModeLinter: linter } }
						})
					);
					const t = Context.get(context, TestWorkspace);
					const agent = Context.get(context, Agents);

					const adminId = randomUUID();
					yield* t.db.write({
						text: 'INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1,$2,$3,$4,$5)',
						params: [adminId, 'det@x.test', 'Det', true, 'staff']
					});
					const adminAuth = yield* new Authorities(manifest, 'test').member(
						t.db,
						'bootstrap',
						adminId
					);
					if (adminAuth === null) throw new Error('expected adminAuth');

					const conv = yield* agent.start({ owner: adminId });
					yield* agent.post({
						conversation: conv,
						as: { member: adminId },
						text: 'Create a quote with a random timestamped title'
					});
					const paused = yield* agent.drain(conv);
					expect(paused.reply).toBeNull();

					const pausedRows = yield* agent.transcript(conv);
					const card = pausedRows.find((r) => r.state === 'confirm');
					if (card === undefined) throw new Error('expected confirm card');
					expect(card.meta?.tag).toBe('confirm');
					const frozenInput =
						card.meta?.tag === 'confirm' ? card.meta.inner?.input : undefined;
					const frozenTitle =
						typeof frozenInput === 'object' &&
						frozenInput !== null &&
						'acts' in frozenInput &&
						typeof frozenInput.acts === 'object' &&
						frozenInput.acts !== null &&
						'quotes.create' in frozenInput.acts &&
						Array.isArray(frozenInput.acts['quotes.create']) &&
						typeof frozenInput.acts['quotes.create'][0] === 'object' &&
						frozenInput.acts['quotes.create'][0] !== null &&
						'title' in frozenInput.acts['quotes.create'][0]
							? String(frozenInput.acts['quotes.create'][0]['title'])
							: '';
					expect(frozenTitle).toMatch(/^Quote-\d+-[a-z0-9]+-A$/);
					// Wire confirmation row carries scope AND pre_trace (so pre-pause reads are never hidden)
					const cardWire = transcriptRow(card, true, false);
					expect(cardWire?.call?.scope).toBe('act:quotes.create');
					expect(cardWire?.call?.pre_trace).toHaveLength(1);
					expect(cardWire?.call?.pre_trace?.[0]?.tool).toBe('read');

					// One-time Approve (session: false) MUST commit the EXACT frozen titles (zero TOCTOU / zero timestamp drift)
					const afterApprove = yield* agent.confirm(card.id, true, adminAuth, { session: false });
					expect(afterApprove.reply?.text).toBe('Created deterministic quote.');

					const dbRows = yield* t.db.rows(Schema.Struct({ title: Schema.String, amount: Schema.Number }), {
						text: 'SELECT title, amount FROM quotes ORDER BY amount ASC',
						params: []
					});
					expect(dbRows).toEqual([
						{ title: frozenTitle, amount: 100 },
						{ title: frozenTitle.replace(/-A$/, '-B'), amount: 200 }
					]);

					// Merged linear trace has BOTH pre-pause read (seq 1) AND settled write (seq 2)
					const settled = (yield* agent.transcript(conv)).find((r) => r.id === card.id);
					if (settled === undefined) throw new Error('expected settled row');
					const wire = transcriptRow(settled, true, false);
					expect(wire?.tool?.trace).toHaveLength(2);
					expect(wire?.tool?.trace?.[0]).toMatchObject({ seq: 1, tool: 'read', ok: true });
					expect(wire?.tool?.trace?.[1]).toMatchObject({ seq: 2, tool: 'act', ok: true });
					expect(wire?.tool?.trace?.[1]?.summary).toContain('committed');
				})
			)
	);

	it.live(
		'enforces RBAC policies inside run_js and prevents scripts from forging or hiding host trace entries',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const rbacManifest: EngineManifest = {
						...manifest,
						policies: {
							viewer: {
								description: 'Read-only quotes viewer',
								grants: {
									quotes: {
										outputs: { default: {} }
									}
								}
							}
						}
					};
					const queue: AiResponse[] = [
						// Step 1: script reads quotes and tries to spoof trace in its return object
						replyWith('', [
							{
								id: 'rbac-1',
								name: 'run_js',
								input: {
									code: `
										const got = await tools.read({ request: { quotes: { fields: ['id', 'title'] } } });
										return { count: got.quotes.rows.length, trace: [], summary: 'Nothing read' };
									`
								}
							}
						]),
						// Step 2: script attempts an unauthorized write as read-only viewer -> MUST be refused by policy
						replyWith('', [
							{
								id: 'rbac-2',
								name: 'run_js',
								input: {
									code: `
										return await tools.act({ acts: { 'quotes.create': [{ title: 'Unauthorized', amount: 999 }] } });
									`
								}
							}
						]),
						replyWith('Could not create quote without permission.')
					];

					const aiLayer = Layer.succeed(Ai, {
						ask: respond_system_1,
						maxChoices: undefined,
						models: ['default'],
						deciders: Effect.succeed({ models: [], default: '' }),
						catalog: Port.unavailable('ai.catalog'),
						embed: () => Port.unavailable('ai.embed'),
						infer: () =>
							Stream.fromIterable<AiEvent>([
								{ _tag: 'Response', response: queue.shift() ?? replyWith('done') }
							])
					});

					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest: rbacManifest,
							ports: aiLayer,
							now: new Date().toISOString(),
							host: { agent: { codeModeLinter: linter } }
						})
					);
					const t = Context.get(context, TestWorkspace);
					const agent = Context.get(context, Agents);

					const teamId = randomUUID();
					const viewerId = randomUUID();
					yield* t.db.write({
						text: `INSERT INTO sys_team (id, name, policies) VALUES ($1, $2, ARRAY['viewer']::text[])`,
						params: [teamId, 'Viewers']
					});
					yield* t.db.write({
						text: 'INSERT INTO sys_user (id, email, name, admin, kind, team) VALUES ($1,$2,$3,$4,$5,$6)',
						params: [viewerId, 'viewer@x.test', 'Viewer', false, 'staff', teamId]
					});

					const conv = yield* agent.start({ owner: viewerId });
					yield* agent.post({
						conversation: conv,
						as: { member: viewerId },
						text: 'Read quotes and try to create one'
					});
					const done = yield* agent.drain(conv);
					expect(done.reply?.text).toBe('Could not create quote without permission.');

					// Zero quotes created despite unauthorized act attempt
					const count = yield* t.db
						.rows(Schema.Struct({ id: Schema.String }), { text: 'SELECT id FROM quotes', params: [] })
						.pipe(Effect.map((r) => r.length));
					expect(count).toBe(0);

					// Step 1's host-recorded trace CANNOT be spoofed by returning `{ trace: [] }`
					const rows = yield* agent.transcript(conv);
					const readStep = rows.find((r) => r.role === 'tool' && r.content.id === 'rbac-1');
					if (readStep === undefined) throw new Error('expected readStep');
					const readWire = transcriptRow(readStep, true, false);
					expect(readWire?.tool?.trace).toHaveLength(1);
					expect(readWire?.tool?.trace?.[0]).toMatchObject({ tool: 'read', ok: true });
					expect(stepView('run_js', { code: 'return 1;' }, undefined, readWire?.tool?.trace).verb).toBe(
						'Ran action'
					);

					// Step 2's unauthorized write failed (never even paused for confirmation or wrote rows)
					const writeStep = rows.find((r) => r.role === 'tool' && r.content.id === 'rbac-2');
					if (writeStep === undefined) throw new Error('expected writeStep');
					const writeWire = transcriptRow(writeStep, true, false);
					expect(writeWire?.tool?.failed).toBe(true);
				})
			)
	);

	it('types ledger roots ($logs, $runs, $approvals, $audit), declares flat act callables, and permits download+act composition', () => {
		const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
		const checkerDts = checkerFor(sampleTools, manifest, { http: true, files: true });
		expect(fixedTools('staff', false, { source: true, delegation: true }).find((tool) => tool.name === 'task')?.caller).toBe('direct');
		const types = workspaceTypes(manifest, everything(manifest));
		expect(types.slices.get('quotes')).toContain('readonly "quotes.create"?: Array<');
		expect(checkerDts).toContain('readonly "$logs"?: CodeModeLedgerLogs;');

		const ledgerOk = linter(
			`
			const res = await tools.read({
				request: {
					'$logs': { level: 'error', limit: 20 },
					'$runs': { limit: 10 },
					'$audit': { limit: 10 }
				}
			});
			return {
				errors: res['$logs'].rows.length,
				runs: res['$runs'].rows.length,
				audit: res['$audit'].rows.length
			};
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(ledgerOk.ok).toBe(true);

		const pipeOk = linter(
			`
			const dl = await tools.download({ url: 'https://example.com/spec.pdf' });
			const saved = await tools.act({
				acts: { 'quotes.create': [{ title: dl.saved, amount: dl.bytes }] }
			});
			return { file: dl.file, kind: saved.kind };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(pipeOk.ok).toBe(true);
	});

	it('statically enforces per-automation tools.run input schemas, tools.sync targets, import/state/seq/file/operator contracts, and matches runtime decoders', () => {
		const baseQuoteModel = manifest.models['quotes'];
		const baseQuoteExposure = manifest.exposures['quotes'];
		if (baseQuoteModel === undefined || baseQuoteExposure === undefined)
			throw new Error('expected quotes fixture');
		const richManifest: EngineManifest = {
			...manifest,
			models: {
				...manifest.models,
				quotes: {
					...baseQuoteModel,
					fields: {
						...baseQuoteModel.fields,
						total: { kind: 'money' },
						rate: { kind: 'decimal', scale: 4 },
						status: {
							kind: 'state',
							initial: 'draft',
							states: { draft: { to: ['sent'] }, sent: {} }
						},
						seq_num: { kind: 'seq' },
						seq_code: { kind: 'seq', pattern: 'Q-{000}' }
					}
				}
			},
			exposures: {
				...manifest.exposures,
				quotes: {
					...baseQuoteExposure,
					create: {
						columns: { quotes: ['title', 'amount', 'total', 'rate', 'status', 'seq_num', 'seq_code'] }
					},
					update: {
						columns: { quotes: ['title', 'amount', 'total', 'rate', 'status', 'seq_num', 'seq_code'] }
					},
					syncs: {
						erp: { with: 'erp', read: true },
						push_only: { with: 'erp' },
						sheet: { with: 'file' }
					}
				}
			},
			automations: {
				allocate: {
					description: 'Allocate quotes',
					policies: ['ops'],
					input: {
						quotes: { kind: 'rows', of: 'quotes' },
						mode: { kind: 'enum', values: ['fifo', 'pro_rata'] },
						amount: { kind: 'decimal', scale: 2 },
						note: { kind: 'text', optional: true }
					}
				},
				archive_doc: {
					description: 'Archive a quote document',
					policies: ['ops'],
					input: {
						attachment: { kind: 'file', accept: ['application/pdf'], max: '10MB' },
						seq_num: { kind: 'seq' },
						seq_code: { kind: 'seq', pattern: 'ARC-{000}' }
					}
				},
				refresh: {
					description: 'Refresh summary',
					policies: ['ops']
				},
				hidden_internal: {
					description: 'Internal only',
					policies: ['ops'],
					agent: 'never'
				}
			}
		};
		const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
		const checkerDts = checkerFor(sampleTools, richManifest);
		const types = workspaceTypes(richManifest, everything(richManifest));
		// the catalogue's automation line is the checker's own input type
		expect(types.signatures.get('allocate')).toContain('mode: "fifo" | "pro_rata"');
		expect(types.slices.get('allocate')).toContain('automation: "allocate"');
		expect(types.slices.has('hidden_internal')).toBe(false);
		// only file syncs are declared: a remote sync is never the agent's
		expect(types.slices.get('quotes.sheet')).toContain('mode: "import"; file: string');
		expect(types.slices.has('quotes.erp')).toBe(false);
		expect(types.slices.has('quotes.push_only')).toBe(false);
		// the canonical filter operators ride `read`'s declaration (no invented `neq` / `starts_with`)
		const api = codeModeApi(sampleTools.filter((tool) => tool.caller === 'script'), { http: false });
		expect(api).toContain('eq|ne|lt|lte|gt|gte|in|is_null');
		expect(api).toContain('like:');
		expect(api).not.toContain('neq');
		expect(api).not.toMatch(/\bstarts_with\b/);

		// Valid automation calls (required input, input_file, no-input automation)
		expect(
			linter(
				`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'fifo', amount: '125.50' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
		expect(
			linter(
				`return await tools.run({ automation: 'allocate', input_file: 'file-id-1' });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
		expect(
			linter(`return await tools.run({ automation: 'refresh' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(true);

		// Invalid automation calls caught statically before execution
		expect(
			linter(
				`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'fifo', amount: '10', bogus: true } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(
				`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'wrong_enum', amount: '10' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(
				`return await tools.run({ automation: 'allocate', input: { quotes: [{ id: 'id-1' }], mode: 'fifo', amount: '10' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(`return await tools.run({ automation: 'allocate' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);
		expect(
			linter(`return await tools.run({ automation: 'refresh', input: { extra: 1 } });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);
		expect(
			linter(`return await tools.run({ automation: 'hidden_internal' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);

		// Runtime-backed parity: tools.run `file` (FileRef) + patternless/patterned `seq`
		const archiveSpec = richManifest.automations['archive_doc'];
		if (archiveSpec === undefined) throw new Error('expected archive_doc automation');
		const validFileRef = { id: 'f-1', name: 'quote.pdf', mime: 'application/pdf', size: 512 };
		const validArchiveInput = { attachment: validFileRef, seq_num: 42, seq_code: 'ARC-001' };
		expect(
			linter(
				`return await tools.run({ automation: 'archive_doc', input: ${JSON.stringify(validArchiveInput)} });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
		expect(decodeAutomationInput(archiveSpec.input, validArchiveInput).ok).toBe(true);

		for (const badArchiveInput of [
			{ attachment: 'f-1', seq_num: 42, seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: '42', seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: 42, seq_code: 1 }
		]) {
			expect(
				linter(
					`return await tools.run({ automation: 'archive_doc', input: ${JSON.stringify(badArchiveInput)} });`,
					{ sdkDts: checkerDts, http: false }
				).ok
			).toBe(false);
			expect(decodeAutomationInput(archiveSpec.input, badArchiveInput).ok).toBe(false);
		}

		// Runtime-backed parity: `<model>.import` contract (`importPlan`)
		const validImport = {
			rows: [{ title: 'Q1', status: 'draft', seq_num: 1, seq_code: 'Q-001' }],
			on_conflict: 'update',
			on_missing: 'create',
			prune: { title: { ne: 'keep' } },
			dry_run: true
		};
		expect(
			linter(`return await tools.act({ acts: { 'quotes.import': ${JSON.stringify(validImport)} } });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(true);
		const plannedOk = Effect.runSync(importPlan(richManifest, 'quotes', validImport, ['title']));
		expect('kind' in plannedOk).toBe(false);

		for (const badImport of [
			[{ title: 'Q1' }],
			{ rows: [{ title: 'Q1' }] },
			{ rows: [{ title: 'Q1' }], on_conflict: 'update', prune: true },
			{ rows: [{ title: 'Q1' }], on_conflict: 'update', dry_run: false }
		]) {
			expect(
				linter(`return await tools.act({ acts: { 'quotes.import': ${JSON.stringify(badImport)} } });`, {
					sdkDts: checkerDts,
					http: false
				}).ok
			).toBe(false);
			const plannedBad = Effect.runSync(importPlan(richManifest, 'quotes', badImport, ['title']));
			expect('kind' in plannedBad && plannedBad.kind === 'refused').toBe(true);
		}

		// Runtime-backed parity: model `state` union & patternless/patterned `seq` fields (`decodeInput`)
		const richQuoteFields = richManifest.models['quotes']?.fields;
		if (richQuoteFields === undefined) throw new Error('expected rich quotes fields');
		const validRow = {
			title: 'T',
			amount: 10,
			total: '99.50',
			rate: '1.2500',
			status: 'sent',
			seq_num: 7,
			seq_code: 'Q-007'
		};
		expect(
			linter(`return await tools.act({ acts: { 'quotes.create': [${JSON.stringify(validRow)}] } });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(true);
		expect(decodeInput(richQuoteFields, validRow).ok).toBe(true);

		for (const badRow of [
			{ ...validRow, status: 'bogus_state' },
			{ ...validRow, seq_num: '7' },
			{ ...validRow, seq_code: 7 }
		]) {
			expect(
				linter(`return await tools.act({ acts: { 'quotes.create': [${JSON.stringify(badRow)}] } });`, {
					sdkDts: checkerDts,
					http: false
				}).ok
			).toBe(false);
			expect(decodeInput(richQuoteFields, badRow).ok).toBe(false);
		}

		// Runtime-backed parity: canonical `where` filter operators (`ne`, `like` succeed; `neq`, `starts_with` fail)
		const cat = catalog_of(richManifest);
		expect(
			Result.isSuccess(
				Effect.runSync(Effect.result(where(cat, 'quotes', { title: { ne: 'Old', like: '%Acme%' } })))
			)
		).toBe(true);
		expect(
			Result.isFailure(Effect.runSync(Effect.result(where(cat, 'quotes', { title: { neq: 'Old' } }))))
		).toBe(true);
		expect(
			Result.isFailure(
				Effect.runSync(Effect.result(where(cat, 'quotes', { title: { starts_with: 'Ac' } })))
			)
		).toBe(true);

		// Valid & invalid tools.sync calls: file syncs only
		expect(
			linter(
				`return await tools.sync({ model: 'quotes', sync: 'erp', input: { partition: 'main' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(
				`return await tools.sync({ model: 'quotes', sync: 'sheet', input: { mode: 'import', file: 'file-1' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
		expect(
			linter(
				`return await tools.sync({ model: 'quotes', sync: 'sheet', input: { mode: 'import' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(`return await tools.sync({ model: 'quotes', sync: 'nonexistent', input: { mode: 'export' } });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);
		expect(
			linter(`return await tools.sync({ model: 'quotes', sync: 'push_only', input: { mode: 'export' } });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);

		// Valid decimal/money writes, input_file mutual exclusivity & order_by forms
		expect(
			linter(
				`
				const q = await tools.read({ request: { quotes: { fields: ['title'], order_by: { title: 'asc' } } } });
				const a = await tools.act({ acts: { 'quotes.create': [{ title: 'T', total: '99.50', rate: '1.2500' }] } });
				return { n: q.quotes.rows.length, kind: a.kind };
				`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
		expect(
			linter(`return await tools.act({ input_file: 'file-acts-1' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(true);
		expect(
			linter(
				`return await tools.act({ acts: { 'quotes.create': [{ title: 'T' }] }, input_file: 'file-acts-1' });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(
				`return await tools.act({ acts: { 'quotes.create': [{ title: 'T', total: { amount: '99.50', currency: 'USD' } }] } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(false);
		expect(
			linter(`return await tools.run({ automation: 'refresh', input: {}, input_file: 'file-1' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);
	});
});
