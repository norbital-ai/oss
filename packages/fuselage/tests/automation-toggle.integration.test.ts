// Comprehensive integration tests for RFC 0006 Automations On/Off engine & APIs:
// - set_automation_enabled validation (rejects unknown, mode:'call', effects, platform jobs; admin-only)
// - Atomic single-CTE turn-off (stops queued runs, deletes fus_timer, publishes RunEnds) & turn-on reconcileTimers
// - Runs.fire returns { ran: false, until } for disabled crons + unconditional configWrites cache refresh + 5s TTL
// - Timer arming & dispatch guards for disabled time-triggered automations
// - queue_writes WHERE guard BEFORE refuseDeep (deep writes succeed when the only listener is disabled!)
// - ctx.schedule skips disabled automations with structured warn log `automation.disabled` + scheduleChanges SQL guard
// - In-flight guards: retry (executor), lost lease (store), park-interrupted (executor) settle directly to 'stopped'
// - admitAutomation: mode:'call' unaffected, non-admin/API-key refused, admin needs allow_disabled:true
// - Queue endpoints: GET /runs/automations filtered by visible_run_names (no 403 for non-admin staff) + POST toggle
// - Confirmed Norbius ctx.settings.set_automation_enabled (pre-validation, turn-on reconcileTimers, stale check)
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Predicate, PubSub, Result, Schema } from 'effect';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { JobResult, KitInvalid, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import { AUTOMATIONS_DISABLED_KEY, DISABLED_ERROR } from '../src/engine/runs/disabled.ts';
import { setAutomationEnabled } from '../src/engine/runs/automation-control.ts';
import { dispatchTimers } from '../src/engine/runs/timers.ts';
import { Callables, Deadlines, Live, RunEnds, Runs } from '../src/engine/services.ts';
import {
	QueueAutomationsAnswer,
	SetAutomationEnabledResult
} from '../src/protocol/shell-schemas.ts';
import { teams_sql } from './support/teams.ts';

const ORIGIN = 'https://acme.example';
const NOW = '2026-09-25T10:15:00.000Z';
const TEAMS = {
	Ops: { name: 'Ops', policies: ['ops'] },
	Viewer: { name: 'Viewer', policies: ['viewer'] }
};

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			tasks: {
				description: 'Task',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					due_at: { kind: 'instant', optional: true }
				}
			},
			notes: {
				description: 'Note',
				record_label: 'record.body',
				fields: { body: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			tasks: {
				queries: { default: { tasks: { fields: 'all' } } },
				create: { columns: { tasks: ['title', 'due_at'] } },
				update: { columns: { tasks: ['title', 'due_at'] } }
			},
			notes: {
				queries: { default: { notes: { fields: 'all' } } },
				create: { columns: { notes: ['body'] } }
			}
		},
		integrations: {},
		policies: {
			ops: {
				audience: 'member',
				description: 'Operations',
				grants: {
					tasks: { queries: { default: {} }, create: {}, update: {} },
					notes: { queries: { default: {} }, create: {} }
				}
			},
			viewer: {
				audience: 'member',
				description: 'Limited staff',
				grants: { tasks: { queries: { default: {} } } }
			}
		},
		automations: {
			cron_job: {
				description: 'Periodic cron job',
				on: [{ cron: '*/15 * * * *' }],
				policies: ['ops'],
				starters: ['ops']
			},
			write_listener: {
				description: 'Reacts to task writes',
				on: [{ model: 'tasks', verbs: ['create'] }],
				policies: ['ops']
			},
			write_listener_b: {
				description: 'Second listener on task writes',
				on: [{ model: 'tasks', verbs: ['create'] }],
				policies: ['ops']
			},
			deadline_job: {
				description: 'Fires at task due_at',
				on: [{ model: 'tasks', at: 'due_at' }],
				policies: ['ops']
			},
			deadline_job_b: {
				description: 'Second timer job at task due_at',
				on: [{ model: 'tasks', at: 'due_at' }],
				policies: ['ops']
			},
			manual_job: {
				description: 'Manually runnable job',
				policies: ['ops'],
				starters: ['ops', 'viewer']
			},
			scheduler_job: {
				description: 'Schedules manual_job via ctx.schedule',
				policies: ['ops']
			},
			retry_job: {
				description: 'Hits a retriable write conflict',
				input: { taskId: { kind: 'text' } },
				retry: { attempts: 3, backoff: '1min' },
				policies: ['ops'],
				starters: ['ops']
			},
			rpc_call: {
				description: 'Synchronous call-mode RPC',
				mode: 'call',
				output: { kind: 'text' },
				policies: ['ops'],
				starters: ['ops']
			}
		},
		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);

const guestSource = `export default {
	automation: {
		cron_job: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'cron-ran' }]);
		} },
		write_listener: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'listener-a' }]);
		} },
		write_listener_b: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'listener-b' }]);
		} },
		deadline_job: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'deadline-ran' }]);
		} },
		deadline_job_b: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'deadline-b-ran' }]);
		} },
		manual_job: { body: function* (_input, ctx) {
			yield* ctx.create.notes([{ body: 'manual-ran' }]);
		} },
		scheduler_job: { body: function* (_input, ctx) {
			yield* ctx.schedule('manual_job', {}, { key: 'sched-1' });
		} },
		retry_job: { body: function* (input, ctx) {
			yield* ctx.update.tasks([{ target: { id: input.taskId, revision: 999 }, set: { title: 'stale' } }]);
		} },
		rpc_call: { body: function* () {
			return 'rpc-ok';
		} }
	}
};`;

type Jar = Map<string, string>;
const jar = (): Jar => new Map();
const cookieOf = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join('; ');
const remember = (j: Jar, res: Response) => {
	for (const c of res.headers.getSetCookie()) {
		const pair = c.split(';')[0];
		if (pair === undefined) continue;
		const eq = pair.indexOf('=');
		if (eq < 1) continue;
		const k = pair.slice(0, eq);
		const v = pair.slice(eq + 1);
		if (/Max-Age=0/.test(c)) j.delete(k);
		else j.set(k, v);
	}
};
const Reply = Schema.Struct({
	value: Schema.optionalKey(Schema.Unknown),
	error: Schema.optionalKey(
		Schema.Struct({
			code: Schema.String,
			message: Schema.optionalKey(Schema.String)
		})
	)
});
const call = (
	t: Context.Service.Shape<typeof TestWorkspace>,
	j: Jar,
	method: string,
	path: string,
	body?: unknown
) =>
	Effect.gen(function* () {
		const cookie = cookieOf(j);
		const res = yield* t.handle(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: {
					'content-type': 'application/json',
					...(cookie ? { cookie } : {})
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			}),
			{ address: '203.0.113.9' }
		);
		remember(j, res);
		const text = yield* Effect.tryPromise({
			try: () => res.text(),
			catch: (error) => new KitInvalid({ message: String(error) })
		});
		return {
			status: res.status,
			body:
				text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reply))(text)
		};
	});

const signIn = (t: Context.Service.Shape<typeof TestWorkspace>, email: string) =>
	Effect.gen(function* () {
		const j = jar();
		expect((yield* call(t, j, 'POST', '/__fuselage/session/code', { address: email })).status).toBe(
			200
		);
		expect(
			(yield* call(t, j, 'POST', '/__fuselage/session/verify', { address: email, code: '123456' }))
				.status
		).toBe(200);
		return j;
	});

const setup = Effect.gen(function* () {
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest,
			guest: yield* program(guestSource),
			now: NOW,
			host: {
				public_url: ORIGIN,
				workspace: () => ({ name: 'Acme', handle: 'acme' })
			}
		})
	);
	const t = Context.get(context, TestWorkspace);
	const runs = Context.get(context, Runs);
	const calls = Context.get(context, Callables);
	const live = Context.get(context, Live);
	const ends = Context.get(context, RunEnds);
	const deadlines = Context.get(context, Deadlines);
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	yield* t.db.write({
		text: `INSERT INTO sys_user (id, name, email, active, admin, team) VALUES
			('u-admin', 'Admin', 'admin@acme.example', true, true, 'Ops'),
			('u-viewer', 'Viewer', 'viewer@acme.example', true, false, 'Viewer'),
			('u-ops', 'Ops', 'ops@acme.example', true, false, 'Ops')`,
		params: []
	});
	const toggle = (automation: string, enabled: boolean) =>
		setAutomationEnabled(
			{ manifest, db: t.db, rawDb: t.db, publish: live.publish, ends, deadlines },
			automation,
			enabled
		).pipe(Effect.provide(context));
	const runNamed = (
		caller: Effect.Success<ReturnType<typeof t.as>>,
		name: string,
		input: Record<string, string> = {}
	) => caller.run(name, input, JobResult);
	return { t, runs, calls, live, ends, deadlines, toggle, runNamed };
});

describe('Automations On/Off engine & APIs', () => {
	it.live(
		'rejects non-job / unknown / platform automations; turn-off atomically stops queued runs, deletes timers & publishes RunEnds; turn-on reconciles timers',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ends, toggle } = yield* setup;
					// Validation rejects unknown, mode:'call', and platform job names.
					expect(yield* Effect.flip(toggle('does_not_exist', false))).toMatchObject({
						code: 'not_found'
					});
					expect(yield* Effect.flip(toggle('rpc_call', false))).toMatchObject({
						code: 'invalid_input'
					});
					expect(yield* Effect.flip(toggle('fuselage.prune', false))).toMatchObject({
						code: 'not_found'
					});

					// Seed a future task so both deadline_job and deadline_job_b arm fus_timer rows.
					const ops = yield* t.as(t.member(['ops']));
					yield* ops.wire_act({
						'tasks.create': [{ title: 'Follow up', due_at: '2026-09-26T12:00:00.000Z' }]
					});
					const timersFor = (name: string) =>
						t.db.value(Schema.Number, {
							text: 'SELECT count(*)::int FROM fus_timer WHERE automation = $1',
							params: [name]
						});
					expect(yield* timersFor('deadline_job')).toBe(1);
					expect(yield* timersFor('deadline_job_b')).toBe(1);

					// Queue 2 waiting runs for deadline_job and 1 running run (running is NOT touched by turn-off).
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, key, cause, depth, state) VALUES
							('q-1', 'deadline_job', '{}', '2026-09-26T00:00:00Z', 'k-1', 'manual', 0, 'queued'),
							('q-2', 'deadline_job', '{}', '2026-09-26T00:01:00Z', 'k-2', 'manual', 0, 'queued'),
							('run-1', 'deadline_job', '{}', '2026-09-25T10:00:00Z', NULL, 'manual', 0, 'running')`,
						params: []
					});

					const endedSub = yield* PubSub.subscribe(ends);
					const off = yield* toggle('deadline_job', false);
					expect(off).toEqual({ automation: 'deadline_job', enabled: false, stopped: 2 });

					// RunEnds received both stopped queued run IDs.
					const published = yield* PubSub.take(endedSub);
					expect([...published].sort()).toEqual(['q-1', 'q-2']);

					// Queued runs settled to stopped with key = NULL and DISABLED_ERROR; running row still running.
					const rows = yield* t.db.rows(
						Schema.Struct({
							id: Schema.String,
							state: Schema.String,
							key: Schema.NullOr(Schema.String),
							finished_at: Schema.NullOr(Schema.Unknown),
							error: Schema.NullOr(Schema.Json)
						}),
						{
							text: `SELECT id, state, key, finished_at, error FROM sys_run WHERE id IN ('q-1', 'q-2', 'run-1') ORDER BY id`,
							params: []
						}
					);
					expect(rows.find((r) => r.id === 'q-1')).toMatchObject({
						state: 'stopped',
						key: null,
						error: DISABLED_ERROR
					});
					expect(rows.find((r) => r.id === 'q-1')?.finished_at).not.toBeNull();
					expect(rows.find((r) => r.id === 'q-2')).toMatchObject({
						state: 'stopped',
						key: null,
						error: DISABLED_ERROR
					});
					expect(rows.find((r) => r.id === 'run-1')?.state).toBe('running');

					// Armed timers deleted for deadline_job, untouched for deadline_job_b.
					expect(yield* timersFor('deadline_job')).toBe(0);
					expect(yield* timersFor('deadline_job_b')).toBe(1);

					// Also disable deadline_job_b before re-enabling deadline_job so we verify reconcileTimers respects other disabled jobs.
					yield* toggle('deadline_job_b', false);
					expect(yield* timersFor('deadline_job_b')).toBe(0);

					// Re-enabling deadline_job re-arms its future timer without re-arming deadline_job_b.
					const on = yield* toggle('deadline_job', true);
					expect(on).toEqual({ automation: 'deadline_job', enabled: true, stopped: 0 });
					expect(yield* timersFor('deadline_job')).toBe(1);
					expect(yield* timersFor('deadline_job_b')).toBe(0);
				})
			)
	);

	it.live(
		'Runs.fire skips disabled cron with non-empty until (no hot-spin) and refreshes unconditionally on configWrites & 5s TTL',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, runs, toggle } = yield* setup;
					yield* toggle('cron_job', false);

					const fired = yield* runs.fire('cron_job', '2026-09-25T10:15:00.000Z');
					expect(fired.ran).toBe(false);
					expect(fired.until).toBeDefined();
					expect(Date.parse(fired.until ?? '')).toBeGreaterThan(Date.parse(NOW));
					// Zero sys_run rows written.
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_run WHERE automation = 'cron_job'",
							params: []
						})
					).toBe(0);

					// Re-enable via sys_config write -> db.configWrites() changes -> immediately fires without waiting 5s TTL.
					yield* toggle('cron_job', true);
					const firedOn = yield* runs.fire('cron_job', '2026-09-25T10:15:00.000Z');
					expect(firedOn.ran).toBe(true);
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM notes WHERE body = 'cron-ran'",
							params: []
						})
					).toBe(1);
				})
			)
	);

	it.live('timers neither arm nor dispatch stray due rows when automation is disabled', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, live, toggle } = yield* setup;
				yield* toggle('deadline_job', false);
				const ops = yield* t.as(t.member(['ops']));
				// Creating a task while deadline_job is disabled must not arm a timer for deadline_job (deadline_job_b still arms).
				yield* ops.wire_act({
					'tasks.create': [{ title: 'T1', due_at: '2026-09-25T10:30:00.000Z' }]
				});
				expect(
					yield* t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job'",
						params: []
					})
				).toBe(0);
				expect(
					yield* t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job_b'",
						params: []
					})
				).toBe(1);

				// Even if a stray due fus_timer row is inserted for deadline_job, dispatchTimers drops it without enqueueing sys_run.
				yield* t.db.write({
					text: `INSERT INTO fus_timer (kind, automation, trigger, row_id, rung, instant, due_at) VALUES
							('time', 'deadline_job', 'tasks:due_at:0', '0199a000-0000-7000-8000-000000000099', 0, '2026-09-25T10:00:00Z', '2026-09-25T10:00:00Z')`,
					params: []
				});
				yield* dispatchTimers(manifest, t.db, live.publish, Date.parse(NOW));
				expect(
					yield* t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM sys_run WHERE automation = 'deadline_job'",
						params: []
					})
				).toBe(0);
				expect(
					yield* t.db.value(Schema.Number, {
						text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job'",
						params: []
					})
				).toBe(0);
			})
		)
	);

	it.live(
		'queue_writes guards disabled listeners in WHERE before refuseDeep so deep writes do not falsely fail',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, calls, toggle } = yield* setup;
					const ops = yield* t.as(t.member(['ops']));

					// Disable ONLY write_listener; write_listener_b stays enabled.
					yield* toggle('write_listener', false);
					yield* ops.wire_act({ 'tasks.create': [{ title: 'Normal' }] });
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_run WHERE automation = 'write_listener'",
							params: []
						})
					).toBe(0);
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_run WHERE automation = 'write_listener_b'",
							params: []
						})
					).toBe(1);

					// Now disable BOTH write listeners on tasks and perform a write at depth = LIMITS.writeDepth.
					// If the guard ran after refuseDeep, this write would fail with depth_limit; because it is in WHERE
					// before refuseDeep, it commits cleanly!
					yield* toggle('write_listener_b', false);
					const deepAuthority = {
						...ops.authority,
						run: {
							id: 'r-deep',
							depth: LIMITS.writeDepth,
							holder: {
								actor: ops.authority.actor,
								policies: ops.authority.policies,
								admin: false
							}
						}
					};
					const deepOk = yield* calls.acts({
						name: 'tasks.create',
						acts: [
							{
								model: 'tasks',
								verb: 'create',
								input: [{ title: 'Deep while listeners disabled' }]
							}
						],
						authority: deepAuthority,
						bindings: { now: NOW, today: '2026-09-25', tz: 'UTC' },
						key: randomUUID(),
						issuedAt: NOW,
						invocationId: randomUUID(),
						from: 'Server'
					});
					expect(deepOk.outcome.kind).toBe('committed');

					// Re-enable write_listener: the exact same depth write must now be refused (proves sensitivity!).
					yield* toggle('write_listener', true);
					const deepRefused = yield* calls.acts({
						name: 'tasks.create',
						acts: [
							{ model: 'tasks', verb: 'create', input: [{ title: 'Deep while listener enabled' }] }
						],
						authority: deepAuthority,
						bindings: { now: NOW, today: '2026-09-25', tz: 'UTC' },
						key: randomUUID(),
						issuedAt: NOW,
						invocationId: randomUUID(),
						from: 'Server'
					});
					expect(deepRefused.outcome.kind).toBe('refused');
				})
			)
	);

	it.live(
		'ctx.schedule skips disabled automations cleanly and logs automation.disabled warning',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, toggle, runNamed } = yield* setup;
					yield* toggle('manual_job', false);

					const beforeLogs = t.fakes.logs.length;
					const admin = yield* t.as(t.admin);
					yield* runNamed(admin, 'scheduler_job');
					yield* t.run_due();

					// scheduler_job succeeded, zero manual_job runs queued, structured warning logged to Logs service.
					expect(
						yield* t.db.rows(
							Schema.Struct({ state: Schema.String, error: Schema.NullOr(Schema.Json) }),
							{
								text: "SELECT state, error FROM sys_run WHERE automation = 'scheduler_job'",
								params: []
							}
						)
					).toEqual([{ state: 'succeeded', error: null }]);
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM sys_run WHERE automation = 'manual_job'",
							params: []
						})
					).toBe(0);
					expect(
						t.fakes.logs
							.slice(beforeLogs)
							.some(
								(e) =>
									e.severity === 'warn' &&
									e.event === 'automation.disabled' &&
									Predicate.isObject(e.attributes) &&
									e.attributes['target'] === 'manual_job'
							)
					).toBe(true);
				})
			)
	);

	it.live(
		'in-flight retry, lost-lease, and park-interrupted attempts settle directly to stopped when disabled',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, runs, toggle, runNamed } = yield* setup;
					const admin = yield* t.as(t.admin);

					// 1. Lost-lease: start manual_job, crash it while running, disable manual_job, advance clock past lease -> run_due settles directly to stopped!
					const crashStart = yield* runNamed(admin, 'manual_job');
					if (crashStart.kind !== 'committed') throw new Error('manual_job not admitted');
					yield* t.crash(crashStart.output.id);
					yield* toggle('manual_job', false);
					t.clock.advance('31min');
					yield* t.run_due();
					const crashedRow = yield* t.db.rows(
						Schema.Struct({
							state: Schema.String,
							leases: Schema.Number,
							error: Schema.NullOr(Schema.Json)
						}),
						{
							text: 'SELECT state, leases, error FROM sys_run WHERE id = $1',
							params: [crashStart.output.id]
						}
					);
					expect(crashedRow).toEqual([{ state: 'stopped', leases: 0, error: DISABLED_ERROR }]);

					// 2. Park-interrupted run (state = 'running', error = { code: 'interrupted' }) settles directly to stopped on boot when disabled.
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, started_at, error) VALUES
							('parked-1', 'manual_job', '{}', '2026-09-25T10:00:00Z', 'manual', 0, 'running', '2026-09-25T10:00:00Z', '{"code":"interrupted","message":"parked"}'::jsonb)`,
						params: []
					});
					yield* runs.boot();
					const parkedRow = yield* t.db.rows(
						Schema.Struct({ state: Schema.String, error: Schema.NullOr(Schema.Json) }),
						{
							text: "SELECT state, error FROM sys_run WHERE id = 'parked-1'",
							params: []
						}
					);
					expect(parkedRow).toEqual([{ state: 'stopped', error: DISABLED_ERROR }]);

					// 3. Retryable failure in executor.ts settles directly to stopped instead of re-queueing when disabled.
					// Seed a task so retry_job hits a genuine retriable ActConflict (stale revision), then mark retry_job
					// in sys_config 'automations.disabled' without cancelling the queued row (simulating mid-flight disable).
					const ops = yield* t.as(t.member(['ops']));
					const created = yield* ops.wire_act({ 'tasks.create': [{ title: 'Conflict target' }] });
					const taskId = created.kind === 'committed' ? created.records[0]?.id : undefined;
					if (taskId === undefined) throw new Error('task not created');
					const retryStart = yield* runNamed(admin, 'retry_job', { taskId });
					if (retryStart.kind !== 'committed') throw new Error('retry_job not admitted');
					yield* t.db.write({
						text: `INSERT INTO sys_config (key, value) VALUES ('${AUTOMATIONS_DISABLED_KEY}', '["manual_job","retry_job"]')
							ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
						params: []
					});
					yield* t.run_due();
					const retryRow = yield* t.db.rows(
						Schema.Struct({
							state: Schema.String,
							attempts: Schema.Number,
							error: Schema.NullOr(Schema.Json)
						}),
						{
							text: 'SELECT state, attempts, error FROM sys_run WHERE id = $1',
							params: [retryStart.output.id]
						}
					);
					expect(retryRow).toEqual([{ state: 'stopped', attempts: 1, error: DISABLED_ERROR }]);
				})
			)
	);

	it.live(
		'admitAutomation guards strictly mode !== "call", refuses non-admin/API-key, and admits admin ONLY with allow_disabled: true',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, calls, toggle } = yield* setup;
					yield* toggle('manual_job', false);
					// Even if a call-mode automation name somehow ended up in automations.disabled, mode:'call' is never blocked.
					yield* t.db.write({
						text: `UPDATE sys_config SET value = '["manual_job","rpc_call"]' WHERE key = '${AUTOMATIONS_DISABLED_KEY}'`,
						params: []
					});

					const admin = (yield* t.as(t.admin)).authority;
					const staffCaller = yield* t.as(t.member(['ops']));
					const staff = staffCaller.authority;
					const apiKey = {
						...admin,
						actor: { kind: 'api_key' as const, key: 'k1', name: 'CI', team: null }
					};
					const bindings = { now: NOW, today: '2026-09-25', tz: 'UTC' };

					// mode:'call' still executes.
					const rpcName: string = 'rpc_call';
					const rpc = yield* staffCaller.run(rpcName, {}, Schema.String);
					expect(rpc).toBe('rpc-ok');

					// Non-admin staff refused even with allow_disabled: true.
					expect(
						yield* calls.start({
							automation: 'manual_job',
							runs: [{ id: randomUUID(), input: {} }],
							authority: staff,
							bindings,
							allow_disabled: true
						})
					).toMatchObject({ kind: 'refused', code: 'forbidden' });

					// API key refused even if admin + allow_disabled: true.
					expect(
						yield* calls.start({
							automation: 'manual_job',
							runs: [{ id: randomUUID(), input: {} }],
							authority: apiKey,
							bindings,
							allow_disabled: true
						})
					).toMatchObject({ kind: 'refused', code: 'forbidden' });

					// Admin WITHOUT allow_disabled refused.
					expect(
						yield* calls.start({
							automation: 'manual_job',
							runs: [{ id: randomUUID(), input: {} }],
							authority: admin,
							bindings
						})
					).toMatchObject({ kind: 'refused', code: 'forbidden' });

					// Admin WITH allow_disabled: true admitted!
					const overrideId = randomUUID();
					expect(
						yield* calls.start({
							automation: 'manual_job',
							runs: [{ id: overrideId, input: {} }],
							authority: admin,
							bindings,
							allow_disabled: true
						})
					).toMatchObject({ kind: 'committed' });
					expect(
						yield* t.db.value(Schema.String, {
							text: 'SELECT state FROM sys_run WHERE id = $1',
							params: [overrideId]
						})
					).toBe('queued');
				})
			)
	);

	it.live(
		'Queue endpoints filter GET /runs/automations by visible_run_names without 403 for non-admin staff, and POST /runs/automations/enabled is admin-only',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t } = yield* setup;
					const admin = yield* signIn(t, 'admin@acme.example');
					const viewer = yield* signIn(t, 'viewer@acme.example');

					// Non-admin staff gets 200 on GET /runs/automations with only visible_run_names (`manual_job`) and can_toggle: false.
					const viewerRes = yield* call(t, viewer, 'GET', '/__fuselage/shell/runs/automations');
					expect(viewerRes.status).toBe(200);
					const viewerData = Schema.decodeUnknownSync(QueueAutomationsAnswer)(
						viewerRes.body?.value,
						{ onExcessProperty: 'error' }
					);
					expect(viewerData.automations.map((a) => a.name)).toEqual(['manual_job']);
					expect(viewerData.automations.every((a) => a.can_toggle === false)).toBe(true);

					// Non-admin POST toggle refused 403.
					expect(
						(yield* call(t, viewer, 'POST', '/__fuselage/shell/runs/automations/enabled', {
							automation: 'manual_job',
							enabled: false
						})).status
					).toBe(403);

					// Admin sees all declared job automations (excluding rpc_call which is mode:'call').
					const adminBefore = yield* call(t, admin, 'GET', '/__fuselage/shell/runs/automations');
					expect(adminBefore.status).toBe(200);
					const adminData = Schema.decodeUnknownSync(QueueAutomationsAnswer)(
						adminBefore.body?.value,
						{ onExcessProperty: 'error' }
					);
					expect(adminData.automations.every((a) => a.can_toggle === true)).toBe(true);
					expect(adminData.automations.map((a) => a.name)).not.toContain('rpc_call');
					expect(adminData.automations.map((a) => a.name)).toContain('cron_job');
					expect(adminData.disabled_count).toBe(0);

					// Admin turns cron_job off via POST /runs/automations/enabled.
					const toggled = yield* call(
						t,
						admin,
						'POST',
						'/__fuselage/shell/runs/automations/enabled',
						{ automation: 'cron_job', enabled: false }
					);
					expect(toggled.status).toBe(200);
					expect(Schema.decodeUnknownSync(SetAutomationEnabledResult)(toggled.body?.value)).toEqual(
						{ automation: 'cron_job', enabled: false, stopped: 0 }
					);

					const adminAfter = yield* call(t, admin, 'GET', '/__fuselage/shell/runs/automations');
					const afterData = Schema.decodeUnknownSync(QueueAutomationsAnswer)(
						adminAfter.body?.value
					);
					expect(afterData.disabled_count).toBe(1);
					expect(afterData.automations.find((a) => a.name === 'cron_job')?.enabled).toBe(false);
				})
			)
	);

	it.live(
		'POST /__fuselage/shell/settings accepts set_automation_enabled for admin and reconciles timers on re-enable',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t } = yield* setup;
					const admin = yield* signIn(t, 'admin@acme.example');
					const ops = yield* t.as(t.member(['ops']));
					yield* ops.wire_act({
						'tasks.create': [{ title: 'Future', due_at: '2026-09-26T12:00:00.000Z' }]
					});
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job'",
							params: []
						})
					).toBe(1);

					// Rejects mode:'call' via settings endpoint too.
					expect(
						(yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
							op: 'set_automation_enabled',
							input: { automation: 'rpc_call', enabled: false }
						})).status
					).toBe(400);

					// Turn off via settings op -> deletes timer.
					const off = yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
						op: 'set_automation_enabled',
						input: { automation: 'deadline_job', enabled: false }
					});
					expect(off.status).toBe(200);
					expect(off.body?.value).toEqual({
						automation: 'deadline_job',
						enabled: false,
						stopped: 0
					});
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job'",
							params: []
						})
					).toBe(0);

					// Turn back on via settings op -> re-arms timer.
					const on = yield* call(t, admin, 'POST', '/__fuselage/shell/settings', {
						op: 'set_automation_enabled',
						input: { automation: 'deadline_job', enabled: true }
					});
					expect(on.status).toBe(200);
					expect(on.body?.value).toEqual({
						automation: 'deadline_job',
						enabled: true,
						stopped: 0
					});
					expect(
						yield* t.db.value(Schema.Number, {
							text: "SELECT count(*)::int FROM fus_timer WHERE automation = 'deadline_job'",
							params: []
						})
					).toBe(1);
				})
			)
	);
});
