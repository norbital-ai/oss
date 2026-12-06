// Reactive schedules (`ctx.schedule`, `ctx.unschedule`, `batch`, exact 1s resolution, atomic settlement):
// proves zero-polling horizon chaining, exact 1s deadlines without 5-min bucketing or depth cliffs, atomic discard on
// failure, keyed timer upsert/earliest/cancel, coalesced single- and cross-model write bursts, and downtime catch-up.
import { Context, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from '@effect/vitest';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { JobResult, TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import type { Json } from '../src/decl/values.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';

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
			outputs: { default: { shifts: { fields: 'all' } } },
			create: { columns: { shifts: ['code', 'deadline_at', 'done'] } },
			update: { columns: { shifts: ['code', 'deadline_at', 'done'] } },
			delete: {}
		},
		settings: {
			outputs: { default: { settings: { fields: 'all' } } },
			create: { columns: { settings: ['name'] } },
			update: { columns: { settings: ['name'] } }
		},
		logs: {
			outputs: { default: { logs: { fields: 'all' } } },
			create: { columns: { logs: ['note'] } }
		}
	},
	policies: {
		ops: {
			description: 'Ops',
			grants: {
				shifts: { outputs: { default: {} }, create: {}, update: {}, delete: {} },
				settings: { outputs: { default: {} }, create: {}, update: {} },
				logs: { outputs: { default: {} }, create: {} }
			},
			capabilities: { automations: ['horizon', 'fail_wake', 'keyed', 'canceller', 'burst'] }
		}
	},
	automations: {
		horizon: {
			description: 'Single-cursor exact horizon over shifts',
			policies: ['ops'],
			on: [{ model: 'shifts', verbs: ['create', 'update', 'delete'] }],
			batch: '0s'
		},
		fail_wake: {
			description: 'Stages wake then refuses',
			input: { at: { kind: 'instant' } },
			policies: ['ops']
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
			policies: ['ops']
		},
		canceller: {
			description: 'Cancels a keyed timer of another automation',
			input: { key: { kind: 'text' } },
			policies: ['ops']
		},
		burst: {
			description: 'Fixed-window multi-model batched listener',
			policies: ['ops'],
			on: [
				{ model: 'shifts', verbs: ['create', 'update'] },
				{ model: 'settings', verbs: ['create', 'update'] }
			],
			batch: '2s'
		}
	},
	integrations: {},
	mcp: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} },
	needs: []
} satisfies EngineManifest;

const guestSource = `export default {
	automation: {
		horizon: { body: function* (_, ctx) {
			const nowMs = Date.parse(ctx.now);
			const { shifts } = yield* ctx.query({ shifts: { where: { done: { eq: false } }, fields: ['id', 'revision', 'code', 'deadline_at'], limit: 100 } });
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
				yield* ctx.act({
					'shifts.update': due.map((s) => ({ target: { id: s.id, revision: s.revision }, set: { done: true } })),
					'logs.create': due.map((s) => ({ note: 'fired:' + s.code + ':' + cause + ':' + sched }))
				});
			}
			if (nextMs === null) yield* ctx.unschedule('horizon', 'next');
			else yield* ctx.schedule('horizon', {}, { at: new Date(nextMs).toISOString(), key: 'next' });
		} },
		fail_wake: { body: function* (input, ctx) {
			yield* ctx.schedule('fail_wake', { at: input.at }, { at: input.at, key: 'staged' });
			return yield* ctx.refuse('boom');
		} },
		keyed: { body: function* (input, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'schedule') {
				yield* ctx.act({ 'logs.create': [{ note: 'keyed:' + ctx.trigger.key + ':' + (input.label ?? '') + ':' + ctx.trigger.at }] });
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
			yield* ctx.act({ 'logs.create': [{ note: 'cancelled:' + input.key + ':' + String(res.cancelled) }] });
		} },
		burst: { body: function* (_, ctx) {
			if (ctx.trigger.kind === 'system' && ctx.trigger.cause === 'write') {
				yield* ctx.act({
					'logs.create': [{
						note: 'burst:' + ctx.trigger.model + ':' + ctx.trigger.verb + ':' + ctx.trigger.records.length + ':' + String(ctx.trigger.overflow === true)
					}]
				});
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

const fixture = (now = '2026-09-25T10:00:00.000Z') =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			TestWorkspace.layer({ manifest, guest: yield* program(guestSource), now })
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
						? `SELECT automation, key, cause, due_at::text AS due_at FROM sys_run WHERE state = 'queued' ORDER BY due_at, key`
						: `SELECT automation, key, cause, due_at::text AS due_at FROM sys_run WHERE state = 'queued' AND automation = $1 ORDER BY due_at, key`,
				params: automation === undefined ? [] : [automation]
			});
		return { t, ops, start, notes, queued };
	});

describe('reactive schedules (ctx.schedule, ctx.unschedule, batch)', () => {
	it.live('chains exact 1s horizon schedules across closely spaced deadlines and clears to idle', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, notes, queued } = yield* fixture();
				// Two shifts 2 minutes apart (below old 5-min BUCKET_MS) — exact firing, zero depth cliff
				yield* ops.act(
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
				expect(Date.parse(firstQueued?.due_at ?? '')).toBe(Date.parse('2026-09-25T10:02:13.000Z'));

				// Advance to exact S1 deadline (10:02:13)
				t.clock.advance('133s');
				yield* t.run_due();
				expect(yield* notes()).toContain('fired:S1:schedule:2026-09-25T10:02:13.000Z');
				const afterFirst = yield* queued('horizon');
				expect(afterFirst).toHaveLength(1);
				expect(Date.parse(afterFirst[0]?.due_at ?? '')).toBe(Date.parse('2026-09-25T10:04:07.000Z'));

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
				yield* t.run_due();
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

	it.live('coalesces rapid single-model writes (merging records) and cross-model bursts (overflow: true)', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, ops, notes, queued } = yield* fixture();
				// Three separate statements within the 2s batch window → 1 queued run with 3 merged IDs
				yield* ops.act(
					untyped({
						'shifts.create': [{ code: 'B1', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.act(
					untyped({
						'shifts.create': [{ code: 'B2', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.act(
					untyped({
						'shifts.create': [{ code: 'B3', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				expect(yield* queued('burst')).toHaveLength(1);

				t.clock.advance('3s');
				yield* t.run_due();
				expect(yield* notes()).toEqual(['burst:shifts:create:3:false']);

				// Cross-model burst (shifts + settings in same 2s window) → 1 run with overflow: true
				yield* ops.act(
					untyped({
						'shifts.create': [{ code: 'B4', deadline_at: '2026-09-25T12:00:00.000Z', done: false }]
					})
				);
				yield* ops.act(
					untyped({
						'settings.create': [{ name: 'late_minutes' }]
					})
				);
				expect(yield* queued('burst')).toHaveLength(1);

				t.clock.advance('3s');
				yield* t.run_due();
				expect((yield* notes()).at(-1)).toMatch(/^burst:(shifts|settings):create:0:true$/);
			})
		)
	);
});
