// Reactive schedules (`ctx.schedule`, `ctx.unschedule`, `batch`, exact 1s resolution, atomic settlement):
// proves zero-polling horizon chaining, exact 1s deadlines without 5-min bucketing or depth cliffs, atomic discard on
// failure, keyed timer upsert/earliest/cancel, coalesced single- and cross-model write bursts, and downtime catch-up.
import { Context, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from '@effect/vitest';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { JobResult, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import type { Json } from '../src/decl/values.ts';
import { Chain, digestOf } from '../src/engine/write/sql.ts';
import {
	scheduleChanges,
	scheduleConflict,
	scheduleKey,
	scheduleWrite
} from '../src/engine/runs/schedules.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { WebRead } from '../src/engine/ports.ts';

const manifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		shifts: {
			description: 'A scheduled shift',
			record_label: 'record.code',
			fields: {
				code: { kind: 'text' },
				deadline_at: { kind: 'instant' },
				done: { kind: 'bool', default: false }
			}
		},
		settings: {
			description: 'A setting',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		logs: {
			description: 'Audit log',
			record_label: 'record.note',
			fields: { note: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		shifts: {
			queries: { default: { shifts: { fields: 'all' } } },
			create: { columns: { shifts: ['code', 'deadline_at', 'done'] } },
			update: { columns: { shifts: ['code', 'deadline_at', 'done'] } },
			delete: {}
		},
		settings: {
			queries: { default: { settings: { fields: 'all' } } },
			create: { columns: { settings: ['name'] } },
			update: { columns: { settings: ['name'] } }
		},
		logs: {
			queries: { default: { logs: { fields: 'all' } } },
			create: { columns: { logs: ['note'] } }
		}
	},
	policies: {
		ops: {
			audience: 'member',
			description: 'Ops',
			grants: {
				shifts: { queries: { default: {} }, create: {}, update: {}, delete: {} },
				settings: { queries: { default: {} }, create: {}, update: {} },
				logs: { queries: { default: {} }, create: {} }
			}
		},
		audit: { audience: 'member', description: 'Audit', grants: {} }
	},
	automations: {
		horizon: {
			description: 'Single-cursor exact horizon over shifts',
			policies: ['ops'],
			starters: ['ops'],
			on: [{ model: 'shifts', verbs: ['create', 'update', 'delete'] }],
			batch: '0s'
		},
		fail_wake: {
			description: 'Stages wake then refuses',
			input: { at: { kind: 'instant' } },
			policies: ['ops'],
			starters: ['ops']
		},
		keyed: {
			description: 'Scoped keyed timers with typed input',
			input: {
				op: { kind: 'text', optional: true },
				key: { kind: 'text', optional: true },
				at: { kind: 'instant', optional: true },
				label: { kind: 'text', optional: true },
				conflict: { kind: 'text', optional: true }
			},
			policies: ['ops'],
			starters: ['ops']
		},
		canceller: {
			description: 'Cancels a keyed timer of another automation',
			input: { key: { kind: 'text' } },
			policies: ['ops'],
			starters: ['ops']
		},
		asked: {
			description: 'Records who asked, then once more by itself',
			input: { again: { kind: 'bool', optional: true } },
			policies: ['ops'],
			starters: ['ops']
		},
		twice: {
			description:
				'Reads the settings, waits on an outside call, then reads them again or writes at once',
			input: { again: { kind: 'bool' } },
			policies: ['ops'],
			starters: ['ops'],
			retry: { attempts: 2, backoff: '1s' }
		},
		burst: {
			description: 'Fixed-window multi-model batched listener',
			policies: ['ops'],
			starters: ['ops'],
			on: [
				{ model: 'shifts', verbs: ['create', 'update'] },
				{ model: 'settings', verbs: ['create', 'update'] }
			],
			batch: '2s'
		}
	},
	integrations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;

const guestSource = `export default {
	automation: {
		horizon: { body: function* (_, ctx) {
			const nowMs = Date.parse(ctx.now);
			const shifts = yield* ctx.query.shifts({ name: 'default', where: { done: { eq: false } }, limit: 100 });
			const due = [];
			let nextMs = null;
			for (const s of shifts.rows) {
				const d = Date.parse(s.deadline_at);
				if (d <= nowMs) due.push(s);
				else if (nextMs === null || d < nextMs) nextMs = d;
			}
			if (due.length > 0) {
				const cause = ctx.trigger.kind === 'system' ? ctx.trigger.cause : 'person';
				const sched = ctx.trigger.kind === 'system' && ctx.trigger.cause === 'schedule' ? ctx.trigger.at : '';
				yield* ctx.transaction([
					ctx.update.shifts(due.map((s) => ({ target: { id: s.id, revision: s.revision }, set: { done: true } }))),
					ctx.create.logs(due.map((s) => ({ note: 'fired:' + s.code + ':' + cause + ':' + sched })))
				]);
			}
			if (nextMs === null) yield* ctx.unschedule('horizon', 'next');
			else yield* ctx.schedule('horizon', {}, { at: new Date(nextMs).toISOString(), key: 'next' });
		} },
		fail_wake: { body: function* (input, ctx) {
			yield* ctx.schedule('fail_wake', { at: input.at }, { at: input.at, key: 'staged' });
			return yield* ctx.refuse('boom');
		} },
		keyed: { body: function* (input, ctx) {
			if (input.op === 'fan') {
				for (let i = 0; i < Number(input.label); i++)
					yield* ctx.schedule('horizon', {}, { key: 'next:' + i, at: input.at });
				return;
			}
			if (input.op === 'group') {
				const keys = Array.from({ length: Number(input.label) }, (_, i) => 'next:' + i);
				yield* ctx.schedule('keyed', { label: JSON.stringify(keys) }, { key: 'group', at: input.at });
				return;
			}
			if (input.op === 'reset') {
				yield* ctx.unschedule('keyed', input.key);
				yield* ctx.schedule('keyed', { label: 'reset' }, { key: input.key, at: input.at, conflict: 'keep' });
				return;
			}
			if (input.op === 'mixed') {
				yield* ctx.schedule('keyed', { label: 'first' }, { key: input.key, at: input.at, conflict: 'keep' });
				yield* ctx.schedule('keyed', { label: 'second' }, {
					key: input.key, at: '2026-09-25T10:04:00.000Z', conflict: 'earliest'
				});
				return;
			}
			if (input.op === 'repeat' && Number(input.label) > 0) {
				yield* ctx.schedule('keyed', { op: 'repeat', label: String(Number(input.label) - 1) }, {
					key: 'repeat', at: new Date(Date.parse(ctx.now) + 60000).toISOString()
				});
				return;
			}
			if (input.op === 'pair') {
				yield* ctx.schedule('horizon', {}, { key: input.key, at: input.at });
				yield* ctx.schedule('keyed', { label: 'second' }, { key: input.key, at: input.at });
				return;
			}
			if (input.op === 'cancel_refuse') {
				yield* ctx.unschedule('keyed', input.key);
				return yield* ctx.refuse('boom');
			}
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'schedule') {
				yield* ctx.create.logs([{ note: 'keyed:' + ctx.trigger.key + ':' + (input.label ?? '') + ':' + ctx.trigger.at }]);
				return;
			}
			if (input.op === 'cancel') {
				yield* ctx.unschedule('keyed', input.key);
				return;
			}
			yield* ctx.schedule('keyed', { label: input.label ?? '' }, {
				at: input.at,
				key: input.key,
				...(input.conflict ? { conflict: input.conflict } : {})
			});
		} },
		canceller: { body: function* (input, ctx) {
			const res = yield* ctx.unschedule('keyed', input.key);
			yield* ctx.create.logs([{ note: 'cancelled:' + input.key + ':' + String(res.cancelled) }]);
		} },
		asked: { body: function* (input, ctx) {
			yield* ctx.create.logs([{ note: 'asked:' + JSON.stringify(ctx.starter) }]);
			if (input.again) yield* ctx.schedule('asked', {});
		} },
		twice: { body: function* (input, ctx) {
			const read = () => ctx.query.settings({ name: 'default' });
			const first = yield* read();
			yield* ctx.web.read('https://slow.test');
			const settings = input.again ? yield* read() : first;
			yield* ctx.create.logs([{ note: 'twice:' + ctx.attempt + ':' + settings.rows.map((row) => row.name).join(',') }]);
		} },
		burst: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write') {
				yield* ctx.create.logs([{
					note: 'burst:' + ctx.trigger.changes.map(({ model, verb }) => model + '.' + verb).sort().join(',') + ':' + String(ctx.trigger.overflow === true)
				}]);
			}
		} }
	}
};`;

const untyped = (acts: { readonly [callable: string]: Json }) => acts;
const Note = Schema.Struct({ note: Schema.String });
const Queued = Schema.Struct({
	automation: Schema.String,
	key: Schema.NullOr(Schema.String),
	cause: Schema.String,
	due_at: Schema.String
});

// one outside call per test: each sets what the web port does while a run waits on it
const quiet: WebRead['Service']['read'] = (url) => Effect.succeed({ url, title: '', text: '' });
let outside = quiet;
const fixture = (now = '2026-09-25T10:00:00.000Z') =>
	Effect.gen(function* () {
		outside = quiet;
		const context = yield* Layer.build(
			TestWorkspace.layer({
				manifest,
				guest: yield* program(guestSource),
				now,
				ports: Layer.succeed(WebRead, { read: (...args) => outside(...args) })
			})
		);
		const t = Context.get(context, TestWorkspace);
		const ops = yield* t.as(t.member(['ops']));
		const start = (name: string, input: Json) => ops.run(name, input, JobResult);
		const notes = () =>
			t.db
				.rows(Note, { text: 'SELECT note FROM logs ORDER BY created_at, id', params: [] })
				.pipe(Effect.map((rows) => rows.map((r) => r.note)));
		const queued = (automation?: string) =>
			t.db.rows(Queued, {
				text:
					automation === undefined
						? `SELECT automation, trigger->>'key' AS key, cause, due_at::text AS due_at FROM sys_run WHERE state = 'queued' ORDER BY due_at, key`
						: `SELECT automation, trigger->>'key' AS key, cause, due_at::text AS due_at FROM sys_run WHERE state = 'queued' AND automation = $1 ORDER BY due_at, key`,
				params: automation === undefined ? [] : [automation]
			});
		return { t, ops, start, notes, queued };
	});

describe('keyed schedule contract', () => {
	it.live('rejects a computed schedule if its source query changed before settlement', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, queued } = yield* fixture();
				const sql = { text: 'SELECT name FROM settings ORDER BY id', params: [] };
				const digest = yield* t.db.value(Schema.String, {
					text: 'SELECT ' + digestOf(sql.text),
					params: []
				});
				const c = new Chain();
				const next = scheduleChanges(
					c,
					[
						{
							kind: 'schedule',
							automation: 'keyed',
							input: {},
							key: 'computed',
							conflict: 'replace',
							actor: 'system:test',
							depth: 1,
							starter: null,
							self: false,
							grainSeconds: 0,
							at: Date.parse('2026-09-25T10:05:00.000Z'),
							trigger: {
								kind: 'system',
								cause: 'schedule',
								key: 'computed',
								at: '2026-09-25T10:05:00.000Z',
								by: { automation: 'keyed', run: 'test' }
							}
						}
					],
					Date.parse('2026-09-25T10:00:00.000Z'),
					'true'
				);
				const write = scheduleWrite(
					c,
					t.db,
					{
						tables: ['settings'],
						fingerprints: [{ sql, digest }],
						sourceEpoch: 'test'
					},
					'true'
				);
				const changed = yield* ops.wire_act(untyped({ 'settings.create': [{ name: 'later' }] }));
				expect(changed.kind).toBe('committed');
				expect(scheduleConflict(yield* Effect.flip(write(c.sql(next + ' AS next'))))).toBe(true);
				expect(yield* queued('keyed')).toEqual([]);
			})
		)
	);

	it.live('preserves a replacement committed after cancellation observed the original row', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes } = yield* fixture();
				const at = '2026-09-25T10:03:00.000Z';
				yield* start('keyed', { key: 'x', at, label: 'original' });
				yield* t.run_due();
				const version = yield* t.db.value(Schema.String, {
					text: "SELECT id || ':' || xmin::text FROM sys_run WHERE key=$1",
					params: [scheduleKey('keyed', 'x')]
				});
				const cancel = new Chain();
				const next = scheduleChanges(
					cancel,
					[{ kind: 'cancel', automation: 'keyed', key: 'x', version }],
					Date.parse(at),
					'true'
				);
				yield* start('keyed', { key: 'x', at, label: 'replacement' });
				yield* t.run_due();
				yield* t.db.write(cancel.sql(next + ' AS next'));
				t.clock.advance('180s');
				yield* t.run_due();
				expect(yield* notes()).toEqual(['keyed:x:replacement:' + at]);
			})
		)
	);

	it.live('can cancel then keep a fresh request on the same key in one settlement', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes } = yield* fixture();
				const at = '2026-09-25T10:03:00.000Z';
				yield* start('keyed', { key: 'x', at, label: 'original' });
				yield* t.run_due();
				yield* start('keyed', { key: 'x', at, op: 'reset' });
				yield* t.run_due();
				t.clock.advance('180s');
				yield* t.run_due();
				expect(yield* notes()).toEqual(['keyed:x:reset:' + at]);
			})
		)
	);

	it.live('applies keep then earliest in order against both an empty and an occupied key', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes } = yield* fixture();
				yield* start('keyed', { key: 'busy', at: '2026-09-25T10:05:00.000Z', label: 'later' });
				yield* t.run_due();
				for (const key of ['busy', 'free'])
					yield* start('keyed', { op: 'mixed', key, at: '2026-09-25T10:03:00.000Z' });
				yield* t.run_due();
				t.clock.advance('300s');
				yield* t.run_due();
				expect((yield* notes()).sort()).toEqual([
					'keyed:busy:second:2026-09-25T10:04:00.000Z',
					'keyed:free:first:2026-09-25T10:03:00.000Z'
				]);
			})
		)
	);

	it.live('allows one keyed future wake per pass across more than eight short intervals', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes } = yield* fixture();
				yield* start('keyed', { op: 'repeat', label: '10' });
				for (let i = 0; i <= 10; i++) {
					yield* t.run_due();
					t.clock.advance('60s');
				}
				expect(yield* notes()).toEqual(['keyed:repeat:0:2026-09-25T10:10:00.000Z']);
			})
		)
	);

	it.live('preserves the winning payload and trigger when an earlier run already exists', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes } = yield* fixture();
				yield* start('keyed', { key: 'k', at: '2026-09-25T10:03:00.000Z', label: 'alpha' });
				yield* t.run_due();
				yield* start('keyed', {
					key: 'k',
					at: '2026-09-25T10:10:00.000Z',
					label: 'beta',
					conflict: 'earliest'
				});
				yield* t.run_due();
				t.clock.advance('181s');
				yield* t.run_due();
				expect(yield* notes()).toContain('keyed:k:alpha:2026-09-25T10:03:00.000Z');
			})
		)
	);

	it.live('keeps the same local key for two different target automations', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, queued } = yield* fixture();
				yield* start('keyed', { op: 'pair', key: 'next', at: '2026-09-25T10:03:00.000Z' });
				yield* t.run_due();
				expect(
					(yield* queued())
						.filter((q) => q.key === 'next')
						.map((q) => q.automation)
						.sort()
				).toEqual(['horizon', 'keyed']);
			})
		)
	);

	it.live('leaves an existing schedule intact when the cancelling run refuses', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, queued } = yield* fixture();
				yield* start('keyed', { key: 'x', at: '2026-09-25T10:03:00.000Z', label: 'alpha' });
				yield* t.run_due();
				const before = yield* queued('keyed');
				expect(before).toHaveLength(1);
				yield* start('keyed', { op: 'cancel_refuse', key: 'x' });
				yield* Effect.flip(t.run_due());
				expect(yield* queued('keyed')).toEqual(before);
			})
		)
	);
});

describe('reactive schedules (ctx.schedule, ctx.unschedule, batch)', () => {
	it.live(
		'chains exact 1s horizon schedules across closely spaced deadlines and clears to idle',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, ops, notes, queued } = yield* fixture();
					// Two shifts 2 minutes apart (below old 5-min BUCKET_MS) — exact firing, zero depth cliff
					yield* ops.wire_act(
						untyped({
							'shifts.create': [
								{ code: 'S1', deadline_at: '2026-09-25T10:02:13.000Z', done: false },
								{ code: 'S2', deadline_at: '2026-09-25T10:04:07.000Z', done: false }
							]
						})
					);
					yield* t.run_due();
					const afterCreate = yield* queued('horizon');
					expect(afterCreate).toHaveLength(1);
					const firstQueued = afterCreate[0];
					expect(firstQueued?.cause).toBe('schedule');
					expect(firstQueued?.key).toBe('next');
					expect(Date.parse(firstQueued?.due_at ?? '')).toBe(
						Date.parse('2026-09-25T10:02:13.000Z')
					);

					// Advance to exact S1 deadline (10:02:13)
					t.clock.advance('133s');
					yield* t.run_due();
					expect(yield* notes()).toContain('fired:S1:schedule:2026-09-25T10:02:13.000Z');
					const afterFirst = yield* queued('horizon');
					expect(afterFirst).toHaveLength(1);
					expect(Date.parse(afterFirst[0]?.due_at ?? '')).toBe(
						Date.parse('2026-09-25T10:04:07.000Z')
					);

					// Simulate downtime across S2 (wake late at 10:06:00) — catches up immediately with original scheduled `at`
					t.clock.advance('227s');
					yield* t.run_due();
					expect(yield* notes()).toContain('fired:S2:schedule:2026-09-25T10:04:07.000Z');
					// All done → ctx.unschedule clears horizon to completely idle
					expect(yield* queued('horizon')).toEqual([]);
				})
			)
	);

	it.live('discards staged ctx.schedule atomically when a run refuses or fails', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, queued } = yield* fixture();
				yield* start('fail_wake', { at: '2026-09-25T10:05:00.000Z' });
				yield* Effect.flip(t.run_due());
				expect(yield* queued('fail_wake')).toEqual([]);
			})
		)
	);

	it.live('supports keyed timers with typed input, conflict earliest, and ctx.unschedule', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, start, notes, queued } = yield* fixture();
				yield* start('keyed', { key: 'a', at: '2026-09-25T10:02:00.000Z', label: 'alpha' });
				yield* start('keyed', { key: 'b', at: '2026-09-25T10:03:00.000Z', label: 'beta' });
				yield* start('keyed', { key: 'c', at: '2026-09-25T10:04:00.000Z', label: 'gamma' });
				yield* t.run_due();

				// conflict: 'earliest' keeps 10:03 when asked for 10:10, then pulls forward to 10:02:30
				yield* start('keyed', {
					key: 'b',
					at: '2026-09-25T10:10:00.000Z',
					label: 'beta-later',
					conflict: 'earliest'
				});
				yield* t.run_due();
				const mid = yield* queued('keyed');
				expect(Date.parse(mid.find((r) => r.key === 'b')?.due_at ?? '')).toBe(
					Date.parse('2026-09-25T10:03:00.000Z')
				);

				yield* start('keyed', {
					key: 'b',
					at: '2026-09-25T10:02:30.000Z',
					label: 'beta-early',
					conflict: 'earliest'
				});
				// Cancel 'a' via self unschedule and 'c' via cross-automation ctx.unschedule
				yield* start('keyed', { op: 'cancel', key: 'a' });
				yield* start('canceller', { key: 'c' });
				yield* t.run_due();

				const remaining = yield* queued('keyed');
				expect(remaining.map((r) => r.key)).toEqual(['b']);

				t.clock.advance('300s');
				yield* t.run_due();
				const log = yield* notes();
				expect(log).toContain('cancelled:c:true');
				expect(log).toContain('keyed:b:beta-early:2026-09-25T10:02:30.000Z');
				expect(log.some((n) => n.startsWith('keyed:a:'))).toBe(false);
				expect(log.some((n) => n.startsWith('keyed:c:'))).toBe(false);
			})
		)
	);

	it.live(
		'a body reads who asked as ctx.starter: a member, an administrator with every policy, an envoy on a direct message as the member it is linked to; nobody for an envoy in a group or the run a run schedules',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, notes } = yield* fixture();
					const rep = t.member(['ops']),
						boss = t.member([], { admin: true }),
						linked = t.member(['audit'], { teams: ['auditors'] });
					if (linked.actor.kind !== 'member') throw new Error('The fixture member is a member.');
					// the envoy's own policies let it start the run; the engine binds its sender's member (`linked`) on a direct
					// message alone, so in a group the same sender is nobody's start
					const group = {
							kind: 'envoy' as const,
							envoy: 'desk',
							instance: 'wa',
							sender: '+65',
							member: linked.id
						},
						direct = { ...group, linked: linked.actor },
						job: string = 'asked';
					for (const who of [
						rep,
						boss,
						{ actor: direct, policies: ['ops'], admin: false },
						{ actor: group, policies: ['ops'], admin: false }
					])
						yield* (yield* t.as(who)).run(job, { again: who === rep }, JobResult);
					yield* t.run_due();
					expect((yield* notes()).toSorted()).toEqual(
						[
							{ id: rep.id, policies: ['ops'] },
							{ id: boss.id, policies: ['ops', 'audit'] },
							{ id: linked.id, policies: ['audit'] },
							null,
							null
						]
							.map((starter) => 'asked:' + JSON.stringify(starter))
							.toSorted()
					);
				})
			)
	);

	it.live(
		'a row edited while its run waits on an outside call is a conflict, retried, whether the run reads it again or writes next',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					for (const again of [true, false]) {
						const { t, start, notes } = yield* fixture();
						yield* t.db.write({
							text: "INSERT INTO settings (id, name) VALUES (gen_random_uuid(), 'first')",
							params: []
						});
						// a person edits the row while the first attempt waits
						let waits = 0;
						outside = (url) =>
							(waits++ === 0
								? t.db.write({ text: "UPDATE settings SET name = 'edited'", params: [] })
								: Effect.void
							).pipe(Effect.orDie, Effect.as({ url, title: '', text: '' }));
						yield* start('twice', { again });
						yield* t.run_due();
						const run = () =>
							t.db.rows(
								Schema.Struct({
									state: Schema.String,
									attempts: Schema.Int,
									code: Schema.NullOr(Schema.String)
								}),
								{
									text: "SELECT state, attempts, results -> 0 -> 'error' ->> 'code' AS code FROM sys_run WHERE automation = 'twice'",
									params: []
								}
							);
						expect(yield* run()).toEqual([{ state: 'queued', attempts: 1, code: 'conflict' }]);
						t.clock.advance('10s');
						yield* t.run_due();
						expect(yield* run()).toEqual([{ state: 'succeeded', attempts: 2, code: 'conflict' }]);
						expect(yield* notes()).toEqual(['twice:2:edited']);
					}
				})
			)
	);

	it.live('coalesces rapid writes into one run that lists them all, across models and verbs', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, notes, queued } = yield* fixture();
				// Three separate statements within the 2s batch window → 1 queued run with the 3 changes
				yield* ops.wire_act(
					untyped({
						'shifts.create': [{ code: 'B1', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.wire_act(
					untyped({
						'shifts.create': [{ code: 'B2', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.wire_act(
					untyped({
						'shifts.create': [{ code: 'B3', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				expect(yield* queued('burst')).toHaveLength(1);

				t.clock.advance('3s');
				yield* t.run_due();
				expect(yield* notes()).toEqual(['burst:shifts.create,shifts.create,shifts.create:false']);

				// Cross-model burst (shifts + settings in same 2s window) → 1 run with both
				yield* ops.wire_act(
					untyped({
						'shifts.create': [{ code: 'B4', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.wire_act(
					untyped({
						'settings.create': [{ name: 'late_minutes' }]
					})
				);
				expect(yield* queued('burst')).toHaveLength(1);

				t.clock.advance('3s');
				yield* t.run_due();
				expect((yield* notes()).at(-1)).toBe('burst:settings.create,shifts.create:false');
			})
		)
	);
});

if (process.env['MEASURE_AUTOMATIONS'] === '1')
	it.live(
		'measure automation fan-out',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, start, queued } = yield* fixture();
					for (const size of [1, 10, 100, 250, 500, 'group'] as const) {
						const grouped = size === 'group';
						for (let round = 0; round < 4; round++) {
							yield* start('keyed', {
								op: grouped ? 'group' : 'fan',
								label: grouped ? '500' : String(size),
								at: '2026-09-25T11:03:00.000Z'
							});
							const finish = beginSample();
							yield* t.run_due();
							const sample = finish();
							const rows = yield* queued(grouped ? 'keyed' : 'horizon');
							expect(rows.length).toBe(grouped ? 1 : size);
							console.log(JSON.stringify({ size, round, runs: rows.length, ...sample }));
							yield* t.db.write({
								text: "DELETE FROM sys_run WHERE state='queued' AND automation IN ('horizon','keyed')",
								params: []
							});
						}
					}
				})
			),
		120_000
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
