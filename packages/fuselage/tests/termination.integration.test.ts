// Termination on PGlite: every run ends (a host call that ignores its signal ends at its wall), a drain interrupts
// what it waits on (aborting the generation disposes a guest stuck on a facility that never answers, or a run still
// waiting for the host's memory, and the next generation runs it again), and engine loops prove progress (`fuselage.embed` stops `noProgress` when its
// guarded write stores 0 rows; a revision guard writes a row whose `updated_at` has microseconds). The crossing budget
// itself is guest.test's.
import { describe, expect, it, layer } from '@effect/vitest';
import {
	Clock,
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Result,
	Schema,
	Scope,
	Stream
} from 'effect';
import { TestClock } from 'effect/testing';
import { Ai, RunUnits, WebRead } from '../src/engine/ports.ts';
import { FacilityFailure, Port } from '@norbital-ai/host-api';
import { Runs } from '../src/engine/services.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { embedRun } from '../src/engine/integrations/embed.ts';
import { TestWorkspace, type Kit } from '../../fuselage-cli/src/test/index.ts';
import { load_pack, source_of } from '../src/engine/write/pack.ts';
import { randomUUID } from 'node:crypto';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			docs: {
				description: 'A doc',
				record_label: 'record.title',
				fields: { title: { kind: 'text' } },
				search: { text: ['title'], semantic: { fields: ['title'], model: 'small', dim: 3 } }
			}
		},
		relationships: {},
		exposures: {
			docs: {
				queries: { default: { docs: { fields: 'all' } } },
				create: { columns: { docs: ['title'] } }
			}
		},
		policies: {
			p: {
				audience: 'member',
				description: 'P',
				grants: { docs: { queries: { default: {} }, create: {} } }
			}
		},
		automations: {
			hang: { description: 'Waits on a call nobody answers', policies: ['p'], starters: ['p'] },
			pair: { description: 'Two reads at once', policies: ['p'], starters: ['p'] },
			relay: { description: 'A fast branch beside a slow one', policies: ['p'], starters: ['p'] },
			nightly: { description: 'One read a night', on: [{ cron: '0 2 * * *' }], policies: ['p'] }
		},
		integrations: {},

		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const guest = program(`import { Effect } from 'effect'; export default { automation: {
	hang: { body: function* (_, ctx) { yield* ctx.web.read('https://never.test'); return 'unreachable'; } },
	pair: { body: function* (_, ctx) { yield* Effect.all([ctx.web.read('https://a.test'), ctx.web.read('https://b.test')], { concurrency: 'unbounded' }); } },
	relay: { body: function* (_, ctx) { yield* Effect.all([ctx.web.read('https://slow.test'), Effect.gen(function* () { yield* ctx.web.read('https://fast.test'); yield* ctx.web.read('https://next.test'); })], { concurrency: 'unbounded' }); } },
	nightly: { body: function* (_, ctx) { yield* ctx.web.read('https://night.test'); } },
} };`);
const sql = (t: Pick<Kit, 'db'>, text: string) =>
	t.db.rows(Schema.Record(Schema.String, Schema.Json), { text, params: [] });
const queue = (
	automation: string
) => `INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
	VALUES (gen_random_uuid()::text, '${automation}', '{}'::jsonb, '2000-01-01T00:00:00Z', 'start', 0)`;
const page = (url: string) => ({ url, title: null, text: '' });
const ai = (embed: Ai['Service']['embed']): Ai['Service'] => ({
	ask: () => Port.unavailable('ai'),
	maxChoices: undefined,
	models: [],
	deciders: Effect.succeed({ models: [], default: '' }),
	catalog: Port.unavailable('ai'),
	infer: () => Stream.fail(Port.failure('ai')(new Error('unused'))),
	embed
});

// One workspace for the runs whose read port answers by URL: each test arms what its reads wait on. The seed case
// precedes the embed case, which clears the docs it leaves.
let inflight = 0,
	peak = 0,
	both: Deferred.Deferred<void> | undefined,
	next: Deferred.Deferred<void> | undefined;
const shared = Layer.unwrap(
	Effect.map(guest, (program) =>
		TestWorkspace.layer({
			manifest,
			guest: program,
			ports: Layer.succeed(WebRead, {
				read: (url) =>
					Effect.gen(function* () {
						if (both !== undefined && (url.includes('a.test') || url.includes('b.test'))) {
							// each read waits until both are in flight: one after the other never gets there
							peak = Math.max(peak, ++inflight);
							if (inflight === 2) yield* Deferred.succeed(both, undefined);
							yield* Deferred.await(both);
							inflight--;
						}
						if (next !== undefined && url.includes('slow')) yield* Deferred.await(next);
						if (next !== undefined && url.includes('next'))
							yield* Deferred.succeed(next, undefined);
						return page(url);
					})
			})
		})
	)
);

layer(shared, { excludeTestServices: true })('P38: facility calls in a body', (it) => {
	it.effect('calls a body issues together run together at the host, not one after the other', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			both = yield* Deferred.make<void>();
			yield* t.db.write({ text: queue('pair'), params: [] });
			yield* t.run_due();
			expect(yield* sql(t, `SELECT state FROM sys_run WHERE automation = 'pair'`)).toEqual([
				{ state: 'succeeded' }
			]);
			expect(peak).toBe(2);
		})
	);

	it.effect(
		'a branch whose call answered goes on while a sibling still waits: batches land as they finish',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				next = yield* Deferred.make<void>();
				yield* t.db.write({ text: queue('relay'), params: [] });
				yield* t.run_due();
				expect(yield* sql(t, `SELECT state FROM sys_run WHERE automation = 'relay'`)).toEqual([
					{ state: 'succeeded' }
				]);
			})
	);

	it.effect('a seed pack loaded into a semantic model queues the embed pass', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			expect(
				yield* load_pack(
					t.db,
					manifest,
					source_of({
						dir: '',
						meta: {
							format: 1,
							name: 'base',
							hash: 'semantic',
							start: [],
							assets: [],
							rows: { docs: 1 }
						},
						rows: { docs: [{ id: randomUUID(), title: 'seeded' }] }
					}),
					'2026-09-27T00:00:00.000Z'
				)
			).toBe(true);
			expect(
				yield* sql(t, `SELECT automation, state FROM sys_run WHERE automation = 'fuselage.embed'`)
			).toEqual([{ automation: 'fuselage.embed', state: 'queued' }]);
		})
	);

	it.effect(
		'fuselage.embed stops noProgress on a pass whose guarded write stores 0 rows; a microsecond updated_at embeds once',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				yield* t.db.write({ text: 'DELETE FROM docs', params: [] });
				yield* t.db.write({
					text: `INSERT INTO docs (id, title) VALUES ('${randomUUID()}', 'desk')`,
					params: []
				});
				const queued = `SELECT count(*)::int AS n FROM sys_run WHERE automation = 'fuselage.embed'`;
				const before = yield* sql(t, queued);
				let passes = 0;
				const raced = yield* embedRun.pipe(
					Effect.provideService(
						Ai,
						ai((texts) =>
							Effect.gen(function* () {
								passes++;
								yield* t.db.write({ text: 'UPDATE docs SET revision = revision + 1', params: [] });
								return texts.map(() => [1, 0, 0]);
							}).pipe(Effect.mapError(Port.failure('ai')))
						)
					)
				);
				expect(yield* Effect.flip(raced({}, { id: randomUUID(), starter: null }))).toMatchObject({
					code: 'no_progress',
					phase: 'commit'
				});
				expect(passes).toBe(1);
				expect(yield* sql(t, queued)).toEqual(before);
				yield* t.db.write({
					text: `UPDATE docs SET updated_at = '2026-09-25T10:00:00.123456Z'`,
					params: []
				});
				const run = yield* embedRun.pipe(
					Effect.provideService(
						Ai,
						ai((texts) => Effect.succeed(texts.map(() => [1, 0, 0])))
					)
				);
				expect(yield* run({}, { id: randomUUID(), starter: null })).toEqual({ embedded: 1 });
				expect(yield* run({}, { id: randomUUID(), starter: null })).toEqual({ embedded: 0 });
			})
	);
});

describe('every run ends, drains interrupt, loops prove progress', () => {
	it.effect('a host call that ignores its signal still ends at its wall', () =>
		Effect.gen(function* () {
			let signal: AbortSignal | undefined;
			const call = yield* Effect.forkChild(
				Port.attempt('web.read', (current) => {
					signal = current;
					return new Promise<never>(() => {});
				}).pipe(Port.call('web.read', LIMITS.callMs.other), Effect.flip)
			);
			yield* TestClock.adjust(LIMITS.callMs.other);
			expect(yield* Fiber.join(call)).toEqual(
				new FacilityFailure({
					kind: 'timeout',
					message: `web.read did not answer within ${LIMITS.callMs.other} ms`
				})
			);
			expect(signal?.aborted).toBe(true);
		})
	);

	it.live(
		'aborting the generation interrupts a guest stuck on a facility that never answers, and the next one starts the run and every turn left running',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const dbContext = yield* Layer.build(TestDb.layer(manifest)),
						generation = yield* Effect.acquireRelease(Scope.make(), (scope) =>
							Scope.close(scope, Exit.void)
						);
					const startedCall = yield* Deferred.make<void>();
					const context = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* guest,
							db: Layer.succeedContext(dbContext),
							ports: Layer.succeed(WebRead, {
								read: () =>
									Deferred.succeed(startedCall, undefined).pipe(Effect.andThen(Effect.never))
							})
						})
					).pipe(Scope.provide(generation));
					const t = Context.get(context, TestWorkspace),
						runs = Context.get(context, Runs);
					yield* t.db.write({ text: queue('hang'), params: [] });
					yield* Effect.forkIn(runs.tick.pipe(Effect.provide(context)), generation);
					yield* Deferred.await(startedCall);
					const started = yield* Clock.currentTimeMillis;
					yield* Scope.close(generation, Exit.void);
					expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1_000);
					expect(yield* sql(t, `SELECT state, error->>'code' AS code FROM sys_run`)).toEqual([
						{ state: 'running', code: 'interrupted' }
					]);
					yield* runs.boot().pipe(Effect.provide(context));
					// the close interrupted it: no lost lease, however often a host restarts
					expect(yield* sql(t, `SELECT state, leases, error FROM sys_run`)).toEqual([
						{ state: 'queued', leases: 0, error: null }
					]);
					// a turn goes on over the next generation, as any run does
					const conversation = '00000000-0000-4000-8000-000000000001';
					yield* t.db.write({
						text: `INSERT INTO sys_conversation (id, status) VALUES ($1, 'running')`,
						params: [conversation]
					});
					yield* t.db.write({
						text: `UPDATE sys_run SET state = 'running', automation = 'agent.turn', input = jsonb_build_object('conversation', $1::text)`,
						params: [conversation]
					});
					yield* runs.boot().pipe(Effect.provide(context));
					expect(yield* sql(t, `SELECT state FROM sys_run`)).toEqual([{ state: 'queued' }]);
					expect(yield* sql(t, `SELECT status FROM sys_conversation`)).toEqual([
						{ status: 'running' }
					]);
					// a turn that keeps dying gives up, and its conversation takes input again
					yield* t.db.write({
						text: `UPDATE sys_run SET state = 'running', leases = 3`,
						params: []
					});
					expect(yield* runs.boot().pipe(Effect.provide(context))).toEqual([conversation]);
					expect(yield* sql(t, `SELECT state FROM sys_run`)).toEqual([{ state: 'failed' }]);
					expect(yield* sql(t, `SELECT status FROM sys_conversation`)).toEqual([
						{ status: 'idle' }
					]);
					// one that lost its run some other way gets another, due at once
					yield* t.db.write({ text: `UPDATE sys_conversation SET status = 'running'`, params: [] });
					yield* t.db.write({ text: `DELETE FROM sys_run`, params: [] });
					expect(yield* runs.boot().pipe(Effect.provide(context))).toEqual([]);
					expect(
						yield* t.db.rows(
							Schema.Struct({
								automation: Schema.String,
								state: Schema.String,
								input: Schema.Json,
								due: Schema.Boolean
							}),
							{
								text: `SELECT automation, state, input, due_at <= $1::timestamptz AS due FROM sys_run`,
								params: [t.clock.now()]
							}
						)
					).toEqual([
						{ automation: 'agent.turn', state: 'queued', input: { conversation }, due: true }
					]);
					// an inference's transcript the dead generation left running reads as idle, and is no turn that gave up
					const transcript = '00000000-0000-4000-8000-000000000002';
					yield* t.db.write({
						text: `INSERT INTO sys_conversation (id, status, run) VALUES ($1, 'running', $2)`,
						params: [transcript, randomUUID()]
					});
					expect(yield* runs.boot().pipe(Effect.provide(context))).toEqual([]);
					expect(
						yield* sql(t, `SELECT status FROM sys_conversation WHERE id = '${transcript}'`)
					).toEqual([{ status: 'idle' }]);
				})
			)
	);

	it.live(
		'a run waits for the host’s memory: it starts when the host has some, and in the next generation when this one closes first',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const database = Layer.succeedContext(yield* Layer.build(TestDb.layer(manifest))),
						bodies = yield* guest;
					let read = 0;
					/** One generation over the same database, on a host whose memory `room` answers for; `waiting` ends once two runs ask. */
					const generation = Effect.fnUntraced(function* (room: Effect.Effect<void>) {
						const scope = yield* Effect.acquireRelease(Scope.make(), (held) =>
								Scope.close(held, Exit.void)
							),
							waiting = yield* Deferred.make<void>();
						let asked = 0;
						const context = yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: bodies,
								db: database,
								ports: Layer.mergeAll(
									Layer.succeed(WebRead, {
										read: (url) =>
											Effect.sync(() => {
												read++;
												return page(url);
											})
									}),
									Layer.succeed(RunUnits, {
										next: () =>
											Effect.suspend(() =>
												++asked === 2 ? Deferred.succeed(waiting, undefined) : Effect.void
											).pipe(Effect.andThen(room))
									})
								)
							})
						).pipe(Scope.provide(scope));
						return {
							scope,
							waiting: Deferred.await(waiting),
							t: Context.get(context, TestWorkspace),
							night: Context.get(context, Runs)
								.fire('nightly', '2000-01-02T02:00:00.000Z')
								.pipe(Effect.provide(context)),
							tick: Context.get(context, Runs).tick.pipe(Effect.provide(context)),
							boot: Context.get(context, Runs).boot().pipe(Effect.provide(context))
						};
					});
					const ledger = (t: Pick<Kit, 'db'>) =>
						sql(
							t,
							`SELECT automation, state, leases, error->>'code' AS code FROM sys_run ORDER BY automation`
						);
					const both = (state: string, code: string | null) =>
						['nightly', 'pair'].map((automation) => ({ automation, state, leases: 0, code }));

					const first = yield* generation(Effect.never);
					yield* first.t.db.write({ text: queue('pair'), params: [] });
					yield* Effect.forkIn(first.tick, first.scope);
					yield* Effect.forkIn(first.night, first.scope);
					yield* first.waiting;
					expect(read).toBe(0);
					yield* Scope.close(first.scope, Exit.void);
					// the night's slot had no row yet: nothing else would remember it
					expect(yield* ledger(first.t)).toEqual(both('running', 'interrupted'));

					const room = yield* Deferred.make<void>(),
						second = yield* generation(Deferred.await(room));
					yield* second.boot;
					expect(yield* ledger(second.t)).toEqual(both('queued', null));
					const ticking = yield* Effect.forkChild(second.tick);
					yield* second.waiting;
					expect(read).toBe(0);
					yield* Deferred.succeed(room, undefined);
					yield* Fiber.join(ticking);
					expect(read).toBe(3);
					expect(yield* ledger(second.t)).toEqual(both('succeeded', null));
				})
			)
	);
});
