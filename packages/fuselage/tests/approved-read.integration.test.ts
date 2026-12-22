// A write callback's `as_of: 'approved'` read: the stored rows without what still waits for approval. A held update reads
// as it stood before its request, with the children it had; a held create is absent; a held delete is still there.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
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
			outputs: { default: { leaves: { fields: 'all' }, 'leaves.steps': { fields: 'all' } } },
			create: { columns: { leaves: ['name', 'days'], 'leaves.steps': ['label'] } },
			update: { columns: { leaves: ['name', 'days'], 'leaves.steps': ['label'] } },
			delete: {}
		},
		steps: { outputs: { default: { steps: { fields: 'all' } } } },
		probes: {
			outputs: { default: { probes: { fields: 'all' } } },
			create: { columns: { probes: ['seen', 'min'] }, transform: true }
		}
	},
	policies: {
		requester: {
			description: 'Requests',
			grants: {
				leaves: {
					outputs: { default: {} },
					create: { verdict: true },
					update: { verdict: true },
					delete: { verdict: true }
				}
			}
		},
		reviewer: {
			description: 'Reviews',
			capabilities: { automations: ['snapshot'] },
			grants: {
				leaves: { outputs: { default: {} }, create: {} },
				probes: { outputs: { default: {} }, create: {} },
				approval_request: { outputs: { default: {} } }
			}
		}
	},
	automations: {
		snapshot: {
			mode: 'call',
			description: 'Reads approved rows from an automation',
			policies: ['reviewer'],
			input: { min: { kind: 'int' } },
			output: { kind: 'text' }
		}
	}
};
const verdict = `{ verdict: function* (_rows, ctx) { return ctx.approve({ steps: [{ name: 'Manager', teams: ['managers'] }] }); } }`;
const readApproved = `function* (min, ctx) {
	const { leaves } = yield* ctx.query({ leaves: {
		as_of: 'approved', where: { days: { gte: min } }, order_by: { name: 'asc' }, limit: 100,
		steps: { fields: ['label'], order_by: { label: 'asc' }, limit: 100 }
	} });
	return leaves.rows.map((row) => row.name + ':' + row.days + ':' + row.steps.map((s) => s.label).join('+') + (row.$approval ? ' held' : '')).join(' | ');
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
		yield* ctx.act({ 'probes.create': [{ seen, min: input.min }] });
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
			const act = (model: string, verb: 'create' | 'update' | 'delete', input: Json, by: Authority) => {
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
			for (const [name, days] of [['annual', 2], ['gone', 3], ['plain', 1]] as const)
				yield* act('leaves', 'create', [{ name, days, steps: [{ label: `${name} a` }, { label: `${name} b` }] }], manager);
			const approved = 'annual:2:annual a+annual b | gone:3:gone a+gone b | plain:1:plain a+plain b';
			expect(yield* seen(0)).toBe(approved);

			// an edit that leaves the read's own filter, drops one child and adds another
			const annual = yield* idOf('leaves', 'name', 'annual');
			const dropped = yield* idOf('steps', 'label', 'annual a');
			const edit = held(
				yield* act(
					'leaves',
					'update',
					[{ target: annual, set: { days: 0, steps: { delete: [dropped], create: [{ label: 'annual c' }] } } }],
					requester
				)
			);
			held(yield* act('leaves', 'delete', [{ target: yield* idOf('leaves', 'name', 'gone') }], requester));
			const fresh = held(yield* act('leaves', 'create', [{ name: 'new', days: 9 }], requester));
			const asApproved = 'annual:2:annual a+annual b held | gone:3:gone a+gone b held | plain:1:plain a+plain b';
			expect(yield* seen(1)).toBe(asApproved);
			const reviewer = yield* t.as(t.member(['reviewer']));
			const runSnapshot = (min: number) => {
				const name: string = 'snapshot';
				return reviewer.run(name, { min }, Schema.String);
			};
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

	it.effect('is refused to a caller', () =>
		Effect.gen(function* () {
			const t = yield* TestWorkspace;
			const caller = yield* t.as(t.admin);
			// @ts-expect-error a caller has no such read
			const refused = yield* Effect.flip(caller.query({ leaves: { as_of: 'approved', limit: 1 } }));
			expect(String(refused.message)).toContain("as_of 'approved' reads only in a server callback or automation");
		})
	);
});
