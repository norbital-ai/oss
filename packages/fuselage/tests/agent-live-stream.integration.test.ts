// A reply streams into one `streaming` row, rewritten with the text so far at most every STREAM_FLUSH_MS while the model is
// still writing; the final write lands on that same row. A stop mid-reply keeps the partial text, finished as `cut`.
import { randomUUID } from 'node:crypto';
import { describe, expect, layer } from '@effect/vitest';
import { Deferred, Effect, Fiber, Layer, Result, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Agents } from '../src/engine/services.ts';
import { Ai } from '../src/engine/ports.ts';
import type { AiEvent, AiRequest, AiResponse } from '@norbital-ai/host-api';
import { Port } from '@norbital-ai/host-api';
import { STREAM_FLUSH_MS } from '../src/engine/agent/limits.ts';
import type { MessageRow } from '../src/engine/agent/schema.ts';
import { connectTool, pairTool } from '../src/engine/agent/tools/definitions.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { respond_system_1, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
		models: {},
		relationships: {},
		exposures: {},
		policies: {},
		agent: { internal: 'Staff brief.', skills: {} },
		integrations: {},
		automations: {},

		apps: {},
		custom_fields: {}
	})
);
const usage = { input: 1, output: 1 };

/**
 * The model of the running test: emits its first delta, signals `emitted`, then waits on `gate`. While `answers` holds
 * any, a request takes the next one whole instead; `requests` is every request it received.
 */
const script = {
	emitted: Deferred.makeUnsafe<void>(),
	gate: Deferred.makeUnsafe<void>(),
	rest: new Array<AiEvent>(),
	answers: new Array<AiResponse>(),
	requests: new Array<AiRequest>()
};
const ports = Layer.succeed(Ai, {
	ask: respond_system_1,
	maxChoices: undefined,
	models: ['default'],
	deciders: Effect.succeed({ models: [], default: '' }),
	catalog: Port.unavailable('ai.catalog'),
	embed: () => Port.unavailable('ai.embed'),
	infer: (request) =>
		Stream.unwrap(
			Effect.sync(() => {
				script.requests.push(request);
				const response = script.answers.shift();
				return response === undefined
					? Stream.concat(
							Stream.fromIterable<AiEvent>([{ _tag: 'Delta', text: 'Half ' }]),
							Stream.unwrap(
								Effect.gen(function* () {
									yield* Deferred.succeed(script.emitted, undefined);
									yield* Deferred.await(script.gate);
									return Stream.fromIterable(script.rest);
								})
							)
						)
					: Stream.succeed<AiEvent>({ _tag: 'Response', response });
			})
		)
});
const arm = (rest: AiEvent[]) =>
	Effect.sync(() => {
		script.emitted = Deferred.makeUnsafe<void>();
		script.gate = Deferred.makeUnsafe<void>();
		script.rest = rest;
	});

const start = Effect.gen(function* () {
	const t = yield* TestWorkspace,
		agent = yield* Agents;
	yield* t.db.write({
		text: `INSERT INTO sys_user (id, email, name) VALUES ('ann', 'ann@x.test', 'Ann') ON CONFLICT DO NOTHING`,
		params: []
	});
	const c = yield* agent.start({ owner: 'ann' });
	yield* agent.post({ conversation: c, as: { member: 'ann' }, text: 'go' });
	// a post only queues the input; the host drives the turn
	const turn = yield* Effect.forkChild(agent.drain(c));
	yield* Deferred.await(script.emitted);
	const replies = agent
		.transcript(c)
		.pipe(Effect.map((rows) => rows.filter((r) => r.role === 'assistant')));
	// the flush is a clock window: advance it until the partial reply is written
	let streamed: MessageRow | undefined;
	for (let i = 0; i < 100 && streamed === undefined; i++) {
		yield* TestClock.adjust(STREAM_FLUSH_MS);
		streamed = (yield* replies).find((r) => r.state === 'streaming');
	}
	expect(streamed?.text).toBe('Half ');
	return { agent, c, replies, streamed, turn };
});

const says = (content: string): AiResponse => ({ content, tool_calls: [], finish: 'stop', usage });

/**
 * A first conversation on the empty workspace: a new member asks a general question, answered whole by one model
 * request. Answers what that request told the model it may do: the `connect` tool's form and the catalogue note.
 */
const opening = (name: string, admin: boolean) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace,
			agent = yield* Agents;
		const member = randomUUID();
		yield* t.db.write({
			text: `INSERT INTO sys_user (id, email, name, admin, kind) VALUES ($1, $2, $3, $4, 'staff')`,
			params: [member, `${name}.${member}@x.test`, name, admin]
		});
		script.requests.length = 0;
		script.answers = [says('This workspace is empty. Tell me what to set up first.')];
		const c = yield* agent.start({ owner: member });
		yield* agent.post({ conversation: c, as: { member }, text: 'What can I do here?' });
		yield* agent.drain(c);
		expect(script.requests).toHaveLength(1);
		expect((yield* agent.transcript(c)).filter((row) => row.role === 'assistant')).toEqual([
			expect.objectContaining({ state: null, text: 'This workspace is empty. Tell me what to set up first.' })
		]);
		const [request] = script.requests;
		return {
			t,
			agent,
			c,
			member,
			connect: request?.tools?.find((tool) => tool.name === 'connect')?.description,
			catalogue: (request?.messages ?? [])
				.flatMap((message) =>
					typeof message.content === 'string' && message.content.startsWith('[note]\n[Catalogue]')
						? [message.content]
						: []
				)
				.join('\n')
		};
	});

// the kit's Clock sleeps in real time; the stream window runs on a TestClock set to the kit's instant
const virtual = <A, E, R>(body: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const t = yield* TestWorkspace;
		return yield* Effect.andThen(TestClock.setTime(Date.parse(t.clock.now())), body).pipe(
			Effect.provide(TestClock.layer())
		);
	});

layer(TestWorkspace.layer({ manifest, ports }))('agent streaming', (it) => {
	describe('a streamed reply', () => {
		it.effect('flushes while the model writes; the final write is the same row', () =>
			virtual(
				Effect.gen(function* () {
					yield* arm([
						{ _tag: 'Delta', text: 'done.' },
						{
							_tag: 'Response',
							response: { content: 'Half done.', tool_calls: [], finish: 'stop', usage }
						}
					]);
					const { replies, streamed, turn } = yield* start;
					yield* Deferred.succeed(script.gate, undefined);
					yield* Fiber.join(turn);
					expect(yield* replies).toEqual([
						expect.objectContaining({ id: streamed?.id, state: null, text: 'Half done.' })
					]);
				})
			)
		);

		it.effect('a stop mid-reply keeps what was written, finished as cut', () =>
			virtual(
				Effect.gen(function* () {
					yield* arm([]);
					const { agent, c, replies, turn } = yield* start;
					yield* agent.stop(c);
					yield* Fiber.await(turn);
					expect((yield* replies).at(-1)).toMatchObject({
						state: null,
						text: 'Half ',
						meta: { tag: 'cut' }
					});
				})
			)
		);
	});

	// Staff share one tool list (`Audience`): what an administrator alone may do is the `connect` tool's workspace forms
	// and the catalogue's workspace operations and writes, so those are what each first request is checked for.
	describe('a first conversation on an empty workspace', () => {
		it.effect('an administrator is offered the workspace to administer; a first team waits for approval and is stored once', () =>
			Effect.gen(function* () {
				const { t, agent, c, member, connect, catalogue } = yield* opening('Ada', true);
				expect(connect).toBe(connectTool.description);
				expect(catalogue).toContain('inviteMany');
				expect(catalogue).toMatch(/^- sys_team\(.*\) queries default \{ every field but created_by and updated_at and updated_by \} writes create\b/m);
				const teams = t.db.rows(Schema.Struct({ name: Schema.String }), {
					text: 'SELECT name FROM sys_team WHERE name = $1',
					params: ['Support']
				});
				script.answers = [
					{
						content: '',
						tool_calls: [
							{
								id: randomUUID(),
								name: 'run_js',
								input: { code: `return await ctx.create.sys_team([{ name: 'Support' }]);` }
							}
						],
						finish: 'tool',
						usage
					},
					says('The Support team is ready.')
				];
				yield* agent.post({ conversation: c, as: { member }, text: 'Create a Support team' });
				yield* agent.drain(c);
				const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
				if (held === undefined) throw new Error('Expected the team to wait on a confirmation card');
				expect(held.meta).toMatchObject({ tag: 'confirm', scope: 'act:sys_team.create' });
				expect(yield* teams).toEqual([]);
				expect(script.requests).toHaveLength(2);
				const by = yield* new Authorities(manifest, 'test').member(t.db, 'bootstrap', member);
				if (by === null) throw new Error('The administrator is not a member');
				yield* agent.confirm(held.id, true, by);
				yield* agent.drain(c);
				expect(yield* teams).toEqual([{ name: 'Support' }]);
				expect((yield* agent.transcript(c)).findLast((row) => row.role === 'assistant')?.text).toBe(
					'The Support team is ready.'
				);
				expect(script.requests).toHaveLength(3);
			})
		);

		it.effect('a member with no policy is offered none of it and leaves with one stored file', () =>
			Effect.gen(function* () {
				const { t, agent, c, member, connect, catalogue } = yield* opening('Max', false);
				expect(connect).toBe(pairTool.description);
				expect(catalogue).not.toContain('inviteMany');
				expect(catalogue).not.toContain('sys_workspace.update');
				expect(catalogue).toMatch(/^- sys_team\(.*\) queries default \{ every field but created_by and updated_at and updated_by \} read-only$/m);
				script.answers = [
					{
						content: '',
						tool_calls: [
							{
								id: randomUUID(),
								name: 'run_js',
								input: { code: `return { files: [{ name: 'first-week.txt', text: 'Pair your email, then ask for a team.' }] };` }
							}
						],
						finish: 'tool',
						usage
					},
					says('Your checklist is attached.')
				];
				yield* agent.post({ conversation: c, as: { member }, text: 'Write me a first-week checklist' });
				yield* agent.drain(c);
				expect(
					yield* t.db.rows(Schema.Struct({ name: Schema.String, created_by: Schema.NullOr(Schema.String) }), {
						text: `SELECT f.name, f.created_by FROM sys_conversation c, jsonb_array_elements(c.outputs) o
							JOIN sys_file f ON f.id = o->>'id' WHERE c.id = $1`,
						params: [c]
					})
				).toEqual([{ name: 'first-week.txt', created_by: member }]);
				const rows = yield* agent.transcript(c);
				expect(rows.some((row) => row.state === 'confirm')).toBe(false);
				expect(rows.findLast((row) => row.role === 'assistant')?.text).toBe('Your checklist is attached.');
				expect(script.requests).toHaveLength(3);
			})
		);
	});
});
