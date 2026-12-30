// An `as_of: 'approved'` read, a write callback's, an automation's or a page's: the stored rows without what still waits for approval. A held update reads
// as it stood before its request, with the children it had; a held create is absent; a held delete is still there.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Deferred, Effect, Layer, Option, Schema, Stream } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { lower_read } from '../src/engine/query/engine.ts';
import { Approvals, Callables, Live } from '../src/engine/services.ts';
import { patched } from '../src/page/fuselage.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = { requesters: { policies: ['requester'] }, managers: { policies: ['reviewer'] } };
const requesterId = '0199a000-0000-7000-8000-000000000011',
	managerId = '0199a000-0000-7000-8000-000000000012';
const manifest: EngineManifest = {
	...base,
	models: {
		leaves: {
			description: 'Leaves',
			record_label: 'record.name',
			search: { text: ['name'] },
			fields: { name: { kind: 'text' }, days: { kind: 'int' } }
		},
		steps: {
			description: 'A step',
			record_label: 'record.label',
			fields: { label: { kind: 'text' } }
		},
		probes: {
			description: 'What a callback read',
			record_label: 'record.seen',
			fields: { seen: { kind: 'text' }, min: { kind: 'int' } }
		}
	},
	relationships: { 'steps.leaf': { to: 'leaves', inverse: 'steps', owned: true } },
	exposures: {
		leaves: {
			queries: { default: { leaves: { fields: 'all' }, 'leaves.steps': { fields: 'all' } } },
			create: { columns: { leaves: ['name', 'days'], 'leaves.steps': ['label'] } },
			update: { columns: { leaves: ['name', 'days'], 'leaves.steps': ['label'] } },
			delete: {}
		},
		steps: { queries: { default: { steps: { fields: 'all' } } } },
		probes: {
			queries: { default: { probes: { fields: 'all' } } },
			create: { columns: { probes: ['seen', 'min'] }, transform: true }
		}
	},
	policies: {
		requester: {
			audience: 'member',
			description: 'Requests',
			grants: {
				leaves: {
					queries: { default: {} },
					create: { verdict: true },
					update: { verdict: true },
					delete: { verdict: true }
				}
			}
		},
		reviewer: {
			audience: 'member',
			description: 'Reviews',
			grants: {
				leaves: { queries: { default: {} }, create: {} },
				probes: { queries: { default: {} }, create: {} },
				approval_request: { queries: { default: {} } }
			}
		}
	},
	automations: {
		snapshot: {
			mode: 'call',
			description: 'Reads approved rows from an automation',
			policies: ['reviewer'],
			starters: ['reviewer'],
			input: { min: { kind: 'int' } },
			output: { kind: 'text' }
		}
	}
};
const verdict = `{ verdict: function* (_rows, ctx) { return ctx.approve({ steps: [{ name: 'Manager', teams: ['managers'] }] }); } }`;
const readApproved = `function* (min, ctx) {
	const leaves = yield* ctx.query.leaves({
		name: 'default',
		as_of: 'approved', where: { days: { gte: min } }, order_by: { name: 'asc' }, limit: 100,
	});
	return leaves.rows.map((row) => row.name + ':' + row.days + ':' + row.steps.map((s) => s.label).sort().join('+') + (row.$approval ? ' held' : '')).join(' | ');
}`;
const source = `const readApproved = ${readApproved};
export default {
	model: { probes: { bodies: { create: function* (changes, ctx) {
		const seen = yield* readApproved(changes[0].after.min, ctx);
		return changes.map(({ set }) => ({ ...set, seen }));
	} } } },
	automation: { snapshot: { body: function* (input, ctx) {
		const seen = yield* readApproved(input.min, ctx);
		// Writing after an as_of 'approved' read exercises read-guard re-digest on the captured CTE statement.
		yield* ctx.create.probes([{ seen, min: input.min }]);
		return seen;
	} } },
	policy: { requester: { grants: { leaves: { create: ${verdict}, update: ${verdict}, delete: ${verdict} } } } }
};`;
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
const workspace = Layer.unwrap(
	program(source).pipe(
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-12-10T08:00:00.000Z' }))
	)
);

layer(workspace, { excludeTestServices: true })("as_of 'approved'", (it) => {
	it.effect('reads every held row as it stands approved, until it is decided', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace,
				writes = yield* Callables,
				approvals = yield* Approvals;
			yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
			yield* t.db.write({
				text: "INSERT INTO sys_user (id,name,kind,team) VALUES ($1,'Requester','staff','requesters'),($2,'Manager','staff','managers') ON CONFLICT (id) DO NOTHING",
				params: [requesterId, managerId]
			});
			const authority = (id: string, team: string, policy: string) =>
				compile_authority(
					manifest,
					{ actor: member(id, team), policies: [policy], admin: false },
					id
				);
			const requester: Authority = yield* authority(requesterId, 'requesters', 'requester'),
				manager: Authority = yield* authority(managerId, 'managers', 'reviewer');
			const act = (
				model: string,
				verb: 'create' | 'update' | 'delete',
				input: Json,
				by: Authority
			) => {
				const key = randomUUID(),
					now = t.clock.now();
				return writes
					.acts(
						one_act({
							model,
							verb,
							input,
							authority: by,
							key,
							issuedAt: now,
							invocationId: key,
							bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
						})
					)
					.pipe(Effect.map((result) => result.outcome));
			};
			const seen = (min: number) =>
				Effect.gen(function* () {
					yield* t.db.write({ text: 'DELETE FROM probes', params: [] });
					const outcome = yield* act('probes', 'create', [{ seen: 'nothing', min }], manager);
					expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: 'committed' });
					return yield* t.db.value(Schema.String, { text: 'SELECT seen FROM probes', params: [] });
				});
			const idOf = (table: 'leaves' | 'steps', column: 'name' | 'label', value: string) =>
				t.db.value(Schema.String, {
					text: `SELECT id::text FROM ${table} WHERE ${column} = $1`,
					params: [value]
				});
			const held = (outcome: { readonly kind: string; readonly request_id?: string }) => {
				if (outcome.kind !== 'pending_approval' || outcome.request_id === undefined)
					throw new Error(JSON.stringify(outcome));
				return outcome.request_id;
			};
			for (const [name, days] of [
				['annual', 2],
				['gone', 3],
				['plain', 1]
			] as const)
				yield* act(
					'leaves',
					'create',
					[{ name, days, steps: [{ label: `${name} a` }, { label: `${name} b` }] }],
					manager
				);
			const approved =
				'annual:2:annual a+annual b | gone:3:gone a+gone b | plain:1:plain a+plain b';
			expect(yield* seen(0)).toBe(approved);

			// an edit that leaves the read's own filter, drops one child and adds another
			const annual = yield* idOf('leaves', 'name', 'annual');
			const dropped = yield* idOf('steps', 'label', 'annual a');
			const edit = held(
				yield* act(
					'leaves',
					'update',
					[
						{
							target: annual,
							set: { days: 0, steps: { delete: [dropped], create: [{ label: 'annual c' }] } }
						}
					],
					requester
				)
			);
			// whoever decides reads what the child taken out held; the one still to be deleted is there to read
			const readable = (refs: readonly unknown[]) => Effect.succeed(refs.map(() => true));
			const records = (id: string) =>
				approvals
					.view(id, manager, readable)
					.pipe(Effect.map((view) => Option.getOrThrow(view).records));
			const added = yield* idOf('steps', 'label', 'annual c');
			const edited = yield* records(edit);
			expect(edited).toHaveLength(3);
			expect(edited).toEqual(
				expect.arrayContaining([
					{
						model: 'leaves',
						id: annual,
						op: 'update',
						changes: [{ field: 'days', before: 2, after: 0 }]
					},
					{ model: 'steps', id: added, op: 'create' },
					{
						model: 'steps',
						id: dropped,
						op: 'delete',
						changes: expect.arrayContaining([
							{ field: 'label', before: 'annual a', after: null },
							{ field: 'leaf', before: annual, after: null }
						])
					}
				])
			);
			const gone = yield* idOf('leaves', 'name', 'gone');
			const deleting = held(yield* act('leaves', 'delete', [{ target: gone }], requester));
			expect(yield* records(deleting)).toEqual([{ model: 'leaves', id: gone, op: 'delete' }]);
			const fresh = held(yield* act('leaves', 'create', [{ name: 'new', days: 9 }], requester));
			const asApproved =
				'annual:2:annual a+annual b held | gone:3:gone a+gone b held | plain:1:plain a+plain b';
			expect(yield* seen(1)).toBe(asApproved);
			const reviewer = yield* t.as(t.member(['reviewer']));
			const runSnapshot = (min: number) => {
				const name: string = 'snapshot';
				return reviewer.run(name, { min }, Schema.String);
			};
			// a picker searches it as typed: what waits is found by what was approved, and a held create is not offered
			const found = (search: string) =>
				reviewer.wire_query({
					leaves: { as_of: 'approved', search, fields: ['name', 'days'], limit: 5 }
				});
			expect(yield* found('annual')).toMatchObject({
				leaves: { rows: [{ name: 'annual', days: 2 }] }
			});
			expect(yield* found('new')).toMatchObject({ leaves: { rows: [] } });
			// a server automation reads the exact same approved snapshot under its declared policies
			expect(yield* runSnapshot(1)).toBe(asApproved);

			const decide = (request_id: string, decision: 'approve' | 'reject', reason?: string) =>
				approvals.decide({
					request_id,
					decision,
					authority: manager,
					now: t.clock.now(),
					...(reason === undefined ? {} : { reason })
				});
			expect(yield* decide(fresh, 'reject', 'No')).toMatchObject({ status: 'Rejected' });
			expect(yield* seen(1)).toBe(asApproved);
			expect(yield* decide(edit, 'approve')).toMatchObject({ status: 'Approved' });
			expect(yield* seen(0)).toBe(
				'annual:0:annual b+annual c | gone:3:gone a+gone b held | plain:1:plain a+plain b'
			);
			expect(yield* runSnapshot(0)).toBe(
				'annual:0:annual b+annual c | gone:3:gone a+gone b held | plain:1:plain a+plain b'
			);
		})
	);

	it.effect(
		'a page reads and follows what is approved, beside the rows as they stand: a page of rows, or a sum of them',
		() =>
			Effect.gen(function* () {
				const t = yield* TestWorkspace,
					live = yield* Live,
					writes = yield* Callables,
					approvals = yield* Approvals;
				yield* t.db.write({ text: 'DELETE FROM fus_approvals', params: [] });
				yield* t.db.write({ text: 'DELETE FROM leaves', params: [] });
				const requester = yield* compile_authority(
						manifest,
						{ actor: member(requesterId, 'requesters'), policies: ['requester'], admin: false },
						requesterId
					),
					manager = yield* compile_authority(
						manifest,
						{ actor: member(managerId, 'managers'), policies: ['reviewer'], admin: false },
						managerId
					);
				const act = (verb: 'create' | 'update', input: Json, authority: Authority) => {
					const key = randomUUID(),
						now = t.clock.now();
					return writes
						.acts(
							one_act({
								model: 'leaves',
								verb,
								input,
								authority,
								key,
								issuedAt: now,
								invocationId: key,
								bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
							})
						)
						.pipe(Effect.map((result) => result.outcome));
				};
				yield* act('create', [{ name: 'annual', days: 2 }], manager);
				// one view of each: the same read of the stored rows keeps its own answer beside the approved one
				const fields = { fields: ['name', 'days'], order_by: { name: 'asc' }, limit: 10 };
				const views = {
					stored: { leaves: fields },
					approved: { leaves: { ...fields, as_of: 'approved' } },
					sum: { leaves: { as_of: 'approved', aggregate: { sum: ['days'] } } }
				};
				const images = new Map<string, Json>(),
					hello = yield* Deferred.make<string>();
				yield* live.connect(manager).pipe(
					Stream.runForEach((frame) =>
						Effect.gen(function* () {
							if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
							if (frame.t === 'answer') images.set(frame.view, frame.value);
							if (frame.t === 'delta') {
								const image = patched(images.get(frame.view), frame.ops, 'page');
								if (image !== undefined) images.set(frame.view, image);
							}
						})
					),
					Effect.forkScoped
				);
				const conn = yield* Deferred.await(hello);
				for (const [view, request] of Object.entries(views))
					yield* live.register(conn, view, {
						read: yield* lower_read(manifest, 'view', [request])
					});
				const Shown = Schema.Struct({
						leaves: Schema.Struct({
							rows: Schema.Array(Schema.Struct({ name: Schema.String, days: Schema.Int }))
						})
					}),
					Summed = Schema.Struct({
						leaves: Schema.Struct({ sum: Schema.Struct({ days: Schema.NumberFromString }) })
					});
				const shown = Effect.gen(function* () {
					yield* t.settled();
					yield* live.settled;
					yield* live.reached(manager);
					yield* Effect.repeat(Effect.yieldNow, { times: 20 });
					const rows = (view: string) =>
						Effect.map(Schema.decodeUnknownEffect(Shown)(images.get(view)), ({ leaves }) =>
							leaves.rows.map((row) => `${row.name} ${row.days}`)
						);
					return {
						stored: yield* rows('stored'),
						approved: yield* rows('approved'),
						sum: (yield* Schema.decodeUnknownEffect(Summed)(images.get('sum'))).leaves.sum.days
					};
				});
				expect(yield* shown).toEqual({ stored: ['annual 2'], approved: ['annual 2'], sum: 2 });
				const annual = yield* t.db.value(Schema.String, {
					text: "SELECT id::text FROM leaves WHERE name = 'annual'",
					params: []
				});
				const edit = yield* act('update', [{ target: annual, set: { days: 9 } }], requester);
				const fresh = yield* act('create', [{ name: 'new', days: 5 }], requester);
				if (edit.kind !== 'pending_approval' || fresh.kind !== 'pending_approval')
					throw new Error('expected two requests');
				expect(yield* shown).toEqual({
					stored: ['annual 9', 'new 5'],
					approved: ['annual 2'],
					sum: 2
				});
				const decide = (request_id: string, decision: 'approve' | 'reject') =>
					approvals.decide({
						request_id,
						decision,
						authority: manager,
						now: t.clock.now(),
						...(decision === 'reject' ? { reason: 'No' } : {})
					});
				yield* decide(edit.request_id, 'approve');
				expect(yield* shown).toEqual({
					stored: ['annual 9', 'new 5'],
					approved: ['annual 9'],
					sum: 9
				});
				yield* decide(fresh.request_id, 'reject');
				expect(yield* shown).toEqual({ stored: ['annual 9'], approved: ['annual 9'], sum: 9 });
			}).pipe(Effect.scoped)
	);
});
