// The runs area on PGlite: the one queue, the deadlines port, buckets, model effects written in the
// causing statement and run as its writer, re-queues, attempts, visibility, restart recovery (a dropped run reruns from the start).
// One engine per mechanism group; each test's phases share it. Crons: runs-fire. Observed revisions: callables.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from '@effect/vitest';
import {
	ConfigProvider,
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Predicate,
	Result,
	Schema,
	Scope
} from 'effect';
import { TestClock } from 'effect/testing';
import type { Json } from '../src/decl/values.ts';
import type { Holder } from '../src/engine/access/authority.ts';
import { DbError, type Rows } from '@norbital-ai/host-api';
import type { Invocation, Outcome as WriteOutcome } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { type EngineError } from '../src/engine/errors.ts';
import { FuselageError, CODES } from '../src/protocol/errors.ts';
import { PgliteDb, keys_port } from '@norbital-ai/host-api/node';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { TenantDb, type TenantDbShape } from '../src/engine/db/tenant-db.ts';
import { EngineLive, type EngineHost, type EngineServices } from '../src/engine/host.ts';
import { bare_host, browser_probe } from './effect-engine.ts';
import {
	Agents,
	Callables,
	Guest,
	Identity,
	RunHandlers,
	Runs,
	type CrossCall,
	type GuestShape,
	type IdentityShape,
	type RunHandler,
	type RunsShape,
	type CallablesShape
} from '../src/engine/services.ts';
import { DeadlinePort, Keys } from '../src/engine/ports.ts';
import { Secrets, type SecretsShape } from '../src/engine/secrets.ts';
import { RunsLive } from '../src/engine/runs/index.ts';
import { RUN_LEASE_MS } from '../src/engine/runs/executor.ts';
import { AutomationsLive } from '../src/engine/runs/invoke.ts';
import { decode_acts } from '../src/engine/callables/index.ts';
import { Outcome } from '../src/protocol/schema.ts';
import { canonical } from '@norbital-ai/store';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import type { Verb } from '../src/engine/write/act.ts';
import { one_act } from './support/act-one.ts';
import { with_each } from './support/guest-each.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = {
	ops: { policies: ['ops'] },
	branch: { parent: 'ops', policies: [] },
	nobody: { policies: [] }
};
const base: EngineManifest = {
	needs: [],
	workspace: {
		tz: 'UTC',
		locale: 'en',
		secrets: { HOOK: { label: 'Webhook bearer' } }
	},
	models: {
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				status: { kind: 'enum', values: ['draft', 'sent'], default: 'draft' }
			}
		}
	},
	relationships: {},
	exposures: {
		quotes: {
			queries: {
				default: { quotes: { fields: 'all' } },
				titles: { quotes: { fields: ['title'] } }
			},
			create: { columns: { quotes: ['title', 'status'] }, effect: true },
			update: { columns: { quotes: ['title', 'status'] }, effect: true },
			delete: { effect: true }
		}
	},
	integrations: {},

	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	policies: {
		ops: {
			audience: 'member',
			description: 'Ops',
			grants: { quotes: { queries: { default: {} }, create: {}, update: {}, delete: {} } }
		},
		// a writer that reads the `titles` query only: its effects see the rows it wrote as that query
		clerk: {
			audience: 'member',
			description: 'Write quotes, read their titles',
			grants: {
				quotes: {
					queries: { titles: {} },
					create: {},
					update: {},
					delete: {}
				}
			}
		},
		limited: {
			audience: 'member',
			description: 'Read quote titles and start a manual review',
			grants: { quotes: { queries: { titles: {} } } }
		},
		writer: {
			audience: 'member',
			description: 'Write quotes; starts nothing',
			grants: { quotes: { queries: { default: {} }, create: {} } }
		},
		// a writer that reads no query of quotes: its effects see its own write as stored
		blind: {
			audience: 'member',
			description: 'Create quotes, read none',
			grants: { quotes: { create: {} } }
		},
		starter: {
			audience: 'member',
			description: 'Starts a retitle',
			grants: {}
		},
		// the requestor's own quotes: in a run the requestor is the system identity, which owns none
		own: {
			audience: 'member',
			description: "Retitle the requestor's quotes",
			grants: {
				quotes: {
					queries: {
						default: { scopes: { quotes: { created_by: { eq: { var: 'actor.id' } } } } }
					},
					update: {}
				}
			}
		}
	},
	automations: {
		review: {
			description: 'Review authored rows',
			input: {
				model: { kind: 'text' },
				rows: {
					kind: 'object',
					fields: {
						id: { kind: 'text' },
						title: { kind: 'text' },
						status: { kind: 'text' },
						note: { kind: 'text' }
					},
					many: true
				}
			},
			policies: ['limited'],
			starters: ['limited']
		},
		pair: { description: 'Two independent reviews', policies: ['ops'], concurrency: { max: 2 } },
		wide: { description: 'A research batch', policies: ['ops'], concurrency: { max: 64 } },
		classify: {
			description: 'Re-queues itself while work is left',
			policies: ['ops'],
			starters: ['ops'],
			output: { kind: 'json' }
		},
		flaky: {
			description: 'Fails transiently twice',
			policies: ['ops'],
			output: { kind: 'json' },
			retry: { attempts: 3, backoff: '1min' }
		},
		retitle: {
			description: "Retitle the requestor's quote",
			input: { quote: { kind: 'text' }, revision: { kind: 'int' } },
			policies: ['own'],
			starters: ['starter']
		}
	}
};
const T0 = Date.parse('2026-09-25T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
type Body = (
	input: Json,
	ctx: {
		now: string;
		attempt: number;
		act(
			acts: Readonly<Record<string, Json>>,
			options?: Extract<
				CrossCall,
				{
					_tag: 'act';
				}
			>['options']
		): Effect.Effect<Json, FuselageError>;
		schedule(
			name: string,
			input: Json,
			options?: {
				at?: string | { readonly day: string; readonly time?: string; readonly zone?: string };
				key?: string;
				conflict?: 'replace' | 'keep' | 'earliest';
				grain?: string;
			}
		): Effect.Effect<Json, FuselageError>;
		notify(notices: Json): Effect.Effect<Json, FuselageError>;
		browser: {
			navigate(url: string): Effect.Effect<Json, FuselageError>;
			snapshot(options?: Json): Effect.Effect<Json, FuselageError>;
			act(steps: readonly Json[]): Effect.Effect<Json, FuselageError>;
			evaluate(expression: string): Effect.Effect<Json, FuselageError>;
			download(url: string, options: Json): Effect.Effect<Json, FuselageError>;
			close(): Effect.Effect<Json, FuselageError>;
		};
	}
) => Effect.Effect<Json | void, EngineError>;
/** The fake guest shares the decoded crossing contract with the isolate runner. */
function fakeGuest(
	manifest: EngineManifest,
	bodies: {
		[name: string]: Body;
	},
	calls: Invocation[]
): GuestShape {
	return with_each({
		invokeProgram: () =>
			Effect.die(new Error('This fixture does not execute supplied guest programs.')),
		invoke: (inv, bridge) =>
			Effect.gen(function* () {
				calls.push(inv);
				const cross = Effect.fn('TestGuest.cross')(function* (call: CrossCall) {
					const [answer] = yield* bridge.cross([call]);
					if (answer === undefined)
						return yield* Effect.fail(
							FuselageError.make('bad_answer', 'guest', 'Missing crossing answer')
						);
					if (!answer.ok) {
						const error = answer.error;
						const code = Schema.decodeUnknownResult(Schema.Literals(CODES))(
							'code' in error ? error.code : error.kind
						);
						return yield* Effect.fail(
							FuselageError.make(
								Result.isSuccess(code) ? code.success : 'guest_error',
								'guest',
								'message' in error
									? error.message
									: 'reason' in error
										? error.reason
										: 'A facility call failed'
							)
						);
					}
					return answer.value;
				});
				const body = bodies[inv.target];
				if (body === undefined)
					return {
						kind: 'failed' as const,
						error: FuselageError.make('missing_body', 'guest', inv.target)
					};
				return yield* body(inv.input, {
					now: inv.ctx.now,
					attempt: inv.ctx.attempt ?? 1,
					act: (acts, options) =>
						Effect.gen(function* () {
							const parsed = yield* decode_acts(manifest, acts, options ?? {});
							const value = yield* cross({ _tag: 'act', ...parsed });
							const outcome = yield* Schema.decodeUnknownEffect(Outcome)(value).pipe(
								Effect.mapError(() =>
									FuselageError.make('bad_answer', 'guest', 'Malformed act result')
								)
							);
							if (outcome.kind !== 'committed')
								return yield* Effect.fail(
									FuselageError.make(
										outcome.kind === 'refused'
											? outcome.code
											: outcome.kind === 'conflict'
												? 'conflict'
												: 'unknown',
										'guest',
										outcome.kind === 'refused' ? outcome.message : outcome.kind
									)
								);
							return value;
						}),
					schedule: (automation, input, options = {}) =>
						cross({ _tag: 'schedule', automation, input, ...options }),
					notify: (notices) => cross({ _tag: 'notify', notices }),
					browser: {
						navigate: (url: string) => cross({ _tag: 'browser.navigate', args: [url] }),
						snapshot: (options?: Json) =>
							cross({ _tag: 'browser.snapshot', args: options === undefined ? [] : [options] }),
						act: (steps: readonly Json[]) => cross({ _tag: 'browser.act', args: [steps] }),
						evaluate: (expression: string) =>
							cross({ _tag: 'browser.evaluate', args: [expression] }),
						download: (url: string, options: Json) =>
							cross({ _tag: 'browser.download', args: [url, options] }),
						close: () => cross({ _tag: 'browser.close', args: [] })
					}
				}).pipe(
					Effect.map((output) => ({ kind: 'ok' as const, output: output ?? null })),
					Effect.catch((error) =>
						Effect.succeed({
							kind: 'failed' as const,
							error:
								error._tag === 'FuselageError'
									? error
									: FuselageError.make('guest_error', 'guest', error.message, error)
						})
					)
				);
			})
	});
}
type World = {
	/** The engine graph, for routes served over it. */
	context: Context.Context<EngineServices | EngineHost>;
	e: {
		acts: CallablesShape['acts'];
		authority: IdentityShape['authority'];
	};
	r: RunsShape;
	db: TenantDbShape;
	secrets: SecretsShape;
	statements: {
		at: number;
		text: string;
		params: readonly Json[];
	}[];
	calls: Invocation[];
	wakes: number[];
	clock: {
		ms: number;
	};
	act(model: string, verb: Verb, input: Json): Effect.Effect<WriteOutcome, EngineError>;
	until(ms: number): Effect.Effect<void, EngineError>;
	sql(text: string, params?: Json[]): Effect.Effect<Rows['rows'], EngineError>;
};
// One engine for the file over a forwarding database: each test acquires its own database at the checkpoint and its own
// runs service and fake guest; only the engine graph (layers, caches) is shared.
const shared: {
	inner: TenantDbShape | undefined;
	clock: { ms: number };
	statements: { at: number; text: string; params: readonly Json[] }[];
	next: number | null;
	/** A statement this answers true for fails as a lost connection would. */
	fail?: ((text: string) => boolean) | undefined;
} = { inner: undefined, clock: { ms: T0 }, statements: [], next: null };
const lostConnection = (texts: readonly string[]) =>
	texts.some((text) => shared.fail?.(text) === true)
		? Effect.fail(DbError.make('08006', 'the connection was lost'))
		: undefined;
const current = () => {
	if (shared.inner === undefined) throw new Error('no test database');
	return shared.inner;
};
const sharedDb = TenantDb.typed({
	read: (batch) =>
		Effect.suspend(() => {
			shared.statements.push(
				...batch.map((x) => ({ at: shared.clock.ms, text: x.text, params: x.params }))
			);
			return current().read(batch);
		}),
	write: (statement, lock) =>
		Effect.suspend(() => {
			shared.statements.push({
				at: shared.clock.ms,
				text: statement.text,
				params: statement.params
			});
			return lostConnection([statement.text]) ?? current().write(statement, lock);
		}),
	// Keep every native batch statement visible, including audit receipts and acknowledgements.
	transaction: (batch) =>
		Effect.suspend(() => {
			shared.statements.push(
				...batch.statements.map((x) => ({ at: shared.clock.ms, text: x.text, params: x.params }))
			);
			return lostConnection(batch.statements.map((x) => x.text)) ?? current().transaction(batch);
		})
});
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const engineOnce = Effect.runSync(
	Effect.cached(
		Effect.gen(function* () {
			const deadlines: DeadlinePort['Service'] = {
				announce: (_, at) =>
					Effect.sync(() => {
						shared.next = Math.min(shared.next ?? Infinity, Date.parse(at));
					}),
				settle: (_, at) =>
					Effect.sync(() => {
						shared.next = at === null ? null : Date.parse(at);
					}),
				teardown: () =>
					Effect.sync(() => {
						shared.next = null;
					})
			};
			const host = Layer.mergeAll(
				bare_host(sharedDb),
				Keys.fromAbi(keys_port(new Uint8Array(32).fill(7))),
				Layer.succeed(DeadlinePort, deadlines)
			);
			// the engine reads its database while it builds: a checkpoint database for the build alone
			return yield* Effect.scoped(
				Effect.gen(function* () {
					shared.inner = TenantDb.typed(PgliteDb.make(yield* TestDb.open(base)));
					// queue fixtures isolate recovery retries: the engine builds on the live clock
					return yield* TestClock.withLive(
						Layer.build(EngineLive(base).pipe(Layer.provideMerge(host))).pipe(
							Scope.provide(fileScope)
						)
					);
				})
			);
		})
	)
);
const world = Effect.fn('TestRuns.world')(function* (
	manifest: EngineManifest,
	bodies: {
		[name: string]: Body;
	} = {},
	extra: {
		platform?: {
			readonly [name: string]: RunHandler;
		};
	} = {}
) {
	const context = yield* engineOnce;
	const inner = TenantDb.typed(PgliteDb.make(yield* TestDb.open(manifest)));
	shared.inner = inner;
	yield* Effect.orDie(inner.write({ text: teams_sql(TEAMS), params: [] }));
	const clock = shared.clock,
		statements = shared.statements,
		db = sharedDb;
	clock.ms = T0;
	shared.next = null;
	shared.fail = undefined;
	yield* TestClock.setTime(T0);
	const calls: Invocation[] = [];
	const runContext = yield* Layer.build(
		RunsLive.pipe(
			Layer.provide(
				AutomationsLive.pipe(
					Layer.provideMerge(
						Layer.succeedContext(Context.add(context, Guest, fakeGuest(manifest, bodies, calls)))
					)
				)
			),
			Layer.provide(ConfigProvider.layer(Context.get(context, Secrets).config))
		)
	);
	const r = Context.get(runContext, Runs),
		writes = Context.get(context, Callables),
		identity = Context.get(context, Identity);
	// a run's writer is judged against `sys_user` as it is when the run starts: each holder is a member on file
	const e: World['e'] = {
		acts: writes.acts,
		authority: (holder, key) =>
			Effect.andThen(
				holder.actor.kind === 'member'
					? Effect.orDie(
							db.write({
								text: 'INSERT INTO sys_user (id, name, kind, admin, team) VALUES ($1, $1, $2, $3, $4) ON CONFLICT DO NOTHING',
								params: [
									holder.actor.id,
									holder.actor.external ? 'external' : 'staff',
									holder.admin,
									holder.actor.teams[0] ?? null
								]
							})
						)
					: Effect.void,
				identity.authority(holder, key)
			)
	};
	if (extra.platform !== undefined)
		yield* Context.get(context, RunHandlers).register(extra.platform);
	const admin: Holder = {
		actor: {
			kind: 'member',
			id: randomUUID(),
			email: null,
			phone: null,
			external: false,
			teams: [],
			team_path: [],
			admin: true,
			party: null
		},
		policies: [],
		admin: true
	};
	const wakes: number[] = [];
	yield* r.boot();
	statements.length = 0;
	return {
		context,
		e,
		r,
		db,
		secrets: Context.get(context, Secrets),
		statements,
		calls,
		wakes,
		clock,
		act: (model: string, verb: Verb, input: Json) =>
			Effect.gen(function* () {
				return (yield* e.acts(
					one_act({
						model,
						verb,
						input,
						key: randomUUID(),
						issuedAt: iso(clock.ms),
						authority: yield* e.authority(admin),
						bindings: {
							now: iso(clock.ms),
							today: iso(clock.ms).slice(0, 10),
							tz: 'UTC'
						},
						invocationId: randomUUID()
					})
				)).outcome;
			}),
		until: (end: number) =>
			Effect.gen(function* () {
				while (shared.next !== null && shared.next <= end) {
					clock.ms = Math.max(clock.ms, shared.next);
					shared.next = null;
					wakes.push(clock.ms);
					yield* TestClock.setTime(clock.ms);
					yield* r.tick;
				}
				clock.ms = end;
				yield* TestClock.setTime(end);
			}),
		sql: (text: string, params: Json[] = []) =>
			Effect.map(inner.read([{ text, params }]), (rows) => rows[0]?.rows ?? [])
	} satisfies World;
});
const setNow = (w: World, ms: number) =>
	Effect.gen(function* () {
		w.clock.ms = ms;
		yield* TestClock.setTime(ms);
	});
const queue = (w: World, id: string, automation: string, due: number) =>
	w.db.write({
		text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
		VALUES ($1, $2, '{"conversation":"c","waits":0}'::jsonb, $3::timestamptz, 'schedule', 0)`,
		params: [id, automation, iso(due)]
	});
const member = (policies: string[]): Holder => ({
	actor: {
		kind: 'member',
		id: randomUUID(),
		email: null,
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin: false,
		party: null
	},
	policies,
	admin: false
});

describe('run browser scope', () => {
	it.effect('gives a run its own browser profile and closes it when the run ends', () =>
		Effect.gen(function* () {
			browser_probe.calls.length = 0;
			browser_probe.closes.length = 0;
			const w = yield* world(base, {
				classify: (_input, ctx) => ctx.browser.navigate('https://a.test/')
			});
			yield* queue(w, 'browse', 'classify', T0);
			yield* w.r.tick;
			expect(browser_probe.calls).toEqual([
				{ profile: '\u0001run:classify\u0000browse', url: 'https://a.test/' }
			]);
			expect(browser_probe.closes).toEqual(['\u0001run:classify\u0000browse']);
			expect(yield* w.sql(`SELECT state FROM sys_run WHERE id = 'browse'`)).toEqual([
				{ state: 'succeeded' }
			]);
		})
	);
	it.effect(
		'a run downloads into a stored file its automation owns, the bytes never crossing',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					classify: (_input, ctx) =>
						ctx.browser.download('https://a.test/clip.png', { for: 'classify' })
				});
				yield* queue(w, 'download', 'classify', T0);
				yield* w.r.tick;
				const [file] = yield* w.sql(`SELECT name, mime, size, key, field FROM sys_file`);
				expect(file).toEqual({
					name: 'file',
					mime: 'image/png',
					size: 1,
					key: 'k',
					field: 'classify'
				});
				const [run] = yield* w.sql(
					`SELECT state, output->>'mime' AS mime FROM sys_run WHERE id = 'download'`
				);
				expect(run).toEqual({ state: 'succeeded', mime: 'image/png' });
			})
	);
	it.effect('a download names who owns it', () =>
		Effect.gen(function* () {
			const w = yield* world(base, {
				classify: (_input, ctx) =>
					ctx.browser.download('https://a.test/clip.png', { for: 'nobody' })
			});
			yield* queue(w, 'unowned', 'classify', T0);
			yield* w.r.tick;
			expect(yield* w.sql(`SELECT count(*)::int AS files FROM sys_file`)).toEqual([{ files: 0 }]);
		})
	);
	it.effect('a turn no run will finish says so in its conversation', () =>
		Effect.gen(function* () {
			const w = yield* world(base);
			const agents = Context.get(w.context, Agents),
				conversation = yield* agents.start({ owner: randomUUID() });
			yield* agents.gaveUp([conversation]);
			expect(
				yield* w.sql(
					`SELECT role, meta->>'code' AS code FROM sys_message WHERE conversation = $1`,
					[conversation]
				)
			).toEqual([{ role: 'assistant', code: 'gaveUp' }]);
		})
	);
	// a host died: no watcher of this process is left, yet each end reaches the conversation that started it, once
	const until = (check: Effect.Effect<boolean, EngineError>) =>
		Effect.gen(function* () {
			for (let spin = 0; spin < 10_000 && !(yield* check); spin++) yield* Effect.yieldNow;
		});
	it.effect('a run an agent started that died with its host tells its conversation once', () =>
		Effect.gen(function* () {
			const w = yield* world(base);
			const agents = Context.get(w.context, Agents),
				runs = Context.get(w.context, Runs),
				conversation = yield* agents.start({ owner: randomUUID() });
			yield* w.db.write({
				text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, leases, started_at, trigger)
				VALUES ('orphan', 'classify', '{}'::jsonb, $1::timestamptz, 'manual', 0, 'running', 3, $1::timestamptz, $2::jsonb)`,
				params: [iso(T0), JSON.stringify({ kind: 'person', agent: { conversation } })]
			});
			const notes = w.sql(
				`SELECT text, state FROM sys_message WHERE conversation = $1 AND meta->>'run' = 'orphan'`,
				[conversation]
			);
			yield* runs.boot();
			yield* until(Effect.map(notes, (rows) => rows.length > 0));
			yield* runs.boot();
			yield* Effect.yieldNow;
			expect(yield* notes).toEqual([
				{
					text: '[run orphan failed] automation classify: The run lost its lease 3 times.',
					state: expect.any(String)
				}
			]);
		})
	);
	it.effect(
		"a copy of another environment stops that one's runs and conversations: nothing it inherited runs here",
		() =>
			Effect.gen(function* () {
				const w = yield* world(base);
				const agents = Context.get(w.context, Agents),
					runs = Context.get(w.context, Runs),
					conversation = yield* agents.start({ owner: randomUUID() });
				const running = (id: string) =>
					w.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, leases, started_at)
					VALUES ($1, 'classify', '{}'::jsonb, $2::timestamptz, 'manual', 0, 'running', 0, $2::timestamptz)`,
						params: [id, iso(T0)]
					});
				const state = (id: string) =>
					w.sql(`SELECT state, error->>'code' AS code FROM sys_run WHERE id = $1`, [id]);
				// live restarting, on the same branch or a new one, picks up its own work
				yield* runs.boot('acme/live');
				yield* running('own');
				yield* runs.boot('acme/live');
				expect(yield* state('own')).toEqual([{ state: 'queued', code: null }]);
				// a preview's copy of live leaves live's work to live
				yield* running('copied');
				yield* w.db.write({
					text: `UPDATE sys_conversation SET status = 'running' WHERE id = $1`,
					params: [conversation]
				});
				const idle = yield* agents.start({ owner: randomUUID() });
				yield* runs.boot('acme/preview-1');
				expect(yield* state('copied')).toEqual([{ state: 'stopped', code: 'copied' }]);
				const statuses = w.sql(`SELECT status FROM sys_conversation WHERE id IN ($1, $2)`, [
					conversation,
					idle
				]);
				expect(yield* statuses).toEqual([{ status: 'stopped' }, { status: 'stopped' }]);
				// a run the agent's browser started here names live's conversation: its end leaves a note and starts no turn
				yield* w.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, leases, started_at, trigger)
				VALUES ('tried', 'classify', '{}'::jsonb, $1::timestamptz, 'manual', 0, 'running', 3, $1::timestamptz, $2::jsonb)`,
					params: [iso(T0), JSON.stringify({ kind: 'person', agent: { conversation: idle } })]
				});
				const notes = w.sql(
					`SELECT state FROM sys_message WHERE conversation = $1 AND meta->>'run' = 'tried'`,
					[idle]
				);
				yield* runs.boot('acme/preview-1');
				yield* until(Effect.map(notes, (rows) => rows.length > 0));
				for (let spin = 0; spin < 100; spin++) yield* Effect.yieldNow;
				expect(yield* notes).toEqual([{ state: 'queued' }]);
				expect(yield* statuses).toEqual([{ status: 'stopped' }, { status: 'stopped' }]);
				expect(
					yield* w.sql(
						`SELECT id FROM sys_run WHERE automation = 'agent.turn' AND state IN ('queued', 'running')`
					)
				).toEqual([]);
			})
	);
	it.effect('a sub-agent whose turn died with its host reports to its parent', () =>
		Effect.gen(function* () {
			const w = yield* world(base);
			const agents = Context.get(w.context, Agents),
				owner = randomUUID(),
				parent = yield* agents.start({ owner }),
				child = yield* agents.start({ owner, parent, title: 'Count quotes' });
			yield* agents.gaveUp([child]);
			const reports = yield* w.sql(
				`SELECT text FROM sys_message WHERE conversation = $1 AND meta->>'tag' = 'report' AND meta->>'conversation' = $2`,
				[parent, child]
			);
			expect(reports).toHaveLength(1);
			expect(String(reports[0]?.['text'])).toMatch(
				new RegExp(
					`^<task id="${child}" state="error">\n<summary>Background task failed: Count quotes</summary>\n<task_error>\n`
				)
			);
		})
	);
});

describe('lost leases', () => {
	it.effect('a dropped run reruns from the start at most 3 times, then fails lost_lease', () =>
		Effect.gen(function* () {
			let starts = 0,
				entered = yield* Deferred.make<void>();
			const w = yield* world(base, {
				classify: () =>
					Effect.gen(function* () {
						starts++;
						yield* Deferred.succeed(entered, undefined);
						return yield* Effect.never;
					})
			});
			yield* queue(w, 'dropped', 'classify', T0);
			for (let drop = 1; drop <= 4; drop++) {
				const ticking = yield* Effect.forkChild(w.r.tick);
				yield* Deferred.await(entered);
				entered = yield* Deferred.make<void>();
				// the process dies: its fiber ends, it writes nothing, and the next boot finds the run still running
				yield* Fiber.interrupt(ticking);
				yield* w.db.write({
					text: `UPDATE sys_run SET error = NULL WHERE id = 'dropped'`,
					params: []
				});
				yield* w.r.boot();
				expect(starts).toBe(drop);
			}
			expect(
				yield* w.sql(
					`SELECT state, attempts, leases, error->>'code' AS code FROM sys_run WHERE id = 'dropped'`
				)
			).toEqual([{ state: 'failed', attempts: 4, leases: 4, code: 'lost_lease' }]);
		})
	);
	it.effect('a close that interrupts a run costs it no lease, however often it comes', () =>
		Effect.gen(function* () {
			let entered = yield* Deferred.make<void>();
			const w = yield* world(base, {
				classify: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
			});
			yield* queue(w, 'closed', 'classify', T0);
			for (let close = 1; close <= 5; close++) {
				const ticking = yield* Effect.forkChild(w.r.tick);
				yield* Deferred.await(entered);
				entered = yield* Deferred.make<void>();
				yield* Fiber.interrupt(ticking);
				yield* w.r.boot();
			}
			expect(
				yield* w.sql(`SELECT state, attempts, leases, error FROM sys_run WHERE id = 'closed'`)
			).toEqual([{ state: 'queued', attempts: 5, leases: 0, error: null }]);
		})
	);
	it.effect('a parked generation starts no run and waits for the one running', () =>
		Effect.gen(function* () {
			const entered = yield* Deferred.make<void>(),
				release = yield* Deferred.make<void>();
			const w = yield* world(base, {
				classify: () =>
					Deferred.succeed(entered, undefined).pipe(
						Effect.andThen(Deferred.await(release)),
						Effect.as({ ok: true })
					)
			});
			yield* queue(w, 'running', 'classify', T0);
			yield* Effect.forkChild(w.r.tick);
			yield* Deferred.await(entered);
			const parked = yield* Deferred.make<void>();
			yield* w.r.park.pipe(Effect.andThen(Deferred.succeed(parked, undefined)), Effect.forkChild);
			yield* Effect.yieldNow;
			expect(yield* Deferred.isDone(parked)).toBe(false);
			yield* Deferred.succeed(release, undefined);
			yield* Deferred.await(parked);
			yield* queue(w, 'held', 'classify', T0);
			yield* w.r.tick;
			expect(yield* w.sql(`SELECT state FROM sys_run WHERE id = 'held'`)).toEqual([
				{ state: 'queued' }
			]);
			// the wake comes back soon, to land on the next generation
			expect(shared.next).toBe(T0 + 5_000);
		})
	);
});

describe('work someone not signed in caused', () => {
	const caused = (w: World, id: string, due: number, visitor: boolean, input: Json = {}) =>
		w.db.write({
			text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, trigger)
			VALUES ($1, 'classify', $2::jsonb, $3::timestamptz, 'schedule', 0, $4::jsonb)`,
			params: [
				id,
				JSON.stringify(input),
				iso(due),
				JSON.stringify({
					kind: 'system',
					cause: 'schedule',
					key: null,
					at: iso(due),
					...(visitor ? { visitor } : {})
				})
			]
		});
	it.effect('runs after every other due run, however long it has waited', () =>
		Effect.gen(function* () {
			const w = yield* world(base, { classify: () => Effect.void });
			yield* caused(w, 'stranger', T0 - 60_000, true);
			yield* caused(w, 'first', T0 - 2_000, false);
			yield* caused(w, 'second', T0 - 1_000, false);
			yield* w.r.tick;
			expect(w.calls.map((call) => call.ctx.run?.id)).toEqual(['first', 'second', 'stranger']);
		})
	);
	it.effect('hands its mark to what it writes and schedules', () =>
		Effect.gen(function* () {
			for (const visitor of [true, false]) {
				const w = yield* world(base, {
					classify: (input, ctx) =>
						Predicate.hasProperty(input, 'more')
							? ctx
									.act({ 'quotes.create': [{ title: 'asked for' }] })
									.pipe(Effect.andThen(ctx.schedule('classify', {})))
							: Effect.void,
					'quotes.effect.create': () => Effect.void
				});
				yield* caused(w, 'cause', T0, visitor, { more: true });
				yield* w.r.tick;
				yield* w.until(T0);
				const mark = visitor ? true : null;
				expect(
					yield* w.sql(
						`SELECT automation, state, trigger->'visitor' AS visitor FROM sys_run WHERE id <> 'cause' ORDER BY automation`
					)
				).toEqual([
					{ automation: 'classify', state: 'succeeded', visitor: mark },
					{ automation: 'quotes.effect.create', state: 'succeeded', visitor: mark }
				]);
			}
		})
	);
});

/** The effect's selected writer-visible row is still a proper observed target. */
const EffectRow = Schema.Struct({ id: Schema.String, revision: Schema.Number });
const EffectImages = Schema.Array(
	Schema.Struct({
		before: Schema.NullOr(EffectRow),
		set: Schema.Record(Schema.String, Schema.Json),
		after: Schema.NullOr(EffectRow)
	})
);
const effectTargets = (input: Json) =>
	Schema.decodeUnknownSync(EffectImages)(input).map((change) => {
		const row = change.after ?? change.before;
		if (row === null) throw new Error('An effect must carry a stored row image.');
		return row;
	});
describe('model effects and starts', () => {
	it.effect(
		'each committed verb queues one effect run as its writer, due at its commit, its rows the writer’s view query; its schedule needs no start grant and records the effect as its trigger; a write that changes nothing queues none; a manual start keeps its rows',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					// an effect answers nothing: its images are read from the recorded call
					'quotes.effect.create': () => Effect.void,
					'quotes.effect.update': () => Effect.void,
					// code schedules without a start grant: the clerk may not start `classify`, its effect may
					'quotes.effect.delete': (_, ctx) => Effect.asVoid(ctx.schedule('classify', {})),
					classify: () => Effect.void,
					review: (input) => Effect.succeed(input)
				});
				// a manual start: its authored rows reach the body intact
				const manual: Json = {
					model: 'quotes',
					rows: [
						{ id: 'supplied-row', title: 'Authored title', status: 'sent', note: 'Authored data' }
					]
				};
				const run = randomUUID();
				expect(
					yield* Context.get(w.context, Callables).start({
						automation: 'review',
						runs: [{ id: run, input: manual }],
						authority: yield* w.e.authority(member(['limited'])),
						bindings: { now: iso(T0), today: '2026-09-25', tz: 'UTC' }
					})
				).toMatchObject({ kind: 'committed' });
				expect(w.calls).toEqual([]);
				expect(yield* w.sql('SELECT state, cause FROM sys_run WHERE id = $1', [run])).toEqual([
					{ state: 'queued', cause: 'start' }
				]);
				yield* w.until(T0);
				expect(w.calls.map((call) => ({ target: call.target, input: call.input }))).toEqual([
					{ target: 'review', input: manual }
				]);

				// the clerk writes; each effect runs as the clerk, due at its exact commit
				const clerk = member(['clerk']);
				const as = (verb: Verb, input: Json) =>
					Effect.gen(function* () {
						return (yield* w.e.acts(
							one_act({
								model: 'quotes',
								verb,
								input,
								key: randomUUID(),
								issuedAt: iso(w.clock.ms),
								authority: yield* w.e.authority(clerk),
								bindings: { now: iso(w.clock.ms), today: '2026-09-25', tz: 'UTC' },
								invocationId: randomUUID()
							})
						)).outcome;
					});
				const at = T0 + 6 * 60000;
				yield* setNow(w, at + 17000);
				const created = yield* as('create', [{ title: 'a' }, { title: 'c' }]);
				if (
					created.kind !== 'committed' ||
					created.records[0] === undefined ||
					created.records[1] === undefined
				)
					throw new Error('Missing quotes');
				const first = created.records[0].id,
					second = created.records[1].id;
				yield* setNow(w, at + 23000);
				yield* as('update', [{ target: first, set: { title: 'b' } }]);
				yield* as('update', [{ target: first, set: { title: 'b' } }]); // nothing changes: no run
				yield* as('delete', [{ target: first }]);
				const woken = w.wakes.length;
				yield* w.until(at + 60000);
				expect([...new Set(w.wakes.slice(woken))]).toEqual([at + 23000]);
				const effects = w.calls.filter((c) => c.kind === 'effect');
				expect(effects.map((c) => c.target).sort()).toEqual([
					'quotes.effect.create',
					'quotes.effect.delete',
					'quotes.effect.update'
				]);
				const input = (verb: string) =>
					effects.find((c) => c.target === `quotes.effect.${verb}`)?.input;
				// one bulk run per committed batch, each image only the fields the clerk's `titles` output reads, with the
				// stamps every read carries: when and by whom the row was made and last written
				const stamped = (updated: number) => ({
					created_at: iso(at + 17000),
					created_by: expect.any(String),
					updated_at: iso(updated),
					updated_by: expect.any(String)
				});
				const made = { ...stamped(at + 17000), id: first, revision: 1, title: 'a' };
				const changed = { ...stamped(at + 23000), id: first, revision: 2, title: 'b' };
				expect(input('create')).toEqual(
					[made, { ...stamped(at + 17000), id: second, revision: 1, title: 'c' }]
						.sort((x, y) => x.id.localeCompare(y.id))
						.map((after) => ({
							before: null,
							set: expect.objectContaining({ title: after.title }),
							after
						}))
				);
				expect(input('update')).toEqual([
					{
						before: made,
						set: expect.objectContaining({ title: 'b' }),
						after: changed
					}
				]);
				expect(input('delete')).toEqual([
					{
						before: changed,
						set: {},
						after: null
					}
				]);
				// what the writer sent is never the write's own stamps
				for (const effect of effects) {
					const changes = Schema.decodeUnknownSync(EffectImages)(effect.input);
					expect(
						changes
							.flatMap((change) => Object.keys(change.set))
							.every((field) => ['id', 'revision', 'title'].includes(field))
					).toBe(true);
				}
				expect(effects.every((c) => canonical(c.ctx.actor) === canonical(clerk.actor))).toBe(true);
				expect(
					yield* w.sql(
						`SELECT automation, state, cause, depth, actor, starter->'policies' AS policies FROM sys_run WHERE cause = 'effect' ORDER BY due_at, automation`
					)
				).toEqual(
					['quotes.effect.create', 'quotes.effect.delete', 'quotes.effect.update'].map(
						(automation) => ({
							automation,
							state: 'succeeded',
							cause: 'effect',
							depth: 0,
							actor: `member:${clerk.actor.kind === 'member' ? clerk.actor.id : ''}`,
							policies: ['clerk']
						})
					)
				);
				// the scheduled run is the system holding `ops`; its trigger is the effect after the clerk's delete
				const classify = w.calls.find((c) => c.target === 'classify');
				expect(classify?.ctx.actor).toEqual({
					kind: 'system',
					run: expect.any(String),
					by: { automation: 'classify' }
				});
				expect(classify?.ctx.run?.trigger).toEqual({
					kind: 'system',
					cause: 'effect',
					model: 'quotes',
					verb: 'delete',
					records: [first],
					by: { automation: 'quotes.effect.delete', run: expect.any(String) }
				});
				expect(
					yield* w.sql(`SELECT state, cause FROM sys_run WHERE automation = 'classify'`)
				).toEqual([{ state: 'succeeded', cause: 'schedule' }]);
			})
	);
	it.effect(
		'an effect retries a transient failure; a write that would run effects past the chain depth is refused; an automation run’s write runs its effect as that run',
		() =>
			Effect.gen(function* () {
				let failures = 1;
				const w = yield* world(base, {
					'quotes.effect.create': (input, ctx) =>
						Effect.gen(function* () {
							if (failures-- > 0)
								return yield* Effect.fail(FuselageError.make('upstream', 'guest', '502'));
							for (const target of effectTargets(input))
								yield* ctx.act({ 'quotes.update': [{ target, set: { title: 'loop 0' } }] });
						}),
					'quotes.effect.update': (input, ctx) =>
						Effect.gen(function* () {
							for (const target of effectTargets(input))
								yield* ctx.act({
									'quotes.update': [{ target, set: { title: `loop ${randomUUID()}` } }]
								});
						}),
					classify: (_, ctx) => ctx.act({ 'quotes.create': [{ title: 'by a run' }] })
				});
				yield* w.act('quotes', 'create', [{ title: 'start' }]);
				yield* w.until(T0 + 10 * 60000);
				expect(
					yield* w.sql(
						`SELECT attempts, state FROM sys_run WHERE automation = 'quotes.effect.create'`
					)
				).toEqual([{ attempts: 2, state: 'succeeded' }]);
				const chain = yield* w.sql(
					`SELECT depth, state, error->>'code' AS code FROM sys_run WHERE automation = 'quotes.effect.update' ORDER BY depth`
				);
				// the deepest effect's write would run its effect one past the chain depth: refused whole, so nothing it wrote
				// commits and no failed run stands in for the effect
				expect(chain.map((r) => r['depth'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
				expect(chain.slice(0, 7).every((r) => r['state'] === 'succeeded')).toBe(true);
				expect(chain[7]).toMatchObject({ depth: 8, state: 'failed' });

				yield* w.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('classify-run', 'classify', '{}', $1::timestamptz, 'start', 0)`,
					params: [iso(w.clock.ms)]
				});
				yield* w.r.boot();
				yield* w.until(w.clock.ms + 60000);
				expect(
					yield* w.sql(
						`SELECT depth, actor, starter->'actor'->'by' AS by, starter->'policies' AS policies FROM sys_run WHERE automation = 'quotes.effect.create' AND actor = 'system:classify-run'`
					)
				).toEqual([
					{
						depth: 1,
						actor: 'system:classify-run',
						by: { automation: 'classify' },
						policies: ['ops']
					}
				]);
			})
	);
});

describe('a run is the system holding its policies; its trigger records who started it', () => {
	it.effect(
		'an effect-scheduled, a manual and an unattributed run record their trigger; none lends the run its starter, so a requestor-scoped grant matches nothing; code schedules without a start grant',
		() =>
			Effect.gen(function* () {
				const quote = (input: Json) => {
					const selected = Schema.decodeUnknownSync(
						Schema.Struct({ quote: Schema.String, revision: Schema.Number })
					)(input);
					return { id: selected.quote, revision: selected.revision };
				};
				const w = yield* world(base, {
					// the writer holds no start grant: its effect's code schedules all the same
					'quotes.effect.create': (input, ctx) =>
						Effect.forEach(
							effectTargets(input),
							(row) => ctx.schedule('retitle', { quote: row.id, revision: row.revision }),
							{ discard: true }
						),
					'quotes.effect.update': () => Effect.void,
					retitle: (input, ctx) =>
						ctx.act({ 'quotes.update': [{ target: quote(input), set: { title: 'retitled' } }] })
				});
				const writer = member(['writer']),
					starter = member(['starter']);
				const bindings = { now: iso(T0), today: '2026-09-25', tz: 'UTC' };
				const created = yield* w.e.acts(
					one_act({
						model: 'quotes',
						verb: 'create',
						input: [{ title: 'mine' }],
						key: randomUUID(),
						issuedAt: iso(T0),
						authority: yield* w.e.authority(writer),
						bindings,
						invocationId: randomUUID()
					})
				);
				if (created.outcome.kind !== 'committed') throw new Error('Missing quote');
				const selected = created.outcome.records[0];
				if (selected === undefined) throw new Error('Missing quote identity');
				const id = selected.id,
					revision = selected.revision;
				yield* w.until(T0 + 60000);
				const start = (holder: Holder, run: string) =>
					Effect.gen(function* () {
						return yield* Context.get(w.context, Callables).start({
							automation: 'retitle',
							runs: [{ id: run, input: { quote: id, revision } }],
							authority: yield* w.e.authority(holder),
							bindings,
							agent: { conversation: 'c1' }
						});
					});
				// a manual start needs the grant on the starter's policy
				expect(yield* start(writer, randomUUID())).toMatchObject({
					kind: 'refused',
					code: 'forbidden'
				});
				const manual = randomUUID();
				expect(yield* start(starter, manual)).toMatchObject({ kind: 'committed' });
				// a run queued before triggers were recorded reads as an unattributed schedule
				yield* w.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('orphan', 'retitle', $1::jsonb, $2::timestamptz, 'schedule', 0)`,
					params: [{ quote: id, revision }, iso(T0)]
				});
				yield* w.r.boot();
				yield* w.until(T0 + 2 * 60000);
				const runs = w.calls.filter((c) => c.target === 'retitle');
				// every run is the system identity, whoever triggered it
				expect(runs.map((c) => c.ctx.actor.kind)).toEqual(['system', 'system', 'system']);
				expect(runs.map((c) => c.ctx.run?.trigger)).toEqual([
					{
						kind: 'system',
						cause: 'effect',
						model: 'quotes',
						verb: 'create',
						records: [id],
						by: { automation: 'quotes.effect.create', run: expect.any(String) }
					},
					{ kind: 'person', actor: starter.actor, agent: { conversation: 'c1' } },
					{ kind: 'system', cause: 'schedule', key: null, at: expect.any(String) }
				]);
				const listed = yield* w.r.view(yield* w.e.authority(starter), manual);
				expect(listed._tag === 'Some' ? listed.value.trigger : null).toEqual({
					kind: 'person',
					ref: expect.stringMatching(/^member:/),
					name: expect.any(String),
					agent: { conversation: 'c1' }
				});
				expect(
					yield* w.sql(
						`SELECT cause, state, error->>'code' AS code, trigger->>'kind' AS kind FROM sys_run WHERE automation = 'retitle' ORDER BY cause DESC, id = 'orphan'`
					)
				).toEqual([
					{ cause: 'start', state: 'failed', code: 'not_found', kind: 'person' },
					{ cause: 'schedule', state: 'failed', code: 'not_found', kind: 'system' },
					{ cause: 'schedule', state: 'failed', code: 'not_found', kind: null }
				]);
				expect(yield* w.sql('SELECT title FROM quotes')).toEqual([{ title: 'mine' }]);
			})
	);
});

describe('re-queues, attempts and notices', () => {
	it.effect(
		'a same-key re-queue replaces and its chain ends; only a Transient failure retries the same run from the start, a bug never; a notice resolves its holders once across retries, and one to no one is refused or reported',
		() =>
			Effect.gen(function* () {
				let left = 1,
					refused: unknown;
				const w = yield* world(base, {
					classify: (_, ctx) =>
						Effect.gen(function* () {
							if (left === 1) {
								refused = yield* ctx.notify({ to: [], title: 'nowhere' }).pipe(
									Effect.as('sent'),
									Effect.catch((error) => Effect.succeed(error.code))
								);
								yield* ctx.notify({ to: [{ team: 'nobody' }], title: 'unheard' });
							}
							if (left-- <= 0) return;
							for (let i = 0; i < 2; i++)
								yield* ctx.schedule(
									'classify',
									{},
									{
										at: new Date(Date.parse(ctx.now) + 60_000).toISOString(),
										key: 'classify_retry'
									}
								);
						}),
					flaky: (input, ctx) =>
						Effect.gen(function* () {
							if (Predicate.hasProperty(input, 'bug'))
								return yield* Effect.fail(FuselageError.make('guest_error', 'guest', 'bug'));
							yield* ctx.act({ 'quotes.create': [{ title: 'once' }] });
							yield* ctx.notify({
								to: [{ policy: 'ops' }, { team: 'ops' }, { user: 'holder' }],
								title: 'For ops',
								once: 'source-policy-notice'
							});
							if (ctx.attempt !== 3)
								return yield* Effect.fail(FuselageError.make('upstream', 'guest', '502'));
							return 'done';
						})
				});
				yield* w.db.write({
					// holder resolution itself is team-access's; here the notice is sent once across retries
					text: `INSERT INTO sys_user(id,name,team,active,kind) VALUES ('holder','Holder','ops',true,'staff')`,
					params: []
				});
				yield* w.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('bug', 'flaky', '{"bug":true}', $1::timestamptz, 'schedule', 0)`,
					params: [iso(T0)]
				});
				// a seed pack's `start` runs, queued as its load queues them
				yield* w.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) SELECT gen_random_uuid(), a, '{}', $1::timestamptz, 'start', 0 FROM unnest(ARRAY['classify', 'flaky']) a`,
					params: [iso(T0)]
				});
				yield* w.r.boot();
				// flaky's retries back off 1 then 2 minutes (jittered) and classify re-queues by the minute: ten minutes hold them all
				yield* w.until(T0 + 10 * 60000);
				// classify's re-queues land on their exact minute (flaky's retries are jittered backoffs)
				expect(
					yield* w.sql(
						`SELECT state, due_at::text AS due FROM sys_run WHERE automation = 'classify' ORDER BY due_at`
					)
				).toEqual(
					[T0, T0 + 60000].map((ms) => ({
						state: 'succeeded',
						due: iso(ms).replace('T', ' ').replace('.000Z', '+00')
					}))
				);
				expect(refused).toBe('invalid_input');
				expect(
					yield* w.sql(
						`SELECT results->0->'warnings' AS warnings FROM sys_run WHERE automation = 'classify' ORDER BY due_at LIMIT 1`
					)
				).toEqual([{ warnings: [`notify: 'unheard' reached no member`] }]);
				expect(
					yield* w.sql(
						`SELECT state, attempts, output, jsonb_array_length(results) AS results FROM sys_run WHERE automation = 'flaky' AND id <> 'bug'`
					)
				).toEqual([{ state: 'succeeded', attempts: 3, output: 'done', results: 3 }]);
				expect(
					yield* w.sql(
						`SELECT state, attempts, error->>'code' AS code FROM sys_run WHERE id = 'bug'`
					)
				).toEqual([{ state: 'failed', attempts: 1, code: 'guest_error' }]);
				expect(yield* w.sql(`SELECT count(*)::int AS n FROM quotes WHERE title = 'once'`)).toEqual([
					{ n: 1 }
				]);
				expect(yield* w.sql('SELECT member,title FROM sys_notification')).toEqual([
					{ member: 'holder', title: 'For ops' }
				]);
			})
	);
	it.effect(
		'a model effect that fails for good is told to administrators as a failed automation is, by its model and verb',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					'quotes.effect.create': () =>
						Effect.fail(FuselageError.make('guest_error', 'guest', 'The effect broke'))
				});
				// the kit's writer is an administrator on file
				expect((yield* w.act('quotes', 'create', [{ title: 'kept' }])).kind).toBe('committed');
				yield* w.until(T0 + 60_000);
				expect(
					yield* w.sql(`SELECT state FROM sys_run WHERE automation = 'quotes.effect.create'`)
				).toEqual([{ state: 'failed' }]);
				expect(yield* w.sql('SELECT title, body FROM sys_notification')).toEqual([
					{ title: 'Automation failed: quotes.effect.create', body: 'The effect broke' }
				]);
			})
	);
	it.effect('a large notice batch commits as bounded statements of one transaction', () =>
		Effect.gen(function* () {
			const w = yield* world(base, {
				classify: (_input, ctx) =>
					// one notice past two full statements (1,000 rows each)
					ctx.notify(
						Array.from({ length: 2_001 }, (_, i) => ({
							to: [{ user: 'bulk_holder' }],
							title: `bulk ${i}`
						}))
					)
			});
			yield* w.db.write({
				text: `INSERT INTO sys_user(id,name,active,kind) VALUES ('bulk_holder','Holder',true,'staff')`,
				params: []
			});
			yield* w.db.write({
				text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES ('bulk', 'classify', '{}', $1::timestamptz, 'start', 0)`,
				params: [iso(T0)]
			});
			w.statements.length = 0;
			yield* w.r.boot();
			yield* w.until(T0 + 60000);
			expect(
				w.statements.filter((statement) => statement.text.includes('INSERT INTO sys_notification'))
			).toHaveLength(3);
			expect(
				yield* w.sql(
					`SELECT count(*)::int AS notices, count(DISTINCT xmin::text)::int AS transactions FROM sys_notification WHERE member = 'bulk_holder'`
				)
			).toEqual([{ notices: 2_001, transactions: 1 }]);
		})
	);
});

describe('run visibility', () => {
	it.effect(
		'a run is readable in full by holders and admins; its causing actor sees status and error code only',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					'quotes.effect.update': () =>
						Effect.fail(FuselageError.make('guest_error', 'guest', 'secret detail'))
				});
				const holder = member(['ops']);
				if (holder.actor.kind !== 'member') throw new Error('Expected a member actor');
				const as = (verb: Verb, input: Json) =>
					Effect.gen(function* () {
						return (yield* w.e.acts(
							one_act({
								model: 'quotes',
								verb,
								input,
								key: randomUUID(),
								issuedAt: iso(T0),
								authority: yield* w.e.authority(holder),
								bindings: { now: iso(T0), today: '2026-09-25', tz: 'UTC' },
								invocationId: randomUUID()
							})
						)).outcome;
					});
				const created = yield* as('create', [{ title: 'x', status: 'draft' }]);
				if (created.kind !== 'committed' || created.records[0] === undefined)
					throw new Error('Missing created quote');
				const id = created.records[0].id;
				yield* as('update', [{ target: id, set: { status: 'sent' } }]);
				yield* w.until(T0);
				const [run] = yield* w.sql(
					`SELECT id FROM sys_run WHERE automation = 'quotes.effect.update'`
				);
				if (run === undefined) throw new Error('Missing updated effect run');
				const runId = String(run['id']);
				const seen = Option.getOrNull(yield* w.r.view(yield* w.e.authority(holder), runId));
				expect(seen).toEqual(
					expect.objectContaining({ status: 'failed', error: { code: 'guest_error' } })
				);
				expect(seen).not.toHaveProperty('input');
				const other = yield* w.e.authority({
					...holder,
					actor: { ...holder.actor, id: randomUUID() }
				});
				expect(Option.getOrNull(yield* w.r.view(other, runId))).toBeNull();
				const admin = yield* w.e.authority({
					...holder,
					actor: { ...holder.actor, id: randomUUID(), admin: true },
					admin: true
				});
				expect(Option.getOrNull(yield* w.r.view(admin, runId))).toMatchObject({
					error: { code: 'guest_error', message: 'secret detail' },
					input: { ids: [id] }
				});
			})
	);
});

describe('lanes', () => {
	it.effect('one claim admits an automation’s declared concurrency at once; the rest wait', () =>
		Effect.gen(function* () {
			const full = yield* Deferred.make<void>(),
				release = yield* Deferred.make<void>();
			let running = 0,
				most = 0;
			const w = yield* world(base, {
				wide: () =>
					Effect.gen(function* () {
						most = Math.max(most, ++running);
						if (running === 64) yield* Deferred.succeed(full, undefined);
						yield* Deferred.await(release);
						running -= 1;
						return { done: true };
					})
			});
			for (let at = 0; at < 66; at++) yield* queue(w, `run-${at}`, 'wide', T0 - 20_000 + at);
			const ticking = yield* Effect.forkChild(w.r.tick);
			yield* Deferred.await(full);
			expect(
				yield* w.sql(
					`SELECT state, count(*)::int AS n FROM sys_run WHERE automation = 'wide' GROUP BY state ORDER BY state`
				)
			).toEqual([
				{ state: 'queued', n: 2 },
				{ state: 'running', n: 64 }
			]);
			// one claim took all sixty-four: no claim per lane
			expect(
				w.statements.filter((x) => x.text.includes('row_number() OVER (PARTITION BY q.automation'))
					.length
			).toBe(1);
			yield* Deferred.succeed(release, undefined);
			yield* Fiber.join(ticking);
			expect(most).toBe(64);
		})
	);
	it.effect(
		'a claim takes stored input up to its bound past its first run and claims again at once: big runs still start side by side',
		() =>
			Effect.gen(function* () {
				const all = yield* Deferred.make<void>(),
					release = yield* Deferred.make<void>();
				let running = 0;
				const w = yield* world(base, {
					wide: () =>
						Effect.gen(function* () {
							if (++running === 3) yield* Deferred.succeed(all, undefined);
							yield* Deferred.await(release);
						})
				});
				// 1.6 MB of hex each, which no compression shrinks under the 1 MiB bound
				for (let at = 0; at < 3; at++)
					yield* w.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
					VALUES ($1, 'wide', jsonb_build_object('blob', (SELECT string_agg(md5($1 || i), '') FROM generate_series(1, 50000) i)), $2::timestamptz, 'schedule', 0)`,
						params: [`big-${at}`, iso(T0 - 20_000 + at)]
					});
				const ticking = yield* Effect.forkChild(w.r.tick);
				yield* Deferred.await(all);
				expect(
					w.statements.filter((x) =>
						x.text.includes('row_number() OVER (PARTITION BY q.automation')
					).length
				).toBe(3);
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(ticking);
				expect(
					yield* w.sql(
						`SELECT state, count(*)::int AS n FROM sys_run WHERE automation = 'wide' GROUP BY state`
					)
				).toEqual([{ state: 'succeeded', n: 3 }]);
			})
	);
	it.effect(
		'a long automation never holds a triage or another automation, while its own runs stay one at a time; declared concurrency admits two and drains the rest',
		() =>
			Effect.gen(function* () {
				const triaged = yield* Deferred.make<void>(),
					flakyStarted = yield* Deferred.make<void>(),
					entered = yield* Deferred.make<void>(),
					release = yield* Deferred.make<void>();
				let running = 0,
					most = 0,
					pairs = 0,
					mostPairs = 0;
				/** `classify` holds until the triage and `flaky` have run: run one after the other, the tick never ends. */
				const w = yield* world(
					base,
					{
						classify: () =>
							Effect.gen(function* () {
								most = Math.max(most, ++running);
								yield* Deferred.await(triaged);
								yield* Deferred.await(flakyStarted);
								running -= 1;
								return { done: true };
							}),
						flaky: () => Deferred.succeed(flakyStarted, undefined).pipe(Effect.as({ done: true })),
						pair: () =>
							Effect.gen(function* () {
								mostPairs = Math.max(mostPairs, ++pairs);
								if (pairs === 2) yield* Deferred.succeed(entered, undefined);
								yield* Deferred.await(release);
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										pairs -= 1;
									})
								)
							)
					},
					{
						platform: {
							'agent.triage': () =>
								Deferred.succeed(triaged, undefined).pipe(Effect.as({ decided: true }))
						}
					}
				);
				yield* queue(w, 'c1', 'classify', T0 - 3000); // claimed first
				yield* queue(w, 'c2', 'classify', T0 - 2000);
				yield* queue(w, 'f', 'flaky', T0 - 1000);
				yield* queue(w, 't', 'agent.triage', T0);
				yield* w.r.tick;
				expect(yield* w.sql(`SELECT id, state FROM sys_run ORDER BY due_at`)).toEqual([
					{ id: 'c1', state: 'succeeded' },
					{ id: 'c2', state: 'succeeded' },
					{ id: 'f', state: 'succeeded' },
					{ id: 't', state: 'succeeded' }
				]);
				expect(most).toBe(1);

				const pairRuns = `SELECT id, state, attempts FROM sys_run WHERE automation = 'pair' ORDER BY due_at`;
				for (const [id, due] of [
					['first', T0 - 3000],
					['second', T0 - 2000],
					['third', T0 - 1000]
				] satisfies [string, number][])
					yield* queue(w, id, 'pair', due);
				const ticking = yield* Effect.forkChild(w.r.tick);
				yield* Deferred.await(entered);
				expect(yield* w.sql(pairRuns)).toEqual([
					{ id: 'first', state: 'running', attempts: 1 },
					{ id: 'second', state: 'running', attempts: 1 },
					{ id: 'third', state: 'queued', attempts: 0 }
				]);
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(ticking);
				expect(yield* w.sql(pairRuns)).toEqual([
					{ id: 'first', state: 'succeeded', attempts: 1 },
					{ id: 'second', state: 'succeeded', attempts: 1 },
					{ id: 'third', state: 'succeeded', attempts: 1 }
				]);
				expect(mostPairs).toBe(2);
				expect(pairs).toBe(0);
			})
	);
});

describe('leases, settles, keys and wakes', () => {
	const done = () => Effect.succeed({ done: true });
	const running = (w: World, id: string, started: number) =>
		w.db.write({
			text: `UPDATE sys_run SET state = 'running', attempts = 1, started_at = $2::timestamptz WHERE id = $1`,
			params: [id, iso(started)]
		});
	it.effect(
		'a run stuck running past its lease goes back to the queue at the next claim and runs, at the cost of one lease',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, { classify: done });
				yield* queue(w, 'stuck', 'classify', T0 - RUN_LEASE_MS - 60_000);
				yield* running(w, 'stuck', T0 - RUN_LEASE_MS - 1);
				yield* w.r.tick;
				expect(yield* w.sql(`SELECT state, leases FROM sys_run WHERE id = 'stuck'`)).toEqual([
					{ state: 'queued', leases: 1 }
				]);
				expect(shared.next).toBe(T0);
				yield* w.until(T0);
				expect(
					yield* w.sql(`SELECT state, attempts, leases FROM sys_run WHERE id = 'stuck'`)
				).toEqual([{ state: 'succeeded', attempts: 2, leases: 1 }]);
			})
	);
	it.effect(
		'a due run behind one its automation still runs wakes at that run’s lease, never at once',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, { classify: done });
				yield* queue(w, 'ahead', 'classify', T0 - 2000);
				yield* queue(w, 'behind', 'classify', T0 - 1000);
				yield* running(w, 'ahead', T0);
				yield* w.r.tick;
				expect(yield* w.sql(`SELECT state FROM sys_run WHERE id = 'behind'`)).toEqual([
					{ state: 'queued' }
				]);
				expect(shared.next).toBe(T0 + RUN_LEASE_MS);
			})
	);
	it.effect('a settle the database fails is retried until it lands', () =>
		Effect.gen(function* () {
			const w = yield* world(base, { classify: done });
			yield* queue(w, 'settles', 'classify', T0);
			let failures = 2;
			shared.fail = (text) => text.includes('results = s.results') && failures-- > 0;
			const ticking = yield* Effect.forkChild(w.r.tick);
			const clock = yield* Effect.forkChild(
				Effect.forever(
					TestClock.adjust('1 second').pipe(
						Effect.andThen(
							Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
						)
					)
				)
			);
			yield* Fiber.join(ticking);
			yield* Fiber.interrupt(clock);
			expect(failures).toBeLessThan(0);
			expect(yield* w.sql(`SELECT state FROM sys_run WHERE id = 'settles'`)).toEqual([
				{ state: 'succeeded' }
			]);
		})
	);
	it.effect(
		'only the attempt that runs settles its row: one its lease handed on stays as the later attempt left it',
		() =>
			Effect.gen(function* () {
				const entered = yield* Deferred.make<void>(),
					release = yield* Deferred.make<void>();
				const w = yield* world(base, {
					classify: () =>
						Deferred.succeed(entered, undefined).pipe(
							Effect.andThen(Deferred.await(release)),
							Effect.as({ done: true })
						)
				});
				yield* queue(w, 'handed', 'classify', T0);
				const ticking = yield* Effect.forkChild(w.r.tick);
				yield* Deferred.await(entered);
				yield* w.db.write({
					text: `UPDATE sys_run SET attempts = attempts + 1 WHERE id = 'handed'`,
					params: []
				});
				yield* Deferred.succeed(release, undefined);
				yield* Fiber.join(ticking);
				expect(
					yield* w.sql(`SELECT state, attempts, results FROM sys_run WHERE id = 'handed'`)
				).toEqual([{ state: 'running', attempts: 2, results: [] }]);
			})
	);
	it.effect(
		'a retried run’s act answers from the commit its first attempt made, never writing again',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					flaky: (_, ctx) =>
						Effect.gen(function* () {
							yield* ctx.act({ 'quotes.create': [{ title: 'once' }] });
							if (ctx.attempt === 1)
								return yield* Effect.fail(FuselageError.make('upstream', 'guest', '502'));
							return 'done';
						})
				});
				yield* queue(w, 'twice', 'flaky', T0);
				yield* w.r.tick;
				yield* w.until(T0 + 10 * 60_000);
				expect(yield* w.sql(`SELECT state, attempts FROM sys_run WHERE id = 'twice'`)).toEqual([
					{ state: 'succeeded', attempts: 2 }
				]);
				expect(yield* w.sql(`SELECT count(*)::int AS n FROM quotes WHERE title = 'once'`)).toEqual([
					{ n: 1 }
				]);
			})
	);
	it.effect(
		'a job that schedules itself once more under its key, with no time, continues at its own depth for every link',
		() =>
			Effect.gen(function* () {
				let left = 10;
				const w = yield* world(base, {
					classify: (_, ctx) =>
						--left > 0 ? ctx.schedule('classify', { left }, { key: 'backlog' }) : Effect.void
				});
				yield* queue(w, 'loop', 'classify', T0);
				yield* w.r.tick;
				yield* w.until(T0 + 60_000);
				expect(
					yield* w.sql(
						`SELECT depth, state FROM sys_run WHERE automation = 'classify' ORDER BY due_at`
					)
				).toEqual(Array.from({ length: 10 }, () => ({ depth: 0, state: 'succeeded' })));
			})
	);
	it.effect(
		'a second schedule of its own automation, or one of another, is a child one deeper, so such a chain ends at the chain depth',
		() =>
			Effect.gen(function* () {
				let twice = true;
				const w = yield* world(base, {
					pair: (_, ctx) =>
						twice
							? Effect.andThen(ctx.schedule('pair', { n: 1 }), ctx.schedule('pair', { n: 2 })).pipe(
									Effect.ensuring(Effect.sync(() => (twice = false)))
								)
							: Effect.void,
					classify: (_, ctx) => ctx.schedule('flaky', {}),
					flaky: (_, ctx) => ctx.schedule('classify', {})
				});
				yield* queue(w, 'fan', 'pair', T0);
				yield* queue(w, 'loop', 'classify', T0);
				yield* w.r.tick;
				yield* w.until(T0 + 60_000);
				expect(
					yield* w.sql(`SELECT depth FROM sys_run WHERE automation = 'pair' ORDER BY depth`)
				).toEqual([{ depth: 0 }, { depth: 0 }, { depth: 1 }]);
				const runs = yield* w.sql(
					`SELECT depth, state, error->>'code' AS code FROM sys_run WHERE automation IN ('classify', 'flaky') ORDER BY depth`
				);
				expect(runs.map((run) => run['depth'])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
				expect(runs.slice(0, 8).every((run) => run['state'] === 'succeeded')).toBe(true);
				expect(runs[8]).toMatchObject({ depth: 8, state: 'failed' });
			})
	);
	it.effect(
		'a job that keeps starting itself is held back a minute by the pace guard, its one brake, and administrators are told once',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, {
					classify: (_, ctx) => ctx.schedule('classify', {}, { key: 'backlog' })
				});
				yield* w.db.write({
					text: `INSERT INTO sys_user (id, name, kind, admin) VALUES ('boss', 'Boss', 'staff', true)`,
					params: []
				});
				yield* queue(w, 'loop', 'classify', T0);
				yield* w.r.tick;
				// two holds in these two minutes: thirty quick starts, a minute's wait, and thirty more
				yield* w.until(T0 + 2 * 60_000);
				const runs =
					yield* w.sql(`SELECT depth, state, (extract(epoch FROM due_at - lag(due_at) OVER (ORDER BY due_at)))::int AS waited
				FROM sys_run WHERE automation = 'classify' ORDER BY due_at`);
				expect(runs.every((run) => run['depth'] === 0 && run['state'] !== 'failed')).toBe(true);
				expect(runs.filter((run) => run['waited'] === 60)).toHaveLength(2);
				expect(yield* w.sql('SELECT member, title, body FROM sys_notification')).toEqual([
					{
						member: 'boss',
						title: 'Automation slowed: classify',
						body: 'Keeps starting itself; slowed to once every 60 s'
					}
				]);
			})
	);
	it.effect(
		'a writer that reads no query of the model sees its own write in its effect, as stored',
		() =>
			Effect.gen(function* () {
				const w = yield* world(base, { 'quotes.effect.create': () => Effect.void });
				const outcome = (yield* w.e.acts(
					one_act({
						model: 'quotes',
						verb: 'create',
						input: [{ title: 'unseen' }],
						key: randomUUID(),
						issuedAt: iso(T0),
						authority: yield* w.e.authority(member(['blind'])),
						bindings: { now: iso(T0), today: '2026-09-25', tz: 'UTC' },
						invocationId: randomUUID()
					})
				)).outcome;
				expect(outcome.kind).toBe('committed');
				yield* w.until(T0 + 60_000);
				expect(w.calls.find((call) => call.target === 'quotes.effect.create')?.input).toEqual([
					{
						before: null,
						set: expect.objectContaining({ title: 'unseen', status: 'draft' }),
						after: expect.objectContaining({ title: 'unseen', status: 'draft' })
					}
				]);
			})
	);
	it.effect('a wake lost after its commit is announced again while the database is awake', () =>
		Effect.gen(function* () {
			const w = yield* world(base, { classify: done });
			yield* TestClock.setTime(T0 + 4 * 60_000);
			// queued with no wake, as a deadline port that failed would leave it
			yield* queue(w, 'unwoken', 'classify', T0 + 10 * 60_000);
			expect(shared.next).toBe(null);
			yield* TestClock.setTime(T0 + 5 * 60_000);
			for (let wait = 0; wait < 200 && shared.next === null; wait++)
				yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
			expect(shared.next).toBe(T0 + 10 * 60_000);
		})
	);
});
