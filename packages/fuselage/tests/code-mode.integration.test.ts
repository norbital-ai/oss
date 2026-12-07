// Code Mode v1 unit & integration tests:
// - TypeScript + AST static analysis of generated scripts before isolate execution
// - Post-execution result static linting (size, schema preview, empty return, bloated cell)
// - Minimal direct tool surface (`run_js` + `workspace_*`) vs full v2 baseline
// - Pause-and-ask permission from inside `run_js` + session-scoped "allow similar" grants
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import type { AiEvent, AiRequest, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import { exposed } from '../src/engine/access/authority.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import {
	buildSdkDeclarations,
	CODE_MODE_DIRECT_TOOLS,
	CODE_MODE_SCRIPT_EXCLUDED,
	expandPermissionScope,
	formatCodeModeFailure,
	formatCodeModeSuccess,
	lintCodeModeResult,
	permissionScopeOf,
	permissionScopesOf,
	scopeMatches
} from '../src/engine/agent/code-mode-lint.ts';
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

describe('code-mode static script & result linter', () => {
	const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
	const { checkerDts } = buildSdkDeclarations(sampleTools, { http: false, hasFiles: true });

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

		const badCatch = linter(`try { await tools.describe_workspace(); } catch {} return { ok: true };`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(badCatch.ok).toBe(false);
		if (!badCatch.ok)
			expect(badCatch.diagnostics.some((d) => d.code === 'code-mode/no-empty-catch')).toBe(true);

		// OpenCode semantics: log-only and implicit final expression scripts are valid; silent declaration-only scripts fail
		const logOnly = linter(`const x = await tools.describe_workspace(); console.log(x);`, {
			sdkDts: checkerDts,
			http: false
		});
		expect(logOnly.ok).toBe(true);

		const implicitFinal = linter(`const x = await tools.describe_workspace(); ({ length: x.length });`, {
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

		// File-editing tools are explicit direct tools only and must never appear on `tools.*` inside `run_js`.
		const fakeTools = [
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
			'workspace_test',
			'read',
			'act'
		].map((name) => ({
			name,
			description: `${name} tool`,
			input: { type: 'object', properties: {} },
			behavior: {}
		}));
		const sdk = buildSdkDeclarations(fakeTools);
		for (const editTool of [
			'workspace_write',
			'workspace_edit',
			'workspace_patch',
			'workspace_move'
		]) {
			expect(CODE_MODE_DIRECT_TOOLS.has(editTool)).toBe(true);
			expect(CODE_MODE_SCRIPT_EXCLUDED.has(editTool)).toBe(true);
			expect(sdk.checkerDts).not.toContain(`readonly ${editTool}:`);
			expect(sdk.promptSummary).not.toContain(`tools.${editTool}(`);
		}
		for (const readTool of [
			'workspace_read',
			'workspace_grep',
			'workspace_glob',
			'workspace_list_dir',
			'workspace_lang'
		]) {
			expect(CODE_MODE_DIRECT_TOOLS.has(readTool)).toBe(true);
			expect(CODE_MODE_SCRIPT_EXCLUDED.has(readTool)).toBe(false);
			expect(sdk.checkerDts).toContain(`readonly ${readTool}:`);
		}
		for (const scriptOnly of ['workspace_diagnose', 'workspace_test', 'read', 'act']) {
			expect(CODE_MODE_DIRECT_TOOLS.has(scriptOnly)).toBe(false);
			expect(CODE_MODE_SCRIPT_EXCLUDED.has(scriptOnly)).toBe(false);
			expect(sdk.checkerDts).toContain(`readonly ${scriptOnly}:`);
		}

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

	it('lints oversized results, empty returns, bloated cells, and derives tight permission scopes', () => {
		const empty = lintCodeModeResult(null);
		expect(empty.ok).toBe(false);

		const huge = lintCodeModeResult(
			Array.from({ length: 300 }, (_, i) => ({
				id: `row-${i}`,
				blob: 'x'.repeat(200)
			}))
		);
		expect(huge.ok).toBe(false);
		if (!huge.ok) {
			expect(huge.diagnostics.some((d) => d.code === 'result/oversized-payload')).toBe(true);
			expect(huge.preview).toBeTruthy();
		}

		const bloated = lintCodeModeResult({ summary: 'ok', raw: 'a'.repeat(10_000) });
		expect(bloated.ok).toBe(true);
		if (bloated.ok) {
			expect(bloated.warnings.some((w) => w.code === 'result/bloated-cell')).toBe(true);
		}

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
	});

	it('enforces manifest-strict model names, field names, and callable shapes at static lint time', () => {
		const strict = buildSdkDeclarations(sampleTools, { manifest, http: false, hasFiles: true });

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
			{ sdkDts: strict.checkerDts, http: false }
		);
		expect(ok.ok).toBe(true);

		// Hallucinated model name rejected before execution
		const badModel = linter(
			`const got = await tools.read({ request: { ghost_quotes: { limit: 5 } } }); return got;`,
			{ sdkDts: strict.checkerDts, http: false }
		);
		expect(badModel.ok).toBe(false);

		// Hallucinated field name rejected before execution
		const badField = linter(
			`const got = await tools.read({ request: { quotes: { fields: ['nonexistent_col'] } } }); return got;`,
			{ sdkDts: strict.checkerDts, http: false }
		);
		expect(badField.ok).toBe(false);

		// Hallucinated callable name rejected before execution
		const badCallable = linter(
			`return await tools.act({ acts: { 'quote.create': [{ title: 'Oops singular' }] } });`,
			{ sdkDts: strict.checkerDts, http: false }
		);
		expect(badCallable.ok).toBe(false);

		// Wrong update payload (flat row instead of { target, set }) rejected before execution
		const badUpdateShape = linter(
			`return await tools.act({ acts: { 'quotes.update': [{ id: 'q1', title: 'Flat wrong' }] } });`,
			{ sdkDts: strict.checkerDts, http: false }
		);
		expect(badUpdateShape.ok).toBe(false);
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
		const { checkerDts, promptSummary } = buildSdkDeclarations(sampleTools, {
			manifest: multiFileManifest
		});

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
		expect(promptSummary).toContain('NEVER inverse/many relation names');
		expect(promptSummary).toContain('use `status`, NOT `state`');
		expect(promptSummary).toContain('crops: [[left, top, right, bottom]]');
		expect(promptSummary).toContain('SINGLE `tools.read');
	});

	it('narrows tools.workspace_read return type by unpaged vs paged input overloads', () => {
		const wsTools = [
			...sampleTools,
			{
				name: 'workspace_read',
				description: 'Read a workspace source file or directory.',
				input: {
					type: 'object',
					required: ['path'],
					properties: {
						path: { type: 'string' },
						offset: { type: 'integer' },
						limit: { type: 'integer' }
					}
				},
				behavior: { pure: true, data: true }
			}
		] as const;
		const { checkerDts } = buildSdkDeclarations(wsTools, { manifest });

		// Unpaged workspace_read narrows to { path, content, lines } — accessing .content passes TS without casts
		const unpaged = linter(
			`
			const [a, b] = await Promise.all([
				tools.workspace_read({ path: "src/a.ts" }),
				tools.workspace_read({ path: "src/b.ts" })
			]);
			return { a: a.content, b: b.content, lines: a.lines + b.lines };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(unpaged.ok).toBe(true);

		// Paged workspace_read returns string
		const paged = linter(
			`
			const chunk = await tools.workspace_read({ path: "src/a.ts", offset: 10, limit: 20 });
			return { snippet: chunk.slice(0, 100) };
			`,
			{ sdkDts: checkerDts, http: false }
		);
		expect(paged.ok).toBe(true);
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
		const { checkerDts } = buildSdkDeclarations(sampleTools, { manifest: relManifest });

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
			return { projects: r.projects.rows.length, agg: r.companies.aggregate };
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
		const fkDts = buildSdkDeclarations(sampleTools, { manifest: fkAllManifest }).checkerDts;
		const exposedChanges = exposed(fkAllManifest, 'changes', 'changes', 'changes', 'default');
		expect(exposedChanges).toContain('finding_id');
		expect(
			linter(
				`const r = await tools.read({ request: { changes: { fields: ${JSON.stringify(exposedChanges)}, limit: 10 } } }); return { n: r.changes.rows.length, fk: r.changes.rows[0]?.finding_id };`,
				{ sdkDts: fkDts, http: false }
			).ok
		).toBe(true);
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

					// Verify direct tool surface in request 0 is ONLY CODE_MODE_DIRECT_TOOLS
					const offeredNames = (seenRequests[0]?.tools ?? []).map((tool) => tool.name);
					expect(offeredNames.length).toBeGreaterThan(0);
					for (const name of offeredNames) {
						expect(CODE_MODE_DIRECT_TOOLS.has(name)).toBe(true);
					}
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

	it('types ledger roots ($logs, $runs, $approvals, $audit), exposes flat act callables in promptSummary, and permits download+act composition', () => {
		const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
		const { checkerDts, promptSummary } = buildSdkDeclarations(sampleTools, {
			manifest,
			http: true,
			hasFiles: true
		});
		expect(CODE_MODE_DIRECT_TOOLS.has('task')).toBe(true);
		expect(promptSummary).toContain('quotes.create');
		expect(promptSummary).toContain('"$logs"');
		expect(promptSummary).toContain('dl.file');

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

	it('statically enforces per-automation tools.run input schemas, tools.sync targets, decimal/money act writes, and exposes full signatures in promptSummary', () => {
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
						rate: { kind: 'decimal', scale: 4 }
					}
				}
			},
			exposures: {
				...manifest.exposures,
				quotes: {
					...baseQuoteExposure,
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
		const { checkerDts, promptSummary } = buildSdkDeclarations(sampleTools, {
			manifest: richManifest,
			http: false,
			hasFiles: true
		});

		expect(promptSummary).toContain('allocate(');
		expect(promptSummary).toContain('"fifo" | "pro_rata"');
		expect(promptSummary).toContain('quotes.erp(remote)');
		expect(promptSummary).toContain('quotes.sheet(file)');
		expect(promptSummary).not.toContain('quotes.push_only');
		expect(promptSummary).not.toContain('hidden_internal');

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

		// Valid & invalid tools.sync calls
		expect(
			linter(
				`return await tools.sync({ model: 'quotes', sync: 'erp', input: { partition: 'main' } });`,
				{ sdkDts: checkerDts, http: false }
			).ok
		).toBe(true);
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
			linter(`return await tools.sync({ model: 'quotes', sync: 'nonexistent' });`, {
				sdkDts: checkerDts,
				http: false
			}).ok
		).toBe(false);
		expect(
			linter(`return await tools.sync({ model: 'quotes', sync: 'push_only' });`, {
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
