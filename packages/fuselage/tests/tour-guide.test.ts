// Multi-turn walkthrough guide planner (`makeGuidePlanner`) and staff-only `walkthrough` chat tool.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Stream } from 'effect';
import {
	type AiEvent,
	type AiRequest,
	type AiResponse,
	type WorkspacePort
} from '@norbital-ai/host-api';
import { makeGuidePlanner, type GuidePlannerConfig } from '../src/engine/agent/guide.ts';
import type { InferProgress } from '../src/engine/agent/infer-turns.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import type { Authority, Bindings } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import type { Ai } from '../src/engine/ports.ts';
import type { TourTarget } from '../src/shell/tour.ts';

const bindings: Bindings = {
	tz: 'Asia/Singapore',
	today: '2026-12-07',
	now: '2026-12-07T09:00:00.000Z'
};

const authority = (admin: boolean): Authority => ({
	key: admin ? 'admin:u1' : 'member:u2',
	actor: {
		kind: 'member',
		id: admin ? 'u1' : 'u2',
		admin,
		email: 'user@example.com',
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		party: null
	},
	admin,
	policies: admin ? ['*'] : ['sales'],
	models: {},
	automations: ['transcribe_meeting'],
	capabilities: { apps: ['crm'], tools: [], syncs: [], personal_connections: [] },
	limits: [],
	teamTree: []
});

const workspaceFiles: Readonly<Record<string, string>> = {
	'src/+workspace.ts':
		'export default workspace({ convert: { to: ["pdf"] }, connections: [{ type: "whatsapp", title: "Sales WhatsApp", description: "Voice notes and audio" }] });',
	'src/automation/+transcribe_meeting.automation.ts':
		'export default automation({ description: "Transcribes meeting audio via ctx.convert.ingest", run: function* () {} });',
	'src/access_control/+secret.policy.ts': 'export default policy("secret", { models: {} });'
};

const workspacePort: WorkspacePort = {
	files: async () => Object.keys(workspaceFiles),
	read: async (path) => workspaceFiles[path] ?? null
};

const manifest: EngineManifest = {
	workspace: {
		tz: 'Asia/Singapore',
		locale: 'en-SG',
		apps: ['crm'],
		connections: [{ type: 'whatsapp', title: 'Sales WhatsApp', description: 'Voice notes' }]
	},
	apps: {
		crm: {
			title: 'CRM',
			description: 'Leads, clients and activities',
			icon: 'lucide:contact-round',
			policies: ['sales'],
			pages: {
				companies: { title: 'Leads & clients', icon: 'lucide:building-2' }
			}
		}
	},
	models: {},
	relationships: {},
	custom_fields: {},
	exposures: {},
	automations: {
		transcribe_meeting: {
			description: 'Transcribes a meeting recording with speakers separated.',
			policies: ['hq_automation'],
			input: {}
		}
	},
	policies: {},
	integrations: {},
	needs: [],
	agent: {
		internal: '# CRM\nYou are Norbius, the assistant of this CRM workspace.',
		skills: {}
	}
};

const catalogue: readonly TourTarget[] = [
	{ id: 'more', label: 'More' },
	{ id: 'link:integrations', label: 'Integrations', menu: 'more', parent: 'more' },
	{
		id: 'integrations',
		label: 'Integrations',
		path: '/settings/integrations',
		parent: 'link:integrations'
	},
	{
		id: 'shared',
		label: 'Shared workspace connections',
		path: '/settings/integrations',
		panel: 'connections',
		parent: 'integrations'
	},
	{ id: 'link:studio', label: 'Foundry', menu: 'more', parent: 'more' },
	{ id: 'studio', label: 'Foundry', path: '/studio', parent: 'link:studio' },
	{ id: 'nav:crm', label: 'CRM', groups: [] },
	{
		id: 'page:/app/crm/companies',
		label: 'CRM / Leads & clients',
		path: '/app/crm/companies',
		parent: 'nav:crm'
	}
];

const responseOf = (response: AiResponse): Stream.Stream<AiEvent> =>
	Stream.succeed<AiEvent>({ _tag: 'Response', response });

const makeAi = (infer: Ai['Service']['infer']): Ai['Service'] => ({
	models: ['default'],
	maxChoices: 10,
	catalog: Effect.succeed({ models: [{ id: 'default', label: 'Default' }], default: 'default' }),
	deciders: Effect.succeed({ models: [], default: '' }),
	ask: () => Effect.die('unused'),
	embed: () => Effect.die('unused'),
	infer
});

const stubDb: GuidePlannerConfig['engine']['db'] = {
	read: () =>
		Effect.succeed([
			{ rows: [], affected: 0 },
			{ rows: [], affected: 0 }
		]),
	one: () => Effect.succeedNone
};

const makeConfig = (ai: Ai['Service']): GuidePlannerConfig => ({
	ai,
	bindings: Effect.succeed(bindings),
	workspace: workspacePort,
	engine: {
		manifest,
		db: stubDb,
		read: () => Effect.succeed([])
	}
});

describe('multi-turn walkthrough guide planner', () => {
	it.effect(
		'inspects workspace source and schema across turns before submitting a verified route',
		() =>
			Effect.gen(function* () {
				const seenRequests: AiRequest[] = [];
				const progress: InferProgress[] = [];
				let turn = 0;
				const ai = makeAi((request) => {
					seenRequests.push(request);
					turn++;
					if (turn === 1) {
						return responseOf({
							content: '',
							tool_calls: [
								{ id: 'c1', name: 'describe_workspace', input: {} },
								{ id: 'c2', name: 'workspace_grep', input: { pattern: 'ingest' } }
							],
							finish: 'tool',
							usage: { input: 100, output: 20 }
						});
					}
					return responseOf({
						content: '',
						tool_calls: [
							{
								id: 'c3',
								name: 'submit',
								input: {
									value: {
										outcome: 'workaround',
										note: 'Built-in audio transcription runs on meeting recordings and WhatsApp voice notes; open Integrations or Foundry to add another service.',
										steps: [
											{
												id: 'shared',
												caption:
													'Connect WhatsApp voice notes or review workspace connections here.'
											}
										]
									}
								}
							}
						],
						finish: 'tool',
						usage: { input: 150, output: 40 }
					});
				});

				const plan = makeGuidePlanner(makeConfig(ai), {});
				const answer = yield* plan({
					authority: authority(true),
					goal: 'how to include an audio ingestion service',
					locale: 'en',
					page: '/',
					catalogue,
					onProgress: (event) =>
						Effect.sync(() => {
							progress.push(event);
						})
				});

				expect(answer.outcome).toBe('workaround');
				expect(answer.outcome === 'workaround' ? answer.steps : []).toEqual([
					{
						id: 'shared',
						caption: 'Connect WhatsApp voice notes or review workspace connections here.'
					}
				]);
				expect(seenRequests[0]?.system).toMatch(/^You are Norbius - the workspace agent\. /);
				// Turn 1 offered read-only workspace tools alongside submit
				const toolNames = (seenRequests[0]?.tools ?? []).map((t) => t.name);
				expect(toolNames).toContain('describe_workspace');
				expect(toolNames).toContain('workspace_grep');
				expect(toolNames).toContain('workspace_read');
				expect(toolNames).toContain('submit');
				// Turn 2 received the workspace_grep hit showing ctx.convert.ingest
				const toolMessages = (seenRequests[1]?.messages ?? []).filter((m) => m.role === 'tool');
				expect(JSON.stringify(toolMessages)).toContain('ctx.convert.ingest');
				expect(JSON.stringify(toolMessages)).toContain('transcribe_meeting');
				// Progress milestones emitted for both workspace inspection and submit
				expect(progress.some((p) => p.kind === 'tool_start' && p.name === 'workspace_grep')).toBe(
					true
				);
				expect(progress.some((p) => p.kind === 'tool_end' && p.name === 'submit' && p.ok)).toBe(
					true
				);
			})
	);

	it.effect(
		'feeds validation errors back into the loop so the model repairs an invalid target ID',
		() =>
			Effect.gen(function* () {
				const seenRequests: AiRequest[] = [];
				let turn = 0;
				const ai = makeAi((request) => {
					seenRequests.push(request);
					turn++;
					if (turn === 1) {
						return responseOf({
							content: '',
							tool_calls: [
								{
									id: 'bad',
									name: 'submit',
									input: {
										value: {
											outcome: 'route',
											steps: [{ id: 'invented:audio', caption: 'Open audio settings.' }]
										}
									}
								}
							],
							finish: 'tool',
							usage: { input: 80, output: 20 }
						});
					}
					return responseOf({
						content: '',
						tool_calls: [
							{
								id: 'good',
								name: 'submit',
								input: {
									value: {
										outcome: 'route',
										steps: [{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }]
									}
								}
							}
						],
						finish: 'tool',
						usage: { input: 120, output: 25 }
					});
				});

				const plan = makeGuidePlanner(makeConfig(ai), {});
				const answer = yield* plan({
					authority: authority(false),
					goal: 'open leads',
					locale: 'en',
					page: '/',
					catalogue
				});

				expect(turn).toBe(2);
				expect(answer.outcome).toBe('route');
				expect(answer.outcome === 'route' ? answer.steps : []).toEqual([
					{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }
				]);
				const feedback = JSON.stringify(seenRequests[1]?.messages ?? []);
				expect(feedback).toContain('invented:audio');
				expect(feedback).toContain('page:/app/crm/companies');
			})
	);

	it.effect(
		'rejects contradictory submissions (route with message or missing with steps) and repairs them',
		() =>
			Effect.gen(function* () {
				let turn = 0;
				const ai = makeAi(() => {
					turn++;
					if (turn === 1) {
						return responseOf({
							content: '',
							tool_calls: [
								{
									id: 'bogus-1',
									name: 'submit',
									input: {
										value: {
											outcome: 'route',
											message: 'Here is a quick tour of your CRM.',
											steps: [{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }]
										}
									}
								}
							],
							finish: 'tool',
							usage: { input: 80, output: 20 }
						});
					}
					if (turn === 2) {
						return responseOf({
							content: '',
							tool_calls: [
								{
									id: 'bogus-2',
									name: 'submit',
									input: {
										value: {
											outcome: 'missing',
											message: 'No way to do that.',
											steps: [{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }]
										}
									}
								}
							],
							finish: 'tool',
							usage: { input: 90, output: 20 }
						});
					}
					return responseOf({
						content: '',
						tool_calls: [
							{
								id: 'clean',
								name: 'submit',
								input: {
									value: {
										outcome: 'route',
										steps: [{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }]
									}
								}
							}
						],
						finish: 'tool',
						usage: { input: 100, output: 20 }
					});
				});

				const plan = makeGuidePlanner(makeConfig(ai), {});
				const answer = yield* plan({
					authority: authority(true),
					goal: 'show me around the app',
					locale: 'en',
					page: '/',
					catalogue
				});

				expect(turn).toBe(3);
				expect(answer).toEqual({
					outcome: 'route',
					steps: [{ id: 'page:/app/crm/companies', caption: 'Open Leads & clients.' }]
				});
			})
	);

	it.effect('enforces authority filtering on source tools for non-admin members', () =>
		Effect.gen(function* () {
			const seenRequests: AiRequest[] = [];
			let turn = 0;
			const ai = makeAi((request) => {
				seenRequests.push(request);
				turn++;
				if (turn === 1) {
					return responseOf({
						content: '',
						tool_calls: [
							{
								id: 'r1',
								name: 'workspace_read',
								input: { path: 'src/access_control/+secret.policy.ts' }
							}
						],
						finish: 'tool',
						usage: { input: 80, output: 20 }
					});
				}
				return responseOf({
					content: '',
					tool_calls: [
						{
							id: 's1',
							name: 'submit',
							input: {
								value: {
									outcome: 'missing',
									message: 'Access control policies are only available to administrators.'
								}
							}
						}
					],
					finish: 'tool',
					usage: { input: 100, output: 20 }
				});
			});

			const plan = makeGuidePlanner(makeConfig(ai), {});
			const answer = yield* plan({
				authority: authority(false),
				goal: 'show me the secret access control policy',
				locale: 'en',
				page: '/',
				catalogue
			});

			expect(answer.outcome).toBe('missing');
			const toolMessages = JSON.stringify(seenRequests[1]?.messages ?? []);
			expect(toolMessages).toContain('File not found');
			expect(toolMessages).not.toContain('policy("secret"');
		})
	);
});

describe('walkthrough chat tool gating and projection', () => {
	it('offers walkthrough only to in-app staff (never envoys, external members, system tasks or subagents)', () => {
		const has = { source: true, delegation: true };
		expect(fixedTools('staff', false, has).map((t) => t.name)).toContain('walkthrough');
		expect(fixedTools('channel', false, has).map((t) => t.name)).not.toContain('walkthrough');
		expect(fixedTools('member', false, has).map((t) => t.name)).not.toContain('walkthrough');
		expect(fixedTools('system', false, has).map((t) => t.name)).not.toContain('walkthrough');
		expect(fixedTools('staff', true, has).map((t) => t.name)).not.toContain('walkthrough');
		expect(fixedTools('staff', false, has).find((t) => t.name === 'walkthrough')?.caller).toBe(
			'direct'
		);
	});

	it('projects walkthrough goal onto AgentRow.tool.walkthrough without clipping', () => {
		const longGoal = 'Show me how to include an audio ingestion service ' + 'x'.repeat(500);
		const row = transcriptRow(
			{
				id: 'm1',
				conversation: 'c1',
				seq: 2,
				role: 'tool',
				mode: null,
				author: null,
				text: null,
				state: null,
				content: {
					id: 'call1',
					name: 'walkthrough',
					assistant: 'a1',
					result: { walkthrough: true, goal: longGoal }
				},
				meta: null,
				as: null,
				turn: 't1',
				supersedes: null,
				direction: null,
				status: null,
				deleted_at: null,
				provider_id: null,
				sender: null,
				reply_to: null,
				sent_at: null,
				email: null,
				invocation: null,
				copied_from: null
			},
			true,
			false
		);
		expect(row?.tool?.walkthrough).toBe(longGoal);
	});
});
