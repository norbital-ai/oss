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
			support: { description: 'Support', grants: {} },
			sales: { description: 'Sales', grants: {} }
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
					account: 'workspace',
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
					url: 'https://notes.example/mcp',
					account: 'personal'
				});
				yield* add(
					'Unpaired',
					{ url: 'https://later.example/mcp', account: 'workspace' },
					'unpaired'
				);
				// a row needs an address and whose account it uses
				expect(
					yield* Effect.flip(
						admin.wire_act({
							'sys_integration.create': [
								{
									integration: 'mcp',
									name: 'Nobody',
									owner: null,
									configuration: { url: 'https://x.example/mcp', account: 'everyone' }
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
										account: 'workspace',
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
								: { account: 'personal', listed: true, tools: [tool('search', 'seen', true)] }
						);
					return Effect.succeed(
						instance === notes
							? { sign_in: 'https://notes.example/authorize?state=s' }
							: { result: { ok: true } }
					);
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
					reason: 'no access to this MCP server'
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
				// the acting member is the caller's own, never part of what the model wrote
				expect(asked).toEqual([
					{
						instance: linear,
						op: { op: 'call', tool: 'close_issue', arguments: { number: 7 }, member }
					}
				]);
				// a task's call is the workspace's own: it names no member
				asked.length = 0;
				expect(yield* mcp.call(close, { number: 8 }, task)).toEqual({ result: { ok: true } });
				expect(asked).toEqual([
					{
						instance: linear,
						op: { op: 'call', tool: 'close_issue', arguments: { number: 8 }, member: null }
					}
				]);
				// a personal account's call that finds no sign-in answers where to make it
				const search = (yield* mcp.tools(admin.authority)).find(({ label }) => label === 'Notes');
				if (search === undefined) return yield* Effect.die(new Error('Notes was not offered'));
				expect(yield* mcp.call(search, {}, admin.authority)).toEqual({
					sign_in: 'https://notes.example/authorize?state=s'
				});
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
									account: 'workspace',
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
});
