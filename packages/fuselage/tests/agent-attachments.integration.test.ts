// In-app Norbius attachments: a panel upload to `sys_conversation.inputs` rides `sys_message.post` as a
// stored FileRef on the row; the agent reads it with `read_file`; triage's state carries it; only the
// member's own uploads attach, the envoy's media types.
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import { afterAll } from 'vitest';
import { Context, Effect, Exit, Layer, Option, Result, Schema, Scope, Stream } from 'effect';
import { Ai } from '../src/engine/ports.ts';
import { MODEL_FILES } from '../src/engine/agent/ai.ts';
import { type AiRequest, type AiResponse, type DecisionRequest, Port } from '@norbital-ai/host-api';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { ActReply, WireError } from '../src/protocol/schema.ts';
import { ActRefused } from '../src/decl/errors.ts';
import { act_failure } from '../src/decl/errors/act.ts';
import type { Json } from '../src/decl/values.ts';
import type { Authority, ActOutcome as Outcome } from '../src/engine/contracts.ts';
import { upload } from '../src/engine/callables/upload.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { KitInvalid, TestWorkspace, type Kit } from '../../fuselage-cli/src/test/index.ts';
import { act_reply, route_fixture } from './support/route-fixture.ts';
import { filesOf } from '../src/engine/conversations/store.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { Inspectors: { policies: ['inspector'] } };

// One workspace: triage on (the in-app default), a model whose records carry a file.
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			photos: {
				description: 'A photo',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					file: { kind: 'file', accept: ['image/*'], max: '1MiB' }
				}
			}
		},
		relationships: {},
		exposures: {
			photos: {
				queries: { default: { photos: { fields: 'all' } } },
				create: { columns: { photos: ['title', 'file'] } }
			}
		},
		policies: {
			inspector: {
				audience: 'member',
				description: 'Inspectors',
				grants: { photos: { queries: { default: {} } } }
			}
		},
		agent: { internal: 'Staff brief.', skills: {} },
		integrations: {},
		automations: {},

		apps: {},
		custom_fields: {}
	})
);
const fileOf = (value: unknown) =>
	Schema.decodeUnknownSync(
		Schema.Struct({ kind: Schema.Literal('committed'), output: Schema.Json })
	)(value).output;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

const act = (t: Kit, as: string, callable: string, input: Json) =>
	Effect.gen(function* () {
		const response = yield* t.handle(
			new Request('http://cell/__fuselage/act', {
				method: 'POST',
				headers: {
					cookie: yield* t.session(as),
					'content-type': 'application/json',
					'Idempotency-Key': randomUUID()
				},
				body: JSON.stringify({ callable, input, issued_at: t.clock.now() })
			})
		);
		const raw = yield* Effect.tryPromise({
			try: () => response.json(),
			catch: (error) => new KitInvalid({ message: String(error) })
		});
		const refused = Schema.decodeUnknownOption(WireError)(raw);
		if (Option.isSome(refused)) {
			const { _tag, ...fields } = ActRefused.fields;
			void _tag;
			const failure = yield* Schema.decodeUnknownEffect(
				Schema.Struct({ error: Schema.Struct(fields) })
			)(raw);
			return yield* Effect.fail(new ActRefused(failure.error));
		}
		const outcome = (yield* Schema.decodeUnknownEffect(ActReply)(raw)).outcome;
		const failure = act_failure(outcome);
		return Option.isSome(failure) ? yield* Effect.fail(failure.value) : outcome;
	});
const conversation = (effect: Effect.Effect<Outcome, unknown>) =>
	effect.pipe(
		Effect.flatMap((outcome) =>
			outcome.kind === 'committed'
				? Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(outcome.output).pipe(
						Effect.map((r) => r.id)
					)
				: Effect.die(new Error('conversation did not start'))
		)
	);
/** The record file `read_file` is asked for when a message carries no attachment of its own. */
let recordFile = '';
/** What the assistant does with that file. */
let openedBy = (id: string): { readonly name: string; readonly input: Json } => ({
	name: 'read_file',
	input: { id }
});
const setup = Effect.gen(function* () {
	const requests: AiRequest[] = [],
		states: DecisionRequest['state'][] = [];
	const ports = Layer.succeed(Ai, {
		maxChoices: undefined,
		models: ['default'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Port.unavailable('ai.catalog'),
		embed: () => Port.unavailable('ai.embed'),
		ask: (r) =>
			Effect.sync(() => {
				// a turn's look-up asks System 1 too: this counts what the throttle asks
				if (!('text' in r.questions))
					return {
						answers: Object.fromEntries(
							Object.entries(r.questions).map(([name, { type }]) => [
								name,
								type === 'choice'
									? { type, choice: 'none', confidence: 1, probabilities: { none: 1 } }
									: { type: 'noul' as const, noul: 0 }
							])
						),
						cost_usd: 0,
						provider: 'scripted'
					};
				states.push(r.state);
				return {
					answers: {
						action: {
							type: 'choice' as const,
							choice: 'respond',
							confidence: 1,
							probabilities: { respond: 1 }
						},
						wait: {
							type: 'score' as const,
							score: 0,
							level: 0,
							confidence: 1,
							probabilities: {},
							legend: {}
						}
					},
					cost_usd: 0,
					provider: 'scripted'
				};
			}),
		infer: (r) =>
			Stream.fromEffect(
				Effect.sync(() => {
					requests.push(r);
					const last = r.messages.findLast(
						(m) => !(typeof m.content === 'string' && m.content.startsWith('[conversation state'))
					);
					// a posted attachment is read by its id; else the record's file
					const id =
						/\[attachment: [^\]]*\] id ([0-9a-f-]+)/.exec(JSON.stringify(r.messages))?.[1] ??
						recordFile;
					const response: AiResponse =
						last?.role !== 'tool' && id !== ''
							? {
									content: '',
									tool_calls: [
										{
											id: 'r1',
											...openedBy(id)
										}
									],
									finish: 'tool',
									usage: { input: 1, output: 1 }
								}
							: {
									content: 'A pump.',
									tool_calls: [],
									finish: 'stop',
									usage: { input: 1, output: 1 }
								};
					return { _tag: 'Response' as const, response };
				})
			)
	});
	const context = yield* Layer.build(TestWorkspace.layer({ manifest, ports }));
	const t = Context.get(context, TestWorkspace);
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	yield* t.db.write({
		text: `INSERT INTO sys_user (id, email, name, team) VALUES ('ann', 'ann@x.test', 'Ann', 'Inspectors'), ('bob', 'bob@x.test', 'Bob', NULL)`,
		params: []
	});
	const authorities = new Authorities(t.manifest, 'test');
	const who = (id: string) =>
		authorities
			.member(t.db, 'bootstrap', id)
			.pipe(
				Effect.flatMap((a) => (a === null ? Effect.die(new Error('no member')) : Effect.succeed(a)))
			);
	const put = (authority: Authority, name: string, mime: string, bytes: Uint8Array) =>
		upload({
			id: randomUUID(),
			model: 'sys_conversation',
			field: 'inputs',
			name,
			mime,
			bytes,
			authority,
			now: t.clock.now()
		}).pipe(Effect.provide(context));
	/** A post is held for the sender's pause, then decided and answered. */
	const post = (as: string, input: Json) =>
		Effect.gen(function* () {
			const outcome = yield* act(t, as, 'sys_message.post', input);
			t.clock.advance('2s');
			yield* t.run_due();
			yield* t.settled();
			return outcome;
		});
	return {
		t,
		context,
		act: (as: string, name: string, input: Json) => act(t, as, name, input),
		post,
		put,
		who,
		requests,
		states,
		conversation: (as = 'ann') => conversation(act(t, as, 'sys_conversation.start', {}))
	};
});

const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const plain = Effect.runSync(Effect.cached(setup.pipe(Scope.provide(fileScope))));

describe('in-app attachments', () => {
	it.live(
		'an attached image is open before the first model call, which thinks nothing over it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, post, put, who, requests, states, conversation } = yield* plain;
					const ann = yield* who('ann'),
						c = yield* conversation();
					const ref = yield* put(ann, 'pump.png', 'image/png', PNG);
					expect(ref).toMatchObject({
						kind: 'committed',
						output: { name: 'pump.png', mime: 'image/png', bytes: PNG.length }
					});
					const file = fileOf(ref),
						asked = requests.length,
						decided = states.length;
					const digest = createHash('sha256').update(PNG).digest('hex');
					const reference = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(file);
					expect(
						yield* post('ann', {
							conversation: c,
							text: 'what is this?',
							attachments: [{ ...reference, sha256: 'MOCKED untrusted digest' }]
						})
					).toMatchObject({ kind: 'committed' });
					// the panel sends a file and its words as one message: nothing asks whether more is coming
					expect(states).toHaveLength(decided);
					const row = yield* t.db.one(
						Schema.Struct({ id: Schema.String, files: Schema.Array(Schema.Json) }),
						{
							text: `SELECT id, ${filesOf('m')} AS files FROM sys_message m WHERE conversation = $1 AND role = 'user'`,
							params: [c]
						}
					);
					if (Option.isNone(row)) throw new Error('posted message is missing');
					const id = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(file).id;
					expect(row.value.files).toEqual([
						{ id, name: 'pump.png', mime: 'image/png', bytes: PNG.length, sha256: digest }
					]);
					const answered = requests.slice(asked);
					expect(answered).toHaveLength(1);
					expect(answered[0]?.reasoning_effort).toBe('none');
					const firstMessage = answered[0]?.messages[0],
						attachment = answered[0]?.files?.[0];
					if (firstMessage === undefined || attachment === undefined)
						throw new Error('attachment was not passed to the model');
					expect(String(firstMessage.content)).toContain(`] id ${id}`);
					expect([...attachment.bytes]).toEqual([...PNG]);
					expect(attachment.mime).toBe('image/png');
					// the posted file is one of the conversation's inputs
					const held = yield* t.db.one(
						Schema.Struct({
							inputs: Schema.Array(Schema.Json),
							outputs: Schema.Array(Schema.Json)
						}),
						{
							text: `SELECT inputs, outputs FROM sys_conversation WHERE id = $1`,
							params: [c]
						}
					);
					if (Option.isNone(held)) throw new Error('conversation is missing');
					expect(held.value.outputs).toEqual([]);
					expect(held.value.inputs).toEqual([
						{
							id,
							name: 'pump.png',
							mime: 'image/png',
							bytes: PNG.length,
							sha256: digest,
							message: row.value.id
						}
					]);
				})
			)
	);

	it.live(
		"only the member's own uploads attach, within the model's file count, of the envoy media types",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { act, put, who, conversation } = yield* plain;
					const ann = yield* who('ann'),
						bob = yield* who('bob'),
						c = yield* conversation();
					expect(yield* put(ann, 'a.ttf', 'font/ttf', PNG)).toMatchObject({
						kind: 'refused',
						code: 'invalid_input'
					});
					expect(fileOf(yield* put(ann, 'a.mp4', 'video/mp4', PNG))).toMatchObject({
						mime: 'video/mp4'
					});
					const bobs = fileOf(yield* put(bob, 'b.png', 'image/png', PNG));
					expect(
						yield* Effect.flip(
							act('ann', 'sys_message.post', { conversation: c, text: 'x', attachments: [bobs] })
						)
					).toMatchObject({ _tag: 'ActRefused', code: 'invalid_input' });
					const own = fileOf(yield* put(ann, 'a.png', 'image/png', PNG));
					expect(
						yield* Effect.flip(
							act('ann', 'sys_message.post', {
								conversation: c,
								text: 'x',
								attachments: Array(MODEL_FILES.count + 1).fill(own)
							})
						)
					).toMatchObject({
						_tag: 'ActRefused',
						message: `Attach at most ${MODEL_FILES.count} files.`
					});
				})
			)
	);
});

// A file already filed on a record (a site photo on a job) is read with `read_file`, only by someone who reads that record.
describe('read_file', () => {
	it.live(
		"reads a record's file into the next step for a reader, and refuses anyone who cannot read the record",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, context, post, requests, conversation } = yield* plain;
					const admin = yield* t.as(t.admin);
					const up = yield* admin.upload('photos.file', {
						name: 'sheet.png',
						mime: 'image/png',
						bytes: PNG
					});
					if (up.kind !== 'committed') throw new Error(up.kind);
					recordFile = up.output.id;
					yield* act_reply(yield* route_fixture(context), admin.authority, {
						acts: {
							'photos.create': [
								{
									title: 'Site sheet',
									file: { id: up.output.id, name: up.output.name, mime: up.output.mime }
								}
							]
						},
						issued_at: t.clock.now()
					});
					const ask = (who: string) =>
						Effect.gen(function* () {
							yield* post(who, {
								conversation: yield* conversation(who),
								text: 'what does the sheet show?'
							});
							const request = requests.at(-1);
							if (request === undefined) throw new Error('no model request');
							return request;
						});
					const read = yield* ask('ann');
					const readable = read.files?.[0];
					if (readable === undefined) throw new Error('record file was not supplied to its reader');
					expect([...readable.bytes]).toEqual([...PNG]);
					const refused = yield* ask('bob');
					expect(refused.files ?? []).toHaveLength(0);
					// a file id is no cut call and no source path: the refusal points nowhere else
					expect(JSON.stringify(refused.messages)).toContain('No file you can read has this id.');
					expect(JSON.stringify(refused.messages)).not.toContain(
						'It is a call whose result the transcript cut'
					);

					// a script is handed it the same way, and only to who may read the record
					openedBy = (id) => ({
						name: 'run_js',
						input: {
							code: 'return `${input.files[0].name} holds ${input.files[0].bytes.length}`;',
							files: [{ id }]
						}
					});
					expect(JSON.stringify((yield* ask('ann')).messages)).toContain(
						`sheet.png holds ${PNG.length}`
					);
					const kept = JSON.stringify((yield* ask('bob')).messages);
					expect(kept).toContain(`File ${recordFile} is none you may read`);
					expect(kept).not.toContain('sheet.png');
				})
			)
	);
});
