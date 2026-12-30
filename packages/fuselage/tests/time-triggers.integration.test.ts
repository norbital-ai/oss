// End-to-end tests for time triggers (`fus_timer`), write trigger filters (`changed`, `where`, `enters`, `batch`),
// dynamic-zone crons, `ctx.schedule` (`LocalTime`, `grain`, staged commit/drop, self-continuation) and `t.quiet`.
import { Context, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from '@effect/vitest';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { JobResult, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { PlainDate, type Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Chain } from '../src/engine/write/sql.ts';
import { dispatchTimers, reconcileTimers, timerCurrent } from '../src/engine/runs/timers.ts';

const untyped = (acts: { readonly [callable: string]: Json }) => acts;

const Log = Schema.Struct({ kind: Schema.String, detail: Schema.String, at: Schema.String });
const TimerCount = Schema.Struct({ n: Schema.Number });

const manifest = {
	workspace: { tz: 'Asia/Singapore', locale: 'en' },
	models: {
		entity: {
			description: 'Legal entity',
			record_label: 'record.name',
			fields: {
				name: { kind: 'text' },
				time_zone: { kind: 'text', format: 'zone', optional: true }
			}
		},
		employment: {
			description: 'Employment',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				effective_range: { kind: 'period', of: 'date' }
			}
		},
		contract_terms: {
			description: 'Contract terms',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				effective_from: { kind: 'date' },
				signed_contract_period: { kind: 'period', of: 'date', optional: true },
				status: { kind: 'enum', values: ['active', 'paused'], default: 'active' }
			}
		},
		tasks: {
			description: 'Follow-up task',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				due_on: { kind: 'date', optional: true },
				status: { kind: 'enum', values: ['open', 'done'], default: 'open' },
				note: { kind: 'text', optional: true }
			}
		},
		vehicles: {
			description: 'Vehicle',
			record_label: 'record.plate',
			fields: {
				plate: { kind: 'text' },
				status: { kind: 'enum', values: ['en_route', 'idle', 'parked'], default: 'en_route' },
				last_ping_at: { kind: 'instant', optional: true },
				next_service_date: { kind: 'date', optional: true }
			}
		},
		events_log: {
			description: 'Recorded trigger fires',
			record_label: 'record.kind',
			fields: {
				kind: { kind: 'text' },
				detail: { kind: 'text' },
				at: { kind: 'text' }
			}
		}
	},
	relationships: {
		'employment.entity_id': { to: 'entity', optional: true },
		'contract_terms.employment_id': { to: 'employment' },
		'tasks.entity_id': { to: 'entity', optional: true }
	},
	exposures: {
		entity: {
			queries: { default: { entity: { fields: 'all' } } },
			create: { columns: { entity: ['name', 'time_zone'] } },
			update: { columns: { entity: ['name', 'time_zone'] } },
			delete: {}
		},
		employment: {
			queries: { default: { employment: { fields: 'all' } } },
			create: { columns: { employment: ['code', 'effective_range', 'entity_id'] } },
			update: { columns: { employment: ['code', 'effective_range', 'entity_id'] } },
			delete: {}
		},
		contract_terms: {
			queries: { default: { contract_terms: { fields: 'all' } } },
			create: {
				columns: {
					contract_terms: [
						'code',
						'effective_from',
						'signed_contract_period',
						'status',
						'employment_id'
					]
				}
			},
			update: {
				columns: {
					contract_terms: [
						'code',
						'effective_from',
						'signed_contract_period',
						'status',
						'employment_id'
					]
				}
			},
			delete: {}
		},
		tasks: {
			queries: { default: { tasks: { fields: 'all' } } },
			create: { columns: { tasks: ['title', 'due_on', 'status', 'note', 'entity_id'] } },
			update: { columns: { tasks: ['title', 'due_on', 'status', 'note', 'entity_id'] } },
			delete: {}
		},
		vehicles: {
			queries: { default: { vehicles: { fields: 'all' } } },
			create: { columns: { vehicles: ['plate', 'status', 'last_ping_at', 'next_service_date'] } },
			update: { columns: { vehicles: ['plate', 'status', 'last_ping_at', 'next_service_date'] } },
			delete: {}
		},
		events_log: {
			queries: { default: { events_log: { fields: 'all' } } },
			create: { columns: { events_log: ['kind', 'detail', 'at'] } }
		}
	},
	policies: {
		ops: {
			audience: 'member',
			description: 'Ops',
			grants: {
				entity: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				employment: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				contract_terms: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				tasks: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				vehicles: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				events_log: { queries: { default: {} }, create: {} }
			}
		},
		requester: {
			audience: 'member',
			description: 'Needs approval to create tasks',
			grants: {
				tasks: {
					queries: { default: {} },
					create: { verdict: true }
				}
			}
		},
		approver: {
			audience: 'member',
			description: 'Approves tasks',
			grants: {
				tasks: { queries: { default: {} } },
				approval_request: { queries: { default: {} } }
			}
		}
	},
	automations: {
		task_ladder: {
			description: 'Task reminder ladder with entity zone fallback and where filter',
			policies: ['ops'],
			on: [
				{
					model: 'tasks',
					at: 'due_on',
					offset: ['-1d', '0d', '1d', '3d'],
					time: '09:00',
					zone: 'entity_id.time_zone',
					where: { status: { eq: 'open' } }
				}
			]
		},
		anniversary: {
			description: 'Monthly anniversary on contract_terms with 2-hop zone and where pause/resume',
			policies: ['ops'],
			on: [
				{
					model: 'contract_terms',
					at: 'effective_from',
					every: '1mo',
					time: '08:00',
					zone: 'employment_id.entity_id.time_zone',
					where: { status: { eq: 'active' } }
				}
			]
		},
		contract_expiry: {
			description: 'Period end triggers on employment and contract_terms',
			policies: ['ops'],
			on: [
				{
					model: 'employment',
					at: 'effective_range.to',
					offset: '-60d',
					time: '09:00',
					zone: 'entity_id.time_zone'
				},
				{
					model: 'contract_terms',
					at: 'signed_contract_period.to',
					offset: '-60d',
					time: '09:00',
					zone: 'employment_id.entity_id.time_zone'
				}
			]
		},
		fleet_health: {
			description: 'Multi-field vehicle triggers with grain coalescing',
			policies: ['ops'],
			on: [
				{
					model: 'vehicles',
					at: 'last_ping_at',
					offset: '30min',
					grain: '5min',
					where: { status: { in: ['en_route', 'idle'] } }
				},
				{
					model: 'vehicles',
					at: 'next_service_date',
					offset: ['-14d', '0d'],
					time: '09:00'
				}
			]
		},
		annual_notice: {
			description: 'Dynamic-zone cron per entity time zone',
			policies: ['ops'],
			on: [{ cron: '0 9 1 1 *', zone: { model: 'entity', field: 'time_zone' } }]
		},
		task_entered_done: {
			description: 'Write trigger with changed + where + enters',
			policies: ['ops'],
			on: [
				{
					model: 'tasks',
					verbs: ['create', 'update'],
					changed: ['status'],
					where: { status: { eq: 'done' } },
					enters: true
				}
			]
		},
		schedule_local: {
			description: 'Schedules a LocalTime or Instant with grain',
			input: {
				day: { kind: 'date', optional: true },
				time: { kind: 'text', optional: true },
				zone: { kind: 'text', format: 'zone', optional: true },
				grain: { kind: 'text', optional: true },
				label: { kind: 'text', optional: true },
				fail: { kind: 'bool', optional: true }
			},
			policies: ['ops'],
			starters: ['ops']
		},
		call_schedule: {
			mode: 'call',
			description: 'Page RPC that stages a schedule and optionally refuses',
			input: {
				label: { kind: 'text' },
				refuse: { kind: 'bool', optional: true }
			},
			output: { kind: 'text' },
			policies: ['ops'],
			starters: ['ops']
		},
		spin_self: {
			description: 'Self-scheduling spin guard check',
			input: { remaining: { kind: 'int' } },
			policies: ['ops'],
			starters: ['ops']
		},
		fan_self: {
			description: 'Fans out to itself under distinct keys',
			input: { part: { kind: 'int' } },
			policies: ['ops'],
			starters: ['ops']
		}
	},
	integrations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;

const guestSource = `export default {
	policy: {
		requester: {
			grants: {
				tasks: {
					create: {
						verdict: function* (_, ctx) {
							return ctx.approve({ steps: [{ name: 'Review', teams: ['approvers'] }] });
						}
					}
				}
			}
		}
	},
	automation: {
		task_ladder: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
				yield* ctx.create.events_log([{
					kind: 'task_ladder',
					detail: ctx.trigger.field + ':' + ctx.trigger.offset + ':' + ctx.trigger.records.join(','),
					at: ctx.trigger.at
				}]);
			}
		} },
		anniversary: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
				yield* ctx.create.events_log([{
					kind: 'anniversary',
					detail: ctx.trigger.field + ':' + ctx.trigger.records.join(','),
					at: ctx.trigger.at
				}]);
			}
		} },
		contract_expiry: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
				yield* ctx.create.events_log([{
					kind: 'contract_expiry',
					detail: ctx.trigger.model + '.' + ctx.trigger.field + ':' + ctx.trigger.offset + ':' + ctx.trigger.records.join(','),
					at: ctx.trigger.at
				}]);
			}
		} },
		fleet_health: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'time') {
				yield* ctx.create.events_log([{
					kind: 'fleet_health',
					detail: ctx.trigger.field + ':' + ctx.trigger.offset + ':' + ctx.trigger.records.length,
					at: ctx.trigger.at
				}]);
			}
		} },
		annual_notice: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'cron') {
				yield* ctx.create.events_log([{
					kind: 'annual_notice',
					detail: ctx.trigger.zone,
					at: ctx.trigger.at
				}]);
			}
		} },
		task_entered_done: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write') {
				yield* ctx.create.events_log([{
					kind: 'entered_done',
					detail: ctx.trigger.changes.map(({ verb, id }) => verb + ':' + id).join(','),
					at: ctx.now
				}]);
			}
		} },
		schedule_local: { body: function* (input, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'schedule') {
				yield* ctx.create.events_log([{
					kind: 'scheduled',
					detail: (ctx.trigger.key ?? '') + ':' + (input.label ?? ''),
					at: ctx.trigger.at
				}]);
				return;
			}
			if (input.day) {
				yield* ctx.schedule('schedule_local', { label: input.label ?? 'local' }, {
					at: { day: input.day, ...(input.time ? { time: input.time } : {}), ...(input.zone ? { zone: input.zone } : {}) },
					key: 'loc:' + (input.label ?? 'local'),
					...(input.grain ? { grain: input.grain } : {})
				});
			}
			if (input.fail) return yield* ctx.refuse('refused_after_stage');
		} },
		call_schedule: { body: function* (input, ctx) {
			yield* ctx.schedule('schedule_local', { label: input.label }, { key: 'call:' + input.label });
			if (input.refuse) return yield* ctx.refuse('call_refused');
			if (input.label === 'invalid_output') return 17;
			return 'ok:' + input.label;
		} },
		spin_self: { body: function* (input, ctx) {
			yield* ctx.create.events_log([{ kind: 'spin', detail: String(input.remaining), at: ctx.now }]);
			if (input.remaining > 1) {
				yield* ctx.schedule('spin_self', { remaining: input.remaining - 1 }, { at: ctx.now, key: 'loop' });
			}
		} },
		fan_self: { body: function* (input, ctx) {
			if (input.part === 0) {
				for (const part of [1, 2, 3]) yield* ctx.schedule('fan_self', { part }, { key: 'fan:' + part });
				return;
			}
			yield* ctx.create.events_log([{ kind: 'fan', detail: String(input.part), at: ctx.now }]);
		} }
	}
};`;

const setup = (now = '2026-01-20T00:00:00.000Z', source = guestSource) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({ manifest, guest: yield* program(source), now })
		);
		const t = Context.get(context, TestWorkspace);
		const ops = yield* t.as(t.member(['ops']));
		const run = <O>(name: string, input: Json, output: Schema.Decoder<O>) =>
			ops.run(name, input, output);
		const logs = (kind?: string) =>
			t.db.rows(Log, {
				text:
					kind === undefined
						? `SELECT kind, detail, at FROM events_log ORDER BY created_at, id`
						: `SELECT kind, detail, at FROM events_log WHERE kind = $1 ORDER BY created_at, id`,
				params: kind === undefined ? [] : [kind]
			});
		const timerCount = (automation?: string) =>
			t.db
				.rows(TimerCount, {
					text:
						automation === undefined
							? `SELECT count(*)::int AS n FROM fus_timer`
							: `SELECT count(*)::int AS n FROM fus_timer WHERE automation = $1`,
					params: automation === undefined ? [] : [automation]
				})
				.pipe(Effect.map((rows) => rows[0]?.n ?? 0));
		return { t, ops, run, logs, timerCount };
	});

describe('automation delivery contract', () => {
	it.live('drops a stale occurrence when an open task moves between dispatch and claim', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, logs, timerCount } = yield* setup('2026-03-04T00:59:00.000Z');
				const created = yield* ops.wire_act(
					untyped({
						'tasks.create': [{ title: 'Moved', due_on: '2026-03-05', status: 'open' }]
					})
				);
				if (created.kind !== 'committed' || created.records[0] === undefined)
					throw new Error('missing task');
				const id = created.records[0].id;
				t.clock.advance('61s');
				yield* dispatchTimers(t.manifest, t.db, () => 0, Date.parse('2026-03-04T01:00:01Z'));
				const moved = yield* ops.wire_act(
					untyped({
						'tasks.update': [{ target: { id, revision: 1 }, set: { due_on: '2026-04-05' } }]
					})
				);
				expect(moved.kind).toBe('committed');
				expect(yield* timerCount('task_ladder')).toBe(4);
				yield* t.run_due();
				expect(yield* logs('task_ladder')).toEqual([]);
			})
		)
	);

	it.live('can complete its own source and log the delivery in one act', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, logs, timerCount } = yield* setup(
					'2026-03-04T00:59:00.000Z',
					`export default {
				automation: { task_ladder: { body: function* (_, ctx) {
					const id = ctx.trigger.records[0];
					yield* ctx.transaction([
						ctx.update.tasks([{ target: { id, revision: 1 }, set: { status: 'done' } }]),
						ctx.create.events_log([{ kind: 'done', detail: id, at: ctx.trigger.at }])
					]);
				} }, task_entered_done: { body: function* () {} } }
			}`
				);
				const created = yield* ops.wire_act(
					untyped({
						'tasks.create': [{ title: 'Complete', due_on: '2026-03-05', status: 'open' }]
					})
				);
				if (created.kind !== 'committed' || !created.records[0]) throw new Error('missing task');
				t.clock.advance('61s');
				yield* t.run_due();
				expect((yield* logs('done')).map((row) => row.detail)).toEqual([created.records[0].id]);
				expect(yield* timerCount('task_ladder')).toBe(0);
			})
		)
	);

	it.live(
		'retains a pending reminder through cutover and fences its effects after a move during execution',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops } = yield* setup('2026-03-04T00:59:00.000Z');
					const created = yield* ops.wire_act(
						untyped({
							'tasks.create': [{ title: 'Moved', due_on: '2026-03-05', status: 'open' }]
						})
					);
					if (created.kind !== 'committed' || !created.records[0]) throw new Error('missing task');
					const task = created.records[0].id;
					const at = '2026-03-04T01:00:01.000Z';
					t.clock.advance('61s');
					yield* dispatchTimers(t.manifest, t.db, () => 0, Date.parse(at));
					yield* reconcileTimers(t.manifest, t.db, at);
					const id = yield* t.db.value(Schema.String, {
						text: "SELECT id FROM sys_run WHERE cause='time'",
						params: []
					});
					yield* t.db.write({
						text: "UPDATE sys_run SET state='running', attempts=1, started_at=$2 WHERE id=$1",
						params: [id, at]
					});
					const c = new Chain();
					const guard = timerCurrent(c, { id, attempt: 1, records: [task] });
					const valid = () =>
						t.db
							.write({ text: 'SELECT ' + guard + ' AS valid', params: c.params })
							.pipe(Effect.map((answer) => answer.rows[0]?.valid));
					expect(yield* valid()).toBe(true);
					const moved = yield* ops.wire_act(
						untyped({
							'tasks.update': [{ target: { id: task, revision: 1 }, set: { due_on: '2026-04-05' } }]
						})
					);
					expect(moved.kind).toBe('committed');
					expect(yield* valid()).toBe(false);
				})
			)
	);

	it.live('keeps the other record when one member of a dispatched batch moves away and back', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, logs } = yield* setup('2026-03-04T00:59:00.000Z');
				const created = yield* ops.wire_act(
					untyped({
						'tasks.create': ['Move', 'Stay'].map((title) => ({
							title,
							due_on: '2026-03-05',
							status: 'open'
						}))
					})
				);
				if (created.kind !== 'committed') throw new Error('missing tasks');
				const [move, stay] = created.records;
				if (!move || !stay) throw new Error('missing task');
				t.clock.advance('61s');
				yield* dispatchTimers(t.manifest, t.db, () => 0, Date.parse('2026-03-04T01:00:01Z'));
				for (const [revision, due_on] of [
					[1, '2026-04-05'],
					[2, '2026-03-05']
				] as const) {
					const moved = yield* ops.wire_act(
						untyped({
							'tasks.update': [{ target: { id: move.id, revision }, set: { due_on } }]
						})
					);
					expect(moved.kind).toBe('committed');
				}
				yield* t.run_due();
				// Moving back arms a fresh catch-up. The old batch must contain only the untouched member.
				expect((yield* logs('task_ladder')).map((log) => log.detail).sort()).toEqual(
					[stay.id, move.id].map((id) => 'due_on:-1d:' + id).sort()
				);
			})
		)
	);

	it.live('rejects an invalid call result before committing staged schedules', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, run, logs } = yield* setup('2026-03-01T00:00:00.000Z');
				const result = yield* Effect.exit(
					run(
						'call_schedule',
						{
							label: 'invalid_output',
							refuse: false
						},
						Schema.String
					)
				);
				expect(result._tag).toBe('Failure');
				yield* t.run_due();
				expect(yield* logs('scheduled')).toEqual([]);
			})
		)
	);
});

describe('time triggers, write filters, dynamic crons, and staged schedules', () => {
	it.live(
		'reconciles timers in one transaction: an arm that fails keeps the timers its pass would drop',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, timerCount } = yield* setup('2026-03-01T00:00:00.000Z');
					// a timer of a trigger the manifest no longer declares: a reconcile drops it
					yield* t.db.write({
						text: `INSERT INTO fus_timer (kind, automation, trigger, row_id, rung, step, instant, due_at)
						VALUES ('time', 'task_ladder', 'retired-hash', '0199a000-0000-7000-8000-0000000000aa', 0, NULL, $1::timestamptz, $1::timestamptz)`,
						params: ['2026-03-05T01:00:00.000Z']
					});
					expect(yield* timerCount('task_ladder')).toBe(1);
					// arming a declared trigger fails part-way: its model's table is gone
					yield* t.db.write({ text: 'ALTER TABLE vehicles RENAME TO vehicles_gone', params: [] });
					yield* Effect.flip(reconcileTimers(t.manifest, t.db, '2026-03-01T00:00:00.000Z'));
					// the drop rolled back with the failed arm: nothing was disarmed
					expect(yield* timerCount('task_ladder')).toBe(1);
				})
			)
	);

	it.live(
		'arms ladders with workspace-zone fallback, Decision 1b latest-rung catch-up, and zero spurious wakes on close/reopen',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, run, logs, timerCount } = yield* setup('2026-03-01T00:00:00.000Z');
					// Create task with NULL entity_id -> falls back to workspace zone Asia/Singapore (09:00 SGT = 01:00Z)
					const created = yield* ops.wire_act(
						untyped({
							'tasks.create': [{ title: 'Follow up', due_on: '2026-03-05', status: 'open' }]
						})
					);
					if (created.kind !== 'committed' || created.records[0] === undefined)
						throw new Error('missing task');
					const taskId = created.records[0].id;
					expect(yield* timerCount('task_ladder')).toBe(4);

					// Jump to each deadline -> -1d (Mar 4 01:00Z) and 0d (Mar 5 01:00Z) fire
					for (const day of ['2026-03-04', '2026-03-05']) {
						t.clock.set(`${day}T23:59:59.000Z`);
						yield* t.run_due();
					}
					expect(yield* logs('task_ladder')).toEqual([
						{ kind: 'task_ladder', detail: `due_on:-1d:${taskId}`, at: '2026-03-04T01:00:00.000Z' },
						{ kind: 'task_ladder', detail: `due_on:0d:${taskId}`, at: '2026-03-05T01:00:00.000Z' }
					]);

					// Close the task -> immediately disarms remaining +1d and +3d timers (zero timers, zero wakes!)
					const revRow = (yield* t.db.rows(Schema.Struct({ revision: Schema.Number }), {
						text: `SELECT revision FROM tasks WHERE id = $1`,
						params: [taskId]
					}))[0];
					if (revRow === undefined) throw new Error('missing revision');
					yield* ops.wire_act(
						untyped({
							'tasks.update': [
								{ target: { id: taskId, revision: revRow.revision }, set: { status: 'done' } }
							]
						})
					);
					expect(yield* timerCount('task_ladder')).toBe(0);
					expect(yield* t.quiet('task_ladder')).toBe(true);

					// Retroactive overdue task: due_on 2026-02-20 (all 4 rungs in the past) -> Decision 1b fires ONLY latest rung (`3d`)
					const overdue = yield* ops.wire_act(
						untyped({
							'tasks.create': [{ title: 'Overdue', due_on: '2026-02-20', status: 'open' }]
						})
					);
					if (overdue.kind !== 'committed' || overdue.records[0] === undefined)
						throw new Error('missing overdue');
					const overdueId = overdue.records[0].id;
					yield* t.run_due();
					const overdueLogs = (yield* logs('task_ladder')).filter((l) =>
						l.detail.includes(overdueId)
					);
					expect(overdueLogs).toHaveLength(1);
					expect(overdueLogs[0]?.detail).toBe(`due_on:3d:${overdueId}`);
				})
			)
	);

	it.live(
		'handles every: 1mo month-end anchoring, where pause/resume with zero wakes, and 2-hop zone reparenting',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, logs, timerCount } = yield* setup('2026-01-25T00:00:00.000Z');
					const eRes = yield* ops.wire_act(
						untyped({
							'entity.create': [
								{ name: 'SG Co', time_zone: 'Asia/Singapore' },
								{ name: 'IN Co', time_zone: 'Asia/Kolkata' }
							]
						})
					);
					if (
						eRes.kind !== 'committed' ||
						eRes.records[0] === undefined ||
						eRes.records[1] === undefined
					)
						throw new Error('entity failed');
					const sgId = eRes.records[0].id;
					const inId = eRes.records[1].id;
					const empRes = yield* ops.wire_act(
						untyped({
							'employment.create': [
								{
									code: 'E1',
									effective_range: { from: '2026-01-31', to: '2026-08-31' },
									entity_id: sgId
								}
							]
						})
					);
					if (empRes.kind !== 'committed' || empRes.records[0] === undefined)
						throw new Error('emp failed');
					const empId = empRes.records[0].id;
					const ctRes = yield* ops.wire_act(
						untyped({
							'contract_terms.create': [
								{
									code: 'C1',
									effective_from: '2026-01-31',
									signed_contract_period: { from: '2026-01-31', to: null },
									status: 'active',
									employment_id: empId
								}
							]
						})
					);
					if (ctRes.kind !== 'committed' || ctRes.records[0] === undefined)
						throw new Error('ct failed');
					const ctId = ctRes.records[0].id;

					// Unbounded signed_contract_period.to = null armed 0 timers for contract_terms, 1 for employment (-60d from 2026-08-31 = 2026-07-02)
					expect(yield* timerCount('contract_expiry')).toBe(1);

					// Through 15 Apr -> 31 Jan, 28 Feb, 31 Mar at 08:00 SGT (00:00Z)
					for (const day of ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-15']) {
						t.clock.set(`${day}T23:59:59.000Z`);
						yield* t.run_due();
					}
					expect((yield* logs('anniversary')).map((l) => l.at)).toEqual([
						'2026-01-31T00:00:00.000Z',
						'2026-02-28T00:00:00.000Z',
						'2026-03-31T00:00:00.000Z'
					]);

					// Pause on 16 Apr -> disarms completely; on to 14 May -> skips 30 Apr with zero wakes
					const ctRevRow = (yield* t.db.rows(Schema.Struct({ revision: Schema.Number }), {
						text: `SELECT revision FROM contract_terms WHERE id = $1`,
						params: [ctId]
					}))[0];
					if (ctRevRow === undefined) throw new Error('missing ctRev');
					yield* ops.wire_act(
						untyped({
							'contract_terms.update': [
								{ target: { id: ctId, revision: ctRevRow.revision }, set: { status: 'paused' } }
							]
						})
					);
					expect(yield* t.quiet('anniversary')).toBe(true);
					for (const day of ['2026-04-30', '2026-05-14']) {
						t.clock.set(`${day}T23:59:59.000Z`);
						yield* t.run_due();
					}
					expect((yield* logs('anniversary')).length).toBe(3);

					// Resume on 15 May AND 2-hop reparent employment -> IN Co (Asia/Kolkata +05:30 -> 08:00 IST = 02:30Z)
					const ctRevRow2 = (yield* t.db.rows(Schema.Struct({ revision: Schema.Number }), {
						text: `SELECT revision FROM contract_terms WHERE id = $1`,
						params: [ctId]
					}))[0];
					const empRevRow = (yield* t.db.rows(Schema.Struct({ revision: Schema.Number }), {
						text: `SELECT revision FROM employment WHERE id = $1`,
						params: [empId]
					}))[0];
					if (ctRevRow2 === undefined || empRevRow === undefined)
						throw new Error('missing revisions');
					yield* ops.wire_act(
						untyped({
							'contract_terms.update': [
								{ target: { id: ctId, revision: ctRevRow2.revision }, set: { status: 'active' } }
							],
							'employment.update': [
								{ target: { id: empId, revision: empRevRow.revision }, set: { entity_id: inId } }
							]
						})
					);
					for (const day of ['2026-05-31', '2026-06-30', '2026-07-02', '2026-07-09']) {
						t.clock.set(`${day}T23:59:59.000Z`);
						yield* t.run_due();
					}
					expect((yield* logs('anniversary')).map((l) => l.at)).toEqual([
						'2026-01-31T00:00:00.000Z',
						'2026-02-28T00:00:00.000Z',
						'2026-03-31T00:00:00.000Z',
						'2026-05-31T02:30:00.000Z',
						'2026-06-30T02:30:00.000Z'
					]);
					// Employment effective_range.to (2026-08-31 - 60d = 2026-07-02 at 09:00 Asia/Kolkata = 03:30Z) also moved on reparent!
					expect(yield* logs('contract_expiry')).toEqual([
						{
							kind: 'contract_expiry',
							detail: `employment.effective_range.to:-60d:${empId}`,
							at: '2026-07-02T03:30:00.000Z'
						}
					]);
				})
			)
	);

	it.live(
		'coalesces instant triggers by grain, fires dynamic-zone crons per distinct entity zone, and handles DST spring-forward',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, run, logs } = yield* setup('2026-03-08T00:00:00.000Z');
					// Two vehicles ping 2 minutes apart -> +30min rounded up to 5min grain (00:35Z) fires ONCE with both vehicles!
					yield* ops.wire_act(
						untyped({
							'vehicles.create': [
								{ plate: 'V1', status: 'en_route', last_ping_at: '2026-03-08T00:01:00.000Z' },
								{ plate: 'V2', status: 'idle', last_ping_at: '2026-03-08T00:03:00.000Z' },
								{ plate: 'V3', status: 'parked', last_ping_at: '2026-03-08T00:02:00.000Z' }
							]
						})
					);
					t.clock.advance('36min');
					yield* t.run_due();
					expect(yield* logs('fleet_health')).toEqual([
						{ kind: 'fleet_health', detail: 'last_ping_at:30min:2', at: '2026-03-08T00:35:00.000Z' }
					]);

					// LocalTime DST spring-forward gap in America/New_York (2026-03-08 02:30 does not exist -> resolves to 03:30 EDT = 07:30Z)
					yield* run(
						'schedule_local',
						{
							day: PlainDate.make('2026-03-08'),
							time: '02:30',
							zone: 'America/New_York',
							label: 'dst'
						},
						JobResult
					);
					yield* t.run_due();
					t.clock.set('2026-03-08T08:00:00.000Z');
					yield* t.run_due();
					expect(yield* logs('scheduled')).toEqual([
						{ kind: 'scheduled', detail: 'loc:dst:dst', at: '2026-03-08T07:30:00.000Z' }
					]);

					// Dynamic-zone cron: entities in Asia/Singapore (+08) and America/New_York (-05 in Jan)
					yield* ops.wire_act(
						untyped({
							'entity.create': [
								{ name: 'SG', time_zone: 'Asia/Singapore' },
								{ name: 'NY', time_zone: 'America/New_York' }
							]
						})
					);
					t.clock.set('2027-01-01T02:00:00.000Z');
					yield* t.run_due();
					expect(yield* logs('annual_notice')).toEqual([
						{ kind: 'annual_notice', detail: 'Asia/Singapore', at: '2027-01-01T01:00:00.000Z' }
					]);
					t.clock.set('2027-01-01T15:00:00.000Z');
					yield* t.run_due();
					expect(yield* logs('annual_notice')).toEqual([
						{ kind: 'annual_notice', detail: 'Asia/Singapore', at: '2027-01-01T01:00:00.000Z' },
						{ kind: 'annual_notice', detail: 'America/New_York', at: '2027-01-01T14:00:00.000Z' }
					]);
				})
			)
	);

	it.live(
		'enforces write trigger changed/where/enters, staged mode:call schedules, and approval-held timers',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, run, logs, timerCount } = yield* setup('2026-03-01T00:00:00.000Z');
					const created = yield* ops.wire_act(
						untyped({ 'tasks.create': [{ title: 'T1', status: 'open', note: 'a' }] })
					);
					if (created.kind !== 'committed' || created.records[0] === undefined)
						throw new Error('task failed');
					const id = created.records[0].id;
					yield* t.run_due();
					expect(yield* logs('entered_done')).toEqual([]);

					// Editing `note` while status stays open -> does NOT fire
					yield* ops.wire_act(
						untyped({ 'tasks.update': [{ target: { id, revision: 1 }, set: { note: 'b' } }] })
					);
					yield* t.run_due();
					expect(yield* logs('entered_done')).toEqual([]);

					// Entering `status: 'done'` -> fires once
					yield* ops.wire_act(
						untyped({ 'tasks.update': [{ target: { id, revision: 2 }, set: { status: 'done' } }] })
					);
					yield* t.run_due();
					expect(yield* logs('entered_done')).toEqual([
						{ kind: 'entered_done', detail: `update:${id}`, at: '2026-03-01T00:00:00.000Z' }
					]);

					// Editing `note` while already `done` -> does NOT re-fire `enters: true`
					yield* ops.wire_act(
						untyped({ 'tasks.update': [{ target: { id, revision: 3 }, set: { note: 'c' } }] })
					);
					yield* t.run_due();
					expect(yield* logs('entered_done')).toHaveLength(1);

					// `mode: 'call'` stages `ctx.schedule`: dropped on refusal, committed on success
					expect(
						yield* Effect.flip(
							run('call_schedule', { label: 'dropped', refuse: true }, Schema.String)
						)
					).toMatchObject({ _tag: 'ActRefused' });
					expect(yield* run('call_schedule', { label: 'kept', refuse: false }, Schema.String)).toBe(
						'ok:kept'
					);
					yield* t.run_due();
					expect((yield* logs('scheduled')).map((l) => l.detail)).toEqual(['call:kept:kept']);

					// Approval-held write arms NO timers until approved; rejection leaves zero timers
					yield* t.db.write({
						text: `INSERT INTO sys_team (id, name, policies) VALUES ('approvers', 'Approvers', ARRAY['approver']) ON CONFLICT (id) DO NOTHING`,
						params: []
					});
					const req = yield* t.as(t.member(['requester']));
					const appr = yield* t.as(t.member(['approver'], { teams: ['approvers'] }));
					const heldReject = yield* req.wire_act(
						untyped({
							'tasks.create': [{ title: 'HeldReject', due_on: '2026-03-10', status: 'open' }]
						})
					);
					expect(heldReject.kind).toBe('pending_approval');
					expect(yield* timerCount('task_ladder')).toBe(0);
					if (heldReject.kind === 'pending_approval') {
						yield* appr.approvals.decide(heldReject.request_id, {
							decision: 'reject',
							reason: 'no'
						});
					}
					expect(yield* timerCount('task_ladder')).toBe(0);

					const held = yield* req.wire_act(
						untyped({ 'tasks.create': [{ title: 'Held', due_on: '2026-03-10', status: 'open' }] })
					);
					expect(held.kind).toBe('pending_approval');
					expect(yield* timerCount('task_ladder')).toBe(0);
					if (held.kind === 'pending_approval') {
						yield* appr.approvals.decide(held.request_id, { decision: 'approve' });
					}
					expect(yield* timerCount('task_ladder')).toBe(4);
				})
			)
	);

	it.live(
		'a fan-out to its own automation under other keys is due at once, not held by the spin floor',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, run } = yield* setup('2026-04-01T00:00:00.000Z');
					yield* run('fan_self', { part: 0 }, JobResult);
					yield* t.run_due();
					const fanned = yield* t.db.rows(Schema.Struct({ detail: Schema.String }), {
						text: `SELECT detail FROM events_log WHERE kind = 'fan' ORDER BY detail`,
						params: []
					});
					expect(fanned.map((row) => row.detail)).toEqual(['1', '2', '3']);
				})
			)
	);

	it.live(
		'continues a job that starts itself again at once, and guarantees zero spurious wakes across randomized mutations',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, run, logs, timerCount } = yield* setup('2026-04-01T00:00:00.000Z');
					// A job that schedules itself again at ctx.now under its key continues at its own depth: every link runs
					yield* run('spin_self', { remaining: 15 }, JobResult);
					for (let step = 0; step < 20; step++) {
						yield* t.run_due();
						const queued = yield* t.db.rows(Schema.Struct({ due_at: Schema.String }), {
							text: `SELECT due_at::text AS due_at FROM sys_run WHERE automation = 'spin_self' AND state = 'queued' ORDER BY due_at LIMIT 1`,
							params: []
						});
						const next = queued[0];
						if (next === undefined) break;
						t.clock.set(next.due_at);
					}
					const failedSpin = yield* t.db.rows(
						Schema.Struct({ state: Schema.String, err: Schema.String }),
						{
							text: `SELECT state, coalesce(error->>'code', '') AS err FROM sys_run WHERE automation = 'spin_self' AND state = 'failed'`,
							params: []
						}
					);
					expect(failedSpin).toEqual([]);
					expect(yield* logs('spin')).toHaveLength(15);

					// Randomized mutation trace: every host wake announced by deadlines.settle fires >= 1 real due timer (zero spurious wakes)
					let seed = 0x5eed1234;
					const nextRand = () => {
						seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
						return seed;
					};
					const createdIds: { id: string; rev: number; open: boolean }[] = [];
					t.clock.set('2026-05-01T00:00:00.000Z');
					for (let step = 0; step < 25; step++) {
						const op = nextRand() % 4;
						if (op <= 1 || createdIds.length === 0) {
							const day = 1 + (nextRand() % 20);
							const due = `2026-05-${String(day).padStart(2, '0')}`;
							const r = yield* ops.wire_act(
								untyped({ 'tasks.create': [{ title: `R${step}`, due_on: due, status: 'open' }] })
							);
							if (r.kind === 'committed' && r.records[0] !== undefined) {
								createdIds.push({ id: r.records[0].id, rev: 1, open: true });
							}
						} else if (op === 2) {
							const item = createdIds[nextRand() % createdIds.length];
							if (item !== undefined) {
								const nextOpen = !item.open;
								const day = 2 + (nextRand() % 22);
								const r = yield* ops.wire_act(
									untyped({
										'tasks.update': [
											{
												target: { id: item.id, revision: item.rev },
												set: {
													status: nextOpen ? 'open' : 'done',
													due_on: `2026-05-${String(day).padStart(2, '0')}`
												}
											}
										]
									})
								);
								if (r.kind === 'committed') {
									item.rev++;
									item.open = nextOpen;
								}
							}
						} else {
							const idx = nextRand() % createdIds.length;
							const item = createdIds.splice(idx, 1)[0];
							if (item !== undefined) {
								yield* ops.wire_act(
									untyped({ 'tasks.delete': [{ target: { id: item.id, revision: item.rev } }] })
								);
							}
						}
						// Advance strictly to next announced deadline if within next 2 days, verify zero spurious wakes
						const nextRow = (yield* t.db.rows(Schema.Struct({ due_at: Schema.String }), {
							text: `SELECT due_at::text AS due_at FROM fus_timer WHERE automation = 'task_ladder' ORDER BY due_at LIMIT 1`,
							params: []
						}))[0];
						if (nextRow !== undefined) {
							const before = (yield* logs('task_ladder')).length;
							t.clock.set(nextRow.due_at);
							yield* t.run_due();
							const after = (yield* logs('task_ladder')).length;
							expect(after).toBeGreaterThan(before);
						}
					}
					// Drain remaining timers strictly by announced due_at: every wake must produce >= 1 fire
					for (let guard = 0; guard < 100; guard++) {
						const nextRow = (yield* t.db.rows(Schema.Struct({ due_at: Schema.String }), {
							text: `SELECT due_at::text AS due_at FROM fus_timer WHERE automation = 'task_ladder' ORDER BY due_at LIMIT 1`,
							params: []
						}))[0];
						if (nextRow === undefined) break;
						const before = (yield* logs('task_ladder')).length;
						if (Date.parse(nextRow.due_at) > Date.parse(t.clock.now())) t.clock.set(nextRow.due_at);
						yield* t.run_due();
						expect((yield* logs('task_ladder')).length).toBeGreaterThan(before);
					}
					expect(yield* timerCount('task_ladder')).toBe(0);
					expect(yield* t.quiet('task_ladder')).toBe(true);
				})
			)
	);
});

if (process.env['MEASURE_AUTOMATIONS'] === '1')
	it.live(
		'measure automation timer dispatch',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, timerCount } = yield* setup('2026-03-04T00:59:00.000Z');
					const now = Date.parse('2026-03-04T01:00:00.000Z');
					const dispatch = (when: number) => dispatchTimers(t.manifest, t.db, () => 0, when);
					let count = 0;
					for (const n of [100, 1000, 5000, 10000]) {
						while (count < n) {
							const size = Math.min(250, n - count);
							const res = yield* ops.wire_act(
								untyped({
									'tasks.create': Array.from({ length: size }, (_, i) => ({
										title: 'Task ' + (i + count),
										due_on: '2026-03-05',
										status: 'open'
									}))
								})
							);
							expect(res.kind).toBe('committed');
							count += size;
						}
						expect(yield* timerCount('task_ladder')).toBe(4 * n);
						yield* t.db.write({
							text:
								'CREATE TEMP TABLE held_' +
								n +
								' AS SELECT * FROM fus_timer WHERE due_at<=$1::timestamptz',
							params: [new Date(now).toISOString()]
						});
						yield* dispatch(now - 1);
						const before = performance.now();
						for (let i = 0; i < 25; i++) yield* dispatch(now - 1);
						console.log(JSON.stringify({ n, idleMs: (performance.now() - before) / 25 }));
						// Simulate a delayed wake with 10,000 distinct past instants, keeping the same number of armed rows.
						for (const distinct of n === 10000 ? [false, true] : [false]) {
							if (distinct) {
								yield* t.db.write({
									text: `WITH prior AS (
								SELECT row_id,rung,instant - row_number() OVER (ORDER BY row_id) * interval '1 second' AS at
								FROM held_10000
							) UPDATE fus_timer t SET due_at=p.at,instant=p.at FROM prior p
							WHERE t.automation='task_ladder' AND t.row_id=p.row_id AND t.rung=p.rung`,
									params: []
								});
								yield* t.db.write({
									text: 'CREATE TEMP TABLE staggered AS SELECT * FROM fus_timer WHERE due_at<=$1::timestamptz',
									params: [new Date(now).toISOString()]
								});
							}
							for (let round = 0; round < 4; round++) {
								const finish = beginSample();
								let runs = 0;
								for (;;) {
									const page = yield* dispatch(now);
									runs += page.dispatched;
									if (!page.full) break;
								}
								console.log(JSON.stringify({ n, distinct, round, runs, ...finish() }));
								expect(runs).toBe(distinct ? n : Math.ceil(n / 2000));
								expect(yield* timerCount('task_ladder')).toBe(3 * n);
								yield* t.db.write({
									text: "DELETE FROM sys_run WHERE automation='task_ladder'",
									params: []
								});
								yield* t.db.write({
									text:
										'INSERT INTO fus_timer SELECT * FROM ' + (distinct ? 'staggered' : 'held_' + n),
									params: []
								});
							}
						}
					}
				})
			),
		180_000
	);

function beginSample() {
	global.gc?.();
	const mem = process.memoryUsage();
	const start = performance.now();
	const cpu = process.cpuUsage();
	return () => {
		const ms = performance.now() - start;
		const used = process.cpuUsage(cpu);
		const after = process.memoryUsage();
		return {
			ms,
			cpuMs: (used.user + used.system) / 1000,
			heapDeltaMiB: (after.heapUsed - mem.heapUsed) / 1048576
		};
	};
}
