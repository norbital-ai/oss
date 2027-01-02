// The agent engine's pure parts: bounded tool results, context projection and native AI streams.
import { describe, expect, it } from '@effect/vitest';
import { TestClock } from 'effect/testing';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Result, Schema, Stream } from 'effect';
import {
	type AiRequest,
	type AiResponse,
	FacilityFailure,
	Port,
	type PortFailure
} from '@norbital-ai/host-api';
import type { Json } from '../src/decl/values.ts';
import type { Ai } from '../src/engine/ports.ts';
import type { AiEvent } from '@norbital-ai/host-api';
import type { FacilityCall } from '../src/engine/services.ts';
import { MODEL_FILES, modelCall } from '../src/engine/agent/ai.ts';
import { keyedSerial } from '../src/engine/keyed-serial.ts';
import { DEFAULT_STEPS } from '../src/engine/agent/infer-turns.ts';
import { infer_facility, STALL_MS } from '../src/engine/agent/infer.ts';
import { overLimit, type AgentSettings, SYSTEM_AGENTS } from '../src/engine/agent/settings.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import {
	bound,
	messages,
	modelTranscript,
	openingCatalogue,
	projection,
	RESULT_BYTES,
	state,
	system,
	wholeResult,
	withStateNote
} from '../src/engine/agent/context.ts';
import { listed } from '../src/engine/agent/conversation-list.ts';
import type { MessageRow } from '../src/engine/agent/schema.ts';
import { callKey } from '../src/engine/agent/calls.ts';
import { AGENT_LIMITS, STREAM_FLUSH_MS } from '../src/engine/agent/limits.ts';
import { CallGuard, clearToolFailures } from '../src/engine/agent/turn-guard.kernel.ts';
import { makeStreamer } from '../src/engine/agent/turn-io.ts';
import { collectFullTranscript, exportTranscriptMarkdown } from '../src/shell/agent/export.ts';
import type { AgentRow } from '../src/protocol/wire.ts';
import { GuestIsolates } from '../src/engine/ports.ts';
import { preview } from '../src/engine/conversations/store.ts';
import { clock_probe } from './support/clock-probe.ts';
import { guests } from './support/guests.ts';
import { required } from './support/required.ts';

/** System 1 as a script: the `respond` choice, else the first one, and zero scores. */
const respond_system_1: Ai['Service']['ask'] = (request) =>
	Effect.sync(() => ({
		cost_usd: 0,
		provider: 'test',
		answers: Object.fromEntries(
			Object.entries(request.questions).map(([id, question]) => [
				id,
				question.type === 'noul'
					? { type: 'noul', noul: 0 }
					: question.type === 'choice'
						? {
								type: 'choice',
								choice: Object.hasOwn(question.criteria, 'respond')
									? 'respond'
									: (Object.keys(question.criteria)[0] ?? ''),
								confidence: 1,
								probabilities: {}
							}
						: { type: 'score', score: 0, level: 0, confidence: 1, probabilities: {}, legend: {} }
			])
		)
	}));
const promptSchema = (content: unknown) => {
	const prompt = Schema.decodeUnknownSync(Schema.String)(content);
	const fence = /```json\r?\n([\s\S]*?)\r?\n```/.exec(prompt);
	return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(fence?.[1]);
};
const row = (
	seq: number,
	over: Partial<Exclude<MessageRow, { role: 'tool' }>> = {}
): MessageRow => ({
	id: `m${seq}`,
	conversation: 'c',
	seq,
	role: 'user',
	content: { text: `t${seq}` },
	text: `t${seq}`,
	state: 'consumed',
	mode: 'agent',
	as: null,
	author: null,
	meta: null,
	supersedes: null,
	turn: null,
	...over
});
type Step = Ai['Service']['infer'];
describe('guidance follows the tools actually available', () => {
	it('adds what source is only to an author, and names no tool or step', () => {
		expect(system({ authors: false, child: false, api: '' })).not.toContain('# Source');
		expect(system({ authors: false, child: false, api: '' })).toContain(
			'Source editing is unavailable'
		);
		const prompt = system({ authors: true, child: false, api: '' });
		expect(prompt).toContain('# Source');
		expect(prompt).not.toMatch(
			/workspace_list|workspace_grep|workspace_glob|workspace_lang|run_tool|fuselage-primer|\bhost\b/
		);
	});
	it('opens every conversation with one identity and the same kernel, an envoy with the name it goes by', () => {
		const parts = { authors: false, child: false, api: '' };
		const prompts = [
			system({ ...parts, brief: 'This workspace runs a shop.' }),
			system({ ...parts, brief: 'This workspace runs a fleet.', authors: true }),
			system({ ...parts, envoy: 'Desk', brief: 'This workspace runs a shop.' }),
			system({ ...parts, child: true })
		];
		const [kernel = ''] = (prompts[0] ?? '').split('\n\nSource editing');
		expect(kernel).toMatch(/^You are Norbius - the workspace agent\. Policies govern access\./);
		expect(kernel).toContain('Never fill in a missing value: say that it is missing.');
		for (const prompt of prompts) {
			expect(prompt.startsWith(kernel)).toBe(true);
			expect(prompt.match(/You are /g)).toHaveLength(1);
		}
	});
	it('a channel conversation gets its own guidance and the native-question rule', () => {
		const prompt = system({ envoy: 'Desk', authors: false, child: false, api: '' });
		expect(prompt).toContain('On this messaging channel you go by Desk.');
		expect(prompt).toContain('Never repeat what a card shows.');
	});
});

describe('programmatic messages in follow-up context', () => {
	it('keeps distinct full attachment ids when uploads share a time-based UUID prefix', () => {
		const first = '01a1e483-0000-7000-8000-000000000001';
		const second = '01a1e483-0000-7000-8000-000000000002';
		const text = JSON.stringify(
			messages([
				row(1, {
					files: [
						{ id: first, name: 'image.png', mime: 'image/png' },
						{ id: second, name: 'image.png', mime: 'image/png' }
					]
				})
			])
		);
		expect(text).toContain(`id ${first}`);
		expect(text).toContain(`id ${second}`);
	});
	it('keeps confirmed sends as assistant context and excludes unsent, uncertain and deleted messages', () => {
		const statuses = [
			'queued',
			'sending',
			'uncertain',
			'failed',
			'sent',
			'delivered',
			'read',
			'opened',
			'replied'
		];
		const outbound = statuses.map((status, index) =>
			row(index + 1, {
				role: null,
				direction: 'outbound',
				state: null,
				status,
				text: `Daily report: ${status}`,
				content: null,
				deleted_at: null
			})
		);
		const removed = row(20, {
			role: null,
			direction: 'outbound',
			state: null,
			status: 'sent',
			text: 'Deleted report',
			content: null,
			deleted_at: '2026-09-25T10:00:00.000Z'
		});
		const followup = row(21, {
			text: 'What changed since that report?',
			content: { text: 'What changed since that report?' }
		});
		const expected = ['sent', 'delivered', 'read', 'opened', 'replied'].map((status) => ({
			role: 'assistant',
			content: `Daily report: ${status}`
		}));
		expect(messages([...outbound, removed, followup])).toEqual([
			...expected,
			{ role: 'user', content: { text: 'What changed since that report?' } }
		]);
		expect(
			projection([...outbound, removed, followup], { plan: null }).map(({ id }) => id)
		).toEqual(['m5', 'm6', 'm7', 'm8', 'm9', 'm21']);
	});
});
const response = (answer: AiResponse): Stream.Stream<AiEvent, PortFailure> =>
	Stream.succeed({ _tag: 'Response', response: answer });
const port = (answers: readonly Step[]) => {
	const requests: AiRequest[] = [];
	let index = 0;
	const p: Ai['Service'] = {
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
					const answer = answers[index++];
					return answer === undefined
						? Stream.fail(new FacilityFailure({ kind: 'upstream', message: 'cassette exhausted' }))
						: answer(request);
				})
			)
	};
	return { p, requests };
};
/** A native stream that yields text and then stays open until interruption. */
const stalls =
	(text: string): Step =>
	() =>
		Stream.concat(
			Stream.fromIterable<AiEvent>(text === '' ? [] : [{ _tag: 'Delta', text }]),
			Stream.fromEffect(Effect.never)
		);
const done =
	(text: string): Step =>
	() =>
		response({ content: text, tool_calls: [], finish: 'stop', usage: { input: 1, output: 1 } });
const elapsed = clock_probe;

describe('tool results are bounded once, where the transcript takes them', () => {
	const bytes = (text: string) => new TextEncoder().encode(text).length;
	it('a result within the bound enters whole, a string or JSON', () => {
		const text = 'x'.repeat(RESULT_BYTES);
		expect(bound(text, wholeResult('c'))).toBe(text);
		const rows = { rows: [{ id: '1', note: 'y'.repeat(1_000) }], next: null, total: 1 };
		expect(bound(rows, wholeResult('c'))).toBe(rows);
	});
	it('past the bound, the head and tail of its text sit around one marker that names the way to the rest', () => {
		const text = `HEAD${'x'.repeat(RESULT_BYTES)}TAIL`;
		const shown = bound(text, wholeResult('c-1'));
		expect(bytes(shown)).toBeLessThanOrEqual(RESULT_BYTES);
		expect(shown.startsWith('HEAD')).toBe(true);
		expect(shown.endsWith('TAIL')).toBe(true);
		expect(shown).toContain(`bytes left out. ${wholeResult('c-1')}`);
		expect(shown).toContain('read_output { call: "c-1" }');
		// a JSON result past it becomes the head and tail of its JSON text
		const json = bound(
			{
				rows: Array.from({ length: 2_000 }, (_, i) => ({ id: String(i), note: 'z'.repeat(40) })),
				next: 'n'
			},
			'Narrow the call.'
		);
		expect(typeof json).toBe('string');
		expect(String(json).startsWith('{"rows":[{"id":"0"')).toBe(true);
		expect(String(json).endsWith('"next":"n"}')).toBe(true);
		expect(String(json)).toContain('bytes left out. Narrow the call.');
	});
	it('never cuts a character in two', () => {
		const shown = bound('é'.repeat(RESULT_BYTES), 'Narrow the call.');
		expect(shown).not.toContain('\uFFFD');
		expect(bytes(shown)).toBeLessThanOrEqual(RESULT_BYTES);
	});
	it('a stored result rides the transcript as stored', () => {
		const shown = bound('x'.repeat(RESULT_BYTES + 1_000), wholeResult('c'));
		expect(
			messages([
				{
					...row(1),
					role: 'tool',
					state: null,
					content: { id: 'c', assistant: 'a1', name: 'skill', result: shown }
				}
			])[0]
		).toEqual({ role: 'tool', content: { id: 'c', name: 'skill', result: shown } });
	});
	it('previews are at most 2 KiB', () => {
		expect(new TextEncoder().encode(preview('é'.repeat(3_000))).length).toBeLessThanOrEqual(2051);
		expect(preview('short')).toBe('short');
	});
});

describe('the context projection', () => {
	it('keeps the whole transcript except superseded, ambient, queued, pre-checkpoint and pre-plan rows', () => {
		const rows = [
			row(1),
			row(2, { addressed: false }),
			row(3),
			row(4, { supersedes: 'm3' }),
			row(5, { role: 'assistant', content: { text: 'a', toolCalls: [] } }),
			row(6, {
				role: 'system',
				content: { text: 'summary' },
				meta: { tag: 'compact', cutoff: 5, keep: ['m1'] }
			}),
			row(7),
			row(8, { state: 'queued' }),
			row(9, { role: null, addressed: false })
		];
		expect(projection(rows, { plan: null }).map((r) => r.id)).toEqual(['m1', 'm6', 'm7']);
		expect(
			projection(rows, {
				plan: { revision: 1, body: 'p', status: 'active', checkpoint: 6, verdicts: 0 }
			}).map((r) => r.id)
		).toEqual(['m7']);
		expect(projection(rows.slice(0, 5), { plan: null }).map((r) => r.id)).toEqual([
			'm1',
			'm4',
			'm5'
		]);
	});
	it('every message carries its sender header, which says whom the turn serves; engine notes are user text', () => {
		const dm = {
			envoy: { name: 'desk', instance: 'wa', sender: '+65', member: 'u-ann', dm: true }
		};
		const out = messages([
			row(1, { author: 'Ann', as: dm }),
			row(2, { author: '+66', as: { envoy: { ...dm.envoy, member: null, dm: false } } }),
			row(3, {
				role: 'system',
				content: { text: 'ok' },
				meta: { tag: 'verdict', complete: true, gaps: [] }
			})
		]);
		expect(out).toEqual([
			{
				role: 'user',
				content: '[Ann · linked member u-ann] t1'
			},
			{ role: 'user', content: '[+66 · not linked] t2' },
			{ role: 'user', content: '[note]\nok' }
		]);
	});
	it('the system prompt is the kernel, the Code Mode API, brief, envoy, task, source note and identity: no skills, date or conversation state', () => {
		const s = system({
			envoy: 'Norbius',
			brief: 'Brief.',
			task: 'Task.',
			authors: false,
			child: false,
			api: 'declare const ctx: {};'
		});
		// what every conversation shares first (the brief), then the envoy's channel guidance and its task
		expect(s).toContain('\n\n# Brief\nBrief.\n\nOn this messaging channel you go by Norbius.');
		expect(s.endsWith('\n\nTask.')).toBe(true);
		expect(s).not.toMatch(/20\d\d|clock|timezone|# Skills/i);
		// the Code Mode API rides the shared prefix, before the brief
		expect(s.indexOf('declare const ctx: {};')).toBeLessThan(s.indexOf('# Brief'));
		// and it may not narrate the workspace's own checks
		expect(s).toContain("Never describe the workspace's own automated checks");
		// the author's source note follows the shared parts
		const layout = system({ brief: 'Brief.', authors: true, child: false, api: '' });
		expect(layout.indexOf('# Brief')).toBeLessThan(layout.indexOf('# Source'));
		expect(layout).not.toMatch(/workspace_list|workspace_grep|workspace_glob|workspace_lang/);
	});
});

describe('the AI port under the 20 s idle wall', () => {
	const req: AiRequest = { model: 'default', messages: [{ role: 'user', content: 'hi' }] };
	it.effect('keeps the native response and records prompt sizes at the model boundary', () =>
		Effect.gen(function* () {
			const native: AiResponse = {
				content: { text: 'ready', extra: [1, 2] },
				reasoning: 'received reasoning',
				tool_calls: [{ id: 'c1', name: 'read', input: { id: 'one' }, invalid: 'provider note' }],
				finish: 'cut',
				continuation: 'next',
				usage: {
					input: 10,
					output: 4,
					cost: 0.2,
					call: 'call1',
					provider: 'provider1',
					cached: 3,
					reasoning: 2
				}
			};
			const { p, requests } = port([() => response(native)]);
			expect(yield* modelCall(p, req)).toEqual({
				...native,
				usage: {
					...native.usage,
					prompt: { system: 0, messages: JSON.stringify(req.messages).length, tools: 0 }
				}
			});
			expect(requests[0]).toBe(req);
		})
	);
	it.effect('resets a utility attempt’s private streamed progress before retrying', () =>
		Effect.gen(function* () {
			const failed: Step = () =>
				Stream.concat(
					Stream.succeed<AiEvent>({ _tag: 'Delta', text: 'discarded' }),
					Stream.fail(
						new FacilityFailure({ kind: 'upstream', status: 503, message: 'lost connection' })
					)
				);
			const { p, requests } = port([failed, stalls('kept')]);
			expect(
				yield* elapsed(modelCall(p, req, { wallMs: 20, retryUpstream: 1 }), 1_021)
			).toMatchObject({
				content: 'kept',
				finish: 'cut'
			});
			expect(requests).toHaveLength(2);
		})
	);
	it.effect(
		'a chat call whose provider failed before answering is tried twice more; one that began is not',
		() =>
			Effect.gen(function* () {
				const dropped: Step = () =>
					Stream.fail(new FacilityFailure({ kind: 'upstream', message: 'Transport error' }));
				const quiet = port([dropped, dropped, stalls('answered')]);
				expect(yield* elapsed(modelCall(quiet.p, req, { wallMs: 20 }), 3_021)).toMatchObject({
					content: 'answered'
				});
				expect(quiet.requests).toHaveLength(3);
				const begun: Step = () =>
					Stream.concat(
						Stream.succeed<AiEvent>({ _tag: 'Delta', text: 'half' }),
						Stream.fail(
							new FacilityFailure({ kind: 'upstream', status: 503, message: 'lost connection' })
						)
					);
				const shown = port([begun, stalls('never')]);
				expect(yield* Effect.flip(modelCall(shown.p, req, { wallMs: 20 }))).toMatchObject({
					kind: 'upstream'
				});
				expect(shown.requests).toHaveLength(1);
			})
	);
	it.effect(
		'the default response deadline cancels and settles a silent provider after 60 seconds to its first event',
		() =>
			Effect.gen(function* () {
				let settled = false;
				const silent: Step = () =>
					Stream.fromEffect(
						Effect.never.pipe(
							Effect.ensuring(
								Effect.sync(() => {
									settled = true;
								})
							)
						)
					);
				expect(yield* elapsed(Effect.flip(modelCall(port([silent]).p, req)), 60_001)).toMatchObject(
					{
						kind: 'timeout',
						message: 'the model yielded nothing within 60000 ms'
					}
				);
				expect(settled).toBe(true);
			})
	);
	it.effect(
		'valid progress keeps a 60-second response alive under the default 20-second idle deadline',
		() =>
			Effect.gen(function* () {
				const active: Step = () =>
					Stream.concat(
						Stream.fromIterable<AiEvent>(
							Array.from({ length: 4 }, () => ({ _tag: 'Progress', reasoning: undefined }))
						).pipe(Stream.mapEffect((event) => Effect.sleep('15 seconds').pipe(Effect.as(event)))),
						response({
							content: 'ready',
							tool_calls: [],
							finish: 'stop',
							usage: { input: 1, output: 1 }
						})
					);
				expect(yield* elapsed(modelCall(port([active]).p, req), 60_001)).toMatchObject({
					content: 'ready',
					finish: 'stop'
				});
			})
	);
	it.effect(
		'a provider idle timeout keeps received text as a cut and preserves an empty response failure',
		() =>
			Effect.gen(function* () {
				const error = new FacilityFailure({
					kind: 'timeout',
					message: 'ai.stream did not answer within 20000 ms'
				});
				const partial: Step = () =>
					Stream.concat(
						Stream.succeed<AiEvent>({ _tag: 'Delta', text: 'received' }),
						Stream.fail(error)
					);
				expect(yield* modelCall(port([partial]).p, req)).toMatchObject({
					content: 'received',
					finish: 'cut'
				});
				expect(yield* Effect.flip(modelCall(port([() => Stream.fail(error)]).p, req))).toBe(error);
			})
	);
	it.effect('an absent port or an unmapped class is unavailable; files are capped per call', () =>
		Effect.gen(function* () {
			expect(yield* Effect.flip(modelCall(undefined, req))).toMatchObject({ _tag: 'Unavailable' });
			expect(yield* Effect.flip(modelCall(port([]).p, { ...req, model: 'vision' }))).toMatchObject({
				_tag: 'Unavailable',
				reason: expect.stringContaining('vision')
			});
			const files = Array.from({ length: MODEL_FILES.count + 1 }, () => ({
				mime: 'image/png',
				bytes: new Uint8Array(1)
			}));
			expect(yield* Effect.flip(modelCall(port([]).p, { ...req, files }))).toMatchObject({
				kind: 'invalid'
			});
		})
	);
	it.effect(
		'a stream open at the wall is kept as a cut step; one that yields nothing is a timeout (OD-13)',
		() =>
			Effect.gen(function* () {
				expect(
					yield* elapsed(modelCall(port([stalls('partial ')]).p, req, { wallMs: 20 }), 21)
				).toMatchObject({
					finish: 'cut',
					content: 'partial '
				});
				expect(
					yield* elapsed(Effect.flip(modelCall(port([stalls('')]).p, req, { wallMs: 20 })), 21)
				).toMatchObject({
					kind: 'timeout'
				});
				const own: Step = () =>
					response({
						content: 'x',
						tool_calls: [],
						finish: 'cut',
						continuation: 'k',
						usage: { input: 1, output: 1 }
					});
				expect(yield* modelCall(port([own]).p, req, { wallMs: 20 })).toMatchObject({
					finish: 'cut',
					continuation: 'k'
				});
				expect(
					yield* Effect.flip(
						modelCall(
							port([
								() =>
									Stream.fail(
										new FacilityFailure({
											kind: 'upstream',
											message: 'prompt is too long',
											status: 400
										})
									)
							]).p,
							req
						)
					)
				).toMatchObject({ kind: 'upstream', status: 400 });
			})
	);
	it.effect('ctx.ai.sys_2.infer: a cut response continues as two calls and one answer', () =>
		Effect.gen(function* () {
			const { p, requests } = port([stalls('The answer '), done('is 42.')]);
			const infer = infer_facility(p, { wallMs: 20 });
			const call: Extract<FacilityCall, { _tag: 'ai.sys_2.infer' }> = {
				_tag: 'ai.sys_2.infer',
				args: [{ mode: 'single', prompt: 'q' }]
			};
			expect(yield* elapsed(infer(call), 21)).toEqual({
				ok: true,
				value: 'The answer is 42.'
			});
			expect(requests).toHaveLength(2);
			expect(required(requests[1]).messages).toEqual([
				{ role: 'user', content: 'q' },
				{ role: 'assistant', content: 'The answer ' }
			]);
			const json = infer_facility(port([stalls('{"n":'), done('42}')]).p, { wallMs: 20 });
			expect(
				yield* elapsed(
					json({ ...call, args: [{ mode: 'single', prompt: 'q', output: { kind: 'json' } }] }),
					21
				)
			).toEqual({ ok: true, value: { n: 42 } });
			// no step budget and no time limit: a model that keeps streaming and never finishes runs until its caller's wall ends it
			const never = infer_facility(port(Array.from({ length: 200 }, () => stalls('a'))).p, {
				wallMs: 20
			});
			expect(
				yield* elapsed(
					Effect.flip(
						never({ ...call, args: [{ mode: 'single', prompt: 'q' }] }).pipe(
							Port.call('the inference', 400)
						)
					),
					401
				)
			).toMatchObject({
				kind: 'timeout',
				message: expect.stringContaining('did not answer within')
			});
		})
	);

	const call: Extract<FacilityCall, { _tag: 'ai.sys_2.infer' }> = {
		_tag: 'ai.sys_2.infer',
		args: []
	};
	const at = (o: Json) => ({ ...call, args: [o] });
	const single = (o: Record<string, Json>) => at({ mode: 'single', ...o });
	const multi = (o: Record<string, Json>) => at({ mode: 'multi', ...o });
	const tool =
		(name: string, input: Json, id = name) =>
		(): Stream.Stream<AiEvent, PortFailure> =>
			response({
				content: '',
				tool_calls: [{ id, name, input }],
				finish: 'tool',
				usage: { input: 1, output: 1 }
			});
	const output = {
		kind: 'object',
		fields: { n: { kind: 'int' }, note: { kind: 'text', optional: true } }
	};
	const FINISHING_TOOLS = ['submit', 'refuse'];
	const DRAFT_TOOLS = ['run_js', 'submit', 'refuse'];
	const guestLayer = GuestIsolates.fromAbi(guests);
	const leave = {
		kind: 'object',
		fields: {
			leave: {
				kind: 'object',
				fields: {
					code: { kind: 'text' },
					days: { kind: 'int' },
					note: { kind: 'text', optional: true }
				},
				many: true,
				key: 'code'
			},
			tags: { kind: 'text', many: true }
		}
	} as const;

	it.effect(
		'sys_2.infer: explicit mode distinguishes single-shot native JSON from multi-turn tool loop and refuses illegal combinations',
		() =>
			Effect.gen(function* () {
				// missing mode is refused at schema decode
				yield* Effect.flip(infer_facility(port([]).p)(at({ prompt: 'q', output })));
				// single mode forbids tools, steps, initial, >16 files and validate
				yield* Effect.flip(
					infer_facility(port([]).p)(single({ prompt: 'q', output, tools: ['read'] }))
				);
				yield* Effect.flip(infer_facility(port([]).p)(single({ prompt: 'q', output, steps: 2 })));
				yield* Effect.flip(
					infer_facility(port([]).p)(single({ prompt: 'q', output, initial: {} }))
				);
				expect(
					yield* infer_facility(port([]).p, {
						validate: (v) => Effect.succeed({ ok: true, value: v })
					})(single({ prompt: 'q', output }))
				).toMatchObject({
					ok: false,
					error: { kind: 'invalid', message: expect.stringContaining('multi') }
				});
				const manyFiles = Array.from({ length: 17 }, (_, i) => ({ id: `f${i}` }));
				expect(
					yield* infer_facility(port([]).p, {
						load: (name) =>
							Effect.succeed([{ name, mime: 'text/plain', bytes: new Uint8Array([1]) }])
					})(single({ prompt: 'q', output, files: manyFiles }))
				).toMatchObject({
					ok: false,
					error: { kind: 'invalid', message: expect.stringContaining('multi') }
				});
				// multi mode with zero extra tools still runs the submit/refuse tool loop (never silently drops to 1-shot native JSON)
				const { p, requests } = port([tool('submit', { value: { n: 7 } }, 's1')]);
				expect(yield* infer_facility(p)(multi({ prompt: 'q', output }))).toEqual({
					ok: true,
					value: { n: 7 }
				});
				expect(required(requests[0]).output).toBeUndefined();
				expect((required(requests[0]).tools ?? []).map((t) => t.name)).toEqual(FINISHING_TOOLS);
			})
	);

	it.effect(
		'sys_2.infer: mode single uses native json_schema output and feeds validation problems back by path',
		() =>
			Effect.gen(function* () {
				const { p, requests } = port([
					done('{"n":"x"}'),
					done('{}'),
					done('{"n":3,"note":"seen"}')
				]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output }))).toEqual({
					ok: true,
					value: { n: 3, note: 'seen' }
				});
				const expectedSchema = {
					type: 'object',
					additionalProperties: false,
					properties: { n: { type: 'integer' }, note: { type: 'string' } },
					required: ['n']
				};
				expect(required(requests[0]).tools).toBeUndefined();
				expect(required(requests[0]).output).toEqual(expectedSchema);
				// the shape to build is also in the system prompt, as JSON Schema
				expect(promptSchema(requests[0]?.system)).toEqual(expectedSchema);
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('/n: expected a number')
				});
				expect(required(requests[2]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('/n: is required')
				});
			})
	);

	it.effect(
		'sys_2.infer: a silent model call is asked again (for smaller calls when it went silent writing one); the answer still comes',
		() =>
			Effect.gen(function* () {
				const writing: Step = () =>
					Stream.concat(
						Stream.succeed<AiEvent>({ _tag: 'Progress', reasoning: undefined }),
						Stream.fromEffect(Effect.never)
					);
				const { p, requests } = port([stalls(''), writing, done('{"n":3}')]);
				expect(
					yield* elapsed(infer_facility(p, { wallMs: 20 })(single({ prompt: 'q', output })), 41)
				).toEqual({ ok: true, value: { n: 3 } });
				expect(requests).toHaveLength(3);
				// silence alone asks again unchanged; silence while writing a call asks for smaller calls
				expect(required(requests[1]).messages).toEqual(required(requests[0]).messages);
				expect(required(requests[2]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('smaller, focused call')
				});
			})
	);

	it.effect(
		'sys_2.infer: quoted scalars ("true", "95") are read as the kind, nested too; other strings are still refused',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				// a model may write `is_change_notice: "true"` and `confidence_pct: "95"`: the answer is not refused
				const quoted = {
					kind: 'object',
					fields: {
						ok: { kind: 'bool' },
						pct: { kind: 'number', min: 0, max: 100 },
						parts: {
							kind: 'object',
							fields: { n: { kind: 'int' }, flags: { kind: 'bool', many: true } },
							many: true
						}
					}
				};
				const draft = (ok: Json, pct: Json) => ({
					ok,
					pct,
					parts: [{ n: '3', flags: [' FALSE ', 'true'] }]
				});
				const { p, requests } = port([
					done(JSON.stringify(draft('yes', '95 percent'))),
					done(JSON.stringify(draft('True', '95')))
				]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output: quoted }))).toEqual({
					ok: true,
					value: { ok: true, pct: 95, parts: [{ n: 3, flags: [false, true] }] }
				});
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringMatching(/\/ok: expected true or false.*\/pct: expected a number/)
				});
				// CodeModeInfer submit also unquotes scalars returned by run_js
				const codePort = port([
					tool('run_js', { code: `return ${JSON.stringify(draft('true', '95'))};` }, 'r1'),
					tool('submit', {}, 's1')
				]);
				expect(
					yield* infer_facility(codePort.p, { guest })(
						multi({ prompt: 'q', initial: {}, output: quoted })
					)
				).toEqual({
					ok: true,
					value: { ok: true, pct: 95, parts: [{ n: 3, flags: [false, true] }] }
				});
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer: a decimal written as a number is handed over as its text, and a rule still compares it as a number',
		() =>
			Effect.gen(function* () {
				const invoice = {
					kind: 'object',
					fields: {
						total: { kind: 'decimal', scale: 2 },
						tax: { kind: 'decimal', scale: 2, optional: true },
						lines: {
							kind: 'object',
							fields: { amount: { kind: 'money' }, n: { kind: 'int' } },
							many: true
						}
					}
				};
				const rules = [{ expression: 'total > 100.0', message: 'the total is over 100' }];
				const written = (total: Json) => ({ total, tax: null, lines: [{ amount: 0.1, n: 3 }] });
				const read = {
					ok: true,
					value: { total: '120.5', tax: null, lines: [{ amount: '0.1', n: 3 }] }
				};
				const { p, requests } = port([
					done(JSON.stringify(written(99.5))),
					done(JSON.stringify(written(120.5)))
				]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output: invoice, rules }))).toEqual(
					read
				);
				expect(JSON.stringify(required(requests[1]).messages.at(-1))).toContain(
					'rule broken: the total is over 100'
				);
				const submitted = port([tool('submit', { value: written(120.5) }, 's1')]);
				expect(
					yield* infer_facility(submitted.p)(multi({ prompt: 'q', output: invoice, rules }))
				).toEqual(read);
			})
	);

	it.effect(
		'sys_2.infer advertises declared metadata rest while keeping named fields and closed objects strict',
		() =>
			Effect.gen(function* () {
				const declared = {
					kind: 'object',
					fields: { intent: { kind: 'text' }, summary: { kind: 'text' } },
					rest: { kind: 'object', fields: { source: { kind: 'text' } } }
				};
				const answer = {
					intent: 'record',
					summary: 'Record the submitted document.',
					metadata: { source: 'pcn' }
				};
				const { p, requests } = port([
					done(JSON.stringify({ metadata: answer.metadata })),
					done(JSON.stringify({ ...answer, metadata: 'pcn' })),
					done(JSON.stringify({ ...answer, metadata: { source: 'pcn', rogue: true } })),
					done(JSON.stringify(answer))
				]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output: declared }))).toEqual({
					ok: true,
					value: answer
				});
				expect(promptSchema(requests[0]?.system)).toEqual({
					type: 'object',
					properties: { intent: { type: 'string' }, summary: { type: 'string' } },
					required: ['intent', 'summary'],
					additionalProperties: {
						type: 'object',
						properties: { source: { type: 'string' } },
						required: ['source'],
						additionalProperties: false
					}
				});
				expect(requests).toHaveLength(4);
				expect(requests[1]?.messages.at(-1)?.content).toContain('/intent: is required');
				expect(requests[1]?.messages.at(-1)?.content).toContain('/summary: is required');
				expect(requests[2]?.messages.at(-1)?.content).toContain('/metadata: expected an object');
				expect(requests[3]?.messages.at(-1)?.content).toContain('/metadata.rogue: is not an input');

				const closed = port([
					done(JSON.stringify(answer)),
					done(JSON.stringify({ intent: answer.intent, summary: answer.summary }))
				]);
				expect(
					yield* infer_facility(closed.p)(
						single({
							prompt: 'q',
							output: { kind: 'object', fields: declared.fields }
						})
					)
				).toEqual({
					ok: true,
					value: { intent: answer.intent, summary: answer.summary }
				});
				expect(closed.requests).toHaveLength(2);
				expect(promptSchema(closed.requests[0]?.system)).toMatchObject({
					additionalProperties: false
				});
				expect(closed.requests[1]?.messages.at(-1)?.content).toContain(
					'/metadata: is not an input'
				);
			})
	);

	it.effect(
		'sys_2.infer: CodeModeInfer reads and transforms an initial complete snapshot without mutating the supplied object',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const initial = { n: 2, note: 'keep' };
				const { p, requests } = port([
					tool('run_js', { code: 'return { ...input.draft, n: 3 };' }, 'r1'),
					tool('submit', {}, 's1')
				]);
				expect(
					yield* infer_facility(p, { guest })(multi({ prompt: 'research', initial, output }))
				).toEqual({
					ok: true,
					value: { n: 3, note: 'keep' }
				});
				expect(initial).toEqual({ n: 2, note: 'keep' });
				expect(required(required(requests[0]).tools).map((t) => t.name)).toEqual(DRAFT_TOOLS);
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'tool',
					content: { id: 'r1', result: expect.stringContaining('"note":"keep"') }
				});
				expect(
					yield* Effect.flip(infer_facility(p, { guest })(multi({ prompt: 'q', initial })))
				).toMatchObject({
					kind: 'invalid'
				});
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		"sys_2.infer: workspace 'read' is a call of the model's own, beside run_js where there is a draft",
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const seen: Json[] = [];
				const records = {
					name: 'read',
					description: 'Read records',
					input: { type: 'object' },
					behavior: {},
					call: (input: Json) =>
						Effect.sync(() => {
							seen.push(input);
							return { rows: [] };
						})
				};
				const { p, requests } = port([
					tool('read', { model: 'purchase_orders' }, 'q1'),
					tool(
						'run_js',
						{ code: 'return { n: input.draft.n + 1, note: input.draft.note };' },
						'r1'
					),
					tool('submit', {}, 's1')
				]);
				expect(
					yield* infer_facility(p, { guest })(
						multi({ prompt: 'q', initial: { n: 2, note: 'keep' }, output, tools: ['read'] }),
						[records]
					)
				).toEqual({ ok: true, value: { n: 3, note: 'keep' } });
				expect(seen).toEqual([{ model: 'purchase_orders' }]);
				expect(required(required(requests[0]).tools).map((t) => t.name)).toEqual([
					'read',
					...DRAFT_TOOLS
				]);
				expect(required(requests[2]).messages.at(-1)).toMatchObject({
					content: { id: 'r1', result: expect.stringContaining('"note":"keep"') }
				});

				// without a guest there is no script to run
				const direct = port([
					tool('read', { model: 'invoices' }, 'r1'),
					tool('submit', { value: { n: 5 } }, 's1')
				]);
				expect(
					yield* infer_facility(direct.p)(multi({ prompt: 'q', output, tools: ['read'] }), [
						records
					])
				).toEqual({ ok: true, value: { n: 5 } });
				expect(required(required(direct.requests[0]).tools).map((t) => t.name)).toEqual([
					'read',
					...FINISHING_TOOLS
				]);
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'model calls honor a capacity retry hint without replaying partial output or a permanent credit refusal',
		() =>
			Effect.gen(function* () {
				const asked = yield* Deferred.make<void>();
				const limited: Step = () =>
					Stream.unwrap(
						Deferred.succeed(asked, undefined).pipe(
							Effect.as(
								Stream.fail(
									Port.failure('ai')({
										kind: 'rate_limited',
										status: 402,
										retry_after_ms: 120_000,
										message: 'in-flight capacity'
									})
								)
							)
						)
					);
				const pending = port([limited, done('ready')]);
				const fiber = yield* modelCall(pending.p, { model: 'default', messages: [] }).pipe(
					Effect.forkChild
				);
				yield* Deferred.await(asked);
				yield* TestClock.adjust(119_999);
				expect(pending.requests).toHaveLength(1);
				expect(fiber.pollUnsafe()).toBeUndefined();
				yield* TestClock.adjust(1);
				expect(yield* Fiber.join(fiber)).toMatchObject({ content: 'ready' });
				expect(pending.requests).toHaveLength(2);
				const partial = port([
					() =>
						Stream.concat(
							Stream.succeed<AiEvent>({ _tag: 'Delta', text: 'kept' }),
							limited({ model: 'default', messages: [] })
						)
				]);
				expect(
					yield* modelCall(partial.p, { model: 'default', messages: [] }).pipe(Effect.flip)
				).toMatchObject({ kind: 'rate_limited' });
				expect(partial.requests).toHaveLength(1);
				const unpaid = port([
					() =>
						Stream.fail(
							new FacilityFailure({
								kind: 'upstream',
								status: 402,
								message: 'Insufficient credits'
							})
						)
				]);
				expect(
					yield* infer_facility(unpaid.p)(single({ prompt: 'research', output }))
				).toMatchObject({
					ok: false,
					error: { kind: 'upstream', status: 402 }
				});
				expect(unpaid.requests).toHaveLength(1);
			})
	);

	it.effect(
		'sys_2.infer: a transient provider failure resumes the same transcript and initialized draft',
		() =>
			Effect.gen(function* () {
				const fail: Step = () =>
					Stream.fail(new FacilityFailure({ kind: 'upstream', message: 'fetch failed' }));
				const browse = {
					name: 'browse',
					description: 'Read a page',
					input: { type: 'object' },
					behavior: {},
					call: () => Effect.succeed<Json>({ text: 'rate is 3' })
				};
				const { p, requests } = port([
					tool('browse', { url: 'https://a' }, 'b1'),
					fail,
					tool('submit', { value: { n: 3, note: 'keep' } }, 's1')
				]);
				expect(
					yield* elapsed(
						infer_facility(p)(
							multi({
								prompt: 'research',
								initial: { n: 2, note: 'keep' },
								output,
								tools: ['browse']
							}),
							[browse]
						),
						1_001
					)
				).toEqual({ ok: true, value: { n: 3, note: 'keep' } });
				expect(requests).toHaveLength(3);
				expect(required(requests[2]).messages).toEqual(required(requests[1]).messages);
				// six retries backing off from 1 s (1 + 2 + … + 32 = 63 s) before the failure ends the inference
				const exhausted = port(Array.from({ length: 7 }, () => fail));
				expect(
					yield* elapsed(
						infer_facility(exhausted.p)(single({ prompt: 'research', output })),
						63_001
					)
				).toMatchObject({ ok: false, error: { kind: 'upstream' } });
				expect(exhausted.requests).toHaveLength(7);
				const capacity: Step = () =>
					Stream.fail(
						new FacilityFailure({
							kind: 'rate_limited',
							status: 429,
							message: 'capacity'
						})
					);
				const mixed = port([capacity, capacity, capacity, fail, fail, fail, fail]);
				expect(
					yield* elapsed(infer_facility(mixed.p)(single({ prompt: 'research', output })), 63_001)
				).toMatchObject({
					ok: false,
					error: { kind: 'upstream' }
				});
				expect(mixed.requests).toHaveLength(7);
			})
	);

	it.effect(
		'sys_2.infer: the wall is idle time, so a model streaming its reasoning past it is one call, never cut',
		() =>
			Effect.gen(function* () {
				// every 10 ms a reasoning token for 100 ms against a 30 ms wall, then the answer
				const reasons: Step = () =>
					Stream.concat(
						Stream.fromIterable(
							Array.from({ length: 10 }, (): AiEvent => ({
								_tag: 'Progress',
								reasoning: 'thinking '
							}))
						).pipe(Stream.mapEffect((event) => Effect.sleep('10 millis').pipe(Effect.as(event)))),
						response({
							content: '{"n":5}',
							tool_calls: [],
							finish: 'stop',
							usage: { input: 1, output: 1 }
						})
					);
				const { p, requests } = port([reasons]);
				expect(
					yield* elapsed(infer_facility(p, { wallMs: 30 })(single({ prompt: 'q', output })), 101)
				).toEqual({ ok: true, value: { n: 5 } });
				expect(requests).toHaveLength(1);
			})
	);

	it.effect(
		'sys_2.infer: a structured answer that misses the output is handed back with its problems, at most 3 times running',
		() =>
			Effect.gen(function* () {
				// one impossible field does not end the inference, which would cost the automation that owns it the whole answer
				const { p, requests } = port([done('{"n":3.5}'), done('{"n":4}')]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output }))).toEqual({
					ok: true,
					value: { n: 4 }
				});
				expect(requests).toHaveLength(2);
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('/n: Expected an integer')
				});
			})
	);

	it.effect(
		'sys_2.infer: a structured answer written out as text is taken as a submission; prose is asked for JSON, at most 3 times running',
		() =>
			Effect.gen(function* () {
				// one chatty turn does not fail the whole inference, which would fail the automation that owns it
				const { p, requests } = port([
					done('Sure! Here is the verdict: suspicious.'),
					done('{"n":3}')
				]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output }))).toEqual({
					ok: true,
					value: { n: 3 }
				});
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('Return ONLY valid JSON')
				});
				expect(
					yield* infer_facility(
						port([done('prose'), done('more prose'), done('still prose'), done('never json')]).p
					)(single({ prompt: 'q', output }))
				).toMatchObject({
					ok: false,
					error: {
						kind: 'invalid',
						message: 'the model did not produce a valid structured answer'
					}
				});
			})
	);

	it.effect(
		'sys_2.infer: repeated invalid structured replies end the call after 3 retries running, with the last failed validation',
		() =>
			Effect.gen(function* () {
				const bad = () => done(JSON.stringify({ n: 'x' }));
				const { p, requests } = port([bad(), bad(), bad(), bad()]);
				expect(yield* infer_facility(p)(single({ prompt: 'q', output }))).toMatchObject({
					ok: false,
					error: { kind: 'invalid', message: expect.stringContaining('/n: expected a number') }
				});
				expect(requests).toHaveLength(4);
			})
	);

	it.effect(
		'sys_2.infer: a failing run_js script leaves the draft intact, reports the error, and lets the model repair',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const listed = {
					kind: 'object',
					fields: {
						findings: { kind: 'object', many: true, fields: { title: { kind: 'text' } } }
					}
				};
				const { p, requests } = port([
					tool('run_js', { code: "throw new Error('bad index');" }, 'r1'),
					tool(
						'run_js',
						{ code: "return { findings: [...input.draft.findings, { title: 'EPF' }] };" },
						'r2'
					),
					tool('submit', {}, 's')
				]);
				expect(
					yield* infer_facility(p, { guest })(
						multi({ prompt: 'q', initial: { findings: [] }, output: listed })
					)
				).toEqual({ ok: true, value: { findings: [{ title: 'EPF' }] } });
				expect(requests).toHaveLength(3);
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					role: 'tool',
					content: { id: 'r1', result: { error: expect.stringContaining('bad index') } }
				});
				// every script fails, the step budget spent on an invalid initial draft: fails invalid
				const lost = () => tool('run_js', { code: "throw new Error('broken');" }, 'r');
				expect(
					yield* infer_facility(port([lost(), lost(), lost(), lost()]).p, { guest })(
						multi({ prompt: 'q', initial: { findings: 'bad' }, output: listed, steps: 1 })
					)
				).toMatchObject({ ok: false, error: { kind: 'invalid' } });
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect('sys_2.infer: a reasoning-only reply is continued, at most 3 times running', () =>
		Effect.gen(function* () {
			const { p, requests } = port([done(''), done('hi')]);
			expect(yield* infer_facility(p)(single({ prompt: 'q' }))).toEqual({
				ok: true,
				value: 'hi'
			});
			expect(required(requests[1]).messages.at(-1)).toEqual({
				role: 'user',
				content: 'Continue, and give your answer.'
			});
			expect(
				yield* infer_facility(port([done(''), done(''), done(''), done('')]).p)(
					single({ prompt: 'q' })
				)
			).toMatchObject({ ok: false, error: { kind: 'invalid' } });
		})
	);

	it.effect(
		'sys_2.infer: refuse stops immediately and passes the message back; blank refusal asks to explain; validate errors feed back to the model',
		() =>
			Effect.gen(function* () {
				// native JSON Schema structured refusal via `$refuse`
				const { p: refusedNative } = port([
					done(JSON.stringify({ $refuse: 'Cannot sort by pay because pay is on child records.' }))
				]);
				expect(yield* infer_facility(refusedNative)(single({ prompt: 'q', output }))).toEqual({
					ok: false,
					error: { kind: 'invalid', message: 'Cannot sort by pay because pay is on child records.' }
				});
				// tool-based structured refusal (mode: 'multi') passes message straight back
				const { p: refusedStructured } = port([
					tool('refuse', { message: 'Cannot sort by pay because pay is on child records.' }, 'r1')
				]);
				expect(
					yield* infer_facility(refusedStructured, {
						validate: (v) => Effect.succeed({ ok: true, value: v })
					})(multi({ prompt: 'q', output }))
				).toEqual({
					ok: false,
					error: { kind: 'invalid', message: 'Cannot sort by pay because pay is on child records.' }
				});
				// unstructured refusal also works in mode: 'multi'
				const { p: refusedText } = port([
					tool('refuse', { message: 'Missing invoice total.' }, 'r1')
				]);
				expect(yield* infer_facility(refusedText)(multi({ prompt: 'q' }))).toEqual({
					ok: false,
					error: { kind: 'invalid', message: 'Missing invoice total.' }
				});
				// blank refusal message is rejected and the model can retry with a real reason
				const { p: retried, requests: retryRequests } = port([
					tool('refuse', { message: '   ' }, 'r1'),
					tool('refuse', { message: 'Field not exposed.' }, 'r2')
				]);
				expect(
					yield* infer_facility(retried, {
						validate: (v) => Effect.succeed({ ok: true, value: v })
					})(multi({ prompt: 'q', output }))
				).toEqual({
					ok: false,
					error: { kind: 'invalid', message: 'Field not exposed.' }
				});
				expect(required(retryRequests[1]).messages.at(-1)).toMatchObject({
					content: { id: 'r1', result: { error: expect.stringContaining('non-empty explanation') } }
				});
				// custom validate failure feeds back to the model so it can repair and resubmit
				const { p: validatedPort, requests: valRequests } = port([
					tool('submit', { value: { n: 5 } }, 's1'),
					tool('submit', { value: { n: 10 } }, 's2')
				]);
				expect(
					yield* infer_facility(validatedPort, {
						validate: (v) =>
							Effect.succeed(
								Schema.is(Schema.Struct({ n: Schema.Literal(10) }))(v)
									? { ok: true, value: v }
									: { ok: false, error: { kind: 'invalid', message: 'n must be 10' } }
							)
					})(multi({ prompt: 'q', output }))
				).toEqual({ ok: true, value: { n: 10 } });
				expect(required(valRequests[1]).messages.at(-1)).toMatchObject({
					content: { id: 's1', result: { error: 'n must be 10' } }
				});
			})
	);

	it.effect(
		'sys_2.infer with a JSON Schema output: the schema checks structure (if/then included), CEL rules check logic, both come back by path',
		() =>
			Effect.gen(function* () {
				const json_schema = {
					type: 'object',
					required: ['test'],
					properties: {
						test: {
							type: 'object',
							properties: {
								status: { enum: ['done', 'unable'] },
								reading: { type: 'number', minimum: 0 },
								reason: { type: 'string' }
							},
							if: { properties: { status: { const: 'unable' } } },
							then: { required: ['reason'] }
						}
					}
				};
				const rules = [
					{
						expression: "has(test.status) && test.status == 'unable' ? !has(test.reading) : true",
						message: 'an unperformed test has no reading'
					}
				];
				const { p, requests } = port([
					done(JSON.stringify({ test: { status: 'unable', reading: -1 } })),
					done(JSON.stringify({ test: { status: 'unable', reason: 'VTs connected' } }))
				]);
				expect(
					yield* infer_facility(p)(single({ prompt: 'q', output: { json_schema, rules } }))
				).toEqual({ ok: true, value: { test: { status: 'unable', reason: 'VTs connected' } } });
				expect(required(requests[0]).system).toContain('an unperformed test has no reading');
				const back = JSON.stringify(required(requests[1]).messages.at(-1));
				expect(back).toContain('/test/reading');
				expect(back).toContain('reason');
				expect(back).toContain('rule broken: an unperformed test has no reading');
				// a rule that does not compile is the caller's, refused before any model call
				expect(
					yield* infer_facility(port([]).p)(
						single({
							prompt: 'q',
							output: { json_schema, rules: [{ expression: 'test.(', message: 'x' }] }
						})
					)
				).toMatchObject({
					ok: false,
					error: { kind: 'invalid', message: expect.stringContaining('rule "x"') }
				});
			})
	);

	it.effect(
		'sys_2.infer: run_js and submit in one reply apply in order, so a clean read is one model turn and a fix is one more',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const both =
					(code: string, id: string): Step =>
					() =>
						response({
							content: '',
							tool_calls: [
								{ id: `r${id}`, name: 'run_js', input: { code } },
								{ id: `s${id}`, name: 'submit', input: {} }
							],
							finish: 'tool',
							usage: { input: 1, output: 1 }
						});
				const clean = port([both('return { n: 3 };', '1')]);
				expect(
					yield* infer_facility(clean.p, { guest })(multi({ prompt: 'q', initial: {}, output }))
				).toEqual({
					ok: true,
					value: { n: 3 }
				});
				expect(clean.requests).toHaveLength(1);
				const fixed = port([both("return { n: 'x' };", '1'), both('return { n: 4 };', '2')]);
				expect(
					yield* infer_facility(fixed.p, { guest })(multi({ prompt: 'q', initial: {}, output }))
				).toEqual({
					ok: true,
					value: { n: 4 }
				});
				expect(fixed.requests).toHaveLength(2);
				expect(required(fixed.requests[1]).messages.at(-1)).toMatchObject({
					role: 'tool',
					content: { id: 's1', result: { error: expect.stringContaining('/n: expected a number') } }
				});
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer: more files than one request carries are read in batches into one draft, checked only after the last',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const loads: string[] = [];
				const load = (id: string) =>
					Effect.sync(() => {
						loads.push(id);
						return [{ name: id, mime: 'image/png', bytes: new Uint8Array(1) }];
					});
				const json_schema = {
					type: 'object',
					required: ['rows'],
					properties: { rows: { type: 'array', minItems: 2, items: { type: 'string' } } }
				};
				const { p, requests } = port([
					tool('run_js', { code: "return { rows: ['a'] };" }, 'r1'),
					tool('submit', {}, 's1'),
					tool('run_js', { code: "return { rows: [...input.draft.rows, 'b'] };" }, 'r2'),
					tool('submit', {}, 's2')
				]);
				const files = Array.from({ length: MODEL_FILES.count + 2 }, (_, i) => ({ id: `f${i}` }));
				expect(
					yield* infer_facility(p, { load, guest })(
						multi({ prompt: 'q', files, output: { json_schema } })
					)
				).toEqual({ ok: true, value: { rows: ['a', 'b'] } });
				expect(requests.map((r) => r.files?.length)).toEqual([
					MODEL_FILES.count,
					MODEL_FILES.count,
					2,
					2
				]);
				// no batch exceeds what the strictest provider route takes (16 images a request)
				expect(MODEL_FILES.count).toBeLessThanOrEqual(16);
				expect(loads).toEqual(files.map((f) => f.id));
				// the second batch starts from the first one's draft in `input.draft`, which minItems alone would have refused
				expect(required(required(requests[2]).messages[0]).content).toContain(
					`files ${MODEL_FILES.count + 1}–${MODEL_FILES.count + 2}`
				);
				expect(required(required(requests[2]).messages[0]).content).toContain('input.draft');
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer with tools: the model calls them beside submit and refuse, with or without a guest',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const seen: Json[] = [];
				const browse = {
					name: 'browse',
					description: 'Read a page',
					input: { type: 'object' },
					behavior: {},
					call: (input: Json) =>
						Effect.sync(() => {
							seen.push(input);
							return { text: 'rate is 3' };
						})
				};
				const { p, requests } = port([
					tool('browse', { url: 'https://x' }),
					tool('submit', { value: { n: 3 } }, 's1')
				]);
				expect(
					yield* infer_facility(p)(multi({ prompt: 'q', output, tools: ['browse'] }), [browse])
				).toEqual({ ok: true, value: { n: 3 } });
				expect(seen).toEqual([{ url: 'https://x' }]);
				expect(required(required(requests[0]).tools).map((t) => t.name)).toEqual([
					'browse',
					...FINISHING_TOOLS
				]);
				expect(required(requests[1]).messages.at(-1)).toEqual({
					role: 'tool',
					content: { id: 'browse', name: 'browse', result: { text: 'rate is 3' } }
				});
				// a guest without a draft changes nothing: there is nothing for a script to work on
				const guested = port([
					tool('browse', { url: 'https://y' }),
					tool('submit', { value: { n: 3 } }, 's1')
				]);
				const recordedMeta: Array<{ name: string; ms?: number }> = [];
				expect(
					yield* infer_facility(guested.p, {
						guest,
						onMessage: (message, _idx, _behavior, meta) =>
							Effect.sync(() => {
								const content = message.content;
								if (
									message.role === 'tool' &&
									typeof content === 'object' &&
									content !== null &&
									!Array.isArray(content) &&
									'name' in content &&
									typeof content.name === 'string'
								) {
									recordedMeta.push({
										name: content.name,
										...(meta?.ms === undefined ? {} : { ms: meta.ms })
									});
								}
							})
					})(multi({ prompt: 'q', output, tools: ['browse'] }), [browse])
				).toEqual({ ok: true, value: { n: 3 } });
				expect(seen).toEqual([{ url: 'https://x' }, { url: 'https://y' }]);
				expect(required(required(guested.requests[0]).tools).map((t) => t.name)).toEqual([
					'browse',
					...FINISHING_TOOLS
				]);
				expect(recordedMeta[0]?.name).toBe('browse');
				expect(typeof recordedMeta[0]?.ms).toBe('number');
			}).pipe(Effect.provide(guestLayer))
	);

	const browsing = () => {
		const seen: Json[] = [];
		const browse = {
			name: 'browse',
			description: 'Read a page',
			input: { type: 'object' },
			behavior: {},
			call: (input: Json) =>
				Effect.sync(() => {
					seen.push(input);
					return { text: 'rate is 3' };
				})
		};
		return { seen, browse };
	};
	const submitThree = (): Stream.Stream<AiEvent, PortFailure> =>
		response({
			content: '',
			tool_calls: [{ id: 's', name: 'submit', input: { value: { n: 3 } } }],
			finish: 'tool',
			usage: { input: 1, output: 1 }
		});

	it.effect(
		'sys_2.infer refuses a tool named like another, like a finishing tool, or a mutating/excluded tool, before asking the model',
		() =>
			Effect.gen(function* () {
				const { seen, browse } = browsing();
				const { p, requests } = port([]);
				for (const tools of [
					[{ ...browse, name: 'submit' }],
					[{ ...browse, name: 'refuse' }],
					[browse, browse]
				])
					expect(
						yield* infer_facility(p)(multi({ prompt: 'q', output, tools: ['browse'] }), tools)
					).toEqual({
						ok: false,
						error: { kind: 'invalid', message: expect.stringContaining('two tools are named') }
					});
				// a write by name, a source edit by its behavior, a turn's own tool by name
				for (const [forbidden, behavior] of [
					['settings', browse.behavior],
					['workspace_edit', { source_edit: true as const }],
					['ask', browse.behavior]
				] as const)
					expect(
						yield* infer_facility(p)(multi({ prompt: 'q', output, tools: [forbidden] }), [
							{ ...browse, name: forbidden, behavior }
						])
					).toEqual({
						ok: false,
						error: {
							kind: 'invalid',
							message: expect.stringContaining('only read-only tools are permitted')
						}
					});
				expect(requests).toEqual([]);
				expect(seen).toEqual([]);
			})
	);

	it.effect(
		'sys_2.infer steps: after N tool turns one final turn offers only submit and refuse, and its submission is the answer',
		() =>
			Effect.gen(function* () {
				const { seen, browse } = browsing();
				const { p, requests } = port([
					tool('browse', { url: 'https://a' }, 'b1'),
					tool('browse', { url: 'https://b' }, 'b2'),
					submitThree
				]);
				expect(
					yield* infer_facility(p)(multi({ prompt: 'q', output, tools: ['browse'], steps: 2 }), [
						browse
					])
				).toEqual({ ok: true, value: { n: 3 } });
				expect(seen).toHaveLength(2);
				expect(requests).toHaveLength(3);
				expect(required(required(requests[1]).tools).map((t) => t.name)).toEqual([
					'browse',
					...FINISHING_TOOLS
				]);
				expect(required(required(requests[2]).tools).map((t) => t.name)).toEqual(FINISHING_TOOLS);
				expect(required(requests[2]).messages.at(-1)).toMatchObject({
					role: 'user',
					content: expect.stringContaining('budget')
				});
			})
	);

	it.effect(
		'sys_2.infer steps: read-only run_js turns are exploration under the budget, not a stall',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const { seen, browse } = browsing();
				const inspect = () => tool('run_js', { code: 'return input.draft;' }, 'r');
				const { p } = port([
					inspect(),
					inspect(),
					inspect(),
					inspect(),
					tool('browse', { url: 'https://a' }, 'b1'),
					tool('run_js', { code: 'return { n: 3 };' }, 'r3'),
					tool('submit', {}, 's1')
				]);
				expect(
					yield* infer_facility(p, { guest })(
						multi({ prompt: 'q', output, initial: {}, tools: ['browse'], steps: 8 }),
						[browse]
					)
				).toEqual({ ok: true, value: { n: 3 } });
				expect(seen).toHaveLength(1);
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer: STALL_MS without progress ends it, with the answer its draft already holds',
		() =>
			Effect.gen(function* () {
				// a page that never loads: no model token, reply or tool result for the stall window
				const hangs = {
					name: 'browse',
					description: 'Read a page',
					input: { type: 'object' },
					behavior: {},
					call: () => Effect.never
				};
				const held = port([tool('browse', { url: 'https://a' }, 'b1')]);
				expect(
					yield* elapsed(
						infer_facility(held.p)(
							multi({ prompt: 'q', initial: { n: 3 }, output, tools: ['browse'] }),
							[hangs]
						),
						STALL_MS + 1
					)
				).toEqual({ ok: true, value: { n: 3 } });
				const empty = port([tool('browse', { url: 'https://a' }, 'b1')]);
				expect(
					yield* elapsed(
						infer_facility(empty.p)(multi({ prompt: 'q', output, tools: ['browse'] }), [hangs]),
						STALL_MS + 1
					)
				).toEqual({
					ok: false,
					error: { kind: 'timeout', message: expect.stringContaining('no progress for 5 minutes') }
				});
			})
	);

	it.effect('sys_2.infer: progress keeps it alive past any wall, with no time limit', () =>
		Effect.gen(function* () {
			// three pages of four minutes each: twelve minutes, never five without progress
			const slow = {
				name: 'browse',
				description: 'Read a page',
				input: { type: 'object' },
				behavior: {},
				call: () => Effect.sleep('4 minutes').pipe(Effect.as({ text: 'rate is 3' }))
			};
			const { p, requests } = port([
				tool('browse', { url: 'https://a' }, 'b1'),
				tool('browse', { url: 'https://b' }, 'b2'),
				tool('browse', { url: 'https://c' }, 'b3'),
				submitThree
			]);
			expect(
				yield* elapsed(
					infer_facility(p)(multi({ prompt: 'q', output, tools: ['browse'] }), [slow]),
					12 * 60_000 + 1
				)
			).toEqual({ ok: true, value: { n: 3 } });
			expect(requests).toHaveLength(4);
		})
	);

	it.effect(
		'sys_2.infer steps: a final turn without a valid answer is a step-budget failure, unless the draft already holds one',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const spent = browsing();
				const one = port([
					tool('browse', { url: 'https://a' }, 'b1'),
					tool('browse', {}, 'b2'),
					tool('browse', {}, 'b3'),
					tool('browse', {}, 'b4')
				]);
				expect(
					yield* infer_facility(one.p)(
						multi({ prompt: 'q', output, tools: ['browse'], steps: 1 }),
						[spent.browse]
					)
				).toEqual({
					ok: false,
					error: { kind: 'invalid', message: expect.stringContaining('tool budget (1 steps') }
				});
				// the finishing turns' browse is not offered, so it is never run
				expect(spent.seen).toHaveLength(1);
				expect(one.requests).toHaveLength(4);

				const held = browsing();
				const two = port([
					tool('run_js', { code: 'return { n: 3 };' }, 'r1'),
					tool('browse', { url: 'https://a' }, 'b1'),
					done('')
				]);
				expect(
					yield* infer_facility(two.p, { guest })(
						multi({ prompt: 'q', output, initial: {}, tools: ['browse'], steps: 2 }),
						[held.browse]
					)
				).toEqual({ ok: true, value: { n: 3 } });
				expect(held.seen).toHaveLength(1);
				expect(two.requests).toHaveLength(3);

				expect(
					yield* Effect.flip(infer_facility(port([]).p)(multi({ prompt: 'q', output, steps: 0 })))
				).toMatchObject({ kind: 'invalid' });
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer default step cap bounds inferences that omit steps, while explicit steps overrides it',
		() =>
			Effect.gen(function* () {
				const runaway = browsing();
				const loop = port(
					Array.from({ length: DEFAULT_STEPS + 10 }, (_, i) =>
						tool('browse', { url: `https://page/${i}` }, `b${i}`)
					)
				);
				expect(
					yield* infer_facility(loop.p)(multi({ prompt: 'q', output, tools: ['browse'] }), [
						runaway.browse
					])
				).toEqual({
					ok: false,
					error: {
						kind: 'invalid',
						message: expect.stringContaining(`tool budget (${DEFAULT_STEPS} steps)`)
					}
				});
				expect(runaway.seen).toHaveLength(DEFAULT_STEPS);
				expect(loop.requests).toHaveLength(DEFAULT_STEPS + 3);

				// explicit steps above DEFAULT_STEPS is respected up to MAX_STEPS
				const explicit = browsing();
				const deep = port([
					...Array.from({ length: DEFAULT_STEPS + 2 }, (_, i) =>
						tool('browse', { url: `https://page/${i}` }, `d${i}`)
					),
					submitThree
				]);
				expect(
					yield* infer_facility(deep.p)(
						multi({ prompt: 'q', output, tools: ['browse'], steps: DEFAULT_STEPS + 5 }),
						[explicit.browse]
					)
				).toEqual({ ok: true, value: { n: 3 } });
				expect(explicit.seen).toHaveLength(DEFAULT_STEPS + 2);
			})
	);

	it.effect(
		'sys_2.infer: CodeModeInfer transforms keyed lists in input.draft via run_js without mutating initial',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const initial = {
					leave: [
						{ code: 'ANNUAL', days: 14 },
						{ code: 'SICK', days: 10, note: 'certified' },
						{ code: 'UNPAID', days: 0 }
					],
					tags: []
				};
				const { p, requests } = port([
					tool(
						'run_js',
						{
							code: [
								"const leave = input.draft.leave.filter((x) => x.code !== 'ANNUAL').map((x) => (x.code === 'UNPAID' ? { ...x, days: 1 } : x));",
								"leave.push({ code: 'MATERNITY', days: 98 });",
								'return { leave, tags: input.draft.tags };'
							].join('\n')
						},
						'r1'
					),
					tool('submit', {}, 's1')
				]);
				expect(
					yield* infer_facility(p, { guest })(multi({ prompt: 'q', initial, output: leave }))
				).toEqual({
					ok: true,
					value: {
						leave: [
							{ code: 'SICK', days: 10, note: 'certified' },
							{ code: 'UNPAID', days: 1 },
							{ code: 'MATERNITY', days: 98 }
						],
						tags: []
					}
				});
				expect(initial.leave).toHaveLength(3);
				// the output says which lists are keyed, and by what
				expect(required(requests[0]).system).toContain('Keyed by \\"code\\"');
			}).pipe(Effect.provide(guestLayer))
	);

	it.effect(
		'sys_2.infer rules on a declared output: an unfinished review is refused at submit, and a spent budget fails invalid with the rule',
		() =>
			Effect.gen(function* () {
				const guest = yield* GuestIsolates;
				const review = {
					kind: 'object',
					fields: {
						coverage: {
							kind: 'object',
							fields: {
								area: { kind: 'text' },
								status: { kind: 'enum', values: ['pending', 'done'] }
							},
							many: true,
							key: 'area'
						}
					}
				};
				const rules = [
					{
						expression: "coverage.all(c, c.status != 'pending')",
						message: 'every area is reviewed'
					}
				];
				const initial = {
					coverage: [
						{ area: 'pay', status: 'pending' },
						{ area: 'leave', status: 'pending' }
					]
				};
				const markPayDone =
					"return { coverage: input.draft.coverage.map((c) => (c.area === 'pay' ? { ...c, status: 'done' } : c)) };";
				// submitting the initial draft untouched is refused, and the budget runs out with one area still pending; the
				// finishing turns that follow are each refused too
				const { p, requests } = port([
					tool('submit', {}, 's1'),
					tool('run_js', { code: markPayDone }, 'r1'),
					tool('submit', {}, 's2'),
					tool('submit', {}, 's3'),
					tool('submit', {}, 's4')
				]);
				expect(
					yield* infer_facility(p, { guest })(
						multi({ prompt: 'q', initial, output: review, rules, steps: 2 })
					)
				).toEqual({
					ok: false,
					error: {
						kind: 'invalid',
						message: expect.stringMatching(/tool budget.*rule broken: every area is reviewed/)
					}
				});
				expect(requests).toHaveLength(5);
				expect(required(requests[0]).system).toContain('every area is reviewed');
				expect(required(requests[1]).messages.at(-1)).toMatchObject({
					content: {
						id: 's1',
						result: { error: expect.stringContaining('rule broken: every area is reviewed') }
					}
				});
				// a refused final submission is repaired on the next finishing turn, with submit and refuse only (no run_js)
				const repaired = port([
					tool('submit', {}, 's1'),
					tool('run_js', { code: markPayDone }, 'r1'),
					tool('submit', {}, 's2'),
					tool(
						'submit',
						{
							value: {
								coverage: [
									{ area: 'pay', status: 'done' },
									{ area: 'leave', status: 'done' }
								]
							}
						},
						's3'
					)
				]);
				expect(
					yield* infer_facility(repaired.p, { guest })(
						multi({ prompt: 'q', initial, output: review, rules, steps: 2 })
					)
				).toMatchObject({ ok: true });
				expect(required(required(repaired.requests.at(-1)).tools).map((t) => t.name)).toEqual(
					FINISHING_TOOLS
				);
				const finished = port([
					tool(
						'run_js',
						{
							code: "return { coverage: input.draft.coverage.map((c) => ({ ...c, status: 'done' })) };"
						},
						'r'
					),
					tool('submit', {}, 's')
				]);
				expect(
					yield* infer_facility(finished.p, { guest })(
						multi({ prompt: 'q', initial, output: review, rules })
					)
				).toEqual({
					ok: true,
					value: {
						coverage: [
							{ area: 'pay', status: 'done' },
							{ area: 'leave', status: 'done' }
						]
					}
				});
			}).pipe(Effect.provide(guestLayer))
	);
});

describe('the panel conversation list', () => {
	it('admits a public envoy thread, and only what the read would return', () => {
		// an instance's thread carries no owner, so admitting it by owner alone would keep every thread out of the live list
		const own = { owner: 'ann', integration: null, parent: null, envoy: null };
		const child = { owner: 'ann', integration: null, parent: 'p', envoy: null };
		const other = { owner: 'bob', integration: null, parent: null, envoy: null };
		const publicThread = { owner: null, integration: 'whatsapp', parent: null, envoy: 'field_ops' };
		const privateThread = { owner: null, integration: 'whatsapp', parent: null, envoy: 'secret' };
		expect(listed(own, 'ann')).toBe(true);
		expect(listed(child, 'ann')).toBe(false); // a sub-agent is never a root
		expect(listed(other, 'ann')).toBe(false);
		expect(listed(other, 'ann', true)).toBe(false);
		expect(listed(other, 'ann', false, true)).toBe(false);
		expect(listed(other, 'ann', true, true)).toBe(true);
		expect(listed(publicThread, 'ann')).toBe(false);
		expect(listed(privateThread, 'ann')).toBe(false); // never a row the read would not return
		expect(listed(null, 'ann')).toBe(false);
	});
});

it.effect(
	'stops a pre-interrupted or uncooperative provider without waiting for the idle wall',
	() =>
		Effect.gen(function* () {
			const request: AiRequest = { model: 'default', messages: [{ role: 'user', content: 'hi' }] };
			const entered = yield* Deferred.make<void>();
			const released = yield* Deferred.make<void>();
			let calls = 0;
			const { p } = port([
				() =>
					Stream.fromEffect(
						Effect.acquireUseRelease(
							Effect.gen(function* () {
								calls++;
								yield* Deferred.succeed(entered, undefined);
							}),
							() => Effect.never,
							() => Deferred.succeed(released, undefined)
						)
					)
			]);
			const pending = yield* Effect.forkChild(modelCall(p, request));
			yield* Deferred.await(entered);
			yield* Fiber.interrupt(pending);
			const stopped = yield* Fiber.await(pending);
			expect(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause)).toBe(true);
			expect(yield* Deferred.isDone(released)).toBe(true);
			// Interruption before invocation never pulls the native provider stream.
			const preInterrupted = yield* Effect.exit(
				Effect.andThen(Effect.interrupt, modelCall(p, request))
			);
			expect(Exit.isFailure(preInterrupted) && Cause.hasInterruptsOnly(preInterrupted.cause)).toBe(
				true
			);
			expect(calls).toBe(1);
		})
);

describe('the lock of a key (bug 37)', () => {
	it.effect('has one holder at a time, and a caller that will not wait is told so', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { serial, unlessHeld } = yield* keyedSerial();
				const order: string[] = [];
				const step = (id: string) => Effect.sync(() => order.push(id));
				yield* Effect.all(
					[
						serial('a')(Effect.andThen(step('a1'), Effect.yieldNow)),
						serial('a')(step('a2')),
						serial('b')(step('b1'))
					],
					{ concurrency: 'unbounded' }
				);
				expect(order.indexOf('a1')).toBeLessThan(order.indexOf('a2'));
				const a3 = unlessHeld('a')(step('a3'));
				expect(yield* serial('a')(a3)).toEqual(Option.none());
				expect(order).not.toContain('a3');
				expect(Option.isSome(yield* a3)).toBe(true);
			})
		)
	);
});

describe('progress-check red circuit breaker', () => {
	it('a script one of whose calls worked is no failed step, though the first of them failed', () => {
		const guard = new CallGuard(),
			step = (at: number, ...oks: readonly boolean[]) => {
				const before = guard.failed,
					trace = oks.map((ok, seq) => ({ seq, tool: 'read_file', ms: 1, ok }));
				guard.settled({ key: `script ${at}`, name: 'run_js' }, { err: 'no answer' }, trace, {
					check: false,
					skipped: false
				});
				return guard.stops(1, guard.failed - before);
			};
		for (let at = 0; at < AGENT_LIMITS.failingSteps; at++) expect(step(at, false)).toBeUndefined();
		expect(step(10, false, true)).toBeUndefined();
	});

	it('clearToolFailures clears only the succeeded tool, leaving other tools failures intact', () => {
		const failures = new Map<string, number>([
			[callKey('workspace_edit', { path: 'a.ts' }), 2],
			[callKey('workspace_read', { path: 'b.ts' }), 1]
		]);
		clearToolFailures(failures, 'workspace_read');
		expect(failures.get(callKey('workspace_edit', { path: 'a.ts' }))).toBe(2);
		expect(failures.has(callKey('workspace_read', { path: 'b.ts' }))).toBe(false);
		clearToolFailures(failures, 'workspace_edit');
		expect(failures.size).toBe(0);
	});
});

describe('spend cap overLimit with in-flight turn cost', () => {
	const dbWithSpend = (workspaceSpent: number, memberSpent: number) => {
		let reads = 0;
		const db = TenantDb.typed({
			read: (statements) =>
				Effect.sync(() => {
					reads++;
					return statements.map((s) => ({
						rows: [{ sum: s.params[0] === null ? workspaceSpent : memberSpent }],
						affected: 1
					}));
				}),
			write: () => Effect.sync(() => ({ rows: [], affected: 0 })),
			transaction: (batch) =>
				Effect.sync(() => batch.statements.map(() => ({ rows: [], affected: 0 })))
		});
		return { db, reads: () => reads };
	};
	const baseSettings: AgentSettings = {
		monthly: 5,
		translation: null,
		member: 2,
		policies: { vip: 10 },
		models: [],
		system1: null,
		system2: null,
		system: SYSTEM_AGENTS
	};

	it.effect(
		'counts inFlightUsd against workspace and member caps and short-circuits when in-flight alone exceeds cap',
		() =>
			Effect.gen(function* () {
				const { db, reads } = dbWithSpend(3, 1.5);
				// below both caps without in-flight spend
				expect(yield* overLimit(db, baseSettings, 'alice', [])).toBeNull();
				// below both caps with small in-flight spend (workspace 3.4 < 5, member 1.9 < 2)
				expect(yield* overLimit(db, baseSettings, 'alice', [], 0.4)).toBeNull();
				// crosses member cap (1.5 + 0.5 >= 2) while workspace (3.5 < 5) is under
				expect(yield* overLimit(db, baseSettings, 'alice', [], 0.5)).toBe('member');
				// generous policy cap keeps member under limit until workspace cap trips
				expect(yield* overLimit(db, baseSettings, 'alice', ['vip'], 0.5)).toBeNull();
				expect(yield* overLimit(db, baseSettings, 'alice', ['vip'], 2)).toBe('workspace');
				// in-flight spend alone >= workspace cap trips immediately with zero DB reads
				const before = reads();
				expect(yield* overLimit(db, baseSettings, 'alice', ['vip'], 5)).toBe('workspace');
				expect(reads()).toBe(before);
			})
	);
});

describe('secondary prompt cache-busters: prefix stability', () => {
	const msgRow = (
		seq: number,
		role: 'user' | 'assistant' | 'system',
		text: string,
		extra: Partial<Extract<MessageRow, { role: 'user' | 'assistant' | 'system' | null }>> = {}
	): MessageRow => ({
		id: `m-${seq}`,
		conversation: 'c1',
		seq,
		role,
		content: role === 'assistant' ? { text, toolCalls: [] } : { text },
		text,
		state: role === 'user' ? 'consumed' : null,
		mode: 'agent',
		as: null,
		author: null,
		meta: null,
		supersedes: null,
		turn: null,
		...extra
	});

	it('appends delayed/SmartThrottle messages monotonically instead of splicing into earlier cached prefix by seq', () => {
		const conv = { plan: null };
		const u1 = msgRow(1, 'user', 'First request', { turn: 'turn-1', delivered_turn: 'turn-1' });
		const a1 = msgRow(3, 'assistant', 'First reply', { turn: 'turn-1' });
		// While turn-1 ran, a delayed message arrived at seq=2 (pending -> later claimed by turn-2)
		const delayedPending = msgRow(2, 'user', 'Delayed follow-up', { state: 'pending', turn: null });

		// Step 1 (while delayed message is still pending): prefix is [u1, a1]
		const beforeAdmit = modelTranscript([u1, delayedPending, a1], conv);
		expect(beforeAdmit.map((m) => JSON.stringify(m))).toEqual([
			JSON.stringify({ role: 'user', content: { text: 'First request' } }),
			JSON.stringify({ role: 'assistant', content: { text: 'First reply', toolCalls: [] } })
		]);

		// Step 2 (delayed message admitted into turn-2, still holding seq=2): appends AFTER a1!
		const delayedAdmitted = msgRow(2, 'user', 'Delayed follow-up', {
			state: 'consumed',
			turn: 'turn-2',
			delivered_turn: 'turn-2'
		});
		const afterAdmit = modelTranscript([u1, delayedAdmitted, a1], conv);
		expect(afterAdmit.slice(0, beforeAdmit.length)).toEqual(beforeAdmit);
		expect(afterAdmit).toHaveLength(3);
		expect(afterAdmit[2]).toEqual({ role: 'user', content: { text: 'Delayed follow-up' } });

		// Step 3 (turn-2 finishes with a2 at seq=4): prefix [u1, a1, delayedAdmitted] stays identical!
		const a2 = msgRow(4, 'assistant', 'Second reply', { turn: 'turn-2' });
		const afterTurn2 = modelTranscript([u1, delayedAdmitted, a1, a2], conv);
		expect(afterTurn2.slice(0, afterAdmit.length)).toEqual(afterAdmit);
		expect(afterTurn2).toHaveLength(4);
	});

	it('adds what settles behind a running turn at the tail, and nothing of a cancelled message', () => {
		const conv = { plan: null },
			asked = msgRow(1, 'user', 'Do the long job', { turn: 't1', delivered_turn: 't1' }),
			wrote = msgRow(4, 'assistant', 'Half done', { turn: 't1' }),
			files = [{ id: 'f1', name: 'plan.pdf', mime: 'application/pdf' }];
		const chatter = (seq: number, settled: boolean) =>
			msgRow(seq, 'user', 'Lunch?', {
				role: null,
				content: null,
				direction: 'inbound',
				sender: 's2',
				sender_name: 'Bo',
				addressed: settled ? false : null,
				state: settled ? null : 'pending',
				files
			});
		const sent = modelTranscript([asked, chatter(2, false), wrote], conv);
		expect(sent).toHaveLength(2);
		// settled while the turn ran, with the place it is given then (`settleCommit`)
		const settled = modelTranscript([asked, wrote, chatter(5, true)], conv);
		expect(settled.slice(0, sent.length)).toEqual(sent);
		expect(settled.at(-1)).toEqual({
			role: 'user',
			content:
				'[1 message not addressed to you; read_messages { before: 6 } to view]\n[file: plan.pdf application/pdf id:f1 from Bo (not addressed to you)]'
		});
		const waiting = (state: 'queued' | 'cancelled') =>
			msgRow(3, 'user', 'And this', { state, files, author: 'person@example.com' });
		expect(modelTranscript([asked, waiting('queued'), wrote], conv)).toEqual(sent);
		expect(modelTranscript([asked, waiting('cancelled'), wrote], conv)).toEqual(sent);
	});

	it("puts the catalogue a conversation opened with in the system prompt, before what is this conversation's own, and later changes after what was said", () => {
		const note = (seq: number, text: string) =>
			msgRow(seq, 'system', text, {
				meta: { tag: 'note', catalogue: { index: { 'model:orders': 'orders' } } }
			});
		const opened = note(1, '[Catalogue]\nModels\n- orders'),
			asked = msgRow(2, 'user', 'How many orders?', { turn: 't1', delivered_turn: 't1' }),
			answered = msgRow(3, 'assistant', 'Four.', { turn: 't1' }),
			changed = note(4, '[Catalogue changed]\nModels\n- lines');
		const told = [opened, asked, answered, changed];
		expect(openingCatalogue(told)).toBe(opened);
		const said = modelTranscript(told, { plan: null }).map(({ content }) =>
			JSON.stringify(content)
		);
		expect(said).toHaveLength(3);
		expect(said.join()).not.toContain('[Catalogue]');
		expect(said.at(-1)).toContain('[Catalogue changed]');
		// what every conversation of the workspace shares is one prefix, whatever each is for
		const shared = {
			brief: 'Brief.',
			catalogue: opened.text ?? '',
			authors: false,
			child: false,
			api: ''
		};
		const [plain, tasked] = [system(shared), system({ ...shared, task: 'Task.' })];
		expect(tasked.slice(0, tasked.indexOf('Task.')).trimEnd()).toBe(
			plain.slice(0, plain.indexOf('- orders') + '- orders'.length)
		);
	});

	it('keeps plan updates and fresh timestamps in the trailing dynamic suffix and freezes note on multi-cut continuations', () => {
		const u1 = msgRow(1, 'user', 'Plan this work', { turn: 't1', delivered_turn: 't1' });
		const a1 = msgRow(2, 'assistant', 'Drafted v1', { turn: 't1' });
		const planV1 = {
			revision: 1,
			body: '1. Step A',
			status: 'draft' as const,
			checkpoint: 0,
			verdicts: 0
		};
		const planV2 = {
			revision: 2,
			body: '1. Step A\n2. Step B',
			status: 'draft' as const,
			checkpoint: 0,
			verdicts: 0
		};

		const step1 = withStateNote(
			[u1, a1],
			{ plan: planV1 },
			state({ plan: planV1 }, 'plan', 'Now: 12:00:00Z')
		);
		const step2 = withStateNote(
			[u1, a1],
			{ plan: planV2 },
			state({ plan: planV2 }, 'plan', 'Now: 12:01:00Z')
		);
		// Prefix before trailing dynamic state note is identical across plan edits and clock ticks
		expect(step1.slice(0, -1)).toEqual(step2.slice(0, -1));
		expect(step1.at(-1)?.content).toContain('1. Step A');
		expect(step2.at(-1)?.content).toContain('2. Step B');
		expect(step2.at(-1)?.content).toContain('Now: 12:01:00Z');

		// Multi-cut continuation keeps frozen note before partial assistant segments so prefix stays identical
		const frozenNote = state({ plan: null }, 'agent', 'Now: 12:00:00Z');
		const cut1 = msgRow(2, 'assistant', 'Part 1', {
			turn: 't1',
			content: { text: 'Part 1', toolCalls: [], segments: [{ text: 'Part 1' }] },
			meta: { tag: 'cut' }
		});
		const cut2 = msgRow(2, 'assistant', 'Part 1 Part 2', {
			turn: 't1',
			content: {
				text: 'Part 1 Part 2',
				toolCalls: [],
				segments: [{ text: 'Part 1' }, { text: 'Part 2' }]
			},
			meta: { tag: 'cut' }
		});
		const firstAttempt = withStateNote([u1], { plan: null }, frozenNote, { continuing: false });
		const cont1 = withStateNote([u1, cut1], { plan: null }, frozenNote, { continuing: true });
		const cont2 = withStateNote([u1, cut2], { plan: null }, frozenNote, { continuing: true });
		expect(cont1.slice(0, firstAttempt.length)).toEqual(firstAttempt);
		expect(cont2.slice(0, cont1.length)).toEqual(cont1);
		expect(cont2.at(-1)).toEqual({ role: 'assistant', content: { text: 'Part 2' } });
	});
});

describe('streaming DB writes in turn-io', () => {
	const makeMockStreamer = () => {
		const writes: { readonly kind: 'insert' | 'update'; readonly textLen: number }[] = [];
		let rowCounter = 0;
		const streamer = makeStreamer({
			id: 'c1',
			turn: 't1',
			insert: (row) =>
				Effect.sync(() => {
					const text = row.text ?? '';
					writes.push({ kind: 'insert', textLen: text.length });
					return {
						id: `s-${++rowCounter}`,
						conversation: 'c1',
						seq: rowCounter,
						role: 'assistant',
						content: { text, toolCalls: [] },
						text,
						state: 'streaming',
						mode: null,
						as: null,
						author: null,
						meta: null,
						supersedes: null,
						turn: 't1'
					} satisfies MessageRow;
				}),
			messageStatement: (chain) =>
				Effect.sync(() => {
					const text = typeof chain.params[0] === 'string' ? chain.params[0] : '';
					writes.push({ kind: 'update', textLen: text.length });
					return [
						{
							id: `s-${rowCounter}`,
							conversation: 'c1',
							seq: rowCounter,
							role: 'assistant',
							content: { text, toolCalls: [] },
							text,
							state: 'streaming',
							mode: null,
							as: null,
							author: null,
							meta: null,
							supersedes: null,
							turn: 't1'
						} satisfies MessageRow
					];
				})
		});
		return { writes, streamer };
	};

	it.effect(
		'skips no-op writes and redundant pre-settle flush on fast completion, and bounds updates on large streams',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					// 1. Empty deltas and fast normal completion (end(false)) cause 0 streaming DB writes
					const fast = makeMockStreamer();
					const s1 = yield* fast.streamer(null);
					s1.delta('');
					s1.delta('quick answer');
					const partial1 = yield* s1.end(false);
					expect(partial1).toBeNull();
					expect(fast.writes).toEqual([]);

					// 2. Large streamed reply (60 ticks of 200-char chunks = 12 KB) performs far fewer writes than ticks
					const long = makeMockStreamer();
					const s2 = yield* long.streamer(null);
					const chunk = 'x'.repeat(200);
					for (let i = 0; i < 60; i++) {
						s2.delta(chunk);
						yield* TestClock.adjust(STREAM_FLUSH_MS);
					}
					const partial2 = yield* s2.end(false);
					expect(partial2).not.toBeNull();
					// a longer reply is written less often, down to once a second
					const [first] = long.writes,
						late = long.writes.filter(({ textLen }) => textLen > 8_000);
					expect(first).toEqual({ kind: 'insert', textLen: chunk.length });
					expect(long.writes.length).toBeLessThan(40);
					expect(late.length).toBeLessThanOrEqual(9);

					// 3. Interrupt/stop (end(true)) flushes buffered tail so partial text is not lost
					const cut = makeMockStreamer();
					const s3 = yield* cut.streamer(null);
					s3.delta('partial before stop');
					const partial3 = yield* s3.end(true);
					expect(partial3?.text).toBe('partial before stop');
					expect(cut.writes).toHaveLength(1);
				})
			)
	);
});

describe('full /export transcript pagination', () => {
	const agentRow = (seq: number, role: 'user' | 'assistant', text: string): AgentRow => ({
		id: `r-${seq}`,
		seq,
		role,
		text,
		state: role === 'user' ? 'consumed' : null,
		tag: role === 'assistant' ? 'reply' : null
	});

	it.effect(
		'paginates backwards through all older pages and exports the entire conversation in chronological order',
		() =>
			Effect.gen(function* () {
				const all = Array.from({ length: 150 }, (_, i) =>
					agentRow(i + 1, i % 2 === 0 ? 'user' : 'assistant', `Message ${i + 1}`)
				);
				// Client only holds the trailing 60-row window (seq 91..150), with before = 91
				const loadedWindow = all.slice(90);
				const fetchedCursors: number[] = [];
				const fetchOlder = (_conv: string, before: number, _limit: number) =>
					Effect.sync(() => {
						fetchedCursors.push(before);
						// Simulate 50-row pages from the server
						const slice = all.filter((r) => r.seq < before).slice(-50);
						const first = slice[0]?.seq ?? before;
						return { rows: slice, more: first > 1, first };
					});

				const collected = yield* collectFullTranscript('conv-1', loadedWindow, 91, fetchOlder);
				expect(fetchedCursors).toEqual([91, 41]);
				expect(collected).toHaveLength(150);
				expect(collected.map((r) => r.seq)).toEqual(all.map((r) => r.seq));

				const markdown = exportTranscriptMarkdown(collected, 'Long Chat');
				expect(markdown).toContain('# Long Chat');
				expect(markdown).toContain('**user**: Message 1');
				expect(markdown).toContain('**assistant**: Message 150');
			})
	);
});
