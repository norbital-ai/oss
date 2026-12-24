// Code Mode v1 unit & integration tests:
// - TypeScript + AST static analysis of generated scripts before isolate execution
// - Post-execution result lint (empty return, non-finite numbers, nested errors; size is the transcript's bound)
// - Each tool in one place: direct tools in `tools[]`, script tools in the Code Mode API
// - Pause-and-ask permission from inside `run_js` + session-scoped "allow similar" grants
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result, Schema, Stream } from 'effect';
import { where } from '@norbital-ai/store';
import type { AiEvent, AiRequest, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import type { TypingError } from '@norbital-ai/host-api/node';
import { exposed } from '../src/engine/access/authority.ts';
import { catalog_of } from '../src/engine/access/pred.ts';
import { decodeAutomationInput, decodeInput } from '../src/engine/callables/decode.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { layered, type EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { importPlan } from '../src/engine/write/import.ts';
import {
	automationSignatures,
	buildCodeModeScopeDts,
	inputType,
	type WorkspaceScope
} from '../src/engine/agent/code-mode-scope.ts';
import { codeModeApi } from '../src/engine/agent/code-mode-sdk.ts';
import {
	formatCodeModeFailure,
	formatCodeModeSuccess,
	resultWarnings
} from '../src/engine/agent/code-mode-result.ts';
import {
	expandPermissionScope,
	permissionScopeOf,
	permissionScopesOf,
	scopeMatches
} from '../src/engine/agent/permission-scope.ts';
import { LayerRequestSchema } from '../src/protocol/read-request.ts';
import { sessionScoped } from '../src/protocol/schema.ts';
import type { AgentTool } from '../src/engine/agent/tools/types.ts';
import {
	explainInputBlockCollision,
	parseInputBlocks
} from '../src/engine/agent/code-mode-input-blocks.ts';
import { hiddenEditToolsForModel, usesPatchModel } from '../src/engine/agent/model-policy.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { stepView } from '../src/shell/agent/steps.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import {
	fullModules,
	OSS_MODULES,
	scriptChecker,
	scriptWorkspace
} from './support/script-checker.ts';

import { shop } from './support/shop.ts';

const checker = scriptChecker();
const FULL_MODULES = fullModules();
/** Every script and type below is asked twice, over the small type file and over the full declarations: one answer. */
const bothTypes = async <A>(
	ask: (modules: string) => Effect.Effect<{ readonly answer: A }, TypingError>
) => {
	expect(existsSync(join(OSS_MODULES, '@norbital-ai/fuselage/build/script-types.d.ts'))).toBe(true);
	const { answer } = await Effect.runPromise(ask(OSS_MODULES));
	expect(answer).toEqual((await Effect.runPromise(ask(FULL_MODULES))).answer);
	return answer;
};

/** A manifest with every output, write, automation and file sync in reach, its system models' included. */
const everything = (manifest: EngineManifest): WorkspaceScope => ({
	outputs: (model) => Object.keys(layered(manifest).exposures[model]?.outputs ?? {}),
	writable: (model, verb, path) => new Set(layered(manifest).exposures[model]?.[verb]?.columns[path] ?? []),
	acts: new Set(
		Object.entries(layered(manifest).exposures).flatMap(([model, exposure]) => [
			...(exposure.create === undefined ? [] : [`${model}.create`, `${model}.import`]),
			...(exposure.update === undefined ? [] : [`${model}.update`]),
			...(exposure.delete === undefined ? [] : [`${model}.delete`])
		])
	),
	automations: new Set(Object.keys(manifest.automations ?? {})),
	syncs: new Map(
		Object.entries(manifest.exposures).flatMap(([model, exposure]) =>
			Object.entries(exposure.syncs ?? {}).flatMap(([sync, entry]) =>
				entry.with === 'file' ? [[`${model}.${sync}`, ['import'] as const] as const] : []
			)
		)
	),
	admin: true,
	settings: 'workspace'
});

type ScopeSpec = {
	readonly scopeDts: string;
	readonly manifest: EngineManifest | undefined;
	readonly tenant: string;
};

/** The scope an actor's scripts are checked in, and the manifest its names are written from. */
const scopeFor = (
	tools: readonly AgentTool[],
	m?: EngineManifest,
	options: {
		readonly http: boolean;
		readonly files: boolean;
		readonly ledgers?: readonly string[];
	} = { http: false, files: true },
	tenant = 'code-mode-test'
): ScopeSpec => ({
	scopeDts: buildCodeModeScopeDts(
		m === undefined ? undefined : { manifest: m, scope: everything(m) },
		tools.filter((tool) => tool.caller !== 'direct'),
		{ ledgers: ['$runs', '$approvals', '$logs', '$audit'], ...options }
	),
	manifest: m,
	tenant
});

const lintScript = async (
	code: string,
	spec: ScopeSpec,
	options: {
		readonly http: boolean;
		readonly allowMultiMutation?: boolean;
		readonly inputNames?: readonly string[];
		readonly prependScopeDts?: string;
		readonly appendScopeDts?: string;
	} = { http: false }
) => {
	const service = await Effect.runPromise(checker);
	const scopeDts = `${options.prependScopeDts ?? ''}${spec.scopeDts}${options.appendScopeDts ?? ''}`;
	return bothTypes((modules) =>
		service.check(scriptWorkspace(spec.tenant, spec.manifest, modules), {
			code,
			scopeDts,
			http: options.http,
			...(options.allowMultiMutation === undefined ? {} : { allowMultiMutation: options.allowMultiMutation }),
			...(options.inputNames === undefined ? {} : { inputNames: options.inputNames })
		})
	);
};

/** What one call takes, as `describe_workspace` shows it; undefined for a call this scope does not hold. */
const inputOf = async (
	tools: readonly AgentTool[],
	m: EngineManifest,
	path: string,
	tenant = 'code-mode-describe'
): Promise<string | undefined> => {
	const scripted = tools.filter((tool) => tool.caller === 'script'),
		type = inputType(path, everything(m), scripted);
	if (type === undefined) return undefined;
	const spec = scopeFor(tools, m, { http: true, files: true }, tenant),
		service = await Effect.runPromise(checker);
	const answer = await bothTypes((modules) =>
		service.describe(scriptWorkspace(tenant, m, modules), {
			preamble: spec.scopeDts,
			expressions: [type.shown]
		})
	);
	const shown = answer[0];
	if (shown?.ok !== true) throw new Error(`${path}: ${shown?.error}`);
	return shown.type;
};

describe('code-mode static script & result linter', () => {
	const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
	const defaultScope = () => scopeFor(sampleTools, manifest, { http: false, files: true }, 'cm-default');

	it('transpiles valid TypeScript code-mode scripts and allows cursor pagination', async () => {
		const res = await lintScript(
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
			defaultScope(),
			{ http: false }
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
		expect(api).toMatch(/look_up\(input: \{ q: string \}\): Promise<\{ results: /);
		expect(api).not.toMatch(/\b(any|unknown)\b/);
		expect(api).not.toContain('CodeModeRead');
		expect(api).not.toContain('CodeModeLedger');
	});

	it('leaves a long host input to describe_workspace where the turn holds it', () => {
		const steps = Array.from({ length: 30 }, (_, i) => `step_${i}`);
		const tool = {
			name: 'browser',
			description: 'Opens a page.',
			input: { type: 'object', properties: { steps: { type: 'array', items: { enum: steps } } } }
		};
		expect(codeModeApi([tool], { http: false })).toContain('"step_29"');
		expect(codeModeApi([tool], { http: false, described: true })).toContain(
			"browser(input?: Input /* describe_workspace 'tools.browser' */): Promise<Json>;"
		);
	});

	it('refuses http() before running when its run_js call did not enable HTTP', async () => {
		const granted = scopeFor(sampleTools, manifest, { http: true, files: true }, 'cm-http');
		const code = `const r = await http({ url: 'https://example.com' }); return r.status;`;
		const off = await lintScript(code, granted, { http: false });
		expect(!off.ok && off.diagnostics.some((d) => d.code === 'code-mode/http-not-enabled')).toBe(true);
		expect((await lintScript(code, granted, { http: true })).ok).toBe(true);
	});

	it("holds only the API to its types: a script's own untyped values run as written", async () => {
		const spec = defaultScope();
		const loose = await lintScript(
			`const out = {}; out.count = 1; const v: unknown = JSON.parse('{"n":1}'); const vals: unknown[] = [1, 2]; let sum = 0; for (const x of vals) sum = sum + x; return { out, n: v.n, sum };`,
			spec,
			{ http: false }
		);
		expect(loose.ok).toBe(true);
		// arithmetic over the script's own mixed literals runs as written; a string the API returns is still held
		const pairs = await lintScript(
			`const top = [['a', 14.5], ['b', 12]]; const shares = top.map(([n, v]) => ({ n, share: v / 26.5 })); const sum = top.reduce((a, [, v]) => a + v, 0); return { shares, sum };`,
			spec,
			{ http: false }
		);
		expect(pairs.ok).toBe(true);
		const text = await lintScript(
			`const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); return r.quotes.rows.map((q) => q.title * 2);`,
			spec,
			{ http: false }
		);
		expect(!text.ok && text.diagnostics.some((d) => d.code === 'TS2362')).toBe(true);
		// spreading the script's own untyped value runs as written; spreading a number the API returns is still held
		const spread = await lintScript(
			`const byClass = {}; for (const n of [1, 2]) byClass[n] ??= { n, dates: new Set() }; return Object.entries(byClass).map(([k, v]) => ({ k, ...v, dates: [...v.dates] }));`,
			spec,
			{ http: false }
		);
		expect(spread.ok ? [] : spread.diagnostics).toEqual([]);
		const number = await lintScript(
			`const r = await tools.read({ request: { quotes: { fields: ['amount'] } } }); return r.quotes.rows.map((q) => ({ ...q.amount }));`,
			spec,
			{ http: false }
		);
		expect(!number.ok && number.diagnostics.some((d) => d.code === 'TS2698')).toBe(true);
		// a variable named `input` redeclares the script's own input: one refusal says so, not the errors that follow
		const shadowed = await lintScript(`const input = JSON.parse('{"a":1}'); return input.a;`, spec, {
			http: false
		});
		expect(!shadowed.ok && shadowed.diagnostics).toEqual([
			expect.objectContaining({
				code: 'TS2300',
				message: expect.stringContaining('call your variable something else')
			})
		]);
		const wrong = await lintScript(`return await tools.read({ request: { quotes: { limit: 'ten' } } });`, spec, {
			http: false
		});
		expect(wrong.ok).toBe(false);
		// a root named for its meaning, not a model, is refused naming that root
		const aliased = await lintScript(
			`return await tools.read({ request: { quotes: { aggregate: { count: true } }, pending: { fields: ['id'], limit: 1 } } });`,
			spec,
			{ http: false }
		);
		expect(!aliased.ok && aliased.diagnostics.some((d) => d.message.includes("'pending' is no model"))).toBe(true);
		// a request declared apart from its call is held as written; one the script changes later widens, and the refusal
		// says how to keep it
		const kept = await lintScript(
			`const req = { quotes: { fields: ['title'] } }; return await tools.read({ request: req });`,
			spec,
			{ http: false }
		);
		expect(kept).toMatchObject({ ok: true, js: expect.not.stringContaining('as const') });
		const apart = await lintScript(
			`const fields = ['title']; fields.push('amount'); return await tools.read({ request: { quotes: { fields } } });`,
			spec,
			{ http: false }
		);
		expect(!apart.ok && apart.diagnostics.some((d) => d.message.includes('declared apart from its call'))).toBe(true);
		// a field a run row lacks is no widened literal: its refusal names the row's fields and nothing more
		const missing = await lintScript(
			`const r = await tools.read({ request: { $runs: { limit: 1 } } }); return r.$runs.rows[0]?.trigger;`,
			spec,
			{ http: false }
		);
		expect(missing.ok ? [] : missing.diagnostics.map((d) => [d.code, d.message.includes('declared apart')])).toEqual([
			['TS2339', false]
		]);
	});

	it('rejects unknown tools methods, floating calls, forbidden globals, empty catch, silent dead script, and loop/multi mutations', async () => {
		const spec = defaultScope();
		const badUnknown = await lintScript(`return await tools.does_not_exist({});`, spec, { http: false });
		expect(badUnknown.ok).toBe(false);
		if (!badUnknown.ok) expect(badUnknown.diagnostics.some((d) => d.code === 'TS2339')).toBe(true);

		const badFloat = await lintScript(`tools.read({ request: { quotes: {} } }); return { ok: true };`, spec, {
			http: false
		});
		expect(badFloat.ok).toBe(false);
		if (!badFloat.ok)
			expect(badFloat.diagnostics.some((d) => d.code === 'code-mode/no-floating-sdk-call')).toBe(true);

		const badLoopMutation = await lintScript(
			`
			for (const t of ['a', 'b']) {
				await tools.act({ acts: { 'quotes.create': [{ title: t }] } });
			}
			return { done: true };
			`,
			spec,
			{ http: false }
		);
		expect(badLoopMutation.ok).toBe(false);
		if (!badLoopMutation.ok)
			expect(badLoopMutation.diagnostics.some((d) => d.code === 'code-mode/no-mutation-in-loop')).toBe(
				true
			);

		// Default allows sequential multi-tool mutations (each unapproved scope pauses at the bridge),
		// while opt-in `allowMultiMutation: false` still rejects them.
		const multiAllowed = await lintScript(
			`
			await tools.act({ acts: { 'quotes.create': [{ title: 'a' }] } });
			await tools.act({ acts: { 'quotes.create': [{ title: 'b' }] } });
			return { done: true };
			`,
			spec,
			{ http: false }
		);
		expect(multiAllowed.ok).toBe(true);

		const badMultiMutation = await lintScript(
			`
			await tools.act({ acts: { 'quotes.create': [{ title: 'a' }] } });
			await tools.act({ acts: { 'quotes.create': [{ title: 'b' }] } });
			return { done: true };
			`,
			spec,
			{ http: false, allowMultiMutation: false }
		);
		expect(badMultiMutation.ok).toBe(false);
		if (!badMultiMutation.ok)
			expect(
				badMultiMutation.diagnostics.some((d) => d.code === 'code-mode/single-mutation-per-script')
			).toBe(true);

		const badGlobal = await lintScript(`const r = await fetch('https://example.com'); return r;`, spec, {
			http: false
		});
		expect(badGlobal.ok).toBe(false);
		if (!badGlobal.ok)
			expect(badGlobal.diagnostics.some((d) => d.code === 'code-mode/forbidden-global')).toBe(true);

		const badCatch = await lintScript(
			`try { await tools.read({ request: { quotes: {} } }); } catch {} return { ok: true };`,
			spec,
			{ http: false }
		);
		expect(badCatch.ok).toBe(false);
		if (!badCatch.ok)
			expect(badCatch.diagnostics.some((d) => d.code === 'code-mode/no-empty-catch')).toBe(true);

		// OpenCode semantics: log-only and implicit final expression scripts are valid; silent declaration-only scripts fail
		const logOnly = await lintScript(`const x = await tools.read({ request: { quotes: {} } }); console.log(x);`, spec, {
			http: false
		});
		expect(logOnly.ok).toBe(true);

		const implicitFinal = await lintScript(
			`const x = await tools.read({ request: { quotes: {} } }); ({ length: x.quotes.rows.length });`,
			spec,
			{ http: false }
		);
		expect(implicitFinal.ok).toBe(true);
		if (implicitFinal.ok) expect(implicitFinal.js).toContain('return ');

		const deadSilent = await lintScript(`const x = 1;`, spec, { http: false });
		expect(deadSilent.ok).toBe(false);
		if (!deadSilent.ok)
			expect(deadSilent.diagnostics.some((d) => d.code === 'code-mode/must-return')).toBe(true);
	});

	it('blocks /// <reference path> and import host filesystem traversal and isolates tenants across calls', async () => {
		const spec = defaultScope();
		const dir = mkdtempSync(join(tmpdir(), 'code-mode-lint-sec-'));
		const secretDts = join(dir, 'secret.d.ts');
		writeFileSync(secretDts, 'declare const HOST_SECRET_TOKEN: string;\n', 'utf8');
		try {
			// 1. /// <reference path="/etc/hosts" /> and /// <reference path="<host file>" /> cannot read host files
			const refHosts = await lintScript(
				`/// <reference path="/etc/hosts" />\nreturn { ok: true };`,
				spec,
				{ http: false }
			);
			if (!refHosts.ok) {
				const joined = refHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const refSecretInCode = await lintScript(
				`/// <reference path="${secretDts}" />\nreturn HOST_SECRET_TOKEN;`,
				spec,
				{ http: false }
			);
			expect(refSecretInCode.ok).toBe(false);
			if (!refSecretInCode.ok) {
				// HOST_SECRET_TOKEN must remain unresolved (TS2304), proving secret.d.ts was never loaded
				expect(refSecretInCode.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			const refSecretInDts = await lintScript(`return HOST_SECRET_TOKEN;`, spec, {
				prependScopeDts: `/// <reference path="${secretDts}" />\n`,
				http: false
			});
			expect(refSecretInDts.ok).toBe(false);
			if (!refSecretInDts.ok) {
				expect(refSecretInDts.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 2. import "/etc/hosts" and import "<host file>" cannot read host files or leak file contents
			const importHosts = await lintScript(`import "/etc/hosts";\nreturn { ok: true };`, spec, {
				http: false
			});
			expect(importHosts.ok).toBe(false);
			if (!importHosts.ok) {
				const joined = importHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const importSecret = await lintScript(
				`import "${secretDts}";\nreturn HOST_SECRET_TOKEN;`,
				spec,
				{ http: false }
			);
			expect(importSecret.ok).toBe(false);
			if (!importSecret.ok) {
				expect(importSecret.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 3. Isolation in the one checker: tenant A globals never leak into tenant B
			const tenantA = await lintScript(
				`return TENANT_A_ONLY;`,
				{ ...spec, tenant: 'cm-tenant-a' },
				{ http: false, appendScopeDts: `\ndeclare global { const TENANT_A_ONLY: string; }\n` }
			);
			expect(tenantA.ok).toBe(true);

			const tenantB = await lintScript(
				`return TENANT_A_ONLY;`,
				{ ...spec, tenant: 'cm-tenant-b' },
				{ http: false }
			);
			expect(tenantB.ok).toBe(false);
			if (!tenantB.ok) {
				expect(tenantB.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('parses input blocks, formats results, routes edit tools by model policy, and keeps file edits direct-only', async () => {
		const parsed = parseInputBlocks(
			[
				"// @input: report <<'END'",
				'# Summary',
				'Line with ${interpolation}',
				'C:\\work\\file',
				'END',
				'await tools.convert({ to: "pdf", name: "report.pdf", markdown: inputs.report });'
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
				'await tools.convert({ to: "pdf", name: "report.pdf", markdown: inputs.report });'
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
		const dts = scopeFor(fakeTools, manifest).scopeDts;
		const api = codeModeApi(fakeTools.filter((tool) => tool.caller === 'script'), { http: false });
		for (const name of direct) {
			expect(dts).not.toContain(`"${name}"`);
			expect(api).not.toMatch(new RegExp(`\\b${name}\\(input`));
		}
		for (const name of ['read', 'act']) {
			expect(dts).toContain(`"${name}"`);
			expect(api).toMatch(new RegExp(`\\b${name}\\(`));
			// a script tool's declaration carries its description as its doc
			expect(api).toContain(`${name} tool`);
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
		const spec = defaultScope();
		const noBlock = await lintScript(`return inputs.patch;`, spec, { http: false });
		expect(noBlock.ok).toBe(false);
		const withBlock = await lintScript(`return inputs.patch;`, spec, {
			http: false,
			inputNames: ['patch']
		});
		expect(withBlock.ok).toBe(true);
		const typoBlock = await lintScript(`return inputs.ptach;`, spec, {
			http: false,
			inputNames: ['patch']
		});
		expect(typoBlock.ok).toBe(false);
	});

	it('derives tight permission scopes', () => {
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
		// nor a settings change or a write to users, teams, envoys, their channels, connections or the workspace, alone or in a batch
		expect(permissionScopeOf('settings', { op: 'set_agent', input: { system2: 'default' } })).toBe('settings:set_agent');
		for (const scope of [
			'settings:set_agent',
			'http:send',
			'act:sys_user.update',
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
	});

	it('enforces manifest-strict model names, field names, and callable shapes at static lint time', async () => {
		const strict = scopeFor(sampleTools, manifest, { http: false, files: true }, 'cm-strict');

		// Valid read + valid fields + valid update shape pass cleanly
		const ok = await lintScript(
			`
			const got = await tools.read({ request: { quotes: { fields: ['id', 'revision', 'title', 'amount'], limit: 5 } } });
			const first = got.quotes.rows[0];
			if (first) {
				await tools.act({ acts: { 'quotes.update': [{ target: { id: first.id, revision: first.revision }, set: { title: 'Updated' } }] } });
			}
			return { count: got.quotes.rows.length };
			`,
			strict,
			{ http: false }
		);
		expect(ok.ok).toBe(true);

		// Hallucinated model name rejected before execution
		const badModel = await lintScript(
			`const got = await tools.read({ request: { ghost_quotes: { limit: 5 } } }); return got;`,
			strict,
			{ http: false }
		);
		expect(badModel.ok).toBe(false);

		// Hallucinated field name rejected before execution
		const badField = await lintScript(
			`const got = await tools.read({ request: { quotes: { fields: ['nonexistent_col'] } } }); return got;`,
			strict,
			{ http: false }
		);
		expect(badField.ok).toBe(false);

		// Hallucinated callable name rejected before execution
		const badCallable = await lintScript(
			`return await tools.act({ acts: { 'quote.create': [{ title: 'Oops singular' }] } });`,
			strict,
			{ http: false }
		);
		expect(badCallable.ok).toBe(false);

		// Wrong update payload (flat row instead of { target, set }) rejected before execution
		const badUpdateShape = await lintScript(
			`return await tools.act({ acts: { 'quotes.update': [{ id: 'q1', title: 'Flat wrong' }] } });`,
			strict,
			{ http: false }
		);
		expect(badUpdateShape.ok).toBe(false);
	});

	it('takes what a person would write, and says what to write for each shape the assistant guessed wrong', async () => {
		const strict = scopeFor(sampleTools, manifest, { http: false, files: true }, 'cm-strict');
		const lint = (code: string) => lintScript(code, strict, { http: false });
		for (const [what, code] of [
			['a date built from parts', "const m = 3; const d = `2026-${String(m).padStart(2, '0')}-01T00:00:00Z`; return (await tools.read({ request: { quotes: { where: { created_at: { gte: d } } } } })).quotes.rows;"],
			['a map keyed by a row id', "const { quotes } = await tools.read({ request: { quotes: { fields: ['title'] } } }); const by = new Map(quotes.rows.map((q) => [q.id, q.title])); return by.get(quotes.rows[0]?.id ?? '') ?? null;"],
			['an aggregate left out', "const { quotes } = await tools.read({ request: { quotes: { fields: ['title'], aggregate: undefined } } }); return { total: quotes.total, rows: quotes.rows };"],
			['what an aggregate asked for', "const { quotes } = await tools.read({ request: { quotes: { aggregate: { count: true, max: ['title'], by: { month: 'created_at' } } } } }); return quotes.rows.map((row) => [row.key.created_at.slice(0, 7), row.count + 1, row.max.title]);"],
			['rows put in a list of its own and changed there', "let rows = []; const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); if (r.quotes.total > 0) rows = r.quotes.rows; for (const row of r.quotes.rows) row.title = row.title?.trim() ?? null; return rows;"],
			['counts kept by a field that may be empty', "const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); const by = {}; for (const row of r.quotes.rows) by[row.title] = (by[row.title] ?? 0) + 1; return by;"],
			['an answer sorted in place', "const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); r.quotes.rows.sort((a, b) => String(a.title).localeCompare(String(b.title))); r.quotes.rows.reverse(); return r.quotes.rows.slice(0, 5);"],
			['conditions kept apart from their calls', "const newest = { where: { or: [{ title: { like: '%a%' } }, { amount: { gt: 0 } }] }, order_by: { title: 'desc' } }; const [a, b] = await Promise.all([tools.read({ request: { quotes: { ...newest, limit: 5 } } }), tools.read({ request: { quotes: { where: { ...newest.where, title: { is_null: false } }, aggregate: { count: true } } } })]); return { a: a.quotes.rows, b: b.quotes.count };"],
			['a list filled later', "const out = []; for (const q of (await tools.read({ request: { quotes: { fields: ['title'] } } })).quotes.rows) out.push(q.title); return out;"],
			[
				'a second read of one model under a name of its own',
				"const a = await tools.read({ request: { quotes: { fields: ['title'], limit: 5 }, dear: { model: 'quotes', where: { amount: { gt: 9 } }, aggregate: { count: true, sum: ['amount'] } } } }); return [a.quotes.rows[0]?.title.length, a.dear.count, a.dear.sum.amount];"
			],
			[
				'values that may be missing, given to functions of its own',
				"const r = await tools.read({ request: { quotes: { fields: ['id', 'title'] } } }); const by = new Map(r.quotes.rows.map((q) => [q.id, q.title])); const short = (text: string) => text?.slice(0, 5); return r.quotes.rows.map((q) => [short(q.title), by.get(q.title), String(q.title).replace(/[&<]/g, (c) => ({ '&': '&amp;', '<': '&lt;' })[c])]);"
			],
			[
				'a name tried beside one the answer has',
				"const r = await tools.read({ request: { quotes: { aggregate: { count: true, by: ['title'] } } } }); return r.quotes.rows.map((row) => row.key.name ?? row.key.title ?? '?');"
			],
			[
				'a list the script filtered itself',
				"const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); const titles = r.quotes.rows.map((q) => q.title || null).filter(Boolean); return await tools.read({ request: { quotes: { where: { title: { in: titles } } } } });"
			],
			[
				'a list it filtered of what may be missing',
				"const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); const titles = r.quotes.rows.map((q) => (q.title === '' ? undefined : q.title)).filter(Boolean); return await tools.read({ request: { quotes: { where: { title: { in: titles } } } } });"
			],
			[
				'a list gathered from an answer cast to any',
				"const ids = [...new Set((input as any).rows)]; return await tools.read({ request: { quotes: { where: { id: { in: ids } }, limit: 5 } } });"
			]
		] as const) {
			const res = await lint(code);
			expect(res.ok, `${what}: ${JSON.stringify(res)}`).toBe(true);
		}
		for (const [code, said] of [
			["return await tools.read({ request: { model: 'quotes', fields: ['title'] } });", /keyed by model name/],
			["return await tools.read({ request: { quotes: { choose: ['title'] } } });", /'choose' is no relation .* read option \(fields, where/],
			["return await tools.read({ request: { quotes: { group_by: 'title' } } });", /'group_by' is no relation .* aggregate: \{ count, sum, avg, min, max, by \}/],
			["return (await tools.read({ request: { quotes: { aggregate: { count: true } } } })).count;", /A read answers by model: .*\.quotes\.count/],
			["return (await tools.read({ request: { quotes: { aggregate: { count: true } } } })).quotes.max;", /'max' does not exist on type '\{ readonly count: number; \}'/],
			["return (await tools.read({ request: { quotes: { fields: ['title'] } } })).rows;", /A read answers by model: \.quotes\.rows/],
			["const [q] = await tools.read({ request: { quotes: { fields: ['title'] } } }); return q;", /\.quotes\.rows, .* not the answer itself/],
			["return await tools.read({ request: { quotes: { fields: ['id', 'titel'] } } });", /^'titel' is no field of quotes you may read/m],
			["return await tools.read({ request: { quotes: { fields: { title: 1 } } } });", /fields is a list of field names/],
			["return await tools.read({ request: { quotes: { columns: { title: true } } } });", /'columns' is no relation of quotes and no read option/],
			["return await tools.read({ request: { quotes: { limit: 1 }, dear: { where: { amount: { gt: 9 } } } } });", /'dear' is no model or ledger you may read\. A read under a name of your own says its model: dear: \{ model:/],
			["return await tools.read({ request: { dear: { model: 'quote', limit: 1 } } });", /'quote' is no model you may read/],
			["return await tools.read({ request: { dear: { model: 'quotes', fields: ['titel'] } } });", /'titel' is no field of quotes you may read/],
			["return (await tools.read({ request: { dear: { model: 'quotes', aggregate: { count: true } } } })).dear.max;", /'max' does not exist on type/],
			["const newest = { order_by: { title: 'newest' } }; return await tools.read({ request: { quotes: newest } });", /newest/],
			["const { quotes } = await tools.read({ request: { quotes: { fields: ['title'], limit: 5 } } }); return quotes.rows.map((q) => q.title.name);", /A link listed in fields is its id: join it/],
			["const { quotes } = await tools.read({ request: { quotes: { fields: ['title'], limit: 5 } } }); return quotes.rows.map((q) => q.cost);", /^The rows of this read do not have 'cost': name it in the read's fields/]
		] as const) {
			const res = await lint(code);
			expect(res.ok, code).toBe(false);
			const text = res.ok ? '' : res.diagnostics.map((d) => d.message).join('\n');
			expect(text, code).toMatch(said);
			expect(text.length, code).toBeLessThan(600);
		}
		const kept = await lint("const req = { quotes: { fields: ['title', 'cost'] } }; return (await tools.read({ request: req })).quotes.rows;");
		expect(kept.ok ? [] : kept.diagnostics.map(({ message }) => message)).toEqual([expect.stringContaining('write it inside the call')]);
		// a name no answer has is no fallback
		for (const code of [
			"const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); return r.quotes.rows.map((row) => row.name ?? '?');",
			"const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); return r.quotes.rows.map((row) => row.name ?? row.label);",
			"const r = await tools.read({ request: { quotes: { fields: ['title'] } } }); return r.quotes.rows.map((row) => row.customer.name ?? row.title);"
		])
			expect((await lint(code)).ok, code).toBe(false);
		// a mistake in a read under a name of its own is told where that model takes it
		const named = await lint(
			"return await tools.read({ request: { dear: { model: 'quotes', where: { amount: { over: 9 } } } } });"
		);
		expect(named.ok ? [] : named.diagnostics.map(({ at }) => at)).toEqual([
			['read', 'request', 'quotes', 'where', 'amount', 'over']
		]);
	});

	it('answers any field and join of a joined record that its own read gives, at any depth', async () => {
		const spec = scopeFor(sampleTools, shop, { http: false, files: true }, 'cm-shop');
		const lint = (code: string) => lintScript(code, spec, { http: false });
		for (const code of [
			// a field the layer leaves out, beside one it has; a join of the record's own model; a link no layer joins
			"const r = await tools.read({ request: { orders: { fields: ['title'], lines: { fields: ['quantity'], product: { fields: ['code', 'name', 'spec'], maker: { fields: ['name'] } } } } } }); return r.orders.rows.flatMap((o) => o.lines.map((l) => `${l.product?.name.trim()} ${l.product?.maker?.name.trim()}`));",
			"const r = await tools.read({ request: { orders: { fields: ['title'], depot: { fields: ['name'] } } } }); return r.orders.rows.map((o) => o.depot?.name.trim());",
			"const r = await tools.read({ request: { products: { maker: { fields: ['country'] } } } }); return r.products.rows.map((p) => p.maker?.country.trim());",
			// a filter by what the link's own read gives
			"return await tools.read({ request: { orders: { where: { lines: { some: { product: { is: { name: { eq: 'a' } } } } } } } } });",
			// the rows that link to a record, by their model's own name: a list, or their totals
			"const r = await tools.read({ request: { products: { fields: ['name'], lines: { fields: ['quantity'], order_by: { quantity: 'desc' }, limit: 3, order: { fields: ['title'] } } } } }); return r.products.rows.map((p) => [p.name, p.lines.length, p.lines.map((l) => l.quantity + 1), p.lines[0]?.order?.title.trim()]);",
			"const r = await tools.read({ request: { products: { fields: ['name'], lines: { aggregate: { count: true, sum: ['quantity'] } } } } }); return r.products.rows.map((p) => [p.name, p.lines.count + 1, p.lines.sum.quantity]);",
			"const r = await tools.read({ request: { depots: { orders: { aggregate: { count: true, by: ['title'] } } } } }); return r.depots.rows.map((d) => [d.name, d.orders.map((o) => [o.key.title, o.count])]);",
			"const r = await tools.read({ request: { lines: { product: { fields: ['name'], maker: { fields: ['name'], products: { fields: ['code'] } } } } } }); return r.lines.rows.map((l) => l.product?.maker?.products.map((p) => p.code));",
			// a named output answers its model's other fields too
			"const r = await tools.read({ request: { orders: { output: 'brief', fields: ['title', 'net'] } } }); return r.orders.rows.map((o) => [o.title, o.net]);"
		]) {
			const res = await lint(code);
			expect(res.ok ? res.warnings : res, code).toEqual([]);
		}
		for (const [code, said] of [
			["const r = await tools.read({ request: { orders: { lines: { product: { fields: ['colour'] } } } } }); return r.orders.rows[0]?.lines[0]?.product?.colour;", /^'colour' is no field of orders\.lines\.product you may read/],
			["const r = await tools.read({ request: { orders: { lines: { product: { fields: ['name'] } } } } }); return r.orders.rows[0]?.lines[0]?.product?.colour;", /^The rows of this read do not have 'colour'/],
			["return await tools.read({ request: { orders: { depot: { fields: ['name'], where: { name: { eq: 'a' } } } } } });", /this link takes fields and the joins below it/],
			["return await tools.read({ request: { products: { lines: { fields: ['colour'] } } } });", /^'colour' is no field of lines you may read/],
			["return await tools.read({ request: { products: { makers: { fields: ['name'] } } } });", /'makers' is no relation of products/],
			["return await tools.read({ request: { products: { lines: { fields: ['quantity'], after: 'x' } } } });", /not assignable to type 'never'/],
			// a filter crosses to what either of them gives, and to nothing else
			["return await tools.read({ request: { orders: { where: { lines: { some: { product: { is: { colour: { eq: 'a' } } } } } } } } });", /./]
		] as const) {
			const res = await lint(code);
			expect(res.ok ? '' : res.diagnostics[0]?.message, code).toMatch(said);
		}
	});

	it('reads a slip that has one meaning as that, and says so with the answer', async () => {
		const spec = scopeFor(
			[...sampleTools, ...fixedTools('staff', false, { source: true, delegation: true }).filter(({ caller }) => caller === 'any')],
			shop,
			{ http: false, files: true },
			'cm-slips'
		);
		const lint = (code: string) => lintScript(code, spec, { http: false });
		const read = (request: string, then = 'return r;') =>
			`const r = await tools.read({ request: ${request} });\n${then}`;
		for (const [code, runs, said] of [
			[read("{ orders: { fields: ['title', 'lines'] } }"), '"lines": {}', 'lines is a relation: beside fields, lines: {}'],
			[read("{ orders: { order_by: [{ field: 'net', dir: 'desc' }] } }"), '{ "net": "desc" }', 'order_by is { <field>: "asc" | "desc" }'],
			[read("{ orders: { order_by: { field: 'net', direction: 'DESC' } } }"), '{ "net": "desc" }', 'order_by is'],
			[read("{ products: { where: { 'maker.name': { eq: 'Kiln' } } } }"), '"maker": { is: { "name": { eq: "Kiln" } } }', 'a filter through a link is'],
			[read("{ orders: { where: { due_on: { lt: { eq: '2026-01-31' } } } } }"), 'lt: "2026-01-31"', 'lt takes the value itself'],
			[read("{ order: { fields: ['title'] } }", 'return r.order.rows[0]?.title;'), 'model: "orders"', 'order read as order: { model: "orders", … }'],
			[read("{ products: { select: { name: true, maker: { name: true } } } }"), 'fields: ["name"], "maker": { fields: ["name"] }', 'fields is a list of names'],
			[read("{ products: { select: ['name'] } }"), 'fields: ["name"]', 'fields is a list of names'],
			[read("{ orders: { fields: ['title'] } }", 'return r.orders.rows.map((o) => o.net);'), '["net", "title"]', 'the script reads net, so fields lists it too'],
			[read("{ products: { fields: ['name', 'maker'] } }", 'return r.products.rows.map((p) => p.maker?.name);'), '"maker": { fields: ["name"] }', 'maker is an id in fields'],
			[read("{ products: { fields: ['name', 'maker_id'] } }", 'return r.products.rows.map((p) => p.maker_id);'), 'p.maker)', "'maker_id' is maker"],
			// (the script's own data keeps the name it came with)
			[
				read(
					"{ products: { fields: ['name', 'maker_id'] } }",
					`const given = JSON.parse('[{"maker_id":"a"}]'); return r.products.rows.filter((p) => p.maker_id === given[0].maker_id);`
				),
				'p.maker === given[0].maker_id',
				"'maker_id' is maker"
			],
			[read("{ products: { fields: ['name', '$sync'] } }"), '["name", "id"]', "products has no '$sync': left out"],
			[read('{ runs: { "$runs": { limit: 1 } } }'), 'runs: { ledger: "$runs", limit: 1 }', 'runs read as runs: { ledger: "$runs", … }'],
			[read('{ runs: { "$runs": { limit: 1 } } }', 'return r.$runs.rows;'), '{ request: { "$runs": { limit: 1 } } }', 'a ledger is read under its own name, "$runs"'],
			[read("{ orders: { aggregate: { count: true }, by: ['title'] } }", 'return r.orders.rows;'), 'aggregate: { by: ["title"], count: true }', 'by goes inside aggregate'],
			[read("{ orders: { fields: ['title'], aggregate: { count: true, by: ['title'] } } }"), 'orders: { aggregate: {', 'aggregate answers totals, without fields'],
			[read("{ orders: { aggregate: { sum: ['net'], by: ['title'] }, limit: 3, order_by: [{ net: 'desc' }] } }"), 'by: ["title"] } } } });', 'aggregate answers every group, unsorted'],
			[read("{ orders: { aggregate: { count: true, by: ['title'] } } }", 'return r.orders.total;'), 'r.orders.rows.length', 'an aggregate has no total'],
			[read("{ products: { fields: ['makers'], maker: { fields: ['name'] } } }", 'return r.products.rows.map((p) => p.maker?.name);'), 'fields: ["id"], maker', "products has no 'makers': left out"],
			[read("{ products: { fields: ['name', 'maker'] } }", 'return r.products.rows.map((p) => [p.maker?.id ?? p.maker, p.maker?.name]);'), '"maker": { fields: ["id", "name"] }', 'maker is an id in fields'],
			["const q = { orders: { where: { title: { eq: 'a' } }, order_by: { net: 'desc' }, fields: ['title'] } };\nlet after; do { if (after) q.orders.after = after; const r = await tools.read({ request: q }); after = r.orders.next; } while (after); return 1;", 'q.orders.after = after', 'N+1'],
			[read('{ runs: { model: "$runs", limit: 1 } }'), 'runs: { ledger: "$runs", limit: 1 }', '$runs is a ledger: runs: { ledger: "$runs", … }'],
			[read("{ products: { where: { maker: { name: { eq: 'Kiln' } } } } }"), 'maker: { is: { name: { eq: "Kiln" } } }', 'a filter through a link is maker: { is: … }'],
			["return await tools.read_file({ path: 'src/+workspace.ts' });", 'tools.workspace_read({ path:', 'workspace_read reads a source file by path']
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js.replace(/\s+/g, ' ') : res, code).toContain(runs);
			expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining(said)]);
		}
		// one that has no such meaning is refused as it was written
		for (const [code, said] of [
			[read("{ orders: { order_by: { field: 'worth', dir: 'desc' } } }"), /field/],
			[read("{ orders: { fields: ['colour'] } }"), /^'colour' is no field of orders you may read/],
			[read("{ orders: { fields: ['title', 'colour'] } }", 'return r.orders.rows.map((o) => o.colour);'), /^'colour' is no field of orders you may read/],
			[read("{ orders: { filter: { net: { gt: 1 } } } }"), /'filter' is no relation of orders and no read option/],
			[read("{ products: { fields: ['maker'] } }", 'return r.products.rows.map((p) => [p.maker, p.maker?.name]);'), /A link listed in fields is its id/],
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js : res.diagnostics[0]?.message, code).toMatch(said);
		}
	});

	/** The shop, whose orders are also delivered in a slot of time and hold for a term of days. */
	const booked: EngineManifest = {
		...shop,
		models: {
			...shop.models,
			orders: {
				...shop.models.orders,
				fields: {
					...shop.models.orders.fields,
					slot: { kind: 'period', of: 'instant' },
					term: { kind: 'period', of: 'date' },
					status: { kind: 'enum', values: ['open', 'closed'] },
					price: { kind: 'decimal', scale: 2 },
					cost: { kind: 'decimal', scale: 2 }
				}
			}
		}
	};

	it('runs what JavaScript runs, and refuses what would stop it or answer wrongly', async () => {
		const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-plain');
		const lint = (code: string) => lintScript(code, spec, { http: false });
		const rows = "const r = await tools.read({ request: { orders: { fields: ['title', 'net', 'slot', 'due_on'] } } });\n";
		for (const [what, code] of [
			['a time between two dates', `${rows}const asof = new Date('2026-01-31T00:00:00Z'); return r.orders.rows.map((o) => Math.floor((asof - new Date(o.due_on + 'T00:00:00Z')) / 86400000));`],
			['minutes added up from two ends', `${rows}const m = {}; for (const o of r.orders.rows) { const x = (m[o.title] ??= { minutes: 0 }); x.minutes += (new Date(o.slot.start) - new Date('2026-01-01')) / 60000; } return m;`],
			['sums over amounts', "const r = await tools.read({ request: { orders: { fields: ['price', 'cost'] } } }); return r.orders.rows.map((o) => [o.price * 1.09, (o.price - o.cost) / o.price, o.price > 100, o.cost === '' ? 0 : -o.cost]);"],
			['totals over amounts', "const r = await tools.read({ request: { orders: { aggregate: { sum: ['price', 'cost'], by: ['title'] } } } }); return r.orders.rows.map((o) => [o.key.title, o.sum.price - o.sum.cost, o.sum.price / o.count]).sort((a, b) => b[1] - a[1]);"],
			['one ledger read twice', "const r = await tools.read({ request: { failed: { ledger: '$runs', limit: 1 }, last: { ledger: '$runs', limit: 2 } } }); return [r.failed, r.last];"],
			['a period counted by the month it starts in', "const r = await tools.read({ request: { orders: { aggregate: { count: true, by: [{ month: 'slot' }] } } } }); return r.orders.rows.map((o) => [o.key.slot, o.count]);"],
			['the ends of periods among totals', "const r = await tools.read({ request: { orders: { aggregate: { count: true, min: ['slot.start'], max: ['term.to'] } } } }); return [r.orders.min?.['slot.start']?.slice(0, 10), r.orders.max?.['term.to']];"],
			['an order by a period, which is by its start', "const r = await tools.read({ request: { orders: { fields: ['title', 'slot'], order_by: [{ slot: 'desc' }, 'title'], limit: 9 } } }); return r.orders.rows;"],
			['a date before a number', `${rows}return r.orders.rows.filter((o) => new Date(o.slot.start) < Date.now()).length;`],
			['a name written twice in an answer', `${rows}return { latest: r.orders.rows.length, total: r.orders.total, latest: r.orders.rows.slice(0, 5) };`],
			['a fallback for what is never empty', `${rows}return r.orders.rows.map((o) => (o.net + 1) ?? 0);`],
			['a type the script never declared', `${rows}const label = (o: OrderRow): string => o.title; return r.orders.rows.map(label);`],
			['a function given less than it takes', `${rows}const money = (v, unit) => v + (unit ?? ''); return r.orders.rows.map((o) => money(o.net));`],
			['ids gathered in a set, and what was read by them', `${rows}const seen = new Set(); for (const o of r.orders.rows) seen.add(o.id); const l = await tools.read({ request: { l: { model: 'lines', where: { order: { in: [...seen] } }, fields: ['quantity'], product: { fields: ['name'] } } } }); return l.l.rows.map((x) => [x.quantity, x.product?.name]);`],
			['a request a function of its own writes', "const net = (from, to) => ({ where: { due_on: { gte: from, lte: to } }, aggregate: { count: true, sum: ['net'], by: ['title'] } }); const r = await tools.read({ request: { now: { model: 'orders', ...net('2026-01-01', '2026-03-31') }, then: { model: 'orders', ...net('2025-01-01', '2025-03-31') } } }); return [r.now.rows.length, r.then.rows.length];"],
			['one a declared function writes', "function late(day) { return { where: { due_on: { lt: day } }, fields: ['title'], order_by: { due_on: 'asc' } }; } return (await tools.read({ request: { orders: late('2026-01-31') } })).orders.rows;"]
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.warnings : res, what).toEqual([]);
		}
		for (const [what, code, said] of [
			['a name nothing declares', `${rows}return r.orders.rows.map((o) => titel(o));`, /Cannot find name 'titel'/],
			['a value called as a function', `${rows}return r.orders.total();`, /not callable/],
			['a date added to a number', `${rows}return r.orders.rows.map((o) => new Date(o.slot.start) + 86400000);`, /Operator '\+' cannot be applied/],
			['a text taken from a text', `${rows}return r.orders.rows.map((o) => o.due_on - o.title);`, /arithmetic operation/],
			['a wait where none is allowed', `${rows}return r.orders.rows.map((o) => await tools.read({ request: { lines: { limit: 1 } } }));`, /'await' expressions are only allowed/],
			['a constant set again', `${rows}const n = 0; for (const o of r.orders.rows) n = o.net; return n;`, /constant/],
			['a comparison never true', `${rows}return r.orders.rows.filter((o) => o.net === 'none');`, /no overlap/],
			['what a tool does not take', `${rows}return await tools.read({ request: { orders: { limit: 'all' } } });`, /not assignable/]
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js : res.diagnostics.map(({ message }) => message).join('\n'), what).toMatch(said);
		}
		const sorted = await lint(`${rows}return r.orders.rows.map((o) => o.title).sort((a, b) => a - b);`);
		expect(sorted.ok ? sorted.warnings.map(({ message }) => message) : sorted).toEqual([expect.stringContaining('a.localeCompare(b)')]);
		// an amount is text to + and <: it is read as the number it is, and the answer says so
		const prices = "const r = await tools.read({ request: { orders: { fields: ['title', 'price', 'cost'] } } });\n";
		for (const [code, runs] of [
			['let sum = 0; for (const o of r.orders.rows) sum += o.price; return sum;', 'sum += Number(o.price)'],
			['return r.orders.rows.reduce((s, o) => s + o.price, 0);', 's + Number(o.price)'],
			['const m = {}; for (const o of r.orders.rows) m[o.title] = (m[o.title] ?? 0) + o.price; return m;', '+ Number(o.price)'],
			['return r.orders.rows.map((o) => o.price + (o.cost + 1));', 'Number(o.price) + (Number(o.cost) + 1)'],
			['return r.orders.rows.sort((a, b) => (a.price < b.price ? 1 : -1));', 'Number(a.price) < Number(b.price)'],
			['return r.orders.rows.map((o) => o.price.toFixed(1));', 'Number(o.price).toFixed(1)']
		] as const) {
			const res = await lint(`${prices}${code}`);
			expect(res.ok ? res.js : res, code).toContain(runs);
			expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining('an amount is exact text')]);
		}
		const unsure = await lint(`${prices}const m = {}; for (const o of r.orders.rows) (m[o.title] ??= { sum: 0 }).sum += o.price; return m;`);
		expect(unsure.ok ? unsure.warnings.map(({ message }) => message) : unsure).toEqual([expect.stringContaining('Number(x) first')]);
		// (a number written as text is one to - and *, and a text to +)
		const drawn = await lint('const y = 3.14159; return [y.toFixed(1) - 8, y.toFixed(1) * 2, y.toFixed(1) + 8];');
		expect(drawn).toMatchObject({ ok: true, warnings: [] });
		const words = await lint(`${prices}return r.orders.rows.map((o) => o.title + ': ' + o.price + (o.price > 100 ? '!' : ''));`);
		expect(words.ok ? words.warnings : words).toEqual([]);
		// an end that is still open is no time: it runs, and the answer says so
		const open = await lint(`${rows}return r.orders.rows.map((o) => (new Date(o.slot.end) - new Date(o.slot.start)) / 60000);`);
		expect(open.ok ? open.warnings.map(({ message }) => message) : open).toEqual([expect.stringContaining('new Date(null) is 1 January 1970')]);
	});

	it("reads other query languages' forms, and totals and groups read as rows, by the one thing they mean", async () => {
		const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-forms');
		const lint = (code: string) => lintScript(code, spec, { http: false });
		const orders = (where: string) => `return (await tools.read({ request: { orders: { fields: ['title'], where: ${where} } } })).orders.rows;`;
		const lines = (aggregate: string, then: string) => `const r = await tools.read({ request: { all: { model: 'lines', ${aggregate} } } }); return ${then};`;
		for (const [code, runs, said] of [
			[orders("{ depot: { eq: null }, due_on: { ne: null } }"), 'where: { depot: { is_null: true }, due_on: { is_null: false } }', ['depot: { eq } read as', 'due_on: { ne } read as']],
			[orders('{ due_on: null }'), 'where: { due_on: { is_null: true } }', 'due_on: null read as'],
			[orders('{ due_on: { not: { is_null: true } } }'), 'where: { not: { "due_on": { is_null: true } } }', 'not stands before the field'],
			[orders("{ title: { not: 'x' } }"), 'where: { "title": { ne: "x" } }', 'not stands before the field'],
			[`const q = 'a'; ${orders('{ title: { contains: q } }')}`, 'where: { title: { like: `%${q}%` } }', 'title: { contains } read as'],
			[orders("{ title: { startsWith: 'a' }, net: { between: [1, 5] } }"), 'where: { title: { like: "a%" }, net: { gte: 1, lte: 5 } }', ['title: { startsWith } read as', 'net: { between } read as']],
			[orders("{ slot: { gte: '2026-01-01T00:00:00.000Z', lt: '2026-02-01T00:00:00.000Z' } }"), 'starts_within: { start: "2026-01-01T00:00:00.000Z", end: "2026-02-01T00:00:00.000Z" }', 'slot'],
			[`const month = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' }; ${orders('{ slot: { starts_within: month } }')}`, 'starts_within: { start: month.from, end: month.to }', 'slot is { start, end }'],
			["return (await tools.read({ request: { orders: { fields: ['title'], order_by: ['-net', 'title asc'] } } })).orders.rows;", 'order_by: [{ "net": "desc" }, { "title": "asc" }]', 'order_by is'],
			["const r = await tools.read({ request: { products: { fields: ['name', 'maker': { fields: ['name'] }] } } }); return r.products.rows.map((p) => p.maker?.name);", 'fields: ["name"], "maker": { fields: ["name"] }', "the list ends before 'maker'"],
			[lines("aggregate: { count: true, sum: ['quantity'], where: { quantity: { gt: 1 } } }", 'r.all.sum.quantity'), 'aggregate: { count: true, sum: ["quantity"] }, where: { quantity: { gt: 1 } }', 'where goes beside aggregate'],
			[lines("aggregate: { count: true, by: ['quantity'], limit: 5 }", 'r.all.rows'), 'by: ["quantity"] }, limit: 5', 'limit goes beside aggregate'],
			[lines("aggregate: { count: true, by: ['quantity'], limit: 5, order_by: { quantity: 'desc' } }", 'r.all.rows'), 'aggregate: { count: true, by: ["quantity"] } }', 'aggregate answers every group, unsorted'],
			[`const where = { quantity: { gt: 1 } }; ${lines("aggregate: { count: true }, by: ['quantity'], where, limit: 9", 'r.all.rows.map((g) => g.key.quantity)')}`, 'aggregate: { by: ["quantity"], count: true }, where, limit: 9', 'by goes inside aggregate'],
			[lines("aggregate: { sum: ['quantity'] }", 'r.all.rows.map((g) => g.sum.quantity)'), '[r.all].map((g) => g.sum.quantity)', 'answers one row of totals'],
			[lines("aggregate: { count: true, by: ['quantity'] }", 'r.all.count'), 'r.all.rows.reduce((all, group) => all + group.count, 0)', 'grouped totals have no count of their own'],
			["const r = await tools.read({ request: { products: { aggregate: { count: true, by: ['maker.name'] } } } }); return r.products.rows.map((g) => g.key.maker.name);", 'g.key["maker.name"]', 'maker.name'],
			["const r = await tools.read({ request: { products: { fields: ['name'], join: { maker: { fields: ['name'] } } } } }); return r.products.rows.map((p) => p.maker?.name);", 'fields: ["name"], maker: { fields: ["name"] }', 'joined by its own name beside fields'],
			["const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['label'] } } } }); return r;", 'products: { fields: ["name"], maker: {} }', "has no 'label': its own fields are given"],
			["const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true, by: ['title'], where: { net: { gt: 1 } } } } }); return r;", 'aggregate: { count: true, by: ["title"] }, where: { net: { gt: 1 } }', ['a closing bracket is missing at the end', 'where goes beside aggregate']],
			// (what is moved may hold a slip of its own)
			["const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true } } }, l: { model: 'lines', fields: ['quantity'], where: { product: { name: { eq: 'a' } } } } }); return r;", 'where: { product: { is: { name: { eq: "a" } } } } }', ['every read goes inside request', 'a filter through a link is']],
			["const r = await tools.read({ request: { orders: { fields: ['title'], lines: { fields: ['quantity'] } } } }); return r.orders.rows.map((o) => o.lines.rows.length);", 'o.lines.length', 'a list of its own, without rows'],
			["const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const last = {}; for (const p of r.products.rows) { const id = p.maker?.id ?? p.maker; if (id) last[id] = p.name; } return last;", 'p.maker?.id ?? null', 'a joined record always has its id']
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
			expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
		}
		// what a read is asked only on a condition answers only then, and a script reads back the names it set itself
		for (const [what, code] of [
			['a read asked on a condition', "const r = await tools.read({ request: { orders: { fields: ['title'] }, l: input.id ? { model: 'lines', where: { quantity: { gt: 1 } }, fields: ['quantity'] } : undefined } }); return [r.orders.rows, r.l?.rows.map((x) => x.quantity)];"],
			['a join asked on a condition', "const r = await tools.read({ request: { products: { fields: ['name'], maker: input.id ? { fields: ['name'] } : undefined } } }); return r.products.rows.map((p) => p.maker?.name);"],
			['the least of a list, from nothing', "const r = await tools.read({ request: { orders: { fields: ['slot'] } } }); return r.orders.rows.reduce((least, o) => !least || o.slot.start < least ? o.slot.start : least, null);"],
			['a name the script set on its own value', "const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); const sums = {}; for (const o of r.orders.rows) { const one = (sums[o.title] ??= { net: 0 }); one.net += o.net; one.most = Math.max(one.most ?? 0, o.net); } return Object.values(sums).map((one) => one.most);"],
			['ids gathered from a joined record or itself', "const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const ids = r.products.rows.map((p) => ({ id: p.maker?.id ?? p.maker })).map((p) => p.id); return (await tools.read({ request: { makers: { where: { id: { in: ids } } } } })).makers.rows;"],
			['the least of periods, by their start', "const r = await tools.read({ request: { orders: { aggregate: { count: true, min: ['slot'], max: ['term'] } } } }); return [r.orders.min.slot?.slice(0, 10), r.orders.max.term?.slice(0, 10)];"],
			['one of several asked in turn', "const r = await tools.read({ request: { orders: { fields: ['net'] } } }); return r.orders.rows.filter((o) => o.net === 2 || String(o.net) === '2' || o.net === 'two');"]
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.warnings : res, what).toEqual([]);
		}
		// a page is opened by `url`, whatever a visit or its first step calls it
		const visits = scopeFor(
			[...sampleTools, { name: 'browser', description: 'Visits.', caller: 'script', behavior: { data: true }, input: { type: 'object', properties: { url: { type: 'string' }, steps: { type: 'array', items: { type: 'object', properties: { click: { type: 'string' } }, additionalProperties: false } } }, additionalProperties: false } }],
			booked,
			{ http: false, files: true },
			'cm-visits'
		);
		for (const [given, runs] of [
			["{ open: 'https://a.test' }", '{ url: "https://a.test" }'],
			["{ steps: [{ open: 'https://a.test' }, { click: 'e1' }] }", '{ url: "https://a.test", steps: [{ click: "e1" }] }']
		] as const) {
			const res = await lintScript(`return await tools.browser(${given});`, visits, { http: false });
			expect(res.ok ? [res.js.replace(/\s+/g, ' ').replaceAll("'", '"'), res.warnings.map(({ message }) => message)] : res, given).toEqual([
				expect.stringContaining(runs),
				['a page is opened by url, before the steps']
			]);
		}
		// what a match finds may be nothing: it is taken apart as an empty list, and the answer says so
		const apart = await lint("const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return r.orders.rows.map((o) => { const m = /(a)(b)/.exec(o.title); const [, a, b] = m; return [a, b]; });");
		expect(apart.ok ? [apart.js.includes('m ?? []'), apart.warnings.map(({ message }) => message)] : apart).toEqual([true, [expect.stringContaining('nothing was read of it: m')]]);
		// what no reading settles is refused as it was written
		for (const [code, said] of [
			[orders("{ title: { regex: 'a' } }"), /regex/],
			[orders("{ net: { contains: 'a' } }"), /contains/],
			[orders('{ net: { between: [1, 5, 9] } }'), /between/],
			[orders("{ colour: { eq: null } }"), /colour/],
			[lines("aggregate: { count: true, colour: ['quantity'] }", 'r.all'), /colour/]
		] as const) {
			const res = await lint(code);
			expect(JSON.stringify(res.ok ? res.warnings : res.diagnostics), code).toMatch(said);
			expect(res.ok, code).toBe(false);
		}
	});

	it('reads a period by either name of its ends, a limit beside the models, and a name no row has as nothing', async () => {
		const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-ends');
		const lint = (code: string) => lintScript(code, spec, { http: false });
		for (const [code, runs, said] of [
			[
				"return (await tools.read({ request: { orders: { where: { slot: { overlaps: { from: '2026-01-01T00:00:00.000Z', to: null } } } } } })).orders.rows;",
				'{ "start": "2026-01-01T00:00:00.000Z", "end": null }',
				'slot is { start, end }'
			],
			[
				"return (await tools.read({ request: { orders: { where: { term: { contained_by: { start: '2026-01-01', end: '2026-01-31' } } } } } })).orders.rows;",
				'{ "from": "2026-01-01", "to": "2026-01-31" }',
				'term is { from, to }'
			],
			[
				"const from = '2026-01-01T00:00:00.000Z', to = null;\nreturn (await tools.read({ request: { orders: { where: { slot: { overlaps: { from, to } } } } } })).orders.rows;",
				'{ "start": from, "end": to }',
				'slot is { start, end }'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title'] }, lines: { fields: ['quantity'], limit: 5 }, limit: 200 } }); return [r.orders.rows, r.lines.rows];",
				'orders: { limit: 200, fields: ["title"] }, lines: { fields: ["quantity"], limit: 5 } }',
				'limit goes inside each model'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['due_on'] } } }); const [first] = r.orders.rows; return await tools.read({ request: { orders: { where: { due_on: { gte: first?.due_on ?? null } } } } });",
				'gte: first?.due_on ?? null }',
				'first?.due_on ?? null may be null, which a filter takes as is_null: true alone: leave out the rows where it is'
			],
			// (declared apart, the null stands far below what the compiler points at)
			[
				"const r = await tools.read({ request: { orders: { fields: ['title', 'due_on'] } } }); const either = r.orders.rows.map((o) => ({ and: [{ title: { eq: o.title } }, { due_on: { eq: o.due_on } }] })); return await tools.read({ request: { orders: { where: { or: either } } } });",
				'due_on: { eq: o.due_on }',
				'o.due_on may be null, which a filter takes as is_null: true alone: leave out the rows where it is'
			],
			["const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return { count: r.orders.total.count };", 'count: r.orders.total }', 'r.orders.total is the count'],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); const by = new Map(); for (const o of r.orders.rows) by.set(o.title, o.net); return Object.entries(by).map(([title]) => title);",
				'[...by.entries()].map',
				'Object.entries of a Map or a Set is always empty: read as [...by.entries()]'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['slot'] } } }); return r.orders.rows.map((o) => (o.slot && o.slot.from) || '');",
				'o.slot && o.slot.start',
				'o.slot is { start, end }'
			],
			[
				"const r = await tools.read({ request: { lines: { fields: ['quantity'] }, orders: { fields: ['title'], depot: { fields: ['name'] } }, order_by: ['title'], limit: 9 } }); return r;",
				'depot: { fields: ["name"] }, order_by: ["title"], limit: 9 }',
				'what says how to read goes inside the model it follows'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title'] }, limit: 200 } as any }); return r.orders.rows;",
				'orders: { limit: 200, fields: ["title"] }',
				'limit goes inside each model'
			],
			[
				"const r = await tools.read({ request: { prods: { fields: ['code', 'spec'], limit: 9 } } }); return r.prods.rows.map((p) => p.spec);",
				'prods: { model: "products", fields: ["code", "spec"], limit: 9 }',
				'prods read as prods: { model: "products", … }'
			],
			[
				"const r = await tools.read({ request: { prods2026: { fields: ['code', 'spec'], limit: 9 } } }); return r.prods2026.rows.map((p) => p.spec);",
				'prods2026: { model: "products", fields: ["code", "spec"], limit: 9 }',
				'prods2026 read as prods2026: { model: "products", … }'
			],
			[
				"const r = await tools.read({ request: { all: { model: 'products', aggregate: { count: true } }, px: { fields: ['code', 'spec'], limit: 9 } } }); return [r.all, r.px.rows.map((p) => p.spec)];",
				'px: { model: "products", fields: ["code", "spec"], limit: 9 }',
				'px read as px: { model: "products", … }'
			],
			[
				"const r = await tools.read({ request: { orders: { order_by: { 'slot.start': 'desc' }, limit: 9 }, products: { order_by: [{ field: 'name' }] } } }); return r;",
				'orders: { order_by: { slot: "desc" }, limit: 9 }, products: { order_by: [{ "name": "asc" }] }',
				'order_by is'
			],
			[
				"const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } }, makers: { fields: ['name'] } } }); return r.makers.rows.filter((m) => r.products.rows.some((p) => p.maker === m.id));",
				'p.maker?.id === m.id',
				'p.maker is a joined record'
			],
			[
				"const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const n = {}; for (const p of r.products.rows) n[p.maker] = (n[p.maker] ?? 0) + 1; return n;",
				'n[p.maker?.id] = (n[p.maker?.id] ?? 0) + 1',
				'p.maker is a joined record'
			],
			[
				"const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true } } } , products: { model: 'products', fields: ['name'] } } }); return [r.n, r.products.rows];",
				'request: { products: { model: "products", fields: ["name"] }, n: { model: "orders", aggregate: { count: true } } }',
				['one closing bracket too many', 'every read goes inside request']
			],
			[
				"const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true }, names: { model: 'products', fields: ['name'] } } }); return [r.n, r.names.rows];",
				'n: { model: "orders", aggregate: { count: true } }, names: { model: "products", fields: ["name"] }',
				'a closing bracket is missing before names'
			],
			[
				"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: ['title', { year: 'due_on' }] } } } }); return r.orders.rows.filter((x) => x.key.year >= 2025);",
				'Number(x.key["due_on"]?.slice(0, 4)) >= 2025',
				'a group by { year: "due_on" } is keyed "due_on"'
			],
			[
				"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: { month: 'due_on' } } } } }); return r.orders.rows.map((x) => [x.key.month, x.count]);",
				'[x.key["due_on"], x.count]',
				'the first day of its month'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return r.orders.map((o) => o.title);",
				'r.orders.rows.map((o) => o.title)',
				'a read answers a page'
			],
			[
				"const r = await tools.read({ request: { rows: { model: 'orders', fields: ['title'] } } }); const out = []; for (const o of r.rows) out.push(o.title); return out;",
				'for (const o of r.rows.rows)',
				'a read answers a page'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title'], limit: 1 } } }); return [r.orders[0].title, ...r.orders];",
				'[r.orders.rows[0].title, ...r.orders.rows]',
				'a read answers a page'
			],
			[
				"const r = await tools.read({ request: { products: { total: { model: 'products', aggregate: { count: true } } } } }); return r.products.count;",
				'products: { model: "products", aggregate: { count: true } }',
				'products read as the one read it holds'
			],
			// (one said of two models: the first tried lacks the fields)
			[
				"const r = await tools.read({ request: { lines2: { fields: ['quantity'] }, n: { model: 'lines', aggregate: { count: true } }, all: { model: 'products', aggregate: { count: true } }, px: { fields: ['code', 'spec'] } } }); return [r.lines2, r.n, r.all, r.px.rows.map((p) => p.spec)];",
				'px: { model: "products", fields: ["code", "spec"] }',
				['lines2 read as lines2: { model: "lines", … }', 'px read as px: { model: "products", … }']
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); return r.orders.rows.sort((a, b) => b.net.localeCompare(a.net));",
				'sort((a, b) => b.net - a.net)',
				'numbers have no localeCompare'
			],
			[
				"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); return r.orders.rows.map((o) => ({ number: o.number, title: o.title, net: o.net }));",
				'({ number: null, title: o.title, net: o.net })',
				"no 'number'"
			]
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
			expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
		}
		// what may be missing is read past, not a stop
		const products = "const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } });",
			slots = "const r = await tools.read({ request: { orders: { fields: ['slot'] } } });";
		for (const [code, runs, missing] of [
			[`${products} return r.products.rows.map((p) => p.maker.name);`, 'p.maker?.name', 'p.maker'],
			[`${products} return r.products.rows.map((p) => p.maker["name"].length);`, 'p.maker?.["name"].length', 'p.maker'],
			[`${products} return r.products.rows.sort((a, b) => a.maker.name.localeCompare(b.name));`, '(a.maker?.name ?? "").localeCompare(b.name)', 'a.maker'],
			[`${slots} return r.orders.rows.map((o) => o.slot.end.slice(0, 4) + o.slot.end.length);`, 'o.slot.end?.slice(0, 4) + o.slot.end?.length', 'o.slot.end'],
			[`${slots} return r.orders.rows.sort((a, b) => a.slot.end.localeCompare(b.slot.end));`, '(a.slot.end ?? "").localeCompare(b.slot.end)', 'a.slot.end'],
			[`${products} r.products.rows.find((p) => p.name === "x").name`, 'return r.products.rows.find((p) => p.name === "x")?.name;', 'r.products.rows.find'],
			[`${products} const list = r.products.rows.length > 1 ? r.products.rows : null; for (const p of list) p.name; return 1;`, 'for (const p of list ?? [])', 'list']
		] as const) {
			const res = await lint(code);
			expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
			expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining(`nothing was read of it: ${missing}`)]);
		}
		// (what the script was given is its own to know: nothing is said to be missing of it)
		for (const given of [
			'return input.rows.map((row) => row.name);',
			'const rows = input.rows; for (const row of rows) row.name; return rows[0].name;',
			'const [first, ...rest] = input.rows; return [...rest, ...input.more, first].length;',
			'const { party } = input; return Object.keys(party).concat(party.lines.flatMap((line) => [...line.tags]));',
			'const seen = new Set(input.ids); return input.rows.filter((row) => seen.has(row.id)).sort((a, b) => a.on.localeCompare(b.on));'
		]) {
			const res = await lint(given);
			expect(res.ok ? [res.js.includes('?.'), res.js.includes('??'), res.warnings] : res, given).toEqual([false, false, []]);
		}
		const kept = await lint(`${products} const p = r.products.rows.find((one) => one.name === 'x'); p.name = 'y'; return p;`);
		expect(kept.ok ? [kept.js.includes('p.name ='), kept.warnings] : kept).toEqual([true, []]);
		// a text worked out may be any: the run tells whether it is one a field takes. One written wrong is refused
		for (const [given, ok] of [
			['r.orders.rows[0].title.split("|")[0]', true],
			['"shut"', false]
		] as const) {
			const res = await lint(`const r = await tools.read({ request: { orders: { fields: ['title'] } } }); const state = ${given}; return (await tools.read({ request: { orders: { where: { status: { eq: state } } } } })).orders.rows;`);
			expect(res.ok, given).toBe(ok);
		}
		// an answer said to be anything is still held to what it is
		const page = await lint("const r: any = await tools.read({ request: { rows: { model: 'orders', fields: ['title'] } } }); const out = []; for (const o of r.rows) out.push(o.title); return out;");
		expect(page.ok ? page.js : page).toContain('of r.rows.rows');
		const own = await lint("const m = {}; m.a = { n: 1 }; const out = []; for (const [, v] of Object.entries(m)) out.push(await tools.read({ request: { orders: { where: { title: { eq: v } }, fields: ['title'] } } })); return out;");
		expect(own.ok ? true : own).toBe(true);
		// a cast says nothing where what it covers fits, and one that covers a mistake no reading settles still runs as written
		for (const code of [
			"const r = await tools.read({ request: { orders: { fields: ['title'] } } as any }); return r.orders.rows;",
			"const r = await tools.read({ request: { orders: { fields: ['colour'] } } as any }); return r.orders.rows;"
		])
			expect(await lint(code), code).toMatchObject({ ok: true, warnings: [] });
	});

	it('types where by kind, an aggregate root by its measures, and only the writes and answers the tools have', async () => {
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
				payslips: {
					outputs: {
						default: {
							payslips: { fields: 'all' },
							'payslips.employment_id': { fields: 'all' }
						}
					}
				}
			}
		};
		const spec = scopeFor(sampleTools, ranged, { http: false, files: true }, 'cm-ranged');
		const lint = (code: string) => lintScript(code, spec, { http: false });
		// a period field takes its own operators; a range's bounds are no operators of it, at the root or through a link
		expect(
			(
				await lint(
					`const r = await tools.read({ request: { employments: { where: { effective_range: { contains: '2026-12-08' } } }, payslips: { where: { employment_id: { is: { effective_range: { overlaps: { from: '2026-01-01', to: null } } } } } } } }); return r.employments.rows.length + r.payslips.rows.length;`
				)
			).ok
		).toBe(true);
		// (a period compared as a day is, by when it starts)
		for (const where of [
			"payslips: { where: { employment_id: { is: { effective_range: { from: { lte: '2026-12-08' } } } } } }",
			"employments: { where: { effective_range: { lte: '2026-12-08' } } }"
		])
			expect(await lint(`return await tools.read({ request: { ${where} } });`), where).toMatchObject({
				ok: true,
				js: expect.stringMatching(/starts_within/),
				warnings: [{ message: expect.stringContaining('effective_range is a period, compared by when it starts') }]
			});
		// a link still filters by id
		expect(
			(await lint(`return await tools.read({ request: { payslips: { where: { employment_id: { in: ['a', 'b'] } } } } });`)).ok
		).toBe(true);
		// an aggregate root answers its measures (sums as decimal text), grouped by `by` its buckets
		expect(
			(
				await lint(
					`const r = await tools.read({ request: { employments: { aggregate: { sum: ['salary'], by: ['currency'] } }, payslips: { aggregate: { count: true, max: ['employment_id.title'] } } } }); const sums: Array<string | null | undefined> = r.employments.rows.map((b) => b.sum?.salary); return { sums, n: r.payslips.count };`
				)
			).ok
		).toBe(true);
		expect(
			(
				await lint(
					`const r = await tools.read({ request: { payslips: { aggregate: { count: true } } } }); return r.payslips.rows.length;`
				)
			).ok
		).toBe(false);
		// `erase` is no write the agent has; a document answers the files it made
		expect(
			(await lint(`return await tools.act({ acts: { 'employments.erase': { target: [{ id: 'e1' }] } } });`)).ok
		).toBe(false);
		expect(
			(
				await lint(
					`const made = await tools.convert({ to: 'pdf', name: 'a.pdf', markdown: '# A' }); return made.files[0]?.id;`
				)
			).ok
		).toBe(true);
		// a stored file prints to pdf alone; what ffmpeg wrote is typed as `convert`'s files are
		for (const [code, ok] of [
			[`return (await tools.convert({ to: 'pdf', name: 'a.pdf', id: '1' })).files;`, true],
			[`return (await tools.convert({ to: 'docx', name: 'a.docx', id: '1' })).files;`, false],
			// rows made apart from their call keep their literals, mapped or pushed; a wrong one is still refused
			[`const docs = ['a'].map((name) => ({ name, markdown: name, to: 'pdf' })); return await tools.convert(docs[0]);`, true],
			[`const docs = ['a'].map((name) => { return { name, markdown: name, to: 'pdf' }; }); return await tools.convert(docs[0]);`, true],
			[`const docs = []; for (const name of ['a']) docs.push({ name, markdown: name, to: 'pdf' }); return await tools.convert(docs[0]);`, true],
			[`const docs = ['a'].map((name) => ({ name, markdown: name, to: 'xls' })); return await tools.convert(docs[0]);`, false],
			// a paper size is a PDF's
			[`return (await tools.convert({ to: 'pdf', name: 'a', markdown: 'a', page: 'A4' })).files;`, true],
			[`return (await tools.convert({ to: 'docx', name: 'a', markdown: 'a', page: 'A4' })).files;`, false],
			[
				`const { files, shown, log } = await tools.ffmpeg({ args: ['-i', '1', 'a.png'], save: true }); return [files[0]?.id, shown, log];`,
				true
			],
			[`return await tools.ffmpeg({ args: '-i 1 a.png' });`, false]
		] as const)
			expect((await lint(code)).ok, code).toBe(ok);
	});

	it('blocks sandbox-escape patterns, dynamic import, unbounded loops, and hostile result payloads (fuzz)', async () => {
		const spec = defaultScope();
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
			const res = await lintScript(c.code, spec, { http: false });
			expect(res.ok, `${c.name} must be rejected`).toBe(false);
			if (!res.ok) {
				expect(
					res.diagnostics.some((d) => d.code === c.expected),
					`${c.name} diagnostics: ${res.diagnostics.map((d) => d.code).join(', ')}`
				).toBe(true);
			}
		}

		// a number that is not one is warned of, at any depth; a deep value is not
		expect(resultWarnings({ total: Number.NaN, ratio: 'Infinity' }).map((d) => d.code)).toContain('result/non-finite-number');
		let deep: import('../src/decl/values.ts').Json = { leaf: 'ok' };
		for (let i = 0; i < 12; i++) deep = { child: deep };
		expect(resultWarnings(deep)).toEqual([]);
	});

	it('statically rejects invalid ledger filter keys ($runs.state, $logs.fields) and allows many:true file arrays in tools.act', async () => {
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
		const spec = scopeFor(sampleTools, multiFileManifest, { http: false, files: true }, 'cm-ledgers');
		const api = codeModeApi(sampleTools.filter((tool) => tool.caller === 'script'), { http: false });

		const badRuns = await lintScript(
			`const r = await tools.read({ request: { "$runs": { state: "failed" } } }); return { n: r["$runs"].rows.length };`,
			spec,
			{ http: false }
		);
		expect(badRuns.ok).toBe(false);
		if (!badRuns.ok) {
			expect(badRuns.diagnostics.some((d) => d.code === 'code-mode/ledger-filter' && d.message.includes('status'))).toBe(true);
			expect(badRuns.diagnostics.some((d) => d.code === 'TS2322' && d.message.includes("type 'never'"))).toBe(false);
		}

		const badLedgerWhere = await lintScript(
			`const r = await tools.read({ request: { "$runs": { where: { automation: { eq: "x" } } } } }); return { n: r["$runs"].rows.length };`,
			spec,
			{ http: false }
		);
		expect(badLedgerWhere.ok).toBe(false);
		if (!badLedgerWhere.ok) {
			expect(
				badLedgerWhere.diagnostics.some(
					(d) => d.code === 'code-mode/ledger-filter' && d.message.includes("'$runs'") && d.message.includes("'where'")
				)
			).toBe(true);
		}

		const badLogs = await lintScript(
			`const r = await tools.read({ request: { "$logs": { fields: ["event"], limit: 10 } } }); return { n: r["$logs"].rows.length };`,
			spec,
			{ http: false }
		);
		expect(badLogs.ok).toBe(false);
		if (!badLogs.ok) {
			expect(badLogs.diagnostics.some((d) => d.code === 'code-mode/ledger-filter' && d.message.includes("'$logs'"))).toBe(true);
		}

		const goodLedgersAndFiles = await lintScript(
			`
			const r = await tools.read({ request: { "$runs": { status: "failed", limit: 10 }, "$logs": { level: "error", limit: 20 } } });
			const w = await tools.act({ acts: { "quotes.create": [{ title: "X", attachments: ["file-uuid-1", "file-uuid-2"] }] } });
			return { runs: r["$runs"].rows.length, logs: r["$logs"].rows.length, kind: w.kind };
			`,
			spec,
			{ http: false }
		);
		expect(goodLedgersAndFiles.ok).toBe(true);
		// a ledger's filters are its own hover's; the reference says they are flat
		expect(api).toContain('no where or fields');
		expect(api).not.toContain('crops');
		expect(api).not.toMatch(/\b(any|unknown)\b/);
	});

	it('statically enforces declared output relation layers, exposed nested fields, and totals without fields', async () => {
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
		const spec = scopeFor(sampleTools, relManifest, { http: false, files: true }, 'cm-rel');

		// Undeclared nested relation ("signatory") rejected at static lint time
		const badRel = await lintScript(
			`const r = await tools.read({ request: { projects: { fields: ["title"], signatory: { fields: ["name"] } } } }); return { n: r.projects.rows.length };`,
			spec,
			{ http: false }
		);
		expect(badRel.ok).toBe(false);

		// A nested field the layer leaves out is answered by the company's own read; one no read has is refused
		const ownField = await lintScript(
			`const r = await tools.read({ request: { projects: { fields: ["title"], company: { fields: ["stage"] } } } }); return r.projects.rows.map((p) => p.company?.stage === "lead");`,
			spec,
			{ http: false }
		);
		expect(ownField.ok).toBe(true);
		const badNestedField = await lintScript(
			`const r = await tools.read({ request: { projects: { fields: ["title"], company: { fields: ["phase"] } } } }); return { n: r.projects.rows.length };`,
			spec,
			{ http: false }
		);
		expect(badNestedField).toMatchObject({ ok: true, warnings: [{ message: "projects.company has no 'phase': its own fields are given" }] });

		// Fields beside an aggregate on the same layer are left out, and the answer says so
		const aggFields = await lintScript(
			`const r = await tools.read({ request: { projects: { fields: ["title"], aggregate: { count: true } } } }); return { agg: r.projects };`,
			spec,
			{ http: false }
		);
		expect(aggFields.ok ? aggFields.warnings.map(({ message }) => message) : aggFields).toEqual([
			'aggregate answers totals, without fields'
		]);

		// Valid declared nested relation + separate aggregate read both pass
		const good = await lintScript(
			`
			const r = await tools.read({
				request: {
					projects: { fields: ["title", "status"], company: { fields: ["name"] }, limit: 10 },
					companies: { aggregate: { count: true } }
				}
			});
			return { projects: r.projects.rows.length, companies: r.companies.count };
			`,
			spec,
			{ http: false }
		);
		expect(good.ok).toBe(true);

		// When a model exposes `fields: 'all'`, own FK columns (e.g. `finding_id`) are valid in `fields`,
		// while inverse/many relations (`law_changes`) are no field.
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
		const fkSpec = scopeFor(sampleTools, fkAllManifest, { http: false, files: true }, 'cm-fk');
		const exposedChanges = exposed(fkAllManifest, 'changes', 'changes', 'changes', 'default');
		expect(exposedChanges).toContain('finding_id');
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { changes: { fields: ${JSON.stringify(exposedChanges)}, limit: 10 } } }); return { n: r.changes.rows.length, fk: r.changes.rows[0]?.finding_id };`,
					fkSpec,
					{ http: false }
				)
			).ok
		).toBe(true);
		// order_by names what the store sorts by: of the system columns the id and its times
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { changes: { fields: ["effective_from"], order_by: [{ updated_at: "desc" }, { id: "asc" }], limit: 5 } } }); return r.changes.rows;`,
					fkSpec,
					{ http: false }
				)
			).ok
		).toBe(true);
		const unsorted = await lintScript(
			`const r = await tools.read({ request: { changes: { fields: ["effective_from"], order_by: [{ updated_at: "desc" }, { revision: "desc" }], limit: 5 } } }); return r.changes.rows;`,
			fkSpec,
			{ http: false }
		);
		expect(unsorted.ok).toBe(false);
		// Unexpanded FK field is strictly scalar `Id<'findings'>`; expanded relation layer is strictly `{ id, title } | null`
		const expandedOk = await lintScript(
			`const r = await tools.read({ request: { changes: { fields: ["effective_from"], finding_id: { fields: ["title"] }, limit: 10 } } }); return r.changes.rows.map((c) => c.finding_id?.title ?? null);`,
			fkSpec,
			{ http: false }
		);
		expect(expandedOk.ok).toBe(true);
		// read as a record, the id is joined
		const unexpandedObjRead = await lintScript(
			`const r = await tools.read({ request: { changes: { fields: ["effective_from", "finding_id"], limit: 10 } } }); return r.changes.rows.map((c) => c.finding_id.title);`,
			fkSpec,
			{ http: false }
		);
		expect(unexpandedObjRead).toMatchObject({
			ok: true,
			warnings: [
				{ message: expect.stringContaining('finding_id is an id in fields') },
				{ message: expect.stringContaining('nothing was read of it: c.finding_id') }
			]
		});
		const plain = await lintScript(
			`const r = await tools.read({ request: { findings: { fields: ["title"], limit: 10 } } }); return r.findings.rows.map((f) => f.title.id);`,
			fkSpec,
			{ http: false }
		);
		expect(!plain.ok && plain.diagnostics.some((d) => d.code === 'TS2339')).toBe(true);
		// (a field no read has is left out where the others stand, and the answer says so)
		expect(
			await lintScript(
				`const r = await tools.read({ request: { findings: { fields: ["title", "law_changes"], limit: 10 } } }); return { n: r.findings.rows.length };`,
				fkSpec,
				{ http: false }
			)
		).toMatchObject({ ok: true, warnings: [{ message: "findings has no 'law_changes': left out" }] });
		// System models also derive their fields from `tables_of` + `exposed`
		const exposedTeam = exposed(fkAllManifest, 'sys_team', 'sys_team', 'sys_team', 'default');
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { sys_team: { fields: ${JSON.stringify(exposedTeam)}, limit: 10 } } }); return { n: r.sys_team.rows.length };`,
					fkSpec,
					{ http: false }
				)
			).ok
		).toBe(true);
		// Persistent TS 7 snapshot reuse stays strictly isolated across valid/invalid/valid calls and distinct inputNames
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { changes: { fields: ["effective_from"], limit: 5 } } }); return { ok: r.changes.rows.length, x: inputs.note };`,
					fkSpec,
					{ http: false, inputNames: ['note'] }
				)
			).ok
		).toBe(true);
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { changes: { fields: ["not_a_real_col"], limit: 5 } } }); return { ok: r.changes.rows.length };`,
					fkSpec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`const r = await tools.read({ request: { changes: { fields: ["effective_from"], limit: 5 } } }); return { ok: r.changes.rows.length };`,
					fkSpec,
					{ http: false }
				)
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
							now: new Date().toISOString()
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
										const dynamicTitle: string = 'Quote-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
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
							now: new Date().toISOString()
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
							now: new Date().toISOString()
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

	it('the checker accepts only the ledgers bound for this turn', async () => {
		const spec = scopeFor(
			fixedTools('member', false, { source: false, delegation: false }),
			manifest,
			{ http: false, files: true, ledgers: ['$approvals', '$runs'] },
			'cm-bound-ledgers'
		);
		for (const root of ['$logs', '$audit', '$runs', '$approvals']) {
			const bound = root === '$runs' || root === '$approvals';
			expect(spec.scopeDts.includes('"' + root + '"')).toBe(bound);
			expect((await lintScript('return await tools.read({ request: { "' + root + '": {} } });', spec, { http: false })).ok).toBe(bound);
		}
	});

	it('types ledger roots ($logs, $runs, $approvals, $audit), declares flat act callables, and permits download+act composition', async () => {
		const sampleTools = fixedTools('staff', false, { source: true, delegation: false });
		const spec = scopeFor(sampleTools, manifest, { http: true, files: true }, 'cm-ledger-pipe');
		expect(fixedTools('staff', false, { source: true, delegation: true }).find((tool) => tool.name === 'task')?.caller).toBe('direct');
		expect(await inputOf(sampleTools, manifest, 'tools.act.quotes.create', 'cm-ledger-pipe')).toMatch(/^\(?\{ .*\btitle\b.*\}\)?\[\]/);
		expect(spec.scopeDts).toContain('"$logs"');

		const ledgerOk = await lintScript(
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
			spec,
			{ http: false }
		);
		expect(ledgerOk.ok).toBe(true);

		const pipeOk = await lintScript(
			`
			const dl = await tools.download({ url: 'https://example.com/spec.pdf' });
			const saved = await tools.act({
				acts: { 'quotes.create': [{ title: dl.saved, amount: dl.bytes }] }
			});
			return { file: dl.file, kind: saved.kind };
			`,
			spec,
			{ http: false }
		);
		expect(pipeOk.ok).toBe(true);
	});

	it('statically enforces per-automation tools.run input schemas, tools.sync targets, import/state/seq/file/operator contracts, and matches runtime decoders', async () => {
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
		const richScope = everything(richManifest);
		const spec = scopeFor(sampleTools, richManifest, { http: false, files: true }, 'cm-rich');
		const scripted = sampleTools.filter((tool) => tool.caller === 'script');
		expect(automationSignatures(richManifest, richScope).get('allocate')).toContain('mode: "fifo" | "pro_rata"');
		// one call's input is spelled out before a script is written: every name a literal may set, no alias left unopened
		const takes = (path: string) => inputOf(sampleTools, richManifest, path, 'cm-rich');
		const shown = {
			read: await takes('tools.read.quotes'),
			create: await takes('tools.act.quotes.create'),
			run: await takes('tools.run.allocate'),
			sync: await takes('tools.sync.quotes.sheet'),
			runs: await takes('tools.read.$runs'),
			document: await takes('tools.convert')
		};
		for (const [path, text = ''] of Object.entries(shown)) {
			expect(text, path).toMatch(/^\(?\{ /);
			expect(text, path).not.toMatch(/\b(any|unknown|never|undefined)\b|error:|__@|CodeMode|ScalarOps|\u0001/);
		}
		expect(shown.read).toMatch(/\bwhere\?: \{ .*\btitle\?/);
		expect(shown.read).toContain('in?: ("draft" | "sent")[]');
		for (const option of Object.keys(LayerRequestSchema.fields)) expect(shown.read).toMatch(new RegExp(`\\b${option}\\b`));
		expect(shown.create).toContain('status?: "draft" | "sent"');
		expect(shown.run).toContain('automation: "allocate"');
		expect(shown.run).toContain('mode: "fifo" | "pro_rata"');
		expect(shown.sync).toContain('mode: "import"; file: ');
		expect(shown.document).toContain('landscape?: boolean');
		// nothing for what the actor cannot start: a remote sync, an automation kept from agents, a tool or model it does not hold
		for (const path of ['tools.sync.quotes.erp', 'tools.sync.quotes.push_only', 'tools.act.quotes.approve', 'tools.nope'])
			expect(await takes(path), path).toBeUndefined();
		expect(await takes('tools.read.ghost')).toBe('never');
		const api = codeModeApi(scripted, { http: false });
		// the canonical filter operators ride the reference (no invented `neq` / `starts_with`), with every option a read takes
		expect(api).toContain('in');
		expect(api).toContain('like');
		expect(api).not.toContain('neq');
		expect(api).not.toMatch(/\bstarts_with\b/);
		for (const option of Object.keys(LayerRequestSchema.fields)) expect(api, option).toMatch(new RegExp(`\\b${option}\\??:`));

		// Valid automation calls (required input, input_file, no-input automation)
		expect(
			(
				await lintScript(
					`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'fifo', amount: '125.50' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		expect(
			(await lintScript(`return await tools.run({ automation: 'allocate', input_file: 'file-id-1' });`, spec, { http: false })).ok
		).toBe(true);
		expect((await lintScript(`return await tools.run({ automation: 'refresh' });`, spec, { http: false })).ok).toBe(true);

		// Invalid automation calls caught statically before execution
		expect(
			(
				await lintScript(
					`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'fifo', amount: '10', bogus: true } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.run({ automation: 'allocate', input: { quotes: ['id-1'], mode: 'wrong_enum', amount: '10' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.run({ automation: 'allocate', input: { quotes: [{ id: 'id-1' }], mode: 'fifo', amount: '10' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect((await lintScript(`return await tools.run({ automation: 'allocate' });`, spec, { http: false })).ok).toBe(false);
		expect(
			(await lintScript(`return await tools.run({ automation: 'refresh', input: { extra: 1 } });`, spec, { http: false })).ok
		).toBe(false);
		expect((await lintScript(`return await tools.run({ automation: 'hidden_internal' });`, spec, { http: false })).ok).toBe(false);

		// Runtime-backed parity: tools.run `file` (FileRef) + patternless/patterned `seq`
		const archiveSpec = richManifest.automations['archive_doc'];
		if (archiveSpec === undefined) throw new Error('expected archive_doc automation');
		const validFileRef = { id: 'f-1', name: 'quote.pdf', mime: 'application/pdf', size: 512 };
		const validArchiveInput = { attachment: validFileRef, seq_num: 42, seq_code: 'ARC-001' };
		expect(
			(
				await lintScript(
					`return await tools.run({ automation: 'archive_doc', input: ${JSON.stringify(validArchiveInput)} });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		expect(decodeAutomationInput(archiveSpec.input, validArchiveInput).ok).toBe(true);

		for (const badArchiveInput of [
			{ attachment: 'f-1', seq_num: 42, seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: '42', seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: 42, seq_code: 1 }
		]) {
			expect(
				(
					await lintScript(
						`return await tools.run({ automation: 'archive_doc', input: ${JSON.stringify(badArchiveInput)} });`,
						spec,
						{ http: false }
					)
				).ok
			).toBe(false);
			expect(decodeAutomationInput(archiveSpec.input, badArchiveInput).ok).toBe(false);
		}

		// Runtime-backed parity: `<model>.import` contract (`importPlan`)
		const validImport = {
			rows: [{ title: 'Q1', total: '10.00', rate: '1.0000', status: 'draft', seq_num: 1, seq_code: 'Q-001' }],
			on_conflict: 'update',
			on_missing: 'create',
			prune: { title: { ne: 'keep' } },
			dry_run: true
		};
		expect(
			(
				await lintScript(
					`return await tools.act({ acts: { 'quotes.import': ${JSON.stringify(validImport)} } });`,
					spec,
					{ http: false }
				)
			).ok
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
				(
					await lintScript(
						`return await tools.act({ acts: { 'quotes.import': ${JSON.stringify(badImport)} } });`,
						spec,
						{ http: false }
					)
				).ok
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
			(
				await lintScript(
					`return await tools.act({ acts: { 'quotes.create': [${JSON.stringify(validRow)}] } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		expect(decodeInput(richQuoteFields, validRow).ok).toBe(true);

		for (const badRow of [
			{ ...validRow, status: 'bogus_state' },
			{ ...validRow, seq_num: '7' },
			{ ...validRow, seq_code: 7 }
		]) {
			expect(
				(
					await lintScript(
						`return await tools.act({ acts: { 'quotes.create': [${JSON.stringify(badRow)}] } });`,
						spec,
						{ http: false }
					)
				).ok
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
			(
				await lintScript(
					`return await tools.sync({ model: 'quotes', sync: 'erp', input: { partition: 'main' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.sync({ model: 'quotes', sync: 'sheet', input: { mode: 'import', file: 'file-1' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		expect(
			(
				await lintScript(
					`return await tools.sync({ model: 'quotes', sync: 'sheet', input: { mode: 'import' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.sync({ model: 'quotes', sync: 'nonexistent', input: { mode: 'export' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.sync({ model: 'quotes', sync: 'push_only', input: { mode: 'export' } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);

		// Valid decimal/money writes, input_file mutual exclusivity & order_by forms
		expect(
			(
				await lintScript(
					`
				const q = await tools.read({ request: { quotes: { fields: ['title'], order_by: { title: 'asc' } } } });
				const a = await tools.act({ acts: { 'quotes.create': [{ title: 'T', total: '99.50', rate: '1.2500' }] } });
				return { n: q.quotes.rows.length, kind: a.kind };
				`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		expect(
			(await lintScript(`return await tools.act({ input_file: 'file-acts-1' });`, spec, { http: false })).ok
		).toBe(true);
		expect(
			(
				await lintScript(
					`return await tools.act({ acts: { 'quotes.create': [{ title: 'T' }] }, input_file: 'file-acts-1' });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(
				await lintScript(
					`return await tools.act({ acts: { 'quotes.create': [{ title: 'T', total: { amount: '99.50', currency: 'USD' } }] } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(false);
		expect(
			(await lintScript(`return await tools.run({ automation: 'refresh', input: {}, input_file: 'file-1' });`, spec, { http: false })).ok
		).toBe(false);

		// Logical where operators: valid and/or/not pass; Mongo/SQL variants ($or, OR, $and, AND) fail statically
		expect(
			(
				await lintScript(
					`return await tools.read({ request: { quotes: { where: { or: [{ title: { like: '%a%' } }, { title: { like: '%b%' } }] }, fields: ['title'] } } });`,
					spec,
					{ http: false }
				)
			).ok
		).toBe(true);
		for (const badWhere of [
			`{ $or: [{ title: { eq: 'a' } }] }`,
			`{ OR: [{ title: { eq: 'a' } }] }`,
			`{ $and: [{ title: { eq: 'a' } }] }`,
			`{ AND: [{ title: { eq: 'a' } }] }`
		]) {
			expect(
				(
					await lintScript(
						`return await tools.read({ request: { quotes: { where: ${badWhere}, fields: ['title'] } } });`,
						spec,
						{ http: false }
					)
				).ok
			).toBe(false);
		}
	});
});
