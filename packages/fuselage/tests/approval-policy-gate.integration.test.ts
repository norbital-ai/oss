import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Option } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { APPROVAL, compile_authority } from '../src/engine/access/authority.ts';
import { Authorities } from '../src/engine/identity/actor.ts';
import { Approvals, Automations, Callables, type Readable } from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const requesterId = '0199b000-0000-7000-8000-000000000001';
const financeAId = '0199b000-0000-7000-8000-000000000002';
const financeBId = '0199b000-0000-7000-8000-000000000003';
const legalId = '0199b000-0000-7000-8000-000000000004';
const bystanderId = '0199b000-0000-7000-8000-000000000005';
const escalatedId = '0199b000-0000-7000-8000-000000000006';

const manifest: EngineManifest = {
	...base,
	messages: {
		'errors.no_auditor_team': 'Assign a team with the auditor policy before submitting.'
	},
	models: {
		claims: {
			description: 'Claims',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				route: { kind: 'text' },
				amount: { kind: 'money' }
			}
		}
	},
	relationships: {},
	automations: {
		file: {
			mode: 'call',
			description: 'Files a claim for review, once',
			input: { title: { kind: 'text' } },
			output: { kind: 'text' },
			policies: ['requester']
		}
	},
	exposures: {
		claims: {
			outputs: { default: { claims: { fields: 'all' } } },
			create: { columns: { claims: ['title', 'route', 'amount'] } },
			update: { columns: { claims: ['title', 'route', 'amount'] } }
		}
	},
	policies: {
		// Deliberately NO `sys_team` read grant: proves `{ policy }` resolves internally via `teamPolicies(db)`.
		requester: {
			description: 'Submits claims without sys_team read access',
			grants: {
				claims: {
					outputs: { default: {} },
					create: { verdict: true },
					update: { verdict: true }
				}
			}
		},
		finance_approver: {
			description: 'Approves finance claims',
			grants: {
				claims: { outputs: { default: {} } },
				approval_request: { outputs: { default: {} } }
			}
		},
		legal_approver: {
			description: 'Approves legal claims',
			grants: {
				claims: { outputs: { default: {} } },
				approval_request: { outputs: { default: {} } }
			}
		},
		auditor: {
			description: 'No team holds this policy by default',
			grants: {
				claims: { outputs: { default: {} } }
			}
		},
		escalated_requester: {
			description: 'Submits claims for finance then legal review',
			grants: {
				claims: {
					outputs: { default: {} },
					create: { verdict: true }
				}
			}
		},
		bystander: {
			description: 'Cannot approve',
			grants: {
				claims: { outputs: { default: {} } },
				approval_request: { outputs: { default: {} } }
			}
		}
	}
};

const source = `import { teams_holding } from '@norbital-ai/fuselage';
export default {
	automation: { file: { body: function* (input, ctx) {
		const { claims } = yield* ctx.query({ claims: { where: { title: { eq: input.title } }, fields: ['title'] } });
		if (claims.rows.length > 0) return 'filed already';
		return (yield* ctx.act({ 'claims.create': [{ title: input.title, route: 'policy', amount: '10.00' }] })).kind;
	} } },
	policy: {
		requester: {
			grants: {
				claims: {
					create: {
						verdict: function* (changes, ctx) {
							const route = changes[0]?.after.route;
							if (route === 'policy')
								return ctx.approve({ steps: [{ name: 'Finance review', policy: 'finance_approver' }] });
							if (route === 'missing_custom')
								return ctx.approve({
									steps: [{ name: 'Audit review', policy: 'auditor', no_approver: 'errors.no_auditor_team' }]
								});
							if (route === 'missing_default' || route === 'two_flows')
								return ctx.approve({ steps: [{ name: 'Audit review', policy: 'auditor' }] });
							if (route === 'explicit_subset')
								return ctx.approve({ steps: [{ name: 'Finance A only', teams: ['finance_a'] }] });
							if (route === 'parallel_mixed')
								return ctx.approve({
									steps: [{
										name: 'Joint sign-off',
										all: [
											{ name: 'Finance policy', policy: 'finance_approver' },
											{ name: 'Legal explicit', teams: ['legal_team'] }
										]
									}]
								});
							if (route === 'teams_holding_subset') {
								const holders = yield* teams_holding(ctx, 'finance_approver');
								const onlyB = holders.filter((id) => id === 'finance_b');
								return ctx.approve({ steps: [{ name: 'Finance B subset', teams: onlyB }] });
							}
							return ctx.allow();
						}
					},
					update: {
						verdict: function* (changes, ctx) {
							const route = changes[0]?.after.route;
							if (route === 'policy')
								return ctx.approve({ steps: [{ name: 'Finance review', policy: 'finance_approver' }] });
							if (route === 'missing_custom')
								return ctx.approve({
									steps: [{ name: 'Audit review', policy: 'auditor', no_approver: 'errors.no_auditor_team' }]
								});
							return ctx.allow();
						}
					}
				}
			}
		},
		escalated_requester: {
			grants: {
				claims: {
					create: {
						verdict: function* (_changes, ctx) {
							return ctx.approve({
								steps: [
									{ name: 'Finance review', teams: ['finance_a'] },
									{ name: 'Legal review', teams: ['legal_team'] }
								]
							});
						}
					}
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
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-10-24T08:00:00.000Z' }))
	)
);

const TEAMS = {
	requesters: { policies: ['requester'] },
	finance_a: { policies: ['finance_approver'] },
	finance_b: { policies: ['finance_approver'] },
	legal_team: { policies: ['legal_approver'] },
	bystanders: { policies: ['bystander'] },
	escalated_requesters: { policies: ['requester', 'escalated_requester'] }
};

const fixture = Effect.gen(function* () {
	const t = yield* TestWorkspace;
	const writes = yield* Callables;
	const approvals = yield* Approvals;
	yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
	yield* t.db.write({
		text: `INSERT INTO sys_user (id,name,kind,team) VALUES
			($1,'Requester','staff','requesters'),
			($2,'Finance A','staff','finance_a'),
			($3,'Finance B','staff','finance_b'),
			($4,'Legal','staff','legal_team'),
			($5,'Bystander','staff','bystanders'),
			($6,'Escalated requester','staff','escalated_requesters')
			ON CONFLICT (id) DO NOTHING`,
		params: [requesterId, financeAId, financeBId, legalId, bystanderId, escalatedId]
	});
	const as = (id: string, team: string, policies: readonly string[]) =>
		compile_authority(manifest, { actor: member(id, team), policies, admin: false }, id);
	const requester = yield* as(requesterId, 'requesters', ['requester']);
	const financeA = yield* as(financeAId, 'finance_a', ['finance_approver']);
	const financeB = yield* as(financeBId, 'finance_b', ['finance_approver']);
	const legal = yield* as(legalId, 'legal_team', ['legal_approver']);
	const bystander = yield* as(bystanderId, 'bystanders', ['bystander']);
	const escalated = yield* as(escalatedId, 'escalated_requesters', ['requester', 'escalated_requester']);
	const runAct = (verb: 'create' | 'update', input: Json, authority = requester) => {
		const key = randomUUID();
		const now = t.clock.now();
		return writes.acts(
			one_act({
				model: 'claims',
				verb,
				input,
				key,
				invocationId: key,
				issuedAt: now,
				authority,
				bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
			})
		).pipe(Effect.map((answer) => answer.outcome));
	};
	const create = (title: string, route: string, amount = '100.00', authority = requester) =>
		runAct('create', [{ title, route, amount }], authority);
	const update = (id: string, revision: number, set: Record<string, Json>) =>
		runAct('update', [{ target: { id, revision }, set }]);
	return { t, approvals, requester, financeA, financeB, legal, bystander, escalated, create, update };
});

layer(workspace)('approval { policy } gates and teams_holding', (it) => {
	it.effect(
		'{ policy } resolves teams internally without caller sys_team read grant, snapshots them, and lets holding team members approve',
		() =>
			Effect.gen(function* () {
				const { t, approvals, financeA, financeB, bystander, create } = yield* fixture;
				const res = yield* create('Travel claim', 'policy');
				expect(res.kind).toBe('pending_approval');
				if (res.kind !== 'pending_approval') return;
				// the approvers' alert names the record by its label
				const [alerts] = yield* t.db.read([
					{ text: `SELECT DISTINCT title FROM sys_notification WHERE title LIKE 'Approval needed%'`, params: [] }
				]);
				expect(alerts?.rows).toEqual([{ title: 'Approval needed · Travel claim' }]);

				const readable: Readable = (refs) => Effect.succeed(refs.map(() => true));
				const view = Option.getOrUndefined(yield* approvals.view(res.request_id, financeA, readable));
				expect(view).toBeDefined();
				expect(view?.steps).toEqual([
					{ name: 'Finance review', teams: ['finance_a', 'finance_b'], users: [], required: 1 }
				]);

				// Non-holding team cannot approve.
				const denied = yield* approvals.decide({
					request_id: res.request_id,
					decision: 'approve',
					authority: bystander,
					now: t.clock.now()
				});
				expect(denied.kind).toBe('refused');

				// Member of resolved policy-holding team approves cleanly.
				const approved = yield* approvals.decide({
					request_id: res.request_id,
					decision: 'approve',
					authority: financeB,
					now: t.clock.now()
				});
				expect(approved).toEqual({
					kind: 'decided',
					request_id: res.request_id,
					status: 'Approved',
					skipped: []
				});
			})
	);

	it.effect('what an automation asked for can be approved in a later release, while what it read still reads the same', () =>
		Effect.gen(function* () {
			const { t, approvals, requester, financeA, create } = yield* fixture;
			const calls = yield* Automations;
			const prepared = (title: string) =>
				Effect.gen(function* () {
					const now = t.clock.now();
					expect(
						yield* calls.call({
							automation: 'file',
							input: { title },
							authority: { ...requester, automations: ['file'] },
							bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
						})
					).toMatchObject({ kind: 'committed', output: 'pending_approval' });
					const [asked] = yield* t.db.read([
						{
							text: `SELECT a.id::text FROM fus_approvals a JOIN claims c ON c.id::text = a.record WHERE c.title = $1 AND a.route ? '__fuselageReadGuards'`,
							params: [title]
						}
					]);
					const id = String(asked?.rows[0]?.['id']);
					// it was asked for in the release before this one
					yield* t.db.write({
						text: `UPDATE fus_approvals SET route = jsonb_set(route, '{__fuselageReadGuards,sourceEpoch}', '"earlier"') WHERE id = $1::uuid`,
						params: [id]
					});
					return id;
				});
			const approve = (request_id: string) =>
				approvals.decide({ request_id, decision: 'approve', authority: financeA, now: t.clock.now() });

			expect(yield* approve(yield* prepared('Taxi'))).toMatchObject({ kind: 'decided', status: 'Approved' });

			// the release dropped what it read
			const dropped = yield* prepared('Train');
			yield* t.db.write({
				text: `UPDATE fus_approvals SET route = jsonb_set(route, '{__fuselageReadGuards,fingerprints,0,sql,text}', '"SELECT gone FROM claims"') WHERE id = $1::uuid`,
				params: [dropped]
			});
			expect(yield* approve(dropped)).toMatchObject({ kind: 'refused', code: 'source_changed' });

			// someone filed the same claim meanwhile
			const overtaken = yield* prepared('Ferry');
			expect((yield* create('Ferry', 'direct')).kind).toBe('committed');
			expect((yield* approve(overtaken)).kind).not.toBe('decided');
		})
	);

	it.effect('{ policy } refuses cleanly with no_approver message key or clean default when no team holds it', () =>
		Effect.gen(function* () {
			const { create } = yield* fixture;
			const custom = yield* create('No auditor custom', 'missing_custom');
			expect(custom).toMatchObject({
				kind: 'refused',
				code: 'refused',
				key: 'errors.no_auditor_team',
				message: 'Assign a team with the auditor policy before submitting.'
			});

			const fallback = yield* create('No auditor default', 'missing_default');
			expect(fallback).toMatchObject({
				kind: 'refused',
				code: 'refused'
			});
			if (fallback.kind === 'refused') {
				expect(fallback.message).toContain('auditor');
			}
		})
	);

	it.effect('of two admitting flows, the cheaper one whose { policy } no team holds gives way to one a team can approve', () =>
		Effect.gen(function* () {
			const { approvals, financeA, escalated, create } = yield* fixture;
			const res = yield* create('Escalated claim', 'two_flows', '100.00', escalated);
			expect(res.kind).toBe('pending_approval');
			if (res.kind !== 'pending_approval') return;
			const view = Option.getOrUndefined(
				yield* approvals.view(res.request_id, financeA, (refs) => Effect.succeed(refs.map(() => true)))
			);
			expect(view?.steps).toEqual([
				{ name: 'Finance review', teams: ['finance_a'], users: [], required: 1 },
				{ name: 'Legal review', teams: ['legal_team'], users: [], required: 1 }
			]);
		})
	);

	it.effect('resubmit re-resolves { policy } gates and refuses cleanly when policy has no holding team', () =>
		Effect.gen(function* () {
			const { t, approvals, financeA, create, update } = yield* fixture;
			const res = yield* create('Resubmit claim', 'policy');
			if (res.kind !== 'pending_approval') throw new Error(res.kind);
			const claim = res.records[0];
			if (claim === undefined) throw new Error('expected claim');

			// Request changes so requester can edit and resubmit.
			const asked = yield* approvals.decide({
				request_id: res.request_id,
				decision: 'request_changes',
				reason: 'Clarify route',
				authority: financeA,
				now: t.clock.now()
			});
			expect(asked).toMatchObject({ kind: 'decided', status: 'ChangesRequested' });

			// Resubmitting to a route whose policy has no teams refuses with no_approver.
			const refused = yield* update(claim.id, claim.revision, { route: 'missing_custom' });
			expect(refused).toMatchObject({
				kind: 'refused',
				code: 'refused',
				key: 'errors.no_auditor_team',
				message: 'Assign a team with the auditor policy before submitting.'
			});

			// Resubmitting with the valid policy route succeeds and moves back to Pending.
			const resubmitted = yield* update(claim.id, claim.revision, { amount: '120.00' });
			expect(resubmitted.kind).toBe('pending_approval');
			const view = Option.getOrUndefined(
				yield* approvals.view(res.request_id, financeA, (refs) => Effect.succeed(refs.map(() => true)))
			);
			expect(view?.status).toBe('Pending');
			expect(view?.steps).toEqual([
				{ name: 'Finance review', teams: ['finance_a', 'finance_b'], users: [], required: 1 }
			]);
		})
	);

	it.effect('explicit teams subsets and parallel all gates mixing { policy } and explicit teams work together', () =>
		Effect.gen(function* () {
			const { t, approvals, financeA, financeB, legal, create, update } = yield* fixture;

			// 1. Explicit team subset excludes finance_b.
			const subset = yield* create('Subset claim', 'explicit_subset');
			if (subset.kind !== 'pending_approval') throw new Error(subset.kind);
			const bDenied = yield* approvals.decide({
				request_id: subset.request_id,
				decision: 'approve',
				authority: financeB,
				now: t.clock.now()
			});
			expect(bDenied.kind).toBe('refused');
			const aOk = yield* approvals.decide({
				request_id: subset.request_id,
				decision: 'approve',
				authority: financeA,
				now: t.clock.now()
			});
			expect(aOk).toMatchObject({ kind: 'decided', status: 'Approved' });

			// 2. Parallel `all` mixing `{ policy: 'finance_approver' }` and explicit `teams: ['legal_team']`.
			const parallel = yield* create('Parallel mixed claim', 'parallel_mixed');
			if (parallel.kind !== 'pending_approval') throw new Error(parallel.kind);
			const view = Option.getOrUndefined(
				yield* approvals.view(parallel.request_id, financeA, (refs) => Effect.succeed(refs.map(() => true)))
			);
			expect(view?.steps).toEqual([
				{
					name: 'Joint sign-off',
					all: [
						{ name: 'Finance policy', teams: ['finance_a', 'finance_b'], users: [], required: 1 },
						{ name: 'Legal explicit', teams: ['legal_team'], users: [], required: 1 }
					]
				}
			]);

			// every gate's people hold the record: the lock names them, and the request lets each read it
			const [record] = parallel.records;
			if (record === undefined) throw new Error('Missing claim');
			expect(yield* update(record.id, record.revision, { title: 'Edited while held' })).toMatchObject({
				kind: 'refused',
				message: 'Under approval: finance_a or finance_b or legal_team may change it.',
				values: { who: 'finance_a\nfinance_b\nlegal_team' }
			});
			const authorities = new Authorities(manifest, 'test');
			for (const id of [financeBId, legalId]) {
				const reader = yield* authorities.member(t.db, 'bootstrap', id);
				const arms = reader?.models['claims']?.read['default']?.['claims'] ?? [];
				expect(arms.map((arm) => arm.policy)).toContain(APPROVAL);
			}

			const firstGate = yield* approvals.decide({
				request_id: parallel.request_id,
				decision: 'approve',
				authority: financeB,
				now: t.clock.now()
			});
			expect(firstGate).toMatchObject({ kind: 'decided', status: 'Pending' });

			const secondGate = yield* approvals.decide({
				request_id: parallel.request_id,
				decision: 'approve',
				authority: legal,
				now: t.clock.now()
			});
			expect(secondGate).toMatchObject({ kind: 'decided', status: 'Approved' });
		})
	);

	// What 0.0.28 and before stored: a `kind`, one approver left implicit, and each `all` gate's approvers copied out.
	it.effect('a request stored in the earlier flow shape reads, locks, decides and rolls back as it did', () =>
		Effect.gen(function* () {
			const { t, approvals, financeA, financeB, legal, create, update } = yield* fixture;
			const store = (id: string, route: Json) =>
				t.db.write({ text: 'UPDATE fus_approvals SET route = $2::jsonb WHERE id = $1::uuid', params: [id, route] });
			const gates = [
				{ name: 'Finance policy', teams: ['finance_a', 'finance_b'], users: [], required: 1 },
				{ name: 'Legal explicit', teams: ['legal_team'], users: [], required: 1 }
			];
			const earlier = {
				kind: 'steps',
				steps: [
					{ name: 'Joint sign-off', teams: ['finance_a', 'finance_b', 'legal_team'], users: [], all: gates },
					{ name: 'Finance review', teams: ['finance_a'], users: [] }
				],
				superseded_by: [],
				__fuselageGateSigners: [[financeBId], []]
			};
			const steps = [
				{ name: 'Joint sign-off', all: gates },
				{ name: 'Finance review', teams: ['finance_a'], users: [], required: 1 }
			];
			const decide = (request_id: string, decision: 'approve' | 'reject', authority: Authority, reason?: string) =>
				approvals.decide({ request_id, decision, authority, now: t.clock.now(), ...(reason === undefined ? {} : { reason }) });
			const view = (id: string) =>
				Effect.map(approvals.view(id, financeA, (refs) => Effect.succeed(refs.map(() => true))), Option.getOrThrow);

			const open = yield* create('Earlier claim', 'parallel_mixed');
			if (open.kind !== 'pending_approval') throw new Error(open.kind);
			yield* store(open.request_id, earlier);
			const [record] = open.records;
			if (record === undefined) throw new Error('Missing claim');
			expect(yield* view(open.request_id)).toMatchObject({ status: 'Pending', step: 0, steps });
			expect(yield* update(record.id, record.revision, { title: 'Edited' })).toMatchObject({ kind: 'refused' });
			// Finance signed its gate before the release: Legal's is the one left
			expect((yield* decide(open.request_id, 'approve', financeB)).kind).toBe('refused');
			expect(yield* decide(open.request_id, 'approve', legal)).toMatchObject({ kind: 'decided', status: 'Pending' });
			expect(yield* view(open.request_id)).toMatchObject({ status: 'Pending', step: 1, steps });
			expect(yield* decide(open.request_id, 'approve', financeA)).toMatchObject({ kind: 'decided', status: 'Approved' });
			expect((yield* view(open.request_id)).log.map(({ move, step }) => [move, step])).toEqual([
				['request', 0], ['approve', 0], ['approve', 1]
			]);

			const rejected = yield* create('Earlier claim, rejected', 'parallel_mixed');
			if (rejected.kind !== 'pending_approval') throw new Error(rejected.kind);
			yield* store(rejected.request_id, earlier);
			expect(yield* decide(rejected.request_id, 'reject', legal, 'No')).toEqual({
				kind: 'decided', request_id: rejected.request_id, status: 'Rejected', skipped: []
			});
			expect((yield* view(rejected.request_id)).log.at(-1)).toMatchObject({
				move: 'reject', reason: 'No', rolled_back: [{ model: 'claims', action: 'removed' }]
			});
		})
	);

	it.effect('a rejection names every held record it cannot put back: one whose model is gone in its answer, any other in its refusal', () =>
		Effect.gen(function* () {
			const { t, approvals, legal, create } = yield* fixture;
			const hold = (id: string, records: string) =>
				t.db.write({ text: `UPDATE fus_approvals SET records = ${records} WHERE id = $1::uuid`, params: [id] });
			const reject = (request_id: string) =>
				approvals.decide({ request_id, decision: 'reject', reason: 'No', authority: legal, now: t.clock.now() });
			const retired = '0199b000-0000-7000-8000-0000000000aa';
			const gone = yield* create('Held beside a retired model', 'parallel_mixed');
			if (gone.kind !== 'pending_approval') throw new Error(gone.kind);
			yield* hold(gone.request_id, `records || '[{"collection":"retired","id":"${retired}","op":"update","before":1}]'::jsonb`);
			const skipped = [{ model: 'retired', id: retired, field: '*', reason: 'modelRemoved' }];
			expect(yield* reject(gone.request_id)).toEqual({
				kind: 'decided', request_id: gone.request_id, status: 'Rejected', skipped
			});
			const view = Option.getOrThrow(
				yield* approvals.view(gone.request_id, legal, (refs) => Effect.succeed(refs.map(() => true)))
			);
			expect(view.log.at(-1)).toMatchObject({ move: 'reject', skipped });

			const lost = yield* create('Held at a revision it never had', 'parallel_mixed');
			if (lost.kind !== 'pending_approval') throw new Error(lost.kind);
			const [claim] = lost.records;
			if (claim === undefined) throw new Error('Missing claim');
			yield* hold(lost.request_id, `'[{"collection":"claims","id":"${claim.id}","op":"update","before":99}]'::jsonb`);
			expect(yield* reject(lost.request_id)).toMatchObject({
				kind: 'refused',
				message: `An approval checkpoint cannot be restored (claims ${claim.id}: Revision 99 is not a past revision of this record.). The request and its records remain held.`
			});
		})
	);

	it.effect('teams_holding helper queries policy-holding teams and lets verdicts filter to a subset', () =>
		Effect.gen(function* () {
			const { t, approvals, financeA, financeB, create } = yield* fixture;
			const res = yield* create('Filtered policy holders', 'teams_holding_subset');
			if (res.kind !== 'pending_approval') throw new Error(res.kind);

			const view = Option.getOrUndefined(
				yield* approvals.view(res.request_id, financeB, (refs) => Effect.succeed(refs.map(() => true)))
			);
			expect(view?.steps).toEqual([{ name: 'Finance B subset', teams: ['finance_b'], users: [], required: 1 }]);

			const aDenied = yield* approvals.decide({
				request_id: res.request_id,
				decision: 'approve',
				authority: financeA,
				now: t.clock.now()
			});
			expect(aDenied.kind).toBe('refused');

			const bOk = yield* approvals.decide({
				request_id: res.request_id,
				decision: 'approve',
				authority: financeB,
				now: t.clock.now()
			});
			expect(bOk).toMatchObject({ kind: 'decided', status: 'Approved' });
		})
	);
});
