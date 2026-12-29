// Native semantic embeddings, the erase live lane, and caller-minted start ids.
import { describe, expect, layer } from '@effect/vitest';
import { Context, Effect, Layer, Queue, Result, Schema, Stream } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { ActOutcome as Outcome } from '../src/engine/contracts.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { embedRun } from '../src/engine/integrations/embed.ts';
import { Ai } from '../src/engine/ports.ts';
import { Port } from '@norbital-ai/host-api';
import { Live, Reads, Callables } from '../src/engine/services.ts';
import { ActReply, WireError } from '../src/protocol/schema.ts';
import type { Frame } from '../src/protocol/wire.ts';
import { uuidv7, uuidv7_within } from '@norbital-ai/host-api';
import {
	respond_system_1,
	TestWorkspace,
	type Kit,
	type WorkspaceServices
} from '../../fuselage-cli/src/test/index.ts';
import { act_reply, json, route_fixture } from './support/route-fixture.ts';
import { one_act } from './support/act-one.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			docs: {
				description: 'A doc',
				record_label: 'record.title',
				fields: { title: { kind: 'text' }, body: { kind: 'text', optional: true } },
				search: { text: ['title'], semantic: { fields: ['title'], model: 'small', dim: 3 } }
			}
		},
		relationships: {},
		exposures: {
			docs: {
				queries: { default: { docs: { fields: 'all' } } },
				create: { columns: { docs: ['title', 'body'] } },
				update: { columns: { docs: ['title', 'body'] } },
				erase: { fields: ['title', 'body'] }
			}
		},
		policies: {
			p: {
				description: 'P',
				grants: { docs: { queries: { default: {} }, create: {}, update: {} } },
				capabilities: { automations: ['tidy'] }
			}
		},
		automations: { tidy: { description: 'Tidy', policies: ['p'] } },
		integrations: {},
		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const required = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error('fixture value missing');
	return value;
};
const created = (outcome: Outcome) => {
	if (outcome.kind !== 'committed') throw new Error(JSON.stringify(outcome));
	return required(outcome.records[0]).id;
};
const sql = (t: Kit, text: string, ...params: string[]) =>
	t.db.rows(Schema.Record(Schema.String, Schema.Json), { text, params });
const embedded = (t: Kit, id: string) =>
	t.db.value(Schema.NullOr(Schema.String), {
		text: 'SELECT fus_embedding::text AS e FROM docs WHERE id::text = $1',
		params: [id]
	});
const queued = (t: Kit) =>
	t.db.value(Schema.Number, {
		text: `SELECT count(*)::int AS n FROM sys_run WHERE automation = 'fuselage.embed' AND state = 'queued'`,
		params: []
	});
const Titles = Schema.Array(
	Schema.Struct({ title: Schema.String, $distance: Schema.optionalKey(Schema.Number) })
);
const Page = Schema.Struct({ rows: Titles, next: Schema.Null });
// one workspace per file: each test swaps the embeddings port's answer and starts from empty tables
let answer: Ai['Service']['embed'] = () => Port.unavailable('ai.embed');
const workspace = TestWorkspace.layer({
	manifest,
	ports: Layer.succeed(Ai, {
		ask: respond_system_1,
		maxChoices: undefined,
		models: ['small'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Effect.succeed({ models: [{ id: 'small', label: 'Small' }], default: 'small' }),
		infer: () => Stream.fail(Port.failure('ai')(new Error('unused'))),
		embed: (inputs, model, dimensions) => answer(inputs, model, dimensions)
	})
});
const setup = (embed: Ai['Service']['embed'] = () => Port.unavailable('ai.embed')) =>
	Effect.gen(function* () {
		answer = embed;
		const context = yield* Effect.context<TestWorkspace | WorkspaceServices>();
		const t = Context.get(context, TestWorkspace),
			route = yield* route_fixture(context),
			authority = (yield* t.as(t.admin)).authority;
		yield* t.db.write({ text: 'TRUNCATE docs, sys_run, fus_history CASCADE', params: [] });
		const act = (callable: string, input: Json) =>
			act_reply(route, authority, { acts: { [callable]: input }, issued_at: t.clock.now() }).pipe(
				Effect.map((reply) => reply.outcome)
			);
		const read = (
			member: string,
			args: readonly Json[],
			bindings = { now: t.clock.now(), today: t.clock.now().slice(0, 10), tz: 'UTC' }
		) =>
			lower_read(manifest, member, args).pipe(
				Effect.flatMap((ir) =>
					Context.get(context, Reads).run([ir], { as: 'workspace' }, bindings)
				),
				Effect.map((answers) => required(answers[0]))
			);
		const run = Effect.gen(function* () {
			const handler = yield* embedRun.pipe(Effect.provide(context));
			return yield* handler({}, { id: crypto.randomUUID(), starter: null }).pipe(
				Effect.provide(context)
			);
		});
		return { context, t, route, act, read, run };
	});

layer(workspace, { excludeTestServices: true })('p3 gaps', (it) => {
	describe('search.semantic embeddings', () => {
		it.effect(
			'a create queues fuselage.embed with its native commit; the run embeds after commit; only a source-field change makes it stale again',
			() =>
				Effect.gen(function* () {
					const calls: string[][] = [];
					const embed: Ai['Service']['embed'] = (inputs, model) =>
						Schema.decodeUnknownEffect(Schema.Array(Schema.String))(inputs).pipe(
							Effect.mapError(Port.failure('embeddings')),
							Effect.map((texts) => {
								calls.push([model, ...texts]);
								return texts.map((text) => [text.length, 0, 1]);
							})
						);
					const { t, act, read, run } = yield* setup(embed);
					const id = created(yield* act('docs.create', [{ title: 'desk', body: 'oak' }]));
					expect(yield* queued(t)).toBe(1);
					expect(
						t.fakes.deadlines.announced
							.map(({ scope, at }) => ({ scope, at: Date.parse(at) }))
							.at(-1)
					).toEqual({ scope: 'test', at: Date.parse(t.clock.now()) });
					expect(yield* run).toEqual({ embedded: 1 });
					expect(calls).toEqual([['small', 'desk']]);
					expect(yield* embedded(t, id)).toBe('[4,0,1]');
					yield* act('docs.update', [
						{ target: yield* read('get', ['docs', id]), set: { body: 'pine' } }
					]);
					expect(yield* embedded(t, id)).toBe('[4,0,1]');
					expect(yield* queued(t)).toBe(1);
					yield* act('docs.update', [
						{ target: yield* read('get', ['docs', id]), set: { title: 'chair' } }
					]);
					expect(yield* embedded(t, id)).toBeNull();
					expect(yield* queued(t)).toBe(2);
					expect(JSON.stringify(yield* sql(t, 'SELECT changes FROM fus_history'))).not.toContain(
						'fus_embedding'
					);
				})
		);

		it.effect(
			'without an embeddings port the queued run fails unavailable and the vector stays missing',
			() =>
				Effect.gen(function* () {
					const { t, act } = yield* setup();
					const id = created(yield* act('docs.create', [{ title: 'desk' }]));
					yield* Effect.flip(t.run_due());
					expect(
						yield* sql(
							t,
							`SELECT state, error->>'code' AS code FROM sys_run WHERE automation = 'fuselage.embed'`
						)
					).toEqual([{ state: 'failed', code: 'unavailable' }]);
					expect(yield* embedded(t, id)).toBeNull();
				})
		);
	});

	/** One `docs` root searched through the read request; its page. */
	const docs = (
		read: Effect.Success<ReturnType<typeof setup>>['read'],
		search: Json,
		limit: number,
		...bindings: Parameters<Effect.Success<ReturnType<typeof setup>>['read']>[2][]
	) =>
		read('view', [{ docs: { search, limit } }], ...bindings).pipe(
			Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ docs: Schema.Json }))),
			Effect.map((answer) => answer.docs)
		);

	describe('semantic similarity over search.semantic', () => {
		it.effect(
			'query search.semantic ranks text and record probes by the embedding; /semantic fuses it with the lexical hit',
			() =>
				Effect.gen(function* () {
					const near: { [text: string]: number[] } = {
						desk: [1, 0, 0],
						table: [1, 0, 0],
						chair: [0.9, 0.1, 0],
						lamp: [0, 0, 1]
					};
					const embed: Ai['Service']['embed'] = (inputs) =>
						Schema.decodeUnknownEffect(Schema.Array(Schema.String))(inputs).pipe(
							Effect.mapError(Port.failure('embeddings')),
							Effect.map((texts) => texts.map((text) => near[text] ?? [0, 1, 0]))
						);
					const { t, act, read, run } = yield* setup(embed);
					const desk = created(yield* act('docs.create', [{ title: 'desk' }]));
					for (const title of ['chair', 'lamp']) yield* act('docs.create', [{ title }]);
					yield* run;
					const byText = yield* Schema.decodeUnknownEffect(Page)(
						yield* docs(read, { semantic: 'table' }, 2)
					);
					expect(byText.rows.map((row) => row.title)).toEqual(['desk', 'chair']);
					expect(typeof required(byText.rows[0]).$distance).toBe('number');
					expect(
						(yield* Schema.decodeUnknownEffect(Page)(
							yield* docs(read, { semantic: { record: { id: desk } } }, 5)
						)).rows.map((row) => row.title)
					).toEqual(['chair', 'lamp']);
					const hybrid = yield* Schema.decodeUnknownEffect(Page)(
						yield* docs(read, '/semantic lamp', 10)
					);
					expect(hybrid.rows.map((row) => row.title)[0]).toBe('lamp');
					expect(hybrid.rows).toHaveLength(3);
					expect(
						(yield* Effect.flip(
							lower_read(t.manifest, 'view', [{ docs: { search: { semantic: '' }, limit: 1 } }])
						)).message
					).toMatch(/to: text/);
				})
		);

		it.effect(
			'the run and the probe both ask for the declared width, and a host that ignores it fails here, not in pgvector',
			() =>
				Effect.gen(function* () {
					const asked: number[] = [];
					const embed: Ai['Service']['embed'] = (inputs, _model, dimensions) =>
						Effect.sync(() => {
							if (dimensions === undefined) throw new Error('embedding dimensions missing');
							asked.push(dimensions);
							return inputs.map(() =>
								Array.from({ length: dimensions }, (_, i) => (i === 0 ? 1 : 0))
							);
						});
					const native: Ai['Service']['embed'] = (inputs) =>
						Effect.succeed(inputs.map(() => [1, 0, 0, 1]));
					const fixture = yield* setup(native);
					yield* fixture.act('docs.create', [{ title: 'desk' }]);
					const probe = () =>
						docs(fixture.read, { semantic: 'table' }, 2, {
							now: '2026-01-01T00:00:00.000Z',
							today: '2026-01-01',
							tz: 'UTC'
						});
					expect((yield* fixture.run.pipe(Effect.flip)).message).toMatch(
						/'small' answered a 4-wide vector, not the 3 it was asked for/
					);
					expect(yield* probe().pipe(Effect.flip)).toMatchObject({
						code: 'bad_answer',
						phase: 'facility',
						message: 'The embedding width differs from its declared dimension.'
					});
					answer = embed;
					yield* fixture.run;
					expect(
						required((yield* Schema.decodeUnknownEffect(Page)(yield* probe())).rows[0]).title
					).toBe('desk');
					expect(asked).toEqual([3, 3]);
				})
		);
	});

	describe('erase and the live lane', () => {
		it.effect('an erase re-answers the views that showed the row and queues no triggered run', () =>
			Effect.gen(function* () {
				const { context, t, act } = yield* setup();
				const id = created(yield* act('docs.create', [{ title: 'desk' }]));
				const admin = (yield* t.as(t.admin)).authority,
					live = Context.get(context, Live),
					queue = yield* Queue.unbounded<Frame>();
				yield* live.connect(admin).pipe(
					Stream.runForEach((frame) => Queue.offer(queue, frame)),
					Effect.provide(context),
					Effect.forkScoped
				);
				const hello = yield* Queue.take(queue);
				if (hello.t !== 'hello') throw new Error('live connection did not begin with hello');
				yield* live
					.register(hello.conn, 'v', {
						read: yield* lower_read(manifest, 'read', [
							'docs',
							{ all: true, select: { title: true } }
						])
					})
					.pipe(Effect.provide(context));
				expect(yield* Queue.take(queue)).toMatchObject({ t: 'answer', view: 'v' });
				const r = yield* Context.get(context, Callables)
					.acts(
						one_act({
							model: 'docs',
							verb: 'erase',
							input: { target: id },
							key: 'e1',
							issuedAt: t.clock.now(),
							authority: admin,
							bindings: {
								now: t.clock.now(),
								today: t.clock.now().slice(0, 10),
								tz: 'UTC'
							},
							invocationId: 'e1'
						})
					)
					.pipe(Effect.provide(context));
				expect(r.outcome.kind).toBe('committed');
				yield* live.settled.pipe(Effect.provide(context));
				const nextFrame = yield* Queue.take(queue);
				expect(nextFrame).toMatchObject({ view: 'v', v: r.v });
				if (nextFrame.t === 'delta')
					expect(nextFrame.ops).toEqual([{ op: 'remove', path: [], id }]);
				else expect(nextFrame).toMatchObject({ t: 'answer', value: { rows: [], next: null } });
			})
		);
	});

	describe('start over /__fuselage/act', () => {
		it.effect(
			'takes a uuidv7 minted within 24 h; a v4 or a stale id is invalid_input; a resend is the same run',
			() =>
				Effect.gen(function* () {
					const { t, route } = yield* setup();
					const rep = (yield* t.as(t.member(['p']))).authority;
					const start = (id: string) =>
						Effect.gen(function* () {
							const response = yield* route.handle(
								rep,
								new Request('http://cell/__fuselage/act', {
									method: 'POST',
									headers: { 'Idempotency-Key': id },
									body: JSON.stringify({
										callable: 'run',
										input: { automation: 'tidy', input: {}, id },
										issued_at: t.clock.now()
									})
								})
							);
							return {
								status: response.status,
								reply: yield* Schema.decodeUnknownEffect(Schema.Union([ActReply, WireError]))(
									yield* json(response)
								)
							};
						});
					const now = Date.parse(t.clock.now()),
						id = uuidv7(now);
					expect(uuidv7_within(id, now)).toBe(true);
					expect(uuidv7_within(uuidv7(now - 25 * 3_600_000), now)).toBe(false);
					expect(yield* start(crypto.randomUUID())).toMatchObject({
						status: 400,
						reply: { outcome: { code: 'invalid_input', field: 'id' } }
					});
					expect(yield* start(uuidv7(now - 25 * 3_600_000))).toMatchObject({ status: 400 });
					expect(yield* start(id)).toMatchObject({
						status: 200,
						reply: { outcome: { kind: 'committed', output: { id, automation: 'tidy', ids: [id] } } }
					});
					expect(yield* start(id)).toMatchObject({ status: 200 });
					expect(
						yield* sql(t, `SELECT count(*)::int AS n FROM sys_run WHERE automation = 'tidy'`)
					).toEqual([{ n: 1 }]);
				})
		);
	});
});
