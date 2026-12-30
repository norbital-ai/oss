import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Layer, Option, Result, Schema, Stream } from 'effect';
import { Ai } from '../src/engine/ports.ts';
import { Agents, Conversations } from '../src/engine/services.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { id_of } from '../src/decl/id.ts';
import { classifier_verdicts, type ClassifierConfig } from '../src/decl/message-import.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { teams_sql } from './support/teams.ts';
import { with_accounts } from './support/accounts.ts';
import {
	classifierConfigOf,
	classifierEnabled,
	classifierGuidance,
	matchesListeningScope,
	normalizeClassifierConfig,
	normalizeListeningScope,
	type ListeningScope
} from '../src/engine/integrations/scope.ts';
import { Port, type AiRequest, type AiResponse, type DecisionRequest } from '@norbital-ai/host-api';

const integrationId = Schema.decodeUnknownSync(id_of('sys_integration'));

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			notes: {
				description: 'Filed notes',
				record_label: 'record.body',
				fields: {
					body: { kind: 'text' },
					source_message: { kind: 'ref', to: 'sys_message', optional: true }
				}
			}
		},
		relationships: {},
		exposures: {
			notes: {
				queries: { default: { notes: { fields: 'all' } } },
				create: { columns: { notes: ['body', 'source_message'] } }
			}
		},
		integrations: {
			erp: {
				description: 'HTTP ERP',
				driver: 'http'
			}
		},
		policies: {
			filer: {
				audience: 'member',
				description: 'Files inbound messages and reads attachments',
				grants: {
					sys_integration: { queries: { default: {} } },
					sys_conversation: { queries: { default: {} } },
					sys_message: { queries: { default: {} } },
					notes: { queries: { default: {} }, create: {} }
				}
			},
			reviewer: {
				audience: 'member',
				description: 'Separate policy for worker isolation checks',
				grants: {
					notes: { queries: { default: {} } }
				}
			}
		},
		automations: {
			on_msg: {
				description: 'Reacts to newly ingested messages',
				policies: ['filer'],
				on: [{ model: 'sys_message', verbs: ['create'] }]
			},
			other_msg: {
				description: 'Secondary message listener',
				policies: ['filer'],
				on: [{ model: 'sys_message', verbs: ['create'] }]
			},
			steer_worker: {
				description: 'Starts or steers a keyed system agent worker',
				policies: ['filer'],
				input: { key: { kind: 'text' }, note: { kind: 'text' } }
			},
			other_policy_worker: {
				description: 'Keyed worker under a different policy set',
				policies: ['reviewer'],
				input: { key: { kind: 'text' }, note: { kind: 'text' } }
			}
		},
		apps: {},
		custom_fields: {},
		agent: { internal: 'Staff brief.', skills: {} }
	})
);

const guestSource = `import { Effect } from 'effect';
export default {
	automation: {
		on_msg: {
			body: function* (_input, ctx) {
				const ids = (ctx.trigger?.changes ?? []).map(({ id }) => id);
				for (const id of ids) {
					const msgs = yield* ctx.query.sys_message({ name: 'default', where: { id: { eq: id } }, limit: 1 });
					const row = msgs.rows[0];
					yield* ctx.create.notes([{ body: 'on_msg:' + (row?.direction ?? 'inbound') + ':' + (row?.text ?? ''), source_message: id }]);
					if (!row?.conversation) continue;
					const convs = yield* ctx.query.sys_conversation({ name: 'default', where: { id: { eq: row.conversation } }, limit: 1 });
					const inputs = convs.rows[0]?.inputs ?? [];
					const own = Array.isArray(inputs) ? inputs.filter((f) => f && typeof f === 'object' && f.message === id && typeof f.id === 'string') : [];
					if (own.length === 0) continue;
					const spawned = yield* ctx.ai.sys_2
						.task({
							key: 'intake',
							description: 'Read message and attachment',
							prompt: 'Inspect message ' + id + ' and read its attachment.',
							files: own.map((f) => ({ id: f.id, name: f.name, mime: f.mime }))
						})
						.pipe(Effect.catchTag('Unavailable', (e) => Effect.succeed({ unavailable: e.reason })));
					if ('unavailable' in spawned) {
						yield* ctx.create.notes([{ body: 'fallback:' + spawned.unavailable, source_message: id }]);
					}
				}
			}
		},
		other_msg: {
			body: function* (_input, ctx) {
				const ids = (ctx.trigger?.changes ?? []).map(({ id }) => id);
				for (const id of ids) {
					const msgs = yield* ctx.query.sys_message({ name: 'default', where: { id: { eq: id } }, limit: 1 });
					const row = msgs.rows[0];
					yield* ctx.create.notes([{ body: 'other_msg:' + (row?.text ?? ''), source_message: id }]);
				}
			}
		},
		steer_worker: {
			body: function* (input, ctx) {
				yield* ctx.ai.sys_2.task({
					key: input.key,
					description: 'Steerable worker',
					prompt: 'Process ' + input.note
				});
			}
		},
		other_policy_worker: {
			body: function* (input, ctx) {
				yield* ctx.ai.sys_2.task({
					key: input.key,
					description: 'Isolated worker',
					prompt: 'Process ' + input.note
				});
			}
		}
	}
};`;

const runtime_accounts = [
	{ id: 'wa_smart', integration: 'whatsapp', status: { state: 'connected' } },
	{ id: 'mail_in', integration: 'email', status: { state: 'connected' } },
	{ id: 'erp_http', integration: 'erp', status: { state: 'connected' } }
] as const;

describe('channel auto-processing config helpers', () => {
	it('defaults to enabled with no guidance and normalizes enabled/guidance cleanly', () => {
		expect(classifierConfigOf(null)).toBeNull();
		expect(classifierEnabled(null)).toBe(true);
		expect(classifierGuidance(null)).toBeUndefined();
		expect(normalizeClassifierConfig({ enabled: true, guidance: '   ' })).toBeNull();
		expect(normalizeClassifierConfig({ enabled: true, guidance: '  Keep invoices  ' })).toEqual({
			enabled: true,
			guidance: 'Keep invoices'
		});
		expect(normalizeClassifierConfig({ enabled: false, guidance: 'Ignored' })).toEqual({
			enabled: false
		});
		expect(classifierConfigOf({ mode: 'smart' })).toBeNull();
		expect(classifierEnabled({ enabled: false })).toBe(false);
		expect(classifierGuidance({ enabled: false, guidance: 'Keep' })).toBeUndefined();
		expect(classifierGuidance({ enabled: true, guidance: '  Keep invoices  ' })).toBe(
			'Keep invoices'
		);
		expect(
			normalizeClassifierConfig({ enabled: true, let_in: [' quote ', 'Quote', ''], keep_out: [] })
		).toEqual({ enabled: true, let_in: ['quote'] });
		expect(normalizeClassifierConfig({ enabled: false, keep_out: ['spam'] })).toEqual({
			enabled: false
		});
	});

	it('matches whole words and phrases in any case, and characters written without spaces', () => {
		const words = { enabled: true, let_in: ['purchase order', '报价'], keep_out: ['sale'] };
		const said = (config: ClassifierConfig, ...texts: string[]) =>
			classifier_verdicts(config, texts, { going: true });
		expect(
			said(
				words,
				'Our Purchase  Order is attached',
				'请报价四十把椅子',
				'Big SALE on every purchase order'
			)
		).toEqual(['in', 'in', 'out']);
		expect(said(words, 'Who is in sales?')).toEqual(['open']);
		expect(said({ enabled: true }, 'Big sale')).toEqual(['open']);
	});

	it('lets in what follows a let-in message when only words decide, and leaves it to the guidance when there is any', () => {
		const words = { enabled: true, let_in: ['quote'], keep_out: ['sale'] },
			texts = ['Morning', 'Send a quote', 'For 40 chairs', 'Big sale', 'By Friday'];
		expect(classifier_verdicts(words, texts, { going: false })).toEqual([
			'out',
			'in',
			'open',
			'out',
			'open'
		]);
		expect(classifier_verdicts(words, ['Morning'], { going: true })).toEqual(['open']);
		expect(
			classifier_verdicts({ ...words, guidance: 'Orders' }, ['Morning'], { going: false })
		).toEqual(['open']);
	});

	it('leaves out a sender named as an exception, whoever else is let in', () => {
		const from = (scope: ListeningScope, sender: string) =>
			matchesListeningScope(scope, {
				group: false,
				thread: sender,
				handles: [sender],
				handleKind: 'email',
				members: [],
				teams: []
			}).matched;
		const all: ListeningScope = { dm: { mode: 'all', except: ['@ads.example', ' '] } };
		expect(normalizeListeningScope(all)).toEqual({
			dm: { mode: 'all', except: ['@ads.example'] },
			groups: { mode: 'all' }
		});
		expect(from(all, 'news@ads.example')).toBe(false);
		expect(from(all, 'mia@buyer.example')).toBe(true);
		const one: ListeningScope = {
			dm: { mode: 'selected', handles: ['@buyer.example'], except: ['bot@buyer.example'] }
		};
		expect(from(one, 'mia@buyer.example')).toBe(true);
		expect(from(one, 'bot@buyer.example')).toBe(false);
	});
});

describe('unified 2-way channel pipeline, anti-loop, and steerable system agent workers', () => {
	it.live(
		'validates auto-processing, filters noise via System 1, captures 2-way traffic without loops, and attaches files to system agents',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const aiRequests: AiRequest[] = [];
					const decisionsSeen: DecisionRequest[] = [];
					let step = 0;
					const fileIdFromReq = (req: AiRequest): string => {
						const raw = JSON.stringify(req.messages);
						const match =
							/\\"files\\":\[\{\\"id\\":\\"([^\\"]+)\\"/.exec(raw) ??
							/"files":\[\{"id":"([^"]+)"/.exec(raw);
						return match?.[1] ?? '';
					};
					const scripted: ((req: AiRequest) => AiResponse)[] = [
						() => ({
							content: '',
							tool_calls: [
								{
									id: 'tc-1',
									name: 'read_messages',
									input: { integration: 'wa_smart', limit: 5 }
								}
							],
							finish: 'tool',
							usage: { input: 10, output: 10 }
						}),
						(req) => ({
							content: '',
							tool_calls: [
								{
									id: 'tc-2',
									name: 'read_file',
									input: { id: fileIdFromReq(req) }
								}
							],
							finish: 'tool',
							usage: { input: 10, output: 10 }
						}),
						() => ({
							content: 'Inspected message and file.',
							tool_calls: [],
							finish: 'stop',
							usage: { input: 10, output: 10 }
						})
					];
					const aiLayer = Layer.succeed(Ai, {
						models: ['default'],
						infer: (req) =>
							Stream.suspend(() => {
								aiRequests.push(req);
								const pick = scripted[Math.min(step++, scripted.length - 1)] ?? scripted[0];
								if (pick === undefined) return Stream.empty;
								return Stream.succeed({ _tag: 'Response' as const, response: pick(req) });
							}),
						ask: (req) =>
							Effect.sync(() => {
								decisionsSeen.push(req);
								const state = Schema.decodeUnknownOption(
									Schema.Struct({ pending: Schema.Array(Schema.Struct({ text: Schema.String })) })
								)(req.state);
								const isNoise =
									Option.isSome(state) &&
									state.value.pending.some((p) => p.text.includes('haha ok thanks'));
								return {
									cost_usd: 0,
									provider: 'test',
									answers: Object.fromEntries(
										Object.entries(req.questions).map(([id, q]) => [
											id,
											q.type === 'choice'
												? {
														type: 'choice' as const,
														choice:
															id === 'text'
																? 'complete'
																: isNoise && Object.hasOwn(q.criteria, 'ignore')
																	? 'ignore'
																	: (Object.keys(q.criteria)[0] ?? ''),
														confidence: 0.95,
														probabilities: {}
													}
												: {
														type: 'score' as const,
														score: 0,
														level: 0,
														confidence: 1,
														probabilities: {},
														legend: {}
													}
										])
									)
								};
							}),
						maxChoices: undefined,
						deciders: Effect.succeed({ models: [], default: '' }),
						catalog: Port.unavailable('ai.catalog'),
						embed: () => Port.unavailable('ai.embed')
					});

					const ctx = yield* Layer.build(
						with_accounts(
							TestWorkspace.layer({
								manifest,
								guest: yield* program(guestSource),
								ports: aiLayer
							}),
							runtime_accounts
						)
					);
					const t = Context.get(ctx, TestWorkspace);
					const agents = Context.get(ctx, Agents);
					const conversations = Context.get(ctx, Conversations);
					yield* t.db.write({
						text: teams_sql({ team_filer: { policies: ['filer'] } }),
						params: []
					});
					const admin = yield* t.as(t.admin);

					// 1. Classifier is accepted on conversation integrations (whatsapp/email) and refused on HTTP/data integrations
					const badHttp = yield* Effect.flip(
						admin.wire_act({
							'sys_integration.update': [
								{
									target: { id: integrationId('erp_http') },
									set: { classifier: { enabled: true } }
								}
							]
						})
					);
					expect(badHttp._tag).toBe('ActRefused');

					const setGuidance = yield* admin.wire_act({
						'sys_integration.update': [
							{
								target: { id: integrationId('wa_smart') },
								set: {
									classifier: {
										enabled: true,
										guidance: 'File supplier PO updates; ignore small talk.'
									}
								}
							}
						]
					});
					expect(setGuidance.kind).toBe('committed');

					// 2. Noise message is filtered by System 1 in ChannelTriage: stored in history, 0 automation runs
					yield* t.receive('wa_smart', [
						{
							id: 'wa-noise-1',
							thread: '6590001111@s.whatsapp.net',
							from: { handle: '6590001111@s.whatsapp.net', name: 'Vendor A' },
							text: 'haha ok thanks',
							attachments: [],
							sent_at: t.clock.now()
						}
					]);
					yield* t.run_due();
					yield* t.settled();
					expect(decisionsSeen).toHaveLength(1);
					expect(
						yield* t.db.rows(Schema.Struct({ body: Schema.String }), {
							text: 'SELECT body FROM notes',
							params: []
						})
					).toEqual([]);

					// 3. Actionable inbound message with attachment passes triage and spawns system agent
					const fileBytes = new TextEncoder().encode('PO-9001 approved for steel delivery.');
					yield* t.receive(
						'wa_smart',
						[
							{
								id: 'wa-msg-1',
								thread: '6590001111@s.whatsapp.net',
								from: { handle: '6590001111@s.whatsapp.net', name: 'Vendor A' },
								text: 'Attached PO-9001 confirmation',
								attachments: [
									{
										name: 'po-9001.txt',
										mime: 'text/plain',
										bytes: fileBytes.byteLength,
										bin: 0
									}
								],
								sent_at: t.clock.now()
							}
						],
						{ bins: [fileBytes] }
					);
					yield* t.run_due();
					yield* t.settled();

					// 4. Human-sent outbound on workspace connection is captured as 2-way traffic and processed
					yield* t.receive('wa_smart', [
						{
							id: 'wa-human-out-1',
							thread: '6590001111@s.whatsapp.net',
							direction: 'outbound',
							from: { handle: '6590001111@s.whatsapp.net', name: 'Me' },
							text: 'Confirmed delivery for Friday 9am',
							attachments: [],
							sent_at: t.clock.now()
						}
					]);
					yield* t.run_due();
					yield* t.settled();

					// 5. Airtight anti-loop: Fuselage's own send echoed back by the provider is completely ignored (0 duplicate rows, 0 runs)
					const sentMsgId = yield* conversations
						.send(
							'wa_smart',
							{ to: '6590001111@s.whatsapp.net', text: 'Automated receipt from Fuselage' },
							{}
						)
						.pipe(Effect.provide(ctx));
					yield* t.run_due();
					const echoed = (yield* t.db.rows(
						Schema.Struct({ provider_id: Schema.NullOr(Schema.String) }),
						{
							text: 'SELECT provider_id FROM sys_message WHERE id = $1',
							params: [sentMsgId]
						}
					))[0]?.provider_id;
					if (echoed == null) throw new Error('Fuselage send has no provider id');
					yield* t.receive('wa_smart', [
						{
							id: echoed,
							thread: '6590001111@s.whatsapp.net',
							direction: 'outbound',
							from: { handle: '6590001111@s.whatsapp.net', name: 'Fuselage' },
							text: 'Automated receipt from Fuselage',
							attachments: [],
							sent_at: t.clock.now()
						}
					]);
					yield* t.run_due();
					yield* t.settled();

					const notesAfterTwoWay = yield* t.db.rows(
						Schema.Struct({ body: Schema.String, source_message: Schema.NullOr(Schema.String) }),
						{ text: 'SELECT body, source_message FROM notes ORDER BY body', params: [] }
					);
					expect(notesAfterTwoWay.map((n) => n.body)).toEqual([
						'on_msg:inbound:Attached PO-9001 confirmation',
						'on_msg:outbound:Confirmed delivery for Friday 9am',
						'other_msg:Attached PO-9001 confirmation',
						'other_msg:Confirmed delivery for Friday 9am'
					]);
					const msgId = notesAfterTwoWay[0]?.source_message;
					expect(typeof msgId).toBe('string');

					// 6. Turning auto-processing off suppresses triage and reactive automations while preserving History
					const setOff = yield* admin.wire_act({
						'sys_integration.update': [
							{
								target: { id: integrationId('wa_smart') },
								set: { classifier: { enabled: false } }
							}
						]
					});
					expect(setOff.kind).toBe('committed');

					yield* t.receive('wa_smart', [
						{
							id: 'wa-msg-2',
							thread: '6590001111@s.whatsapp.net',
							from: { handle: '6590001111@s.whatsapp.net', name: 'Vendor A' },
							text: 'Ignored while auto-processing is off',
							attachments: [],
							sent_at: t.clock.now()
						}
					]);
					yield* t.run_due();
					yield* t.settled();

					const notesAfterOff = yield* t.db.rows(Schema.Struct({ body: Schema.String }), {
						text: 'SELECT body FROM notes ORDER BY body',
						params: []
					});
					expect(notesAfterOff.map((n) => n.body)).toEqual([
						'on_msg:inbound:Attached PO-9001 confirmation',
						'on_msg:outbound:Confirmed delivery for Friday 9am',
						'other_msg:Attached PO-9001 confirmation',
						'other_msg:Confirmed delivery for Friday 9am'
					]);

					// 7. Locate the stored attachment file id and verify the system agent reads messages + attachment
					const fileRows = yield* t.db.rows(
						Schema.Struct({
							id: Schema.String,
							name: Schema.String,
							mime: Schema.String,
							field: Schema.String
						}),
						{
							text: "SELECT id, name, mime, field FROM sys_file WHERE name = 'po-9001.txt'",
							params: []
						}
					);
					expect(fileRows).toHaveLength(1);
					const fileRow = fileRows[0];
					if (fileRow === undefined || typeof msgId !== 'string')
						throw new Error('Missing ingested message or attachment');
					expect(fileRow.field).toBe('sys_conversation.inputs');

					const taskConvs = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: "SELECT id FROM sys_conversation WHERE kind = 'task' LIMIT 1",
						params: []
					});
					const taskConv = taskConvs[0]?.id;
					if (taskConv === undefined) throw new Error('Missing system agent task conversation');
					yield* agents.drain(taskConv).pipe(Effect.provide(ctx));

					const transcript = yield* agents.transcript(taskConv).pipe(Effect.provide(ctx));
					const readMsgTool = transcript.find((r) => r.role === 'tool' && r.content.id === 'tc-1');
					const readFileTool = transcript.find((r) => r.role === 'tool' && r.content.id === 'tc-2');
					expect(readMsgTool?.role).toBe('tool');
					expect(readFileTool?.role).toBe('tool');
					if (readMsgTool?.role === 'tool') {
						const rawResult =
							typeof readMsgTool.content.result === 'string'
								? Option.getOrElse(
										Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(
											readMsgTool.content.result
										),
										() => readMsgTool.content.result
									)
								: readMsgTool.content.result;
						const payload = yield* Schema.decodeUnknownEffect(
							Schema.Struct({
								messages: Schema.Array(
									Schema.Struct({
										id: Schema.String,
										integration: Schema.NullOr(Schema.String),
										text: Schema.NullOr(Schema.String),
										files: Schema.optionalKey(
											Schema.Array(
												Schema.Struct({
													id: Schema.String,
													name: Schema.optionalKey(Schema.String)
												})
											)
										)
									})
								)
							})
						)(rawResult);
						const withFile = payload.messages.find((m) => m.id === msgId);
						expect(withFile?.integration).toBe('wa_smart');
						expect(withFile?.files?.[0]?.id).toBe(fileRow.id);
					}
					if (readFileTool?.role === 'tool') {
						expect(JSON.stringify(readFileTool.content.result)).toContain(
							'PO-9001 approved for steel delivery.'
						);
					}
					expect(aiRequests.length).toBe(3);

					// 8. Turning off automation system agents causes ctx.ai.sys_2.task to fail with catchable Unavailable
					yield* t.db.write({
						text: `INSERT INTO sys_config (key, value) VALUES ('agent', '{"monthly":null,"member":null,"translation":null,"policies":{},"models":[],"system1":null,"system2":null,"system":{"automations":false,"monthly":10,"task":1}}'::jsonb)
						ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
						params: []
					});
					yield* admin.wire_act({
						'sys_integration.update': [
							{ target: { id: integrationId('wa_smart') }, set: { classifier: { enabled: true } } }
						]
					});
					yield* t.receive(
						'wa_smart',
						[
							{
								id: 'wa-msg-3',
								thread: '6590001111@s.whatsapp.net',
								from: { handle: '6590001111@s.whatsapp.net', name: 'Vendor A' },
								text: 'Fallback check',
								attachments: [
									{ name: 'note.txt', mime: 'text/plain', bytes: fileBytes.byteLength, bin: 0 }
								],
								sent_at: t.clock.now()
							}
						],
						{ bins: [fileBytes] }
					);
					yield* t.run_due();
					yield* t.settled();
					const fallbackNotes = yield* t.db.rows(Schema.Struct({ body: Schema.String }), {
						text: "SELECT body FROM notes WHERE body LIKE 'fallback:%'",
						params: []
					});
					expect(fallbackNotes).toHaveLength(1);
					expect(fallbackNotes[0]?.body).toContain('turned off agents');
				})
			)
	);

	it.live(
		'steers an active keyed System Agent Worker in-place and starts a fresh worker once idle or under different policies',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const gate = yield* Deferred.make<void>();
					let calls = 0;
					const aiLayer = Layer.succeed(Ai, {
						models: ['default'],
						infer: () =>
							Stream.suspend(() => {
								const n = ++calls;
								return Stream.fromEffect(n === 1 ? Deferred.await(gate) : Effect.void).pipe(
									Stream.map(() => ({
										_tag: 'Response' as const,
										response: {
											content: `Done ${n}`,
											tool_calls: [],
											finish: 'stop' as const,
											usage: { input: 5, output: 5 }
										}
									}))
								);
							}),
						ask: Ai.noSystem1,
						maxChoices: undefined,
						deciders: Effect.succeed({ models: [], default: '' }),
						catalog: Port.unavailable('ai.catalog'),
						embed: () => Port.unavailable('ai.embed')
					});

					const ctx = yield* Layer.build(
						with_accounts(
							TestWorkspace.layer({
								manifest,
								guest: yield* program(guestSource),
								ports: aiLayer
							}),
							runtime_accounts
						)
					);
					const t = Context.get(ctx, TestWorkspace);
					const agents = Context.get(ctx, Agents);
					const admin = yield* t.as(t.admin);
					const steer: string = 'steer_worker',
						otherPolicy: string = 'other_policy_worker';
					const JobReceipt = Schema.Struct({
						kind: Schema.Literal('committed'),
						output: Schema.Struct({ id: Schema.String, automation: Schema.String })
					});

					// Wave 1: starts keyed Worker 'intake' (queued, not yet drained)
					yield* admin.run(steer, { key: 'intake', note: 'burst-1' }, JobReceipt);
					yield* t.run_due();

					// Wave 2 while Wave 1's Worker is still active (queued): steers into the SAME conversation!
					yield* admin.run(steer, { key: 'intake', note: 'burst-2' }, JobReceipt);
					yield* t.run_due();

					const activeWorkers = yield* t.db.rows(
						Schema.Struct({ id: Schema.String, thread: Schema.NullOr(Schema.String) }),
						{
							text: "SELECT id, thread FROM sys_conversation WHERE kind = 'task' ORDER BY created_at",
							params: []
						}
					);
					expect(activeWorkers).toHaveLength(1);
					const worker1 = activeWorkers[0]?.id;
					if (worker1 === undefined) throw new Error('Expected worker conversation');

					// Different policy set with the SAME key gets its own isolated Worker conversation
					yield* admin.run(otherPolicy, { key: 'intake', note: 'other-policy' }, JobReceipt);
					yield* t.run_due();
					const withOtherPolicy = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: "SELECT id FROM sys_conversation WHERE kind = 'task'",
						params: []
					});
					expect(withOtherPolicy).toHaveLength(2);

					// Drain worker1: claims BOTH steered user messages together, then goes idle
					yield* Deferred.succeed(gate, undefined);
					yield* agents.drain(worker1).pipe(Effect.provide(ctx));
					const transcript1 = yield* agents.transcript(worker1).pipe(Effect.provide(ctx));
					const userTexts = transcript1.filter((r) => r.role === 'user').map((r) => r.text ?? '');
					expect(userTexts).toEqual(['Process burst-1', 'Process burst-2']);

					// Wave 3 after worker1 finished and is idle: starts a FRESH disposable Worker conversation!
					yield* admin.run(steer, { key: 'intake', note: 'burst-3' }, JobReceipt);
					yield* t.run_due();
					const allWorkers = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: "SELECT id FROM sys_conversation WHERE kind = 'task'",
						params: []
					});
					expect(allWorkers).toHaveLength(3);
				})
			)
	);
});
