// The built-in retention pass on PGlite: what it deletes and keeps, its bounded batch, the configured retention and
// interval, and that no person, list or assistant can start it.
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { TestWorkspace, type Kit } from '../../fuselage-cli/src/test/index.ts';
import { makePruner, PRUNE } from '../src/engine/runs/prune.ts';
import { retentionState } from '../src/engine/runs/retention.ts';
import { Retention, StoredRetention } from '../src/protocol/shell-schemas.ts';
import { startable_automations } from '../src/shell/nav.ts';
import { manifest } from './catalogue-fixture.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const workspace = Effect.gen(function* () {
	const context = yield* Layer.build(TestWorkspace.layer({ manifest, now: NOW }));
	return {
		t: Context.get(context, TestWorkspace),
		pruner: yield* makePruner().pipe(Effect.provide(context))
	};
});
const write = (t: Pick<Kit, 'db'>, text: string) => t.db.write({ text, params: [] });
const ids = (t: Pick<Kit, 'db'>, text: string) =>
	t.db
		.read([{ text, params: [] }])
		.pipe(Effect.map(([result]) => (result?.rows ?? []).map((row) => String(row['id']))));
/** Inbox notices `[id, at, read_at]` for one member. */
const notices = (rows: readonly (readonly [string, string, string | null])[]) =>
	`INSERT INTO sys_notification (id, recipient, title, member, at, read_at) VALUES ${rows
		.map(
			([id, at, read]) =>
				`('${id}', '{}', 'Notice', 'u1', '${at}', ${read === null ? 'NULL' : `'${read}'`})`
		)
		.join(', ')}`;

describe('built-in retention', () => {
	it.live(
		'expires only derived work hints at seven days, in bounded batches, preserving each reply',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, pruner } = yield* workspace;
					const meta = `'{"tag":"reply","receipts":[{"outcome":"committed"}],"learned":{"scope":"s","keys":["model:tasks"]}}'::jsonb`;
					const cutoff = `'${NOW}'::timestamptz - interval '7 days'`;
					yield* write(
						t,
						`INSERT INTO sys_message (id, role, created_at, text, meta)
					SELECT 'old-' || n, 'assistant', ${cutoff} - n * interval '1 second', 'reply-' || n, ${meta}
					FROM generate_series(0, 32) n`
					);
					yield* write(
						t,
						`INSERT INTO sys_message (id, role, created_at, meta) VALUES
					('fresh', 'assistant', ${cutoff} + interval '1 millisecond', ${meta}),
					('other', 'user', ${cutoff}, ${meta}),
					('ordinary', 'assistant', ${cutoff}, ${meta} - 'learned')`
					);
					const remaining = () =>
						ids(t, "SELECT id FROM sys_message WHERE meta ? 'learned' ORDER BY id");
					const now = Date.parse(NOW);
					expect((yield* pruner.prune(now)).continued).toBe(now);
					expect(yield* remaining()).toEqual(['fresh', 'old-0', 'other']);
					expect((yield* pruner.prune(now)).continued).toBeUndefined();
					expect(yield* remaining()).toEqual(['fresh', 'other']);
					yield* pruner.prune(now + 1);
					expect(yield* remaining()).toEqual(['other']);
					expect(
						yield* ids(
							t,
							`SELECT count(*) AS id FROM sys_message
					WHERE meta = ${meta} - 'learned' AND text = 'reply-' || substr(id, 5)`
						)
					).toEqual(['33']);
					expect(yield* ids(t, 'SELECT count(*) AS id FROM sys_message')).toEqual(['36']);
				})
			)
	);
	it.live('read notifications past 30 days go; unread and recently read ones stay', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, pruner } = yield* workspace;
				yield* write(
					t,
					notices([
						['old_read', '2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z'],
						['old_unread', '2025-01-01T00:00:00Z', null],
						['young_read', '2026-09-01T00:00:00Z', '2026-09-20T00:00:00Z']
					])
				);
				yield* pruner.prune(Date.parse(NOW));
				expect(yield* ids(t, 'SELECT id FROM sys_notification ORDER BY id')).toEqual([
					'old_unread',
					'young_read'
				]);
			})
		)
	);

	it.live('finished runs past 90 days go; running, queued and recent ones stay', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, pruner } = yield* workspace;
				yield* write(
					t,
					`INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, finished_at) VALUES
					('old_done', 'x', '{}', '2026-01-01', 'cron', 0, 'succeeded', '2026-01-01'),
					('old_failed', 'x', '{}', '2026-01-01', 'cron', 0, 'failed', '2026-01-02'),
					('old_running', 'x', '{}', '2026-01-01', 'cron', 0, 'running', NULL),
					('old_queued', 'x', '{}', '2027-01-01', 'cron', 0, 'queued', NULL),
					('young_done', 'x', '{}', '2026-09-01', 'cron', 0, 'succeeded', '2026-09-01')`
				);
				yield* pruner.prune(Date.parse(NOW));
				expect(yield* ids(t, `SELECT id FROM sys_run WHERE automation = 'x' ORDER BY id`)).toEqual([
					'old_queued',
					'old_running',
					'young_done'
				]);
			})
		)
	);

	it.live('a pass deletes at most 10,000 rows per kind and queues its continuation', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, pruner } = yield* workspace;
				yield* write(
					t,
					`INSERT INTO sys_notification (id, recipient, title, member, at, read_at)
					SELECT 'n' || n, '{}', 'Notice', 'u1', '2026-01-01', '2026-01-02' FROM generate_series(1, 10001) n`
				);
				const pass = yield* pruner.prune(Date.parse(NOW));
				expect(pass.continued).toBe(Date.parse(NOW));
				expect(yield* ids(t, 'SELECT count(*)::text AS id FROM sys_notification')).toEqual(['1']);
				expect(
					yield* ids(t, `SELECT state AS id FROM sys_run WHERE automation = '${PRUNE}'`)
				).toEqual(['queued']);
			})
		)
	);

	it.live(
		'the configured retention replaces the defaults and legacy out-of-range rows clamp on read',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, pruner } = yield* workspace;
					// Strict Retention rejects out-of-range values and removed keys on write.
					for (const bad of [
						{ notifications_days: 6, runs_days: 90 },
						{ notifications_days: 366, runs_days: 90 },
						{ notifications_days: 30, runs_days: 6 },
						{ notifications_days: 30, runs_days: 366 },
						{ notifications_days: 30, runs_days: 90, every_days: 7 },
						{ notifications_days: 30, runs_days: 90, hour: 2 }
					]) {
						expect(
							yield* Effect.isFailure(
								Schema.decodeUnknownEffect(Retention, { onExcessProperty: 'error' })(bad)
							)
						).toBe(true);
					}
					// Legacy persisted rows with <7, >365, or removed keys decode cleanly by clamping into [7, 365] and stripping removed keys.
					expect(
						Schema.decodeUnknownSync(StoredRetention)({
							notifications_days: 3,
							runs_days: 500,
							every_days: 7,
							hour: 2
						})
					).toEqual({ notifications_days: 7, runs_days: 365 });

					yield* write(
						t,
						`INSERT INTO sys_config (key, value) VALUES ('retention', '{"notifications_days":5,"runs_days":10,"every_days":7,"hour":2}')`
					);
					// notifications_days: 5 clamps to 7 on read; read_week_ago (7d 10h old) goes, read_6d_ago (6d old) stays.
					expect((yield* retentionState(t.db)).settings).toEqual({
						notifications_days: 7,
						runs_days: 10
					});
					yield* write(
						t,
						notices([
							['read_week_ago', '2026-09-01T00:00:00Z', '2026-09-18T00:00:00Z'],
							['read_six_days_ago', '2026-09-01T00:00:00Z', '2026-09-19T12:00:00Z']
						])
					);
					yield* write(
						t,
						`INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, finished_at) VALUES
					('three_weeks', 'x', '{}', '2026-09-04', 'cron', 0, 'succeeded', '2026-09-04'),
					('last_week', 'x', '{}', '2026-09-20', 'cron', 0, 'succeeded', '2026-09-20')`
					);
					yield* pruner.prune(Date.parse(NOW));
					expect(yield* ids(t, 'SELECT id FROM sys_notification')).toEqual(['read_six_days_ago']);
					expect(yield* ids(t, `SELECT id FROM sys_run WHERE automation = 'x'`)).toEqual([
						'last_week'
					]);
				})
			)
	);

	it.live(
		'the daily pass runs once per workspace-zone day from 03:00 regardless of legacy cadence keys',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, pruner } = yield* workspace;
					// Even if an old DB row still carries removed cadence keys, daily hygiene is never delayed.
					yield* write(
						t,
						`INSERT INTO sys_config (key, value) VALUES ('retention', '{"every_days":7,"hour":23}'), ('retention.pass', '2026-09-25')`
					);
					yield* write(t, notices([['old_read', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']]));
					// Same workspace day after 03:00 does not re-run.
					expect(yield* pruner.daily(Date.parse('2026-09-25T23:00:00.000Z'))).toBeUndefined();
					// Next workspace day before 03:00 waits for the 03:00 quiet boundary.
					expect(yield* pruner.daily(Date.parse('2026-09-26T02:59:59.000Z'))).toBeUndefined();
					expect(yield* ids(t, 'SELECT id FROM sys_notification')).toEqual(['old_read']);
					// At 03:00 on the next workspace day, the daily pass runs and records the pass day.
					expect(yield* pruner.daily(Date.parse('2026-09-26T03:00:00.000Z'))).toBeDefined();
					expect(yield* ids(t, 'SELECT id FROM sys_notification')).toEqual([]);
					expect(
						yield* ids(t, `SELECT value AS id FROM sys_config WHERE key = 'retention.pass'`)
					).toEqual(['2026-09-26']);
				})
			)
	);

	it.live('no person, list or assistant can start the pass', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t } = yield* workspace;
				const admin = yield* t.as(t.admin);
				const name: string = PRUNE;
				expect(t.manifest.automations[name]).toBeUndefined();
				expect(startable_automations(t.manifest, admin.authority).map((a) => a.name)).not.toContain(
					name
				);
				expect(yield* Effect.flip(admin.run(name, {}, Schema.Unknown))).toMatchObject({
					_tag: 'ActRefused',
					code: 'not_found'
				});
			})
		)
	);
});
