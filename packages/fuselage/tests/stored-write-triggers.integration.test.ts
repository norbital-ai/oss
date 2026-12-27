// Runs stored by a release that wrote a write trigger as `model`, `verb` and `records` are carried to its `changes` when a
// host migrates the database to this one: the run that was queued then runs, and the runs list reads the ones that ended.
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Result, Schema } from 'effect';
import type { Authority } from '../src/engine/contracts.ts';
import { decode_projected_manifest, layered } from '../src/engine/manifest.ts';
import { runList } from '../src/engine/runs/rows.ts';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			notes: {
				description: 'A note',
				record_label: 'record.text',
				fields: { text: { kind: 'text' } }
			},
			echoes: {
				description: 'What a run heard',
				record_label: 'record.said',
				fields: { said: { kind: 'text' } }
			}
		},
		relationships: {},
		exposures: {
			notes: { queries: { default: { notes: { fields: 'all' } } } },
			echoes: {
				queries: { default: { echoes: { fields: 'all' } } },
				create: { columns: { echoes: ['said'] } }
			}
		},
		integrations: {},
		policies: {
			scribe: {
				description: 'Writes what it heard',
				grants: { echoes: { queries: { default: {} }, create: {} } }
			}
		},
		apps: {},
		automations: {
			heard: { description: 'Hears every note', policies: ['scribe'], on: [{ model: 'notes' }] }
		},
		custom_fields: {},
		agent: { skills: {} }
	})
);
const guest = program(`export default { automation: { heard: { body: function* (_, ctx) {
	yield* ctx.create.echoes([{ said: JSON.stringify(ctx.trigger.changes) }]);
} } } };`);

const QUEUED = '019a0000-0000-7000-8000-000000000001',
	ENDED = '019a0000-0000-7000-8000-000000000002',
	OVERFLOWED = '019a0000-0000-7000-8000-000000000003';
const admin: Authority = {
	key: 'boss',
	admin: true,
	policies: [],
	models: {},
	automations: [],
	limits: [],
	teamTree: [],
	actor: {
		kind: 'member',
		id: 'boss',
		email: null,
		phone: null,
		external: false,
		teams: [],
		team_path: [],
		admin: true,
		party: null
	},
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] }
};
const Stored = Schema.Struct({ id: Schema.String, trigger: Schema.Json });

const workspace = Layer.effectContext(
	Effect.gen(function* () {
		return yield* Layer.build(
			TestWorkspace.layer({ manifest, guest: yield* guest, now: '2026-06-01T00:00:00.000Z' })
		);
	})
);

layer(workspace)('write triggers an earlier release stored', (it) => {
	it.effect(
		'a migration carries them to `changes`: the queued run runs, and the runs list reads every one',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace;
				const by = { automation: 'heard', run: ENDED };
				yield* t.db.write({
					text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, finished_at, trigger) VALUES
					($1, 'heard', '{}', '2026-05-31T00:00:00Z', 'write', 0, 'queued', NULL, $4::jsonb),
					($2, 'heard', '{}', '2026-05-30T00:00:00Z', 'write', 0, 'succeeded', '2026-05-30T00:00:01Z', $5::jsonb),
					($3, 'heard', '{}', '2026-05-29T00:00:00Z', 'write', 0, 'succeeded', '2026-05-29T00:00:01Z', $6::jsonb)`,
					params: [
						QUEUED,
						ENDED,
						OVERFLOWED,
						JSON.stringify({
							kind: 'system',
							cause: 'write',
							model: 'notes',
							verb: 'create',
							records: ['n2', 'n1']
						}),
						JSON.stringify({
							kind: 'system',
							cause: 'write',
							model: 'notes',
							verb: 'delete',
							records: ['n3'],
							by
						}),
						JSON.stringify({
							kind: 'system',
							cause: 'write',
							model: 'notes',
							verb: 'update',
							records: [],
							overflow: true
						})
					]
				});
				const stored = t.db.rows(Stored, {
					text: `SELECT id, trigger FROM sys_run WHERE automation = 'heard' ORDER BY id`,
					params: []
				});
				const carried = [
					{
						id: QUEUED,
						trigger: {
							kind: 'system',
							cause: 'write',
							changes: [
								{ model: 'notes', verb: 'create', id: 'n2' },
								{ model: 'notes', verb: 'create', id: 'n1' }
							]
						}
					},
					{
						id: ENDED,
						trigger: {
							kind: 'system',
							cause: 'write',
							changes: [{ model: 'notes', verb: 'delete', id: 'n3' }],
							by
						}
					},
					{
						id: OVERFLOWED,
						trigger: { kind: 'system', cause: 'write', changes: [], overflow: true }
					}
				];
				// what a host runs as it moves a workspace to a release: `apply_migrations`
				yield* TestDb.migrate(t.db, layered(manifest));
				expect(yield* stored).toEqual(carried);
				yield* t.run_due();
				expect(
					yield* t.db.value(Schema.fromJsonString(Schema.Json), {
						text: 'SELECT said FROM echoes',
						params: []
					})
				).toEqual(carried[0]?.trigger.changes);
				expect(
					(yield* runList(t.db, admin, { limit: 10, automation: 'heard' })).rows.map((run) => [run.id, run.status, run.trigger])
				).toEqual([
					[QUEUED, 'succeeded', carried[0]?.trigger],
					[ENDED, 'succeeded', carried[1]?.trigger],
					[OVERFLOWED, 'succeeded', carried[2]?.trigger]
				]);
				// a holder reads the run, not which records it started from: they may not read them all
				const holder = { ...admin, admin: false, automations: ['heard'] };
				expect(
					(yield* runList(t.db, holder, { limit: 10, automation: 'heard' })).rows.map((run) => [run.id, run.trigger])
				).toEqual([
					[QUEUED, { kind: 'system', cause: 'write', changes: [{ model: 'notes', verb: 'create' }, { model: 'notes', verb: 'create' }] }],
					[ENDED, { kind: 'system', cause: 'write', changes: [{ model: 'notes', verb: 'delete' }], by }],
					[OVERFLOWED, carried[2]?.trigger]
				]);
				// a second migration finds nothing to carry
				yield* TestDb.migrate(t.db, layered(manifest));
				expect(yield* stored).toEqual(carried);
			})
	);
});
