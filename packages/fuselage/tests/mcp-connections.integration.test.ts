// MCP servers as connections, on the engine's side, over real `sys_integration` rows and the kit's links: who may use a
// server (administrators, and holders of a policy its row names), which of its tools a turn is offered (none the
// administrator has not seen or turned off) and which ask first, what a task nobody attends is left with, and that a
// call is judged again when it is made.
import { Effect, Result, Schema } from 'effect';
import { describe } from 'vitest';
import { type McpLinkTool, Unavailable } from '@norbital-ai/host-api';
import { expect, it, layer, TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import { id_of } from '../src/decl/id.ts';
import type { Json } from '../src/decl/values.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { mcpConnections, mcpServers } from '../src/engine/agent/mcp.ts';
import { ruleOf } from '../src/engine/agent/mcp-rule.ts';
import { saveAgentSettings, SYSTEM_AGENTS } from '../src/engine/agent/settings.ts';
import { decode_manifest, type EngineManifest } from '../src/engine/manifest.ts';

const integrationId = Schema.decodeUnknownSync(id_of('sys_integration'));
const manifest: EngineManifest = Result.getOrThrow(
	decode_manifest({
		needs: [],
		workspace: { tz: 'UTC', locale: 'en' },
		models: {},
		relationships: {},
		exposures: {},
		integrations: {},
		policies: {
			support: { audience: 'member', description: 'Support', grants: {} },
			sales: { audience: 'member', description: 'Sales', grants: {} }
		},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	} satisfies EngineManifest)
);
const tool = (name: string, state: McpLinkTool['state'], read_only = false): McpLinkTool => ({
	name,
	description: `${name}: what it does`,
	input: { type: 'object' },
	read_only,
	state
});

describe('how one MCP tool runs', () => {
	it('asks only before what may change something, unless the administrator chose otherwise', () => {
		expect(ruleOf(undefined, tool('read', 'seen', true))).toBe('allow');
		expect(ruleOf(undefined, tool('write', 'seen'))).toBe('ask');
		expect(ruleOf('allow', tool('write', 'seen'))).toBe('allow');
		expect(ruleOf('ask', tool('read', 'seen', true))).toBe('ask');
		expect(ruleOf('off', tool('read', 'seen', true))).toBe('off');
	});
	it('offers no tool the administrator has not seen, and asks before one the server changed', () => {
		expect(ruleOf('allow', tool('fresh', 'new', true))).toBe('off');
		expect(ruleOf('allow', tool('moved', 'changed', true))).toBe('ask');
		expect(ruleOf(undefined, tool('moved', 'changed', true))).toBe('ask');
		expect(ruleOf('off', tool('moved', 'changed'))).toBe('off');
	});
});

layer(TestWorkspace.layer({ manifest }))('MCP servers as connections', (it) => {
	it.effect(
		'offers a server to administrators and to holders of a policy its row names, tool by tool',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const admin = yield* t.as(t.admin),
					support = yield* t.as(t.member(['support'])),
					sales = yield* t.as(t.member(['sales']));
				const add = Effect.fnUntraced(function* (
					name: string,
					configuration: Json,
					state = 'connected'
				) {
					const made = yield* admin.wire_act({
						'sys_integration.create': [{ integration: 'mcp', name, owner: null, configuration }]
					});
					const id = made.kind === 'committed' ? made.records[0]?.id : undefined;
					if (id === undefined) return yield* Effect.die(new Error(`${name} was not made`));
					yield* t.db.write({
						text: `UPDATE sys_integration SET status = $2::jsonb WHERE id = $1`,
						params: [id, JSON.stringify({ state })]
					});
					return id;
				});
				const linear = yield* add('Linear (work)', {
					url: 'https://linear.example/mcp',
					policies: ['support'],
					tools: { close_issue: 'allow', delete_issue: 'off' },
					plugin: 'desk'
				});
				// it remembers the plugin that named it
				expect(
					yield* t.db.value(Schema.String, {
						text: `SELECT configuration->>'plugin' FROM sys_integration WHERE id = $1`,
						params: [linear]
					})
				).toBe('desk');
				const notes = yield* add('Notes', {
					url: 'https://notes.example/mcp'
				});
				yield* add('Unpaired', { url: 'https://later.example/mcp' }, 'unpaired');
				// a row requires a valid https url
				expect(
					yield* Effect.flip(
						admin.wire_act({
							'sys_integration.create': [
								{
									integration: 'mcp',
									name: 'Nobody',
									owner: null,
									configuration: {}
								}
							]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });

				const asked: { instance: string; op: Json }[] = [];
				let notesDown = false;
				t.fakes.links.answer = (instance, op) => {
					asked.push({ instance, op });
					const kind = Schema.decodeUnknownSync(Schema.Struct({ op: Schema.String }))(op).op;
					if (instance === notes && notesDown)
						return Effect.fail(
							new Unavailable({ facility: 'link', reason: 'the server does not answer' })
						);
					if (kind === 'tools')
						return Effect.succeed(
							instance === linear
								? {
										listed: true,
										tools: [
											tool('find_issue', 'seen', true),
											tool('close_issue', 'seen'),
											tool('delete_issue', 'seen'),
											tool('comment', 'seen'),
											tool('archive_all', 'new', true),
											tool('search', 'changed', true)
										]
									}
								: { listed: true, tools: [tool('search', 'seen', true)] }
						);
					return Effect.succeed({ result: { ok: true } });
				};
				const mcp = yield* mcpConnections(t.db, 5_000);
				const offered = (yield* mcp.tools(support.authority)).map(({ server, name, ask }) => [
					server,
					name,
					ask
				]);
				// reading runs, changing asks, the administrator's choices stand, an unseen tool is not there, a changed one asks
				expect(offered).toEqual([
					['linear_work', 'find_issue', false],
					['linear_work', 'close_issue', false],
					['linear_work', 'comment', true],
					['linear_work', 'search', true]
				]);
				expect(yield* mcp.tools(sales.authority)).toEqual([]);
				expect((yield* mcp.tools(admin.authority)).map(({ label }) => label)).toContain('Notes');
				expect((yield* mcpServers(t.db, admin.authority)).map(({ label }) => label)).toEqual([
					'Linear (work)',
					'Notes'
				]);
				expect(yield* mcpServers(t.db, sales.authority)).toEqual([]);
				// a task nobody attends uses the workspace's account, and only what runs without asking
				const task = yield* compile_authority(
					manifest,
					{
						actor: { kind: 'system', run: 'r1', by: { automation: 'meeting_notes' } },
						admin: false,
						policies: ['support']
					},
					'task'
				);
				const unattended = yield* mcp.tools(task);
				expect(unattended.map(({ server, name }) => [server, name])).toEqual([
					['linear_work', 'find_issue'],
					['linear_work', 'close_issue']
				]);
				const comment = (yield* mcp.tools(support.authority)).find(
					({ name }) => name === 'comment'
				);
				if (comment === undefined) return yield* Effect.die(new Error('comment was not offered'));
				expect(yield* Effect.flip(mcp.call(comment, {}, task))).toMatchObject({
					_tag: 'Unavailable',
					reason: 'comment asks a person first'
				});
				const unaided = yield* compile_authority(
					manifest,
					{
						actor: { kind: 'system', run: 'r2', by: { automation: 'meeting_notes' } },
						admin: false,
						policies: ['sales']
					},
					'unaided'
				);
				expect(yield* mcp.tools(unaided)).toEqual([]);
				// an envoy's sender reaches no server
				const sender = yield* compile_authority(
					manifest,
					{
						actor: { kind: 'envoy', envoy: 'e1', instance: 'i1', sender: 's1', member: null },
						admin: false,
						policies: ['support']
					},
					'sender'
				);
				expect(yield* mcp.tools(sender)).toEqual([]);
				const offeredClose = (yield* mcp.tools(support.authority)).find(
					({ name }) => name === 'close_issue'
				);
				if (offeredClose === undefined)
					return yield* Effect.die(new Error('close_issue was not offered'));
				expect(yield* Effect.flip(mcp.call(offeredClose, {}, sender))).toMatchObject({
					_tag: 'Unavailable',
					reason: 'the connection is not connected or not permitted'
				});
				// a server that does not answer is left out; the others stay
				notesDown = true;
				expect([...new Set((yield* mcp.tools(admin.authority)).map(({ label }) => label))]).toEqual(
					['Linear (work)']
				);
				notesDown = false;

				const close = (yield* mcp.tools(support.authority)).find(
					({ name }) => name === 'close_issue'
				);
				if (close === undefined) return yield* Effect.die(new Error('close_issue was not offered'));
				asked.length = 0;
				const { actor } = support.authority,
					member = actor.kind === 'member' ? actor.id : null;
				expect(member).not.toBeNull();
				expect(yield* mcp.call(close, { number: 7 }, support.authority)).toEqual({
					result: { ok: true }
				});
				// v7 MCP call uses the connection's own link identity without a `member` parameter
				expect(asked).toEqual([
					{
						instance: linear,
						op: { op: 'call', tool: 'close_issue', arguments: { number: 7 } }
					}
				]);
				// a task's call uses the same workspace link
				asked.length = 0;
				expect(yield* mcp.call(close, { number: 8 }, task)).toEqual({ result: { ok: true } });
				expect(asked).toEqual([
					{
						instance: linear,
						op: { op: 'call', tool: 'close_issue', arguments: { number: 8 } }
					}
				]);
				// judged again at the call: a grant taken away, a tool turned off and a paused connection all refuse
				asked.length = 0;
				expect(yield* Effect.flip(mcp.call(close, {}, sales.authority))).toMatchObject({
					_tag: 'Unavailable'
				});
				yield* admin.wire_act({
					'sys_integration.update': [
						{
							target: { id: integrationId(linear) },
							set: {
								configuration: {
									url: 'https://linear.example/mcp',
									policies: ['support'],
									tools: { close_issue: 'off' }
								}
							}
						}
					]
				});
				expect(yield* Effect.flip(mcp.call(close, {}, support.authority))).toMatchObject({
					_tag: 'Unavailable'
				});
				yield* admin.wire_act({
					'sys_integration.update': [
						{ target: { id: integrationId(linear) }, set: { active: false } }
					]
				});
				expect(yield* mcp.tools(support.authority)).toEqual([]);
				expect(asked).toEqual([]);
			})
	);

	it.effect(
		'personal_mcp is gated on AgentSettings.personal_mcp, enforces a 20-server cap, qualifies slug collisions, and stays isolated to the owning staff member',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const admin = yield* t.as(t.admin);
				const alice = t.member(['support'], { email: 'alice-pmcp@ws.example' });
				const bob = t.member(['support'], { email: 'bob-pmcp@ws.example' });
				const asAlice = () => t.as(alice);
				const asBob = () => t.as(bob);

				// disabled by default: non-admin staff cannot create personal_mcp
				expect(
					yield* Effect.flip(
						(yield* asAlice()).wire_act({
							'sys_integration.create': [
								{
									integration: 'personal_mcp',
									name: 'Linear (work)',
									owner: alice.id,
									configuration: { url: 'https://alice-linear.example/mcp' }
								}
							]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });

				// enable AgentSettings.personal_mcp
				yield* saveAgentSettings(t.db, {
					monthly: null,
					member: null,
					translation: 5,
					policies: {},
					models: [],
					system1: null,
					system2: null,
					system: SYSTEM_AGENTS,
					personal_mcp: true
				});

				// workspace MCP with same name to test slug collision qualification (`personal_linear_work`)
				const wsMade = yield* admin.wire_act({
					'sys_integration.create': [
						{
							integration: 'mcp',
							name: 'Linear (work)',
							owner: null,
							configuration: { url: 'https://ws-linear.example/mcp', policies: ['support'] }
						}
					]
				});
				if (wsMade.kind !== 'committed') throw new Error('workspace mcp not made');
				const wsId = wsMade.records[0]?.id ?? '';
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = $1`,
					params: [wsId]
				});

				// Alice creates her own personal_mcp with the same display name
				const aliceMade = yield* (yield* asAlice()).wire_act({
					'sys_integration.create': [
						{
							integration: 'personal_mcp',
							name: 'Linear (work)',
							owner: alice.id,
							configuration: { url: 'https://alice-linear.example/mcp' }
						}
					]
				});
				if (aliceMade.kind !== 'committed') throw new Error('alice personal_mcp not made');
				const aliceId = aliceMade.records[0]?.id ?? '';
				yield* t.db.write({
					text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = $1`,
					params: [aliceId]
				});

				t.fakes.links.answer = (instance, op) => {
					const kind = Schema.decodeUnknownSync(Schema.Struct({ op: Schema.String }))(op).op;
					if (kind === 'tools') {
						return Effect.succeed({
							listed: true,
							tools: [tool(instance === wsId ? 'ws_read' : 'my_read', 'seen', true)]
						});
					}
					return Effect.succeed({ result: { ok: true } });
				};

				const mcp = yield* mcpConnections(t.db, 5_000);
				// Alice sees workspace `linear_work` AND her personal `personal_linear_work`
				const aliceTools = yield* mcp.tools((yield* asAlice()).authority);
				expect(aliceTools.map(({ server, scope, name }) => [server, scope, name])).toEqual([
					['linear_work', 'workspace', 'ws_read'],
					['personal_linear_work', 'personal', 'my_read']
				]);
				// Bob sees ONLY workspace `linear_work`, NEVER Alice's personal_mcp
				const bobTools = yield* mcp.tools((yield* asBob()).authority);
				expect(bobTools.map(({ server, scope, name }) => [server, scope, name])).toEqual([
					['linear_work', 'workspace', 'ws_read']
				]);
				// System agent sees ONLY workspace `linear_work`, NEVER personal_mcp
				const task = yield* compile_authority(
					manifest,
					{
						actor: { kind: 'system', run: 'r-sys', by: { automation: 'nightly' } },
						admin: false,
						policies: ['support']
					},
					'task-pmcp'
				);
				expect((yield* mcp.tools(task)).map(({ server, scope }) => [server, scope])).toEqual([
					['linear_work', 'workspace']
				]);

				// 20-server per-member cap: Alice already has 1, add 19 more -> succeeds, 21st -> refused
				for (let i = 2; i <= 20; i++) {
					const made = yield* (yield* asAlice()).wire_act({
						'sys_integration.create': [
							{
								integration: 'personal_mcp',
								name: `Server ${i}`,
								owner: alice.id,
								configuration: { url: `https://s${i}.example/mcp` }
							}
						]
					});
					expect(made.kind).toBe('committed');
				}
				expect(
					yield* Effect.flip(
						(yield* asAlice()).wire_act({
							'sys_integration.create': [
								{
									integration: 'personal_mcp',
									name: 'Server 21',
									owner: alice.id,
									configuration: { url: 'https://s21.example/mcp' }
								}
							]
						})
					)
				).toMatchObject({ _tag: 'ActRefused' });
			})
	);
});
