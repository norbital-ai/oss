// Code Mode v1 unit & integration tests:
// - TypeScript + AST static analysis of generated scripts before isolate execution
// - Post-execution result lint (empty return, non-finite numbers, nested errors; size is the transcript's bound)
// - A script has the workspace SDK (`ctx`) alone: no tool of the agent's is in reach of one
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
import { catalog_of } from '../src/engine/access/pred.ts';
import { decodeAutomationInput, decodeInput } from '../src/engine/callables/decode.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { Agents } from '../src/engine/services.ts';
import { importPlan } from '../src/engine/write/import.ts';
import { automationSignatures, callInput } from '../src/engine/agent/code-mode-scope.ts';
import { codeModeApi, memberCall } from '../src/engine/agent/code-mode-sdk.ts';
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
import { sessionScoped } from '../src/protocol/schema.ts';
import {
	explainInputBlockCollision,
	parseInputBlocks
} from '../src/engine/agent/code-mode-input-blocks.ts';
import { hiddenEditToolsForModel, usesPatchModel } from '../src/engine/agent/model-policy.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { stepView } from '../src/shell/agent/steps.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import { typing_port } from '@norbital-ai/host-api/node';
import { scriptWorkspace } from './support/script-checker.ts';
import { checker, everything, lintScript, scopeFor } from './support/script-lint.ts';

const READ_OPTIONS = [
	'name',
	'where',
	'order_by',
	'limit',
	'after',
	'search',
	'aggregate',
	'as_of',
	'omit'
];
/** What one call takes, as `describe_workspace` shows it; undefined for a call this scope does not hold. */
const inputOf = async (
	m: EngineManifest,
	path: string,
	tenant = 'code-mode-describe'
): Promise<string | undefined> => {
	const input = callInput(path, everything(m));
	if (input === undefined) return undefined;
	const spec = await scopeFor(m, { files: true }, tenant),
		service = await Effect.runPromise(checker);
	const [shown] = await typing_port(service, scriptWorkspace(tenant)).describe_types({
		preamble: spec.scopeDts,
		expressions: [input.type]
	});
	if (shown?.ok !== true) throw new Error(`${path}: ${shown?.error}`);
	return shown.type;
};

describe('code-mode static script & result linter', () => {
	const defaultScope = () => scopeFor(manifest, { files: true }, 'cm-default');

	it('transpiles valid TypeScript code-mode scripts and allows cursor pagination', async () => {
		const res = await lintScript(
			`
			interface Summary { count: number; names: string[]; }
			const quotes = (after: Cursor | null) => ctx.query.quotes({ name: 'default', limit: 10, ...(after === null ? {} : { after }) });
			let after: Cursor | null = null;
			const names: string[] = [];
			do {
				const page = await quotes(after);
				for (const row of page.rows) names.push(String(row.title));
				after = page.next;
			} while (after !== null);
			const out: Summary = { count: names.length, names };
			return out;
			`,
			await defaultScope()
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.warnings).toHaveLength(0);
			expect(res.js).not.toContain('interface Summary');
		}
	});

	it("holds a script to the SDK's types, by the rules its workspace's own source is held to", async () => {
		const spec = await defaultScope();
		const of = async (code: string) => {
			const answer = await lintScript(code, spec);
			return answer.ok
				? []
				: answer.diagnostics.map(({ code, line, message }) => `${line} ${code} ${message}`);
		};
		for (const code of [
			`const top = [['a', 14.5], ['b', 12]] as const; return top.map(([n, v]) => ({ n, share: v / 26.5 }));`,
			`const by: Record<string, number> = {}; const all = []; for (const q of (await ctx.query.quotes({ name: 'default' })).rows) { by[q.title ?? ''] = (by[q.title ?? ''] ?? 0) + 1; all.push(q); } return { by, all };`,
			`const first = (rows: number[]) => rows[0]; return first([1, 2]);`,
			`const quotes = await ctx.query.quotes({ name: 'default', aggregate: { count: true, max: ['title'], by: ['title'] } }); return quotes.rows.map((row) => [row.key.title, row.count + 1, row.max.title]);`
		])
			expect(await of(code), code).toEqual([]);
		for (const [code, said] of [
			[
				`const r = await ctx.query.quotes({ name: 'default' });\nreturn r.rows.map((q) => q.title * 2);`,
				/^2 TS2362/
			],
			[`const first = (rows) => rows[0]; return first([1, 2]);`, /^1 TS7006/],
			[`return (await ctx.query.quotes({ name: 'default' })).rows[0].title;`, /^1 TS2532/],
			[
				`return await ctx.query.quotes({ name: 'default', limit: 'ten' });`,
				/^1 TS2322 Type 'string' is not assignable to type 'number'/
			],
			[
				`return await ctx.query.pending({ name: 'default' });`,
				/^1 TS2339 Property 'pending' does not exist/
			],
			[
				`return await ctx.query.quotes({ name: 'chosen' });`,
				/Type '"chosen"' is not assignable to type '"default"'/
			],
			[
				`return await ctx.query.quotes({ name: 'default', omit: ['titel'] });`,
				/Did you mean '"title"'\?/
			],
			[`return await ctx.create.quotes([{ amount: 1 }]);`, /'title' is missing/],
			[
				`return await ctx.create.quote([{ title: 'a' }]);`,
				/^1 TS2551 Property 'quote' does not exist .*Did you mean 'quotes'\?/
			],
			// the agent's own tools are no part of a script: it has the SDK
			[`return await tools.describe_workspace({});`, /^1 TS2304 Cannot find name 'tools'/],
			[
				`return await ctx.describe_workspace({});`,
				/^1 TS2339 Property 'describe_workspace' does not exist/
			],
			[`return await fetch('https://example.com');`, /^1 TS2304/],
			[`return await ctx.runs.list({ colour: 'red' });`, /'colour' does not exist/],
			// a variable named `input` redeclares the script's own
			[
				`const input = JSON.parse('{"a":1}'); return input.a;`,
				/^1 TS2300 Duplicate identifier 'input'/
			]
		] as const) {
			expect((await of(code))[0], code).toMatch(said);
		}
	});

	it('blocks /// <reference path> and import host filesystem traversal and isolates tenants across calls', async () => {
		const spec = await defaultScope();
		const dir = mkdtempSync(join(tmpdir(), 'code-mode-lint-sec-'));
		const secretDts = join(dir, 'secret.d.ts');
		writeFileSync(secretDts, 'declare const HOST_SECRET_TOKEN: string;\n', 'utf8');
		try {
			// 1. /// <reference path="/etc/hosts" /> and /// <reference path="<host file>" /> cannot read host files
			const refHosts = await lintScript(
				`/// <reference path="/etc/hosts" />\nreturn { ok: true };`,
				spec
			);
			if (!refHosts.ok) {
				const joined = refHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const refSecretInCode = await lintScript(
				`/// <reference path="${secretDts}" />\nreturn HOST_SECRET_TOKEN;`,
				spec
			);
			expect(refSecretInCode.ok).toBe(false);
			if (!refSecretInCode.ok) {
				// HOST_SECRET_TOKEN must remain unresolved (TS2304), proving secret.d.ts was never loaded
				expect(refSecretInCode.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			const refSecretInDts = await lintScript(`return HOST_SECRET_TOKEN;`, spec, {
				prependScopeDts: `/// <reference path="${secretDts}" />\n`
			});
			expect(refSecretInDts.ok).toBe(false);
			if (!refSecretInDts.ok) {
				expect(refSecretInDts.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 2. import "/etc/hosts" and import "<host file>" cannot read host files or leak file contents
			const importHosts = await lintScript(`import "/etc/hosts";\nreturn { ok: true };`, spec);
			expect(importHosts.ok).toBe(false);
			if (!importHosts.ok) {
				const joined = importHosts.diagnostics.map((d) => d.message).join('\n');
				expect(joined).not.toContain('localhost');
				expect(joined).not.toContain('127.0.0.1');
			}

			const importSecret = await lintScript(
				`import "${secretDts}";\nreturn HOST_SECRET_TOKEN;`,
				spec
			);
			expect(importSecret.ok).toBe(false);
			if (!importSecret.ok) {
				expect(importSecret.diagnostics.some((d) => d.code === 'TS2304')).toBe(true);
			}

			// 3. Isolation in the one checker: tenant A globals never leak into tenant B
			const tenantA = await lintScript(
				`return TENANT_A_ONLY;`,
				{ ...spec, tenant: 'cm-tenant-a' },
				{ appendScopeDts: `\ndeclare global { const TENANT_A_ONLY: string; }\n` }
			);
			expect(tenantA.ok).toBe(true);

			const tenantB = await lintScript(`return TENANT_A_ONLY;`, { ...spec, tenant: 'cm-tenant-b' });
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
				'await ctx.convert.document({ markdown: inputs.report }, { to: "pdf", name: "report.pdf" });'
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
				'await ctx.convert.document({ markdown: inputs.report }, { to: "pdf", name: "report.pdf" });'
			);
		}

		const dup = parseInputBlocks(
			"// @input: a <<'E'\nx\nE\n// @input: a <<'E'\ny\nE\nreturn inputs.a;"
		);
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
				error: 'ctx.update.orders: refused',
				trace: [{ ok: true }, { ok: false }]
			})
		).toBe(
			"ctx.update.orders: refused\n\nOther calls completed: 1. A failed script doesn't undo them."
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
		const spec = await defaultScope();
		const noBlock = await lintScript(`return inputs.patch;`, spec);
		expect(noBlock.ok).toBe(false);
		const withBlock = await lintScript(`return inputs.patch;`, spec, {
			inputNames: ['patch']
		});
		expect(withBlock.ok).toBe(true);
		const typoBlock = await lintScript(`return inputs.ptach;`, spec, {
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
		expect(
			scopeMatches(new Set(expandPermissionScope('run:recalc')), 'run', { automation: 'recalc' })
		).toBe(false);
		// nor a settings change or a write to users, teams, envoys, their channels, connections or the workspace, alone or in a batch
		expect(permissionScopeOf('settings', { op: 'set_agent', input: { system2: 'default' } })).toBe(
			'settings:set_agent'
		);
		for (const scope of [
			'settings:set_agent',
			'tool:request',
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
		expect(
			scopeMatches(new Set(expandPermissionScope('act:sys_team.update')), 'act', {
				acts: { 'sys_team.update': [] }
			})
		).toBe(false);
		expect(sessionScoped('act:quotes.create')).toBe(true);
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
					queries: { default: { employments: { fields: 'all' } } },
					delete: {}
				},
				payslips: {
					queries: {
						default: {
							payslips: { fields: 'all' },
							'payslips.employment_id': { fields: 'all' }
						}
					}
				}
			}
		};
		const spec = await scopeFor(ranged, { files: true }, 'cm-ranged');
		const lint = (code: string) => lintScript(code, spec);
		// a period of days is filtered by its ends, `from` and `to`; those of a period of instants it has not
		expect(
			(
				await lint(
					`return await ctx.query.employments({ name: 'default', where: { effective_range: { from: { lte: '2026-12-08' }, to: { is_null: true } } } });`
				)
			).ok
		).toBe(true);
		expect(
			(
				await lint(
					`return await ctx.query.employments({ name: 'default', where: { effective_range: { start: { lte: '2026-12-08' } } } });`
				)
			).ok
		).toBe(false);
		// or whole, by its own operators, at the root or through a link
		expect(
			(
				await lint(
					`const [employments, payslips] = await Promise.all([ctx.query.employments({ name: 'default', where: { effective_range: { contains: '2026-12-08' } } }), ctx.query.payslips({ name: 'default', where: { employment_id: { is: { effective_range: { overlaps: { from: '2026-01-01', to: null } } } } } })]); return employments.rows.length + payslips.rows.length;`
				)
			).ok
		).toBe(true);
		// a link still filters by id
		expect(
			(
				await lint(
					`return await ctx.query.payslips({ name: 'default', where: { employment_id: { in: ['019ef5bc-9b31-70a5-b2d8-600000000001', '019ef5bc-9b31-70a5-b2d8-600000000002'] } } });`
				)
			).ok
		).toBe(true);
		// an aggregate root answers its measures (sums as decimal text), grouped by `by` its buckets
		expect(
			(
				await lint(
					`const [employments, payslips] = await Promise.all([ctx.query.employments({ name: 'default', aggregate: { sum: ['salary'], by: ['currency'] } }), ctx.query.payslips({ name: 'default', aggregate: { count: true, max: ['employment_id.title'] } })]); const sums: Array<string | null | undefined> = employments.rows.map((b) => b.sum?.salary); return { sums, n: payslips.count };`
				)
			).ok
		).toBe(true);
		expect(
			(
				await lint(
					`const r = await ctx.query.payslips({ name: 'default', aggregate: { count: true } }); return r.rows.length;`
				)
			).ok
		).toBe(false);
		// `erase` is no write the agent has; a document answers the files it made
		expect((await lint(`return await ctx.erase.employments({ target: [{ id: 'e1' }] });`)).ok).toBe(
			false
		);
		expect(
			(
				await lint(
					`const made = await ctx.convert.document({ markdown: '# A' }, { to: 'pdf', name: 'a.pdf' }); return made.id;`
				)
			).ok
		).toBe(true);
		for (const [code, ok] of [
			[
				`return await ctx.convert.document({ file: { id: '1' } }, { to: 'pdf', name: 'a.pdf' });`,
				true
			],
			// a paper size is a PDF's
			[
				`return await ctx.convert.document({ markdown: 'a' }, { to: 'pdf', name: 'a', page: 'A4' });`,
				true
			],
			[
				`return await ctx.convert.document({ markdown: 'a' }, { to: 'docx', name: 'a', page: 'A4' });`,
				false
			],
			// the workspace's own members, as a page has them
			[`return await ctx.runs.list({ automation: 'no_such_automation', limit: 1 });`, false],
			[
				`const { rows } = await ctx.runs.list({ where: { status: { eq: 'failed' } } }); return rows.map((run) => [run.automation, run.error?.code]);`,
				true
			],
			[`return await ctx.runs.list({ status: 'failed' });`, false],
			[
				`return (await ctx.approvals.list({ all: true, limit: 5 })).map((request) => request.status);`,
				true
			],
			[`return await ctx.approvals.list({ limit: '5' });`, false],
			[
				`return (await ctx.logs.list({ level: 'error', run: 'r1' })).rows.map((line) => line.attributes);`,
				true
			],
			[
				`return (await ctx.audit.list({ model: 'payslips' })).rows.map((line) => [line.record, line.actor.label]);`,
				true
			],
			[`return (await ctx.settings.set_retention({ runs_days: 30 })).runs_days;`, true],
			[`return await ctx.settings.set_retention({ days: 30 });`, false],
			[`return (await ctx.geo.search('Raffles Place'))[0]?.point.lat;`, true],
			[`return (await ctx.web.read('https://example.com', { raw: true })).text;`, true],
			[`return await ctx.web.read({ url: 'https://example.com' });`, false],
			[
				`await ctx.browser.navigate('https://example.com'); const page = await ctx.browser.act([{ click: 'e1' }]); await ctx.browser.close(); return page.text;`,
				true
			],
			[`return (await ctx.browser.download('https://example.com/a.pdf')).id;`, true],
			// what a script makes is the person's own: the owner an automation names is no option here
			[
				`return await ctx.browser.download('https://example.com/a.pdf', { for: 'payslips.file' });`,
				false
			],
			[
				`return (await ctx.files.put(new TextEncoder().encode('a'), { name: 'a.txt', mime: 'text/plain' })).id;`,
				true
			],
			[`return await ctx.files.put('a', { name: 'a.txt', mime: 'text/plain' });`, false],
			// a request names a connection by its row
			[
				`const { rows: [row] } = await ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'mcp' } } }); return row?.state === 'connected' ? await ctx.request(row.id, { tool: 'search', input: { words: 'a' } }) : row?.status?.error;`,
				true
			],
			[
				`const { rows: [row] } = await ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'mcp' } } }); return row === undefined ? null : await ctx.request(row.id, { method: 'GET', path: '/a', output: { kind: 'json' } });`,
				false
			],
			[
				`return (await ctx.query.sys_integration({ name: 'default', where: { integration: { eq: 'no_such' } } })).rows;`,
				false
			],
			[
				`return await ctx.request('019ef5bc-9b31-70a5-b2d8-600000000001', { method: 'GET', path: '/a', output: { kind: 'json' } });`,
				false
			]
		] as const)
			expect((await lint(code)).ok, code).toBe(ok);
	});

	it('warns of a result that holds a number that is not one, at any depth', () => {
		expect(resultWarnings({ total: Number.NaN, ratio: 'Infinity' }).map((d) => d.code)).toContain(
			'result/non-finite-number'
		);
		let deep: import('../src/decl/values.ts').Json = { leaf: 'ok' };
		for (let i = 0; i < 12; i++) deep = { child: deep };
		expect(resultWarnings(deep)).toEqual([]);
	});

	it("holds a read to its query's joins and fields", async () => {
		const relManifest: EngineManifest = {
			...manifest,
			models: {
				companies: {
					description: 'A company',
					record_label: 'record.name',
					fields: {
						name: { kind: 'text' },
						stage: { kind: 'enum', values: ['lead', 'client'] },
						look: { kind: 'vector', dim: 3, metric: 'cosine', optional: true }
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
					queries: { default: { companies: { fields: 'all' } } }
				},
				projects: {
					queries: {
						default: {
							projects: { fields: ['title', 'status'] },
							'projects.company': { fields: ['name'] }
						}
					}
				}
			}
		};
		const spec = await scopeFor(relManifest, { files: true }, 'cm-rel');

		// a relation the query does not join is refused before the script runs
		const badRel = await lintScript(
			`const r = await ctx.query.projects({ name: 'default', omit: ['signatory'] }); return { n: r.rows.length };`,
			spec
		);
		expect(badRel.ok).toBe(false);

		// a field the join does not declare is refused, though the company's own query has it
		const ownField = await lintScript(
			`const r = await ctx.query.projects({ name: 'default' }); return r.rows.map((project) => project.company?.stage);`,
			spec
		);
		expect(ownField.ok ? '' : ownField.diagnostics.map(({ message }) => message).join()).toContain(
			"Property 'stage' does not exist"
		);

		// Valid declared nested relation + separate aggregate read both pass
		const good = await lintScript(
			`
			const [projects, companies] = await Promise.all([
				ctx.query.projects({ name: 'default', limit: 10 }),
				ctx.query.companies({ name: 'default', aggregate: { count: true } })
			]);
			return { projects: projects.rows.length, companies: companies.count };
			`,
			spec
		);
		expect(good.ok).toBe(true);
		// the lists of several models, each looked through in turn
		expect(
			await lintScript(
				`const [projects, companies] = await Promise.all([ctx.query.projects({ name: 'default' }), ctx.query.companies({ name: 'default' })]);
				const hits: string[] = [];
				for (const [model, rows] of Object.entries({ projects: projects.rows, companies: companies.rows }))
					if (rows.filter((row) => JSON.stringify(row).includes('a')).length > 0) hits.push(model);
				return hits;`,
				spec
			)
		).toMatchObject({ ok: true });
		// a value is looked up in a list, a set and a map of its own kind, once it is known to be there
		const lookedUp = (sought: string) =>
			lintScript(
				`const { rows } = await ctx.query.projects({ name: 'default' });
				const ids = rows.map((row) => row.id), known = new Set(ids), titles = new Map(rows.map((row) => [row.id, row.title]));
				const one = rows.find((row) => row.title === 'a');
				return [ids.includes(${sought}), known.has(${sought}), titles.get(${sought})];`,
				spec
			);
		expect(await lookedUp('one!.id')).toMatchObject({ ok: true });
		expect(await lookedUp('one?.id ?? null')).toMatchObject({ ok: false });
		// a vector is computed with as any list of numbers
		expect(
			await lintScript(
				`const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
				const { rows } = await ctx.query.companies({ name: 'default' });
				return rows.map((row) => (row.look === null ? null : dot(row.look, row.look)));`,
				spec
			)
		).toMatchObject({ ok: true });

		// a receipt lists the nested rows too: the record's own is found by its model, as the client's description has it
		const nestedSpec = await scopeFor(
			{
				...relManifest,
				exposures: {
					...relManifest.exposures,
					companies: {
						queries: { default: { companies: { fields: 'all' } } },
						create: {
							columns: { companies: ['name', 'stage'], 'companies.projects': ['title', 'status'] }
						}
					},
					projects: {
						queries: { default: { projects: { fields: ['title', 'status'] } } },
						create: { columns: { projects: ['title', 'status', 'company'] } }
					}
				}
			},
			{ files: true },
			'cm-nested'
		);
		const linked = (own: string) =>
			lintScript(
				`const made = await ctx.create.companies([{ name: 'A', stage: 'lead', projects: [{ title: 'B', status: 'C' }] }]);
				const company = ${own};
				if (company === undefined) return null;
				return ctx.create.projects([{ title: 'D', status: 'E', company }]);`,
				nestedSpec
			);
		expect(await linked("made.records.find((r) => r.model === 'companies')?.id")).toMatchObject({
			ok: true
		});
		expect(await linked('made.records[0]?.id')).toMatchObject({ ok: false });
		// one read over several models' names is no call: each is written out
		expect(
			await lintScript(
				`const out = [];
				for (const model of ['companies', 'projects'] as const) out.push((await ctx.query[model]({ name: 'default' })).total);
				return out;`,
				spec
			)
		).toMatchObject({ ok: false });

		// a link the query joins holds the linked row in place of its id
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
				findings: { queries: { default: { findings: { fields: 'all' } } } },
				changes: {
					queries: {
						default: {
							changes: { fields: 'all' },
							'changes.finding_id': { fields: ['title'] }
						}
					}
				}
			}
		};
		const fkSpec = await scopeFor(fkAllManifest, { files: true }, 'cm-fk');
		expect(
			await lintScript(
				`const changes = await ctx.query.changes({ name: 'default', limit: 10 }); return { n: changes.rows.length, finding: changes.rows[0]?.finding_id?.title };`,
				fkSpec
			)
		).toMatchObject({ ok: true });
		// order_by names what the store sorts by: of the system columns the id and its times
		expect(
			await lintScript(
				`const r = await ctx.query.changes({ name: 'default', order_by: [{ updated_at: "desc" }, { id: "asc" }], limit: 5 }); return r.rows;`,
				fkSpec
			)
		).toMatchObject({ ok: true });
		const unsorted = await lintScript(
			`const r = await ctx.query.changes({ name: 'default', order_by: [{ updated_at: "desc" }, { revision: "desc" }], limit: 5 }); return r.rows;`,
			fkSpec
		);
		expect(unsorted.ok).toBe(false);
		const expandedOk = await lintScript(
			`const r = await ctx.query.changes({ name: 'default', limit: 10 }); return r.rows.map((c) => c.finding_id?.title ?? null);`,
			fkSpec
		);
		expect(expandedOk.ok).toBe(true);
		const unexpandedObjRead = await lintScript(
			`const r = await ctx.query.changes({ name: 'default', limit: 10 }); return r.rows.map((c) => c.finding_id.title);`,
			fkSpec
		);
		// a joined row may be missing: strict null checks are the page's own
		expect(!unexpandedObjRead.ok && unexpandedObjRead.diagnostics.map((d) => d.code)).toEqual([
			'TS18047'
		]);
		const plain = await lintScript(
			`const r = await ctx.query.findings({ name: 'default', limit: 10 }); return r.rows.map((f) => f.title.id);`,
			fkSpec
		);
		expect(!plain.ok && plain.diagnostics.some((d) => d.code === 'TS2339')).toBe(true);
		// the rows that link here are there only when the query joins them
		expect(
			await lintScript(
				`return (await ctx.query.findings({ name: 'default', limit: 10 })).rows.map((f) => f.law_changes);`,
				fkSpec
			)
		).toMatchObject({ ok: false });
		// a system model reads the same way
		expect(
			await lintScript(
				`const teams = await ctx.query.sys_team({ name: 'default', omit: ['policies'], limit: 10 }); return teams.rows.map((t) => t.name);`,
				fkSpec
			)
		).toMatchObject({ ok: true });
		// Persistent TS 7 snapshot reuse stays strictly isolated across valid/invalid/valid calls and distinct inputNames
		expect(
			await lintScript(
				`const r = await ctx.query.changes({ name: 'default', limit: 5 }); return { ok: r.rows.length, x: inputs.note };`,
				fkSpec,
				{ inputNames: ['note'] }
			)
		).toMatchObject({ ok: true });
		expect(
			await lintScript(
				`const r = await ctx.query.changes({ name: 'default', omit: ['nope'], limit: 5 }); return { ok: r.rows.length };`,
				fkSpec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`const r = await ctx.query.changes({ name: 'default', limit: 5 }); return { ok: r.rows.length };`,
				fkSpec
			)
		).toMatchObject({ ok: true });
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
			queries: { default: { quotes: { fields: 'all' } } },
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
										const res = await ctx.create.quotes([
												{ title: 'Alpha', amount: 10 },
												{ title: 'Beta', amount: 20 }
											]);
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
										const res = await ctx.create.quotes([
												{ title: 'Gamma', amount: 30 },
												{ title: 'Delta', amount: 40 }
											]);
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
										const found = await ctx.query.quotes({ name: 'default', limit: 1 });
										const row = found.rows[0];
										if (row === undefined) return null;
										const del = await ctx.delete.quotes([{ target: { id: row.id, revision: row.revision } }]);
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

					// request 0 offers the agent's own tools: what a script's `ctx` runs is offered by no name
					const offeredNames = (seenRequests[0]?.tools ?? []).map((tool) => tool.name);
					expect(offeredNames.length).toBeGreaterThan(0);
					const ofScripts = fixedTools('staff', false, { source: true, delegation: true })
						.filter((tool) => tool.caller === 'client')
						.map((tool) => tool.name);
					expect(ofScripts.length).toBeGreaterThan(0);
					for (const name of offeredNames) expect(ofScripts).not.toContain(name);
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
					expect(declinedWire?.tool?.trace?.[0]?.tool).toBe('query');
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
										const existing = await ctx.query.quotes({ name: 'default', limit: 5 });
										const dynamicTitle: string = 'Quote-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
										const res = await ctx.create.quotes([
												{ title: dynamicTitle + '-A', amount: existing.rows.length + 100 },
												{ title: dynamicTitle + '-B', amount: existing.rows.length + 200 }
											]);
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
					const frozenInput = card.meta?.tag === 'confirm' ? card.meta.inner?.input : undefined;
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
					expect(cardWire?.call?.pre_trace?.[0]?.tool).toBe('query');

					// One-time Approve (session: false) MUST commit the EXACT frozen titles (zero TOCTOU / zero timestamp drift)
					const afterApprove = yield* agent.confirm(card.id, true, adminAuth, { session: false });
					expect(afterApprove.reply?.text).toBe('Created deterministic quote.');

					const dbRows = yield* t.db.rows(
						Schema.Struct({ title: Schema.String, amount: Schema.Number }),
						{
							text: 'SELECT title, amount FROM quotes ORDER BY amount ASC',
							params: []
						}
					);
					expect(dbRows).toEqual([
						{ title: frozenTitle, amount: 100 },
						{ title: frozenTitle.replace(/-A$/, '-B'), amount: 200 }
					]);

					// Merged linear trace has BOTH pre-pause read (seq 1) AND settled write (seq 2)
					const settled = (yield* agent.transcript(conv)).find((r) => r.id === card.id);
					if (settled === undefined) throw new Error('expected settled row');
					const wire = transcriptRow(settled, true, false);
					expect(wire?.tool?.trace).toHaveLength(2);
					expect(wire?.tool?.trace?.[0]).toMatchObject({ seq: 1, tool: 'query', ok: true });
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
								audience: 'member',
								description: 'Read-only quotes viewer',
								grants: {
									quotes: {
										queries: { default: {} }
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
										const got = await ctx.query.quotes({ name: 'default' });
										return { count: got.rows.length, trace: [], summary: 'Nothing read' };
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
										return await ctx.create.quotes([{ title: 'Unauthorized', amount: 999 }]);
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
						.rows(Schema.Struct({ id: Schema.String }), {
							text: 'SELECT id FROM quotes',
							params: []
						})
						.pipe(Effect.map((r) => r.length));
					expect(count).toBe(0);

					// Step 1's host-recorded trace CANNOT be spoofed by returning `{ trace: [] }`
					const rows = yield* agent.transcript(conv);
					const readStep = rows.find((r) => r.role === 'tool' && r.content.id === 'rbac-1');
					if (readStep === undefined) throw new Error('expected readStep');
					const readWire = transcriptRow(readStep, true, false);
					expect(readWire?.tool?.trace).toHaveLength(1);
					expect(readWire?.tool?.trace?.[0]).toMatchObject({ tool: 'query', ok: true });
					expect(
						stepView('run_js', { code: 'return 1;' }, undefined, readWire?.tool?.trace).verb
					).toBe('Ran action');

					// Step 2's unauthorized write failed (never even paused for confirmation or wrote rows)
					const writeStep = rows.find((r) => r.role === 'tool' && r.content.id === 'rbac-2');
					if (writeStep === undefined) throw new Error('expected writeStep');
					const writeWire = transcriptRow(writeStep, true, false);
					expect(writeWire?.tool?.failed).toBe(true);
				})
			)
	);

	it('statically enforces per-automation ctx.run input schemas, ctx.sync_control targets, import/state/seq/file/operator contracts, and matches runtime decoders', async () => {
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
					key: ['title'],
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
						columns: {
							quotes: ['title', 'amount', 'total', 'rate', 'status', 'seq_num', 'seq_code']
						}
					},
					update: {
						columns: {
							quotes: ['title', 'amount', 'total', 'rate', 'status', 'seq_num', 'seq_code']
						}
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
		const richScope = everything(richManifest);
		const spec = await scopeFor(richManifest, { files: true }, 'cm-rich');
		expect(automationSignatures(richManifest, richScope).get('allocate')).toContain(
			'mode: "fifo" | "pro_rata"'
		);
		// one call's input is spelled out before a script is written: every name a literal may set, no alias left unopened
		const takes = (path: string) => inputOf(richManifest, path, 'cm-rich');
		const shown = {
			read: await takes('ctx.query.quotes'),
			create: await takes('ctx.create.quotes'),
			sync: await takes('quotes.sheet')
		};
		for (const [path, text = ''] of Object.entries(shown)) {
			expect(text, path).toMatch(/^\(?\{ /);
			expect(text, path).not.toMatch(
				/\b(any|unknown|never|undefined)\b|error:|__@|CodeMode|ScalarOps|\u0001/
			);
		}
		expect(shown.read).toMatch(/\bwhere\?: \{ .*\btitle\?/);
		expect(shown.read).toContain('in?: ("draft" | "sent")[]');
		for (const option of READ_OPTIONS) expect(shown.read).toMatch(new RegExp(`\\b${option}\\b`));
		// a new row starts at its state's first
		expect(shown.create).toMatch(/status\?: "draft"[;,} ]/);
		expect(shown.create).not.toContain('"sent"');
		expect(shown.sync).toContain('mode: "import"; file: ');
		// a member no workspace changes is told as its types have it
		expect(memberCall('ctx.convert.document')).toMatch(
			/^ctx\.convert\.document\(source: \{ markdown: string \} .*landscape\?: boolean/
		);
		expect(memberCall('ctx.audit.list')).toMatch(/; AuditLine = \{ /);
		expect(memberCall('ctx.query.quotes')).toBeUndefined();
		// nothing for what the actor cannot start: a remote sync, an automation kept from agents, a verb or model it does not hold
		for (const path of [
			'quotes.erp',
			'quotes.push_only',
			'ctx.approve.quotes',
			'ctx.erase.quotes',
			'describe_workspace'
		])
			expect(await takes(path), path).toBeUndefined();
		await expect(takes('ctx.query.ghost')).rejects.toThrow('ReadableName');
		const api = codeModeApi(() => true);
		// the canonical filter operators ride the reference (no invented `neq` / `starts_with`), with every option a read takes
		expect(api).toContain('in');
		expect(api).toContain('like');
		expect(api).not.toContain('neq');
		expect(api).not.toMatch(/\bstarts_with\b/);
		for (const option of READ_OPTIONS) expect(api, option).toMatch(new RegExp(`\\b${option}\\??:`));

		// Valid automation calls (required input, input_file, no-input automation)
		expect(
			await lintScript(
				`return await ctx.run('allocate', { quotes: ['019ef5bc-9b31-70a5-b2d8-600000000001'], mode: 'fifo', amount: '125.50' });`,
				spec
			)
		).toMatchObject({ ok: true });
		expect(
			await lintScript(
				`return await ctx.run('allocate', { quotes: [], mode: 'fifo', amount: '1', note: 'x' });`,
				spec
			)
		).toMatchObject({ ok: true });
		expect(await lintScript(`return await ctx.run('refresh', {});`, spec)).toMatchObject({
			ok: true
		});

		// Invalid automation calls caught statically before execution
		expect(
			await lintScript(
				`return await ctx.run('allocate', { quotes: ['019ef5bc-9b31-70a5-b2d8-600000000001'], mode: 'fifo', amount: '10', bogus: true });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.run('allocate', { quotes: ['019ef5bc-9b31-70a5-b2d8-600000000001'], mode: 'wrong_enum', amount: '10' });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.run('allocate', { quotes: [{ id: '019ef5bc-9b31-70a5-b2d8-600000000001' }], mode: 'fifo', amount: '10' });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(await lintScript(`return await ctx.run('allocate', {});`, spec)).toMatchObject({
			ok: false
		});
		expect(await lintScript(`return await ctx.run('refresh', { extra: 1 });`, spec)).toMatchObject({
			ok: false
		});
		expect(await lintScript(`return await ctx.run('hidden_internal', {});`, spec)).toMatchObject({
			ok: false
		});

		// Runtime-backed parity: ctx.run `file` (FileRef) + patternless/patterned `seq`
		const archiveSpec = richManifest.automations['archive_doc'];
		if (archiveSpec === undefined) throw new Error('expected archive_doc automation');
		const validFileRef = { id: 'f-1', name: 'quote.pdf', mime: 'application/pdf', size: 512 };
		const validArchiveInput = { attachment: validFileRef, seq_num: 42, seq_code: 'ARC-001' };
		expect(
			await lintScript(
				`return await ctx.run('archive_doc', ${JSON.stringify(validArchiveInput)});`,
				spec
			)
		).toMatchObject({ ok: true });
		expect(decodeAutomationInput(archiveSpec.input, validArchiveInput).ok).toBe(true);

		for (const badArchiveInput of [
			{ attachment: 'f-1', seq_num: 42, seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: '42', seq_code: 'ARC-001' },
			{ attachment: validFileRef, seq_num: 42, seq_code: 1 }
		]) {
			expect(
				await lintScript(
					`return await ctx.run('archive_doc', ${JSON.stringify(badArchiveInput)});`,
					spec
				)
			).toMatchObject({ ok: false });
			expect(decodeAutomationInput(archiveSpec.input, badArchiveInput).ok).toBe(false);
		}

		// Runtime-backed parity: `<model>.import` contract (`importPlan`)
		const validImport = {
			rows: [
				{
					title: 'Q1',
					total: '10.00',
					rate: '1.0000',
					status: 'draft',
					seq_num: 1,
					seq_code: 'Q-001'
				}
			],
			on_conflict: 'update',
			on_missing: 'create',
			prune: { title: { ne: 'keep' } },
			dry_run: true
		};
		expect(
			await lintScript(`return await ctx.import.quotes(${JSON.stringify(validImport)});`, spec)
		).toMatchObject({ ok: true });
		const plannedOk = Effect.runSync(importPlan(richManifest, 'quotes', validImport, ['title']));
		expect('kind' in plannedOk).toBe(false);

		for (const badImport of [
			[{ title: 'Q1' }],
			{ rows: [{ title: 'Q1' }] },
			{ rows: [{ title: 'Q1' }], on_conflict: 'update', prune: true },
			{ rows: [{ title: 'Q1' }], on_conflict: 'update', dry_run: false }
		]) {
			expect(
				await lintScript(`return await ctx.import.quotes(${JSON.stringify(badImport)});`, spec)
			).toMatchObject({ ok: false });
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
			status: 'draft',
			seq_num: 7,
			seq_code: 'Q-007'
		};
		expect(
			await lintScript(`return await ctx.create.quotes([${JSON.stringify(validRow)}]);`, spec)
		).toMatchObject({ ok: true });
		expect(decodeInput(richQuoteFields, validRow).ok).toBe(true);

		for (const badRow of [
			{ ...validRow, status: 'bogus_state' },
			{ ...validRow, seq_num: '7' },
			{ ...validRow, seq_code: 7 }
		]) {
			expect(
				await lintScript(`return await ctx.create.quotes([${JSON.stringify(badRow)}]);`, spec)
			).toMatchObject({ ok: false });
			expect(decodeInput(richQuoteFields, badRow).ok).toBe(false);
		}

		// a state is no choice of a new row: the database starts it at its first
		expect(
			await lintScript(
				`return await ctx.create.quotes([${JSON.stringify({ ...validRow, status: 'sent' })}]);`,
				spec
			)
		).toMatchObject({ ok: false });
		// what a write answers names its own rows, in the type names a shape is told in
		expect(
			await lintScript(
				`const made = await ctx.create.quotes([${JSON.stringify(validRow)}]); const [row] = made.records; if (row === undefined) return null; const id: Id<'quotes'> = row.id; return await ctx.update.quotes([{ target: { id, revision: row.revision }, set: { title: 'U' } }]);`,
				spec
			)
		).toMatchObject({ ok: true });

		// Runtime-backed parity: canonical `where` filter operators (`ne`, `like` succeed; `neq`, `starts_with` fail)
		const cat = catalog_of(richManifest);
		expect(
			Result.isSuccess(
				Effect.runSync(
					Effect.result(where(cat, 'quotes', { title: { ne: 'Old', like: '%Acme%' } }))
				)
			)
		).toBe(true);
		expect(
			Result.isFailure(
				Effect.runSync(Effect.result(where(cat, 'quotes', { title: { neq: 'Old' } })))
			)
		).toBe(true);
		expect(
			Result.isFailure(
				Effect.runSync(Effect.result(where(cat, 'quotes', { title: { starts_with: 'Ac' } })))
			)
		).toBe(true);

		// Valid & invalid ctx.sync_control calls: file syncs only
		expect(
			await lintScript(
				`return await ctx.sync_control('quotes', 'erp', { partition: 'main' });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.sync_control('quotes', 'sheet', { mode: 'import', file: 'file-1' });`,
				spec
			)
		).toMatchObject({ ok: true });
		expect(
			await lintScript(
				`return await ctx.sync_control('quotes', 'sheet', { mode: 'import' });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.sync_control('quotes', 'nonexistent', { mode: 'export' });`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.sync_control('quotes', 'push_only', { mode: 'export' });`,
				spec
			)
		).toMatchObject({ ok: false });

		// Valid decimal/money writes, input_file mutual exclusivity & order_by forms
		expect(
			await lintScript(
				`
				const q = await ctx.query.quotes({ name: 'default', order_by: { title: 'asc' } });
				const a = await ctx.create.quotes([{ title: 'T', total: '99.50', rate: '1.2500' }]);
				return { n: q.rows.length, kind: a.kind };
				`,
				spec
			)
		).toMatchObject({ ok: true });
		expect(
			await lintScript(`return await ctx.create.quotes([{ title: 'T' }]);`, spec)
		).toMatchObject({ ok: false });
		expect(
			await lintScript(
				`return await ctx.create.quotes([{ title: 'T', total: { amount: '99.50', currency: 'USD' } }]);`,
				spec
			)
		).toMatchObject({ ok: false });
		expect(await lintScript(`return await ctx.run('refresh', { day: 1 });`, spec)).toMatchObject({
			ok: false
		});

		// Logical where operators: and, or, not
		expect(
			await lintScript(
				`return await ctx.query.quotes({ name: 'default', where: { or: [{ title: { like: '%a%' } }, { title: { like: '%b%' } }] }, });`,
				spec
			)
		).toMatchObject({ ok: true });
	});
});
