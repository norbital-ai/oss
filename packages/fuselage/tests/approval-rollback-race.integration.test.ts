import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Schema } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { requesters: { policies: ['requester'] }, reviewers: { policies: ['reviewer'] } };

const recordId = '0199a000-0000-7000-8000-000000000001',
	requesterId = '0199a000-0000-7000-8000-000000000002',
	reviewerId = '0199a000-0000-7000-8000-000000000003',
	secondId = '0199a000-0000-7000-8000-000000000004';
const manifest: EngineManifest = {
	...base,
	models: {
		documents: {
			description: 'Documents',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } }
		},
		settings: {
			description: 'Settings',
			record_label: 'record.label',
			fields: { label: { kind: 'text' } }
		},
		postings: {
			description: 'Postings',
			record_label: 'record.label',
			fields: { label: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: {
		settings: { queries: { default: { settings: { fields: 'all' } } } },
		postings: {
			queries: { default: { postings: { fields: 'all' } } },
			create: { columns: { postings: ['label'] } }
		},
		documents: {
			queries: { default: { documents: { fields: 'all' } } },
			update: { columns: { documents: ['title'] }, transform: true }
		}
	},
	policies: {
		requester: {
			audience: 'member',
			description: 'Requests changes',
			grants: { documents: { queries: { default: {} }, update: { verdict: true } } }
		},
		reviewer: {
			audience: 'member',
			description: 'Reviews and edits changes',
			grants: { documents: { queries: { default: {} }, update: {} } }
		}
	}
};
const guest = program(`export default {
 model: { documents: { bodies: {
	update: function* (changes, ctx) {
		const sets = changes.map(({set}) => set);
		if (!ctx.approving) return sets;
		const settings = yield* ctx.query.settings({ name: 'default' });
		const label = settings.rows[0].label;
		if (label === 'stop') return yield* ctx.refuse('Paused.');
		if (label === 'skip') return sets;
		return { sets, on_approved: { postings: { create: changes.map(({after}) => ({label: after.title + label})) } } };
	}
 } } },
 policy: { requester: { grants: { documents: {
	update: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Review', teams: ['reviewers'] }] }); } }
} } } } };`);
const member = (id: string, team: string): Extract<EngineActor, { kind: 'member' }> => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [team],
	team_path: [team],
	admin: false,
	party: null
});

const fixture = Effect.gen(function* () {
	let paused = yield* Deferred.make<void>(),
		resume = yield* Deferred.make<void>();
	const native = TenantDb.typed(
		PgliteDb.make(yield* PgliteDb.open().pipe(Effect.provide(Pristine.layer)))
	);
	let armed = false;
	// Pause after planning, before the native adapter acquires the decision's locks.
	const beforeDecision = (statements: readonly Sql[]) =>
		Effect.suspend(() => {
			if (!armed || !statements.some((statement) => statement.text.includes('ap_authorize AS')))
				return Effect.void;
			armed = false;
			return Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
		});
	const db = TenantDb.typed({
		read: native.read,
		write: (statement, lock) =>
			beforeDecision([statement]).pipe(Effect.andThen(native.write(statement, lock))),
		transaction: (batch) =>
			beforeDecision(batch.statements).pipe(Effect.andThen(native.transaction(batch)))
	});
	const context = yield* Layer.build(
		TestWorkspace.layer({
			manifest,
			guest: yield* guest,
			db: Layer.succeed(TenantDb, db),
			seed: {
				documents: [{ id: recordId, title: 'A' }],
				settings: [{ id: randomUUID(), label: 'skip' }]
			}
		})
	);
	const t = Context.get(context, TestWorkspace),
		writes = Context.get(context, Callables),
		approvals = Context.get(context, Approvals);
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	yield* t.db.write({
		text: `INSERT INTO sys_user (id, name, kind, team) VALUES
	($1, 'Requester', 'staff', 'requesters'), ($2, 'Reviewer', 'staff', 'reviewers'), ($3, 'Second', 'staff', 'reviewers')`,
		params: [requesterId, reviewerId, secondId]
	});
	const authority = (id: string, team: string, policy: string) =>
		compile_authority(manifest, { actor: member(id, team), policies: [policy], admin: false }, id);
	const requester = yield* authority(requesterId, 'requesters', 'requester'),
		reviewer = yield* authority(reviewerId, 'reviewers', 'reviewer'),
		second = yield* authority(secondId, 'reviewers', 'reviewer');
	const update = (title: string, revision: number, as: Authority) => {
		const key = randomUUID(),
			now = t.clock.now();
		return writes.acts(
			one_act({
				model: 'documents',
				verb: 'update',
				input: [{ target: recordId, set: { title } }],
				observed: { [recordId]: revision },
				authority: as,
				key,
				issuedAt: now,
				invocationId: key,
				bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
			})
		);
	};
	const row = () =>
		t.db.rows(Schema.Struct({ title: Schema.String, revision: Schema.Number }), {
			text: 'SELECT title, revision FROM documents WHERE id = $1::uuid',
			params: [recordId]
		});
	const pause = Effect.gen(function* () {
		paused = yield* Deferred.make<void>();
		resume = yield* Deferred.make<void>();
		armed = true;
		return { paused, resume };
	});
	return { t, approvals, requester, reviewer, second, update, row, pause };
});

it.live('rejection conflicts when the record or approval changes before the decision', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, approvals, requester, reviewer, second, update, row, pause } = yield* fixture;
			assert.deepEqual(yield* row(), [{ title: 'A', revision: 1 }]);
			const provisional = yield* update('B', 1, requester);
			assert.ok(provisional.outcome.kind === 'pending_approval');
			const request_id = provisional.outcome.request_id;
			assert.deepEqual(yield* row(), [{ title: 'B', revision: 2 }]);
			assert.equal((yield* update('A', 2, reviewer)).outcome.kind, 'committed');
			assert.deepEqual(yield* row(), [{ title: 'A', revision: 3 }]);
			const request = () =>
				t.db.rows(
					Schema.Struct({ state: Schema.String, step: Schema.Number, moves: Schema.Number }),
					{
						text: 'SELECT state, step, jsonb_array_length(log)::int AS moves FROM fus_approvals WHERE id = $1::uuid',
						params: [request_id]
					}
				);
			const pending = yield* request();
			assert.deepEqual(pending, [{ state: 'Pending', step: 0, moves: 1 }]);
			const reject = () =>
				approvals.decide({
					request_id,
					decision: 'reject',
					reason: 'Restore the checkpoint',
					authority: reviewer,
					now: t.clock.now()
				});
			let { paused, resume } = yield* pause;
			const rejecting = yield* reject().pipe(Effect.forkScoped);
			yield* Deferred.await(paused);
			assert.equal((yield* update('C', 3, reviewer)).outcome.kind, 'committed');
			assert.deepEqual(yield* row(), [{ title: 'C', revision: 4 }]);
			assert.deepEqual(yield* request(), pending);
			yield* Deferred.succeed(resume, undefined);
			assert.equal((yield* Fiber.join(rejecting)).kind, 'conflict');
			assert.deepEqual(yield* request(), pending);
			assert.deepEqual(yield* row(), [{ title: 'C', revision: 4 }]);
			assert.deepEqual(yield* reject(), {
				kind: 'decided',
				request_id,
				status: 'Rejected',
				skipped: []
			});
			assert.deepEqual(yield* row(), [{ title: 'A', revision: 5 }]);
			assert.deepEqual(yield* request(), [{ state: 'Rejected', step: 0, moves: 2 }]);

			const submitted = (yield* update('D', 5, requester)).outcome;
			assert.ok(submitted.kind === 'pending_approval');
			const decision = {
				request_id: submitted.request_id,
				authority: reviewer,
				now: t.clock.now()
			};
			const history = () =>
				t.db.rows(
					Schema.Struct({ revision: Schema.Number, op: Schema.String, cause: Schema.String }),
					{
						text: 'SELECT revision, op, cause FROM fus_history WHERE collection = $1 AND record = $2::uuid ORDER BY revision',
						params: ['documents', recordId]
					}
				);
			const beforeRace = yield* history();
			({ paused, resume } = yield* pause);
			const rejected = yield* approvals
				.decide({
					...decision,
					decision: 'reject',
					reason: 'Restore the checkpoint'
				})
				.pipe(Effect.forkScoped);
			yield* Deferred.await(paused);
			assert.deepEqual(
				yield* approvals.decide({ ...decision, authority: second, decision: 'approve' }),
				{
					kind: 'decided',
					request_id: submitted.request_id,
					status: 'Approved',
					skipped: []
				}
			);
			yield* Deferred.succeed(resume, undefined);
			assert.equal((yield* Fiber.join(rejected)).kind, 'conflict');
			assert.deepEqual(yield* row(), [{ title: 'D', revision: 6 }]);
			assert.deepEqual(yield* history(), beforeRace);
			assert.deepEqual(
				yield* t.db.rows(
					Schema.Struct({
						state: Schema.String,
						status: Schema.String,
						moves: Schema.Number,
						last_move: Schema.String,
						rejections: Schema.Number
					}),
					{
						text: `SELECT a.state, p.status, jsonb_array_length(a.log)::int AS moves,
							a.log -> -1 ->> 'move' AS last_move,
							(SELECT count(*)::int FROM jsonb_array_elements(a.log) entry WHERE entry->>'move' = 'reject') AS rejections
							FROM fus_approvals a JOIN approval_request p ON p.id = a.id WHERE a.id = $1::uuid`,
						params: [submitted.request_id]
					}
				),
				[{ state: 'Approved', status: 'Approved', moves: 2, last_move: 'approve', rejections: 0 }]
			);
		})
	)
);

it.live('approval rechecks the held update and callback reads even when it planned no writes', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const { t, approvals, requester, reviewer, second, update, row, pause } = yield* fixture;
			const set = (label: string) =>
				t.db.write({ text: 'UPDATE settings SET label = $1', params: [label] });
			const posted = t.db.rows(Schema.Struct({ label: Schema.String }), {
				text: 'SELECT label FROM postings',
				params: []
			});
			const submitted = (yield* update('B', 1, requester)).outcome;
			assert.ok(submitted.kind === 'pending_approval');
			const approve = approvals.decide({
				request_id: submitted.request_id,
				authority: reviewer,
				now: t.clock.now(),
				decision: 'approve'
			});
			const state = t.db.value(Schema.String, {
				text: 'SELECT state FROM fus_approvals WHERE id = $1::uuid',
				params: [submitted.request_id]
			});
			assert.equal((yield* update('stale', 1, second)).outcome.kind, 'conflict');
			assert.deepEqual(yield* row(), [{ title: 'B', revision: 2 }]);
			for (const change of ['skip', 'post', 'edit']) {
				const { paused, resume } = yield* pause;
				const deciding = yield* approve.pipe(Effect.forkScoped);
				const early = yield* Effect.raceFirst(Deferred.await(paused), Fiber.join(deciding));
				assert.equal(early, undefined);
				if (change === 'edit') {
					assert.equal((yield* update('C', 2, second)).outcome.kind, 'committed');
				} else yield* set(change === 'skip' ? '1' : '2');
				yield* Deferred.succeed(resume, undefined);
				assert.equal((yield* Fiber.join(deciding)).kind, 'conflict', change);
				assert.equal(yield* state, 'Pending');
				assert.deepEqual(yield* posted, []);
			}
			yield* set('stop');
			assert.equal((yield* approve).kind, 'refused');
			assert.equal(yield* state, 'Pending');
			assert.deepEqual(yield* posted, []);
			yield* set('3');
			assert.equal((yield* approve).kind, 'decided');
			assert.equal(yield* state, 'Approved');
			yield* approve;
			assert.deepEqual(yield* posted, [{ label: 'C3' }]);
		})
	)
);

it.live(
	'the decision follows the reviewed version across resubmission and edits by another reviewer',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, approvals, requester, reviewer, second, update, row } = yield* fixture;
				const submitted = (yield* update('First', 1, requester)).outcome;
				assert.ok(submitted.kind === 'pending_approval');
				const request_id = submitted.request_id;
				const read = Effect.gen(function* () {
					const [view] = yield* approvals.list({ ids: [request_id] }, reviewer, (refs) =>
						Effect.succeed(refs.map(() => true))
					);
					assert.ok(view);
					return view.revision;
				});
				const decide = (revision: number, decision: 'approve' | 'reject' | 'request_changes') =>
					approvals.decide({
						request_id,
						revision,
						authority: reviewer,
						now: t.clock.now(),
						decision,
						reason: 'Review'
					});
				const original = yield* read;
				assert.equal((yield* decide(original, 'request_changes')).kind, 'decided');
				const revised = (yield* update('Second', 2, requester)).outcome;
				assert.ok(revised.kind === 'pending_approval');
				assert.equal(revised.request_id, request_id);
				const resubmitted = yield* read;
				assert.equal(resubmitted, original + 2);
				assert.equal((yield* update('Third', 3, second)).outcome.kind, 'committed');
				const current = yield* read;
				assert.equal(current, resubmitted + 1);
				yield* t.db.write({ text: "UPDATE settings SET label = '!' ", params: [] });
				const posted = t.db.rows(Schema.Struct({ label: Schema.String }), {
					text: 'SELECT label FROM postings',
					params: []
				});
				for (const stale of [original, resubmitted, current + 1]) {
					for (const move of ['approve', 'reject', 'request_changes'] as const)
						assert.equal((yield* decide(stale, move)).kind, 'conflict');
					assert.equal(yield* read, current);
					assert.deepEqual(yield* posted, []);
					assert.deepEqual(yield* row(), [{ title: 'Third', revision: 4 }]);
				}
				assert.equal((yield* decide(current, 'approve')).kind, 'decided');
				assert.deepEqual(yield* posted, [{ label: 'Third!' }]);
			})
		)
);
