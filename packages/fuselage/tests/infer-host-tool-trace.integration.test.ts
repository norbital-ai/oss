import { required } from './support/required.ts';
// An automation's `ctx.ai.sys_2.infer` host tool steps (web search, browsing) each leave one `infer.tool` event on the
// run: what was searched or opened, so a research run proves the steps it took.
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema, Stream } from 'effect';
import type { Json } from '../src/decl/values.ts';
import { type AiRequest, Port, uuidv7 } from '@norbital-ai/host-api';
import type { ActOutcome as Outcome } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai } from '../src/engine/ports.ts';
import { TestWorkspace, respond_system_1, type Kit } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { act_reply, q_reply, route_fixture, type FixtureRoute } from './support/route-fixture.ts';

const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		invoices: {
			description: 'A supplier invoice',
			record_label: 'record.number',
			fields: {
				number: { kind: 'text' },
				supplier: { kind: 'text' },
				amount: { kind: 'int' },
				note: { kind: 'text', optional: true }
			}
		},
		purchase_orders: {
			description: 'A purchase order',
			record_label: 'record.number',
			fields: {
				number: { kind: 'text' },
				supplier: { kind: 'text' },
				amount: { kind: 'int' },
				margin: { kind: 'int' }
			}
		},
		ledgers: {
			description: 'Not for matching',
			record_label: 'record.title',
			fields: { title: { kind: 'text' }, note: { kind: 'text', optional: true } }
		}
	},
	relationships: {},
	exposures: {
		invoices: {
			outputs: { default: { invoices: { fields: 'all' } } },
			create: { columns: { invoices: ['number', 'supplier', 'amount'] }, effect: true },
			update: { columns: { invoices: ['note'] } }
		},
		purchase_orders: {
			outputs: { default: { purchase_orders: { fields: 'all' } } },
			create: { columns: { purchase_orders: ['number', 'supplier', 'amount', 'margin'] } }
		},
		ledgers: {
			outputs: { default: { ledgers: { fields: 'all' } } },
			create: { columns: { ledgers: ['title'] }, effect: true },
			update: { columns: { ledgers: ['note'] } }
		}
	},
	policies: {
		matcher: {
			description: 'Matches invoices',
			grants: {
				invoices: { outputs: { default: {} }, update: {} },
				purchase_orders: { outputs: { default: {} } }
			},
			capabilities: { tools: ['web_search'] }
		},
		prober: {
			description: 'Probes fail-closed host tool gates',
			grants: {
				ledgers: { outputs: { default: {} }, create: {}, update: {} }
			},
			capabilities: {
				tools: ['needs_confirm', 'writable_tool', 'studio_preview', 'edit_source']
			}
		},
		clerk: {
			description: 'Enters documents',
			grants: {
				invoices: { outputs: { default: {} }, create: {}, update: {} },
				purchase_orders: { outputs: { default: {} }, create: {} },
				ledgers: { outputs: { default: {} }, create: {}, update: {} }
			},
			capabilities: { automations: ['probe'] }
		}
	},
	automations: {
		match: {
			description: 'Match new invoices',
			input: { ids: { kind: 'ref', to: 'invoices', many: true } },
			policies: ['matcher']
		},
		probe: {
			description: 'Probe a host tool inside ai.infer',
			input: { tool: { kind: 'text' } },
			policies: ['prober']
		}
	},
	integrations: {},

	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;
const guest = program(`import { Effect, Result } from 'effect';
const output = { kind: 'object', fields: { matched: { kind: 'bool' }, po: { kind: 'text' } } };
const infer = (ctx, inv) => Effect.result(ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'Match invoice ' + inv.number, output, tools: ['web_search'], steps: 2, label: inv.number }));
export default {
model: {
	invoices: { bodies: { effect: { create: function* (changes, ctx) {
		yield* ctx.schedule('match', { ids: changes.map((change) => change.after.id) });
	} } } },
	ledgers: { bodies: { effect: { create: function* (changes, ctx) {
		for (const change of changes) {
			if (change.after.title !== 'admin-probe') continue;
			const r = yield* Effect.result(ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'Admin tool check', output, tools: ['web_search'] }));
			yield* ctx.act({ 'ledgers.update': [{ target: change.after, set: { note: Result.isFailure(r) ? r.failure._tag + ': ' + r.failure.reason : 'allowed' } }] });
		}
	} } } }
},
automation: {
	match: { body: function* (input, ctx) {
		for (const id of input.ids) {
			const inv = (yield* ctx.query({ invoices: { where: { id: { eq: id } } } })).invoices.rows[0];
			const r = yield* infer(ctx, inv);
			yield* ctx.act({ 'invoices.update': [{ target: inv, set: { note: Result.isFailure(r) ? 'failed' : JSON.stringify(r.success) } }] });
		}
	} },
	probe: { body: function* (input, ctx) {
		const r = yield* Effect.result(ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'Probe ' + input.tool, output, tools: [input.tool] }));
		const summary = Result.isFailure(r) ? r.failure._tag + ': ' + r.failure.reason : 'allowed';
		yield* ctx.act({ 'ledgers.create': [{ title: input.tool + ' => ' + summary }] });
	} }
} };`);

type Step = Ai['Service']['infer'];
const use =
	(calls: readonly { id: string; name: string; input: Json }[]): Step =>
	() =>
		Stream.succeed({
			_tag: 'Response',
			response: { content: '', tool_calls: calls, finish: 'tool', usage: { input: 1, output: 1 } }
		});
const cassette = (steps: readonly Step[]) => {
	const requests: AiRequest[] = [];
	let index = 0;
	const port: Ai['Service'] = {
		ask: respond_system_1,
		maxChoices: undefined,
		models: ['default'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Effect.succeed({ models: [{ id: 'default', label: 'Default' }], default: 'default' }),
		embed: () => Port.unavailable('ai.embed'),
		infer: (request) =>
			Stream.unwrap(
				Effect.sync(() => {
					requests.push(request);
					const step = steps[index++];
					return step === undefined
						? Stream.fail(Port.failure('ai')(new Error('cassette exhausted')))
						: step(request);
				})
			)
	};
	return { port, requests };
};
const open = (steps: readonly Step[]) =>
	Effect.gen(function* () {
		const ai = cassette(steps);
		const forbiddenCalls: string[] = [];
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				guest: yield* guest,
				ports: Layer.succeed(Ai, ai.port),
				host: {
					agent: {
						host_tools: [
							{
								name: 'web_search',
								caller: 'script',
								read_only: true,
								behavior: { data: true },
								description: 'Search the web',
								input: { type: 'object' },
								output: { type: 'object', properties: { results: { type: 'array', items: { type: 'object' } } }, required: ['results'] },
								call: async () => ({ results: [{ url: 'https://law.example/act' }] })
							},
							{
								name: 'needs_confirm',
								caller: 'script',
								read_only: true,
								confirm: () => true,
								behavior: {},
								description: 'Confirmable tool',
								input: { type: 'object' },
								call: async () => {
									forbiddenCalls.push('needs_confirm');
									return { ok: true };
								}
							},
							{
								name: 'writable_tool',
								caller: 'script',
								read_only: false,
								behavior: {},
								description: 'Mutating host tool',
								input: { type: 'object' },
								call: async () => {
									forbiddenCalls.push('writable_tool');
									return { ok: true };
								}
							},
							{
								name: 'studio_preview',
								caller: 'script',
								read_only: true,
								studio: 'preview',
								behavior: {},
								description: 'Studio tool',
								input: { type: 'object' },
								call: async () => {
									forbiddenCalls.push('studio_preview');
									return { ok: true };
								}
							},
							{
								name: 'edit_source',
								caller: 'script',
								read_only: true,
								behavior: { source_edit: true },
								description: 'Source authoring tool',
								input: { type: 'object' },
								call: async () => {
									forbiddenCalls.push('edit_source');
									return { ok: true };
								}
							},
							{
								name: 'ungranted_read',
								caller: 'script',
								read_only: true,
								behavior: {},
								description: 'Read-only host tool not granted by policy',
								input: { type: 'object' },
								call: async () => {
									forbiddenCalls.push('ungranted_read');
									return { ok: true };
								}
							}
						]
					}
				}
			})
		);
		return {
			t: Context.get(context, TestWorkspace),
			route: yield* route_fixture(context),
			ai,
			forbiddenCalls
		};
	});
const clerk = (t: Kit) => t.as(t.member(['clerk'])).pipe(Effect.map((clerk) => clerk.authority));
const create = (t: Kit, route: FixtureRoute, callable: string, input: Json) =>
	clerk(t).pipe(Effect.flatMap((authority) => act_reply(route, authority, { acts: { [callable]: input }, issued_at: t.clock.now() })),
		Effect.map((reply) => {
			const outcome: Outcome = reply.outcome;
			if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
			return required(outcome.records[0]).id;
		})
	);
const note = (t: Kit, route: FixtureRoute, id: string) =>
	clerk(t).pipe(Effect.flatMap((authority) => q_reply(route, authority, {
		reads: [{ m: 'query', a: [{ invoices: { where: { id: { eq: id } }, fields: ['note'] } }] }]
	})),
		Effect.map(
			(reply) =>
				Schema.decodeUnknownSync(
					Schema.Struct({
						invoices: Schema.Struct({
							rows: Schema.Array(Schema.Struct({ note: Schema.NullOr(Schema.String) }))
						})
					})
				)(reply.answers[0]).invoices.rows[0]?.note
		)
	);
const toolResults = (request: AiRequest) =>
	request.messages
		.filter((message) => message.role === 'tool')
		.map(
			(message) =>
				Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(message.content).result
		);

describe('sys_2.infer host tools', () => {
	it.live(
		'each host tool step and each run_js or submit is one infer.tool event on the run, with its input',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const script =
						"const res = await tools.web_search({ query: 'employment act overtime' }); return { matched: false, po: res.results.length === 1 ? '' : 'other' };";
					const { t, route } = yield* open([
						use([{ id: 'w1', name: 'run_js', input: { code: script } }]),
						use([{ id: 's', name: 'submit', input: {} }])
					]);
					const id = yield* create(t, route, 'invoices.create', [
						{
							number: 'INV-1',
							supplier: 'Acme',
							amount: 1
						}
					]);
					yield* t.run_due();
					expect(yield* note(t, route, id)).toBe(JSON.stringify({ matched: false, po: '' }));
					const rows = t.fakes.logs
						.filter((r) => r.event === 'infer.tool')
						.map(({ severity, attributes }) => ({ severity, attributes }));
					const step = (tool: string, input: Json) => ({
						severity: 'info',
						attributes: {
							by: 'automation',
							automation: 'match',
							person: expect.any(String),
							tool,
							input: JSON.stringify(input)
						}
					});
					expect(rows).toEqual([
						step('run_js', { code: script }),
						step('web_search', { query: 'employment act overtime' }),
						step('submit', {})
					]);
					// the inference's whole transcript is a conversation of its own, labelled, finished, owned by nobody
					const { rows: transcripts } = yield* t.db.write({
						text: 'SELECT id, title, owner, status FROM sys_conversation WHERE run IS NOT NULL',
						params: []
					});
					expect(transcripts).toMatchObject([
						{ title: 'match · INV-1', owner: null, status: 'idle' }
					]);
					const { rows: messages } = yield* t.db.write({
						text: 'SELECT role, author FROM sys_message WHERE conversation = $1 ORDER BY seq',
						params: [String(transcripts[0]?.['id'])]
					});
					expect(messages).toEqual([
						{ role: 'user', author: 'match' },
						{ role: 'assistant', author: null },
						{ role: 'tool', author: null },
						{ role: 'assistant', author: null },
						{ role: 'tool', author: null }
					]);
				})
			)
	);

	it.live(
		'fail-closed zero-permission gates refuse confirm, read_only: false, studio, source_edit, and ungranted host tools (even for admin)',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, route, ai, forbiddenCalls } = yield* open([]);
					const clerkAuth = yield* clerk(t);
					for (const toolName of [
						'needs_confirm',
						'writable_tool',
						'studio_preview',
						'edit_source',
						'ungranted_read'
					]) {
						yield* act_reply(route, clerkAuth, {
							callable: 'run',
							input: {
								automation: 'probe',
								input: { tool: toolName },
								id: uuidv7(Date.parse(t.clock.now()))
							},
							issued_at: t.clock.now()
						});
					}
					// Admin writer effect: authority.admin is true, yet capabilities.tools does not explicitly grant web_search
					const adminAuth = (yield* t.as(t.admin)).authority;
					const adminAct = yield* act_reply(route, adminAuth, {
						acts: { 'ledgers.create': [{ title: 'admin-probe' }] },
						issued_at: t.clock.now()
					});
					expect(adminAct.outcome.kind).toBe('committed');
					yield* t.run_due();

					const ledgersReply = yield* q_reply(route, adminAuth, {
						reads: [{ m: 'query', a: [{ ledgers: { fields: ['title', 'note'] } }] }]
					});
					const ledgerRows = Schema.decodeUnknownSync(
						Schema.Struct({
							ledgers: Schema.Struct({
								rows: Schema.Array(
									Schema.Struct({ title: Schema.String, note: Schema.NullOr(Schema.String) })
								)
							})
						})
					)(ledgersReply.answers[0]).ledgers.rows;

					const byPrefix = (prefix: string) =>
						required(ledgerRows.find((r) => r.title.startsWith(prefix)));
					for (const unsafe of ['needs_confirm', 'writable_tool', 'studio_preview', 'edit_source']) {
						expect(byPrefix(`${unsafe} => `).title).toContain(
							`Unavailable: '${unsafe}' cannot run inside ai.infer: only read-only, non-confirmable, non-authoring tools are permitted`
						);
					}
					expect(byPrefix('ungranted_read => ').title).toContain(
						"Unavailable: 'ungranted_read' is not a host tool this run's policies name"
					);
					expect(required(ledgerRows.find((r) => r.title === 'admin-probe')).note).toContain(
						"Unavailable: 'web_search' is not a host tool this run's policies name"
					);
					expect(ai.requests).toEqual([]);
					expect(forbiddenCalls).toEqual([]);
				})
			)
	);
});
