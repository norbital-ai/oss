// One act that writes many rows of its model and is held for approval is one request, named everywhere by its verb and
// the count of rows it holds ("Import · 50 Roster days"); a one-row request keeps its record's name.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Option } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { Approvals, Callables, type Readable } from '../src/engine/services.ts';
import { inbox } from '../src/shell/inbox/data.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const requesterId = '0199c000-0000-7000-8000-000000000001';
const leadId = '0199c000-0000-7000-8000-000000000002';

const manifest: EngineManifest = {
	...base,
	messages: { 'models.shifts.label': 'Roster days', 'models.shifts.singular': 'Roster day' },
	models: {
		shifts: {
			description: 'A rostered day',
			record_label: 'record.code',
			key: ['code'],
			unique: [{ fields: ['code'], name: 'one_code', import_key: true }],
			fields: { code: { kind: 'text' }, hours: { kind: 'int' } }
		},
		// no record label and no catalogue caption: alerts name it as the views do
		crew_shifts: {
			description: 'A crew rostered together',
			fields: { hours: { kind: 'int' } }
		}
	},
	relationships: {},
	exposures: {
		shifts: {
			queries: { default: { shifts: { fields: 'all' } } },
			create: { columns: { shifts: ['code', 'hours'] } },
			update: { columns: { shifts: ['code', 'hours'] } }
		},
		crew_shifts: {
			queries: { default: { crew_shifts: { fields: 'all' } } },
			create: { columns: { crew_shifts: ['hours'] } }
		}
	},
	policies: {
		rostering: {
			audience: 'member',
			description: 'Rosters days, each held for a lead',
			grants: {
				shifts: { queries: { default: {} }, create: { verdict: true }, update: { verdict: true } },
				crew_shifts: { queries: { default: {} }, create: { verdict: true } }
			}
		},
		lead: {
			audience: 'member',
			description: 'Approves rosters',
			grants: {
				shifts: { queries: { default: {} } },
				crew_shifts: { queries: { default: {} } },
				approval_request: { queries: { default: {} } }
			}
		}
	}
};

const source = `export default {
	policy: {
		rostering: {
			grants: {
				shifts: {
					create: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Lead review', teams: ['leads'] }] }); } },
					update: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Lead review', teams: ['leads'] }] }); } }
				},
				crew_shifts: {
					create: { verdict: function* (changes, ctx) { return ctx.approve({ steps: [{ name: 'Lead review', teams: ['leads'] }] }); } }
				}
			}
		}
	}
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
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-12-09T08:00:00.000Z' }))
	)
);

const fixture = Effect.gen(function* () {
	const t = yield* TestWorkspace;
	const writes = yield* Callables;
	const approvals = yield* Approvals;
	yield* t.db.write({
		text: teams_sql({ rosterers: { policies: ['rostering'] }, leads: { policies: ['lead'] } }),
		params: []
	});
	yield* t.db.write({
		text: `INSERT INTO sys_user (id,name,kind,team) VALUES ($1,'Rosterer','staff','rosterers'), ($2,'Lead','staff','leads')
			ON CONFLICT (id) DO NOTHING`,
		params: [requesterId, leadId]
	});
	const requester = yield* compile_authority(
		manifest,
		{ actor: member(requesterId, 'rosterers'), policies: ['rostering'], admin: false },
		requesterId
	);
	const lead = yield* compile_authority(
		manifest,
		{ actor: member(leadId, 'leads'), policies: ['lead'], admin: false },
		leadId
	);
	const act = (verb: 'create' | 'import', input: Json, model = 'shifts') => {
		const key = randomUUID();
		const now = t.clock.now();
		return writes
			.acts(
				one_act({
					model,
					verb,
					input,
					key,
					invocationId: key,
					issuedAt: now,
					authority: requester,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			)
			.pipe(Effect.map((answer) => answer.outcome));
	};
	/** The lead's alerts whose link names `target`. */
	const alerts = (target: string) =>
		t.db
			.read([
				{
					text: `SELECT DISTINCT title, body, link FROM sys_notification WHERE member = $1 AND link::text LIKE '%' || $2 || '%'`,
					params: [leadId, target]
				}
			])
			.pipe(Effect.map(([read]) => read?.rows ?? []));
	return { t, approvals, requester, lead, act, alerts };
});
const readable: Readable = (refs) => Effect.succeed(refs.map(() => true));

layer(workspace)('an approval request that holds many rows', (it) => {
	it.effect(
		'an import of 50 rows is one request named by its verb and count, listing every held row',
		() =>
			Effect.gen(function* () {
				const { t, approvals, requester, lead, act, alerts } = yield* fixture;
				const rows = Array.from({ length: 50 }, (_, i) => ({
					code: `D-${String(i).padStart(2, '0')}`,
					hours: 8
				}));
				const res = yield* act('import', { rows, on_conflict: 'refuse' });
				if (res.kind !== 'pending_approval') throw new Error(JSON.stringify(res));
				const [stored] = yield* t.db.read([
					{
						text: `SELECT action, jsonb_array_length(records) AS held FROM fus_approvals`,
						params: []
					}
				]);
				expect(stored?.rows).toEqual([{ action: 'import', held: 50 }]);

				expect(yield* alerts(res.request_id)).toEqual([
					{
						title: 'Approval needed · Import · 50 Roster days',
						body: 'Lead review: Import · 50 Roster days awaits your decision.',
						link: { path: `/personal/approvals/${res.request_id}`, label: 'Review approval' }
					}
				]);

				for (const auth of [lead, requester]) {
					const box = yield* inbox(t.db, auth);
					expect(box.requests).toHaveLength(1);
					expect(box.requests[0]).toMatchObject({ id: res.request_id, action: 'import', rows: 50 });
				}

				const view = Option.getOrThrow(yield* approvals.view(res.request_id, lead, readable));
				expect(view.action).toBe('import');
				expect(view.records).toHaveLength(50);
				expect(view.records.every((r) => r.model === 'shifts' && r.op === 'create')).toBe(true);
				expect(view.moves.map((m) => m.decision)).toContain('approve');

				// one decision applies every held row
				const decided = yield* approvals.decide({
					request_id: res.request_id,
					decision: 'approve',
					authority: lead,
					now: t.clock.now()
				});
				expect(decided).toEqual({
					kind: 'decided',
					request_id: res.request_id,
					status: 'Approved',
					skipped: []
				});
				const [count] = yield* t.db.read([
					{ text: 'SELECT count(*)::int AS n FROM shifts', params: [] }
				]);
				expect(count?.rows).toEqual([{ n: 50 }]);

				// an import that changes stored rows: each changed row says what it was (what rejection restores) and is now
				const again = yield* act('import', {
					rows: [
						{ code: 'D-00', hours: 10 },
						{ code: 'D-01', hours: 8 },
						{ code: 'D-02', hours: 12 },
						{ code: 'D-50', hours: 6 }
					],
					on_conflict: 'update'
				});
				if (again.kind !== 'pending_approval') throw new Error(JSON.stringify(again));
				const [ids] = yield* t.db.read([
					{
						text: `SELECT code, id::text AS id FROM shifts WHERE code IN ('D-00', 'D-02', 'D-50') ORDER BY code`,
						params: []
					}
				]);
				const id = (code: string) => String(ids?.rows.find((row) => row['code'] === code)?.['id']);
				const held = Option.getOrThrow(yield* approvals.view(again.request_id, lead, readable));
				expect(held.action).toBe('import');
				// D-01 was imported unchanged: the request holds only what it changes
				const of = (code: string) => held.records.find((r) => r.id === id(code));
				expect(held.records).toHaveLength(3);
				expect(of('D-00')).toEqual({
					model: 'shifts',
					id: id('D-00'),
					op: 'update',
					changes: [{ field: 'hours', before: 8, after: 10 }]
				});
				expect(of('D-02')).toEqual({
					model: 'shifts',
					id: id('D-02'),
					op: 'update',
					changes: [{ field: 'hours', before: 8, after: 12 }]
				});
				expect(of('D-50')).toEqual({ model: 'shifts', id: id('D-50'), op: 'create' });
				expect(yield* alerts(again.request_id)).toMatchObject([
					{ title: 'Approval needed · Import · 3 Roster days' }
				]);
				const rejected = yield* approvals.decide({
					request_id: again.request_id,
					decision: 'reject',
					reason: 'Wrong week',
					authority: lead,
					now: t.clock.now()
				});
				expect(rejected).toMatchObject({ status: 'Rejected' });
				const [after] = yield* t.db.read([
					{
						text: `SELECT code, hours FROM shifts WHERE code IN ('D-00', 'D-02', 'D-50') ORDER BY code`,
						params: []
					}
				]);
				expect(after?.rows).toEqual([
					{ code: 'D-00', hours: 8 },
					{ code: 'D-02', hours: 8 }
				]);
			})
	);

	it.effect('a one-row request keeps its record name and link', () =>
		Effect.gen(function* () {
			const { t, approvals, lead, act, alerts } = yield* fixture;
			const res = yield* act('create', [{ code: 'SOLO', hours: 4 }]);
			if (res.kind !== 'pending_approval') throw new Error(JSON.stringify(res));
			const [created] = yield* t.db.read([
				{ text: `SELECT id::text AS id FROM shifts WHERE code = 'SOLO'`, params: [] }
			]);
			const id = created?.rows[0]?.['id'];
			expect(yield* alerts(String(id))).toEqual([
				{
					title: 'Approval needed · SOLO',
					body: 'Lead review: create on SOLO awaits your decision.',
					link: { model: 'shifts', id, label: 'Review approval' }
				}
			]);
			const box = yield* inbox(t.db, lead);
			expect(box.requests.find((r) => r.id === res.request_id)).toMatchObject({
				action: 'create',
				rows: 1
			});
			const view = Option.getOrThrow(yield* approvals.view(res.request_id, lead, readable));
			expect(view.action).toBe('create');
			expect(view.records).toEqual([{ model: 'shifts', id, op: 'create' }]);
		})
	);

	it.effect(
		'a model with no label or catalogue caption is named as the views name it, never by its raw name',
		() =>
			Effect.gen(function* () {
				const { act, alerts } = yield* fixture;
				const one = yield* act('create', [{ hours: 4 }], 'crew_shifts');
				if (one.kind !== 'pending_approval') throw new Error(JSON.stringify(one));
				const id = one.records[0]?.id;
				if (id === undefined) throw new Error('expected the held crew shift');
				expect(yield* alerts(id)).toMatchObject([
					{
						title: 'Approval needed · Crew shift',
						body: 'Lead review: create on Crew shift awaits your decision.'
					}
				]);
				const many = yield* act('create', [{ hours: 6 }, { hours: 8 }], 'crew_shifts');
				if (many.kind !== 'pending_approval') throw new Error(JSON.stringify(many));
				expect(yield* alerts(many.request_id)).toMatchObject([
					{ title: 'Approval needed · Create · 2 Crew shifts' }
				]);
			})
	);
});
