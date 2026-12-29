import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { Verdict } from '../src/decl/access/policy.ts';
import type { Authority, EngineActor } from '../src/engine/contracts.ts';
import {
	canApprove,
	canSupersede,
	participant,
	rolesOf,
	sameFlow,
	type Request
} from '../src/engine/approvals/route.ts';
import { decisionsFor, moveOf, transition } from '../src/engine/approvals/machine.kernel.ts';
import { rowApproval } from '../src/engine/approvals/lock.ts';
import { inboxRequests } from '../src/engine/approvals/inbox.ts';
import { Checkpoint } from '../src/engine/approvals/snapshot.ts';
import { authority } from './write-fixture.ts';
import { id_of } from '../src/decl/id.ts';

const team = Schema.decodeUnknownSync(id_of('sys_team'));

const actor = (id: string, team: string): Extract<EngineActor, { kind: 'member' }> => ({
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
const as = (id: string, team: string, admin = false): Authority => ({
	...authority({}, admin),
	actor: actor(id, team)
});
const request: Request = {
	status: 'Pending',
	step: 0,
	requester: 'member:requester',
	user: 'requester',
	route: {
		steps: [
			{ name: 'Manager', teams: [], users: ['manager'], required: 1 },
			{ name: 'Finance', teams: ['finance'], users: [], required: 1 }
		],
		superseded_by: ['leadership']
	}
};

describe('approval flows', () => {
	it('keeps checkpoint storage keys stable while native rollback reads model names', () => {
		const stored = { collection: 'orders', id: 'order', op: 'update', before: 3 };
		const checkpoint = Schema.decodeUnknownSync(Checkpoint)(stored);
		expect(checkpoint).toEqual({ model: 'orders', id: 'order', op: 'update', before: 3 });
		expect(Schema.encodeSync(Checkpoint)(checkpoint)).toEqual(stored);
	});
	it('shows requesters their pending status with only withdraw, without exposing it to strangers', () => {
		const row = {
			id: 'request',
			status: 'Pending',
			model: 'orders',
			record: 'order',
			action: 'update',
			rows: 1,
			requester: 'member:requester',
			user: 'requester',
			step: 0,
			route: request.route,
			at: '2026-10-25T00:00:00.000Z',
			by: 'Requester',
			label: null,
			revision: 1,
			decided: false
		};
		for (const status of ['Pending', 'ChangesRequested']) {
			const rows = [{ ...row, status }];
			expect(inboxRequests(rows, as('requester', 'staff'))).toMatchObject([
				{
					id: 'request',
					mine: true,
					canDecide: false,
					canSupersede: false,
					moves: [{ decision: 'withdraw', reason: 'optional' }]
				}
			]);
			expect(inboxRequests(rows, as('stranger', 'staff'))).toEqual([]);
		}
		expect(inboxRequests([row], as('manager', 'staff'))).toMatchObject([
			{ id: 'request', mine: false, canDecide: true }
		]);
	});
	it.effect(
		'decodes held approval steps and fails on malformed stored metadata, never reading it as free',
		() =>
			Effect.gen(function* () {
				const held = {
					request_id: 'request',
					revision: 1,
					status: request.status,
					step: request.step,
					steps: request.route.steps,
					requester: 'Requester'
				};
				expect(yield* rowApproval(held)).toEqual(held);
				for (const malformed of [
					{ ...held, steps: [] },
					{ ...held, steps: [{ name: 'Manager', teams: [], users: [42], required: 1 }] },
					{ ...held, status: 'Approved' }
				])
					expect(yield* Effect.flip(rowApproval(malformed))).toMatchObject({ code: 'corrupt' });
			})
	);
	it('snapshots literal steps and refuses an empty route', () => {
		const verdict = Verdict.approve({
			steps: [{ name: 'HR', teams: [team('finance')] }],
			superseded_by: [team('sales'), team('sales')]
		});
		expect(Verdict.dataOf(verdict)).toEqual({
			kind: 'approve',
			flow: {
				steps: [{ name: 'HR', teams: ['finance'], users: [], required: 1 }],
				superseded_by: ['sales']
			}
		});
		expect(() => Reflect.apply(Verdict.approve, undefined, [{ steps: [] }])).toThrow();
	});
	it('allows the named user or current step team, without inheriting parent authority', () => {
		expect(canApprove(request, as('manager', 'staff'))).toBe(true);
		expect(canApprove(request, as('other', 'finance'))).toBe(false);
		expect(canApprove({ ...request, step: 1 }, as('other', 'finance'))).toBe(true);
		expect(
			canApprove(request, {
				...as('other', 'staff'),
				actor: { ...actor('other', 'staff'), team_path: ['leadership', 'staff'] }
			})
		).toBe(false);
	});
	it('restricts approval to members and lets an administrator supersede', () => {
		expect(
			canApprove(request, {
				...as('system', 'staff'),
				actor: { kind: 'system', run: 'run', by: { automation: 'job' } }
			})
		).toBe(false);
		expect(canSupersede(request, as('leader', 'leadership'))).toBe(true);
		expect(canSupersede(request, as('admin', 'staff', true))).toBe(true);
	});
	it('excludes the requester even when named, in the reviewing team, or allowed to supersede', () => {
		const mine: Request = {
			...request,
			route: {
				...request.route,
				steps: [
					{ name: 'Peer review', teams: ['finance'], users: ['requester', 'manager'], required: 1 }
				]
			}
		};
		for (const auth of [
			as('requester', 'staff'),
			as('requester', 'finance'),
			as('requester', 'leadership'),
			as('requester', 'staff', true)
		]) {
			expect(canApprove(mine, auth)).toBe(false);
			expect(canSupersede(mine, auth)).toBe(false);
			const roles = rolesOf(mine, auth);
			expect(decisionsFor('Pending', roles)).toEqual([
				{ decision: 'withdraw', reason: 'optional' }
			]);
			expect(transition(mine, 1, moveOf('approve', roles), roles, 'Override')).toMatchObject({
				refused: 'forbidden'
			});
			expect(participant(mine, auth)).toBe(true);
		}
		expect(canApprove(mine, as('manager', 'staff'))).toBe(true);
	});
	it('keeps linked senders and previewing requesters out of review and inbox decisions', () => {
		for (const r of [request, { ...request, requester: 'envoy:sender' }]) {
			for (const auth of [
				as('requester', 'leadership', true),
				{ ...as('manager', 'staff'), preview: { by: 'requester', team: null } }
			]) {
				expect(canApprove(r, auth)).toBe(false);
				expect(canSupersede(r, auth)).toBe(false);
				// the requester's own identity alone withdraws: never a linked sender's member or a previewer
				expect(decisionsFor('Pending', rolesOf(r, auth))).toEqual(
					r.requester === 'member:requester' && auth.preview === undefined
						? [{ decision: 'withdraw', reason: 'optional' }]
						: []
				);
			}
		}
		const rows = [
			{
				id: 'request',
				status: 'Pending',
				model: 'orders',
				record: 'order',
				action: 'update',
				rows: 1,
				requester: request.requester,
				user: request.user,
				step: 0,
				route: {
					...request.route,
					steps: [{ name: 'Peers', teams: ['finance'], users: ['requester'], required: 1 }]
				},
				at: '2026-10-25T00:00:00.000Z',
				by: 'Requester',
				label: null,
				revision: 1,
				decided: false
			}
		];
		expect(inboxRequests(rows, as('requester', 'finance', true))).toMatchObject([
			{
				mine: true,
				canDecide: false,
				canSupersede: false,
				moves: [{ decision: 'withdraw', reason: 'optional' }]
			}
		]);
	});
	it('uses supersede for a superseder’s approve and requires its reason', () => {
		const roles = rolesOf(request, as('leader', 'leadership'));
		expect(moveOf('approve', roles)).toBe('supersede');
		expect(decisionsFor('Pending', roles)).toEqual([
			{ decision: 'approve', reason: 'required' },
			{ decision: 'reject', reason: 'required' },
			{ decision: 'request_changes', reason: 'required' }
		]);
		expect(transition(request, 2, 'supersede', roles, '')).toMatchObject({ refused: 'reason' });
	});
	it('advances one step and approves only after the final step', () => {
		const roles = new Set(['approver'] as const);
		expect(transition(request, 2, 'approve', roles, '')).toMatchObject({
			next: { status: 'Pending', step: 1 }
		});
		expect(transition({ status: 'Pending', step: 1 }, 2, 'approve', roles, '')).toMatchObject({
			next: { status: 'Approved', step: 1 }
		});
	});
	it('resubmits only for the requester and resumes or restarts at the engine’s selected step', () => {
		const changed = { ...request, status: 'ChangesRequested' as const, step: 1 };
		expect(
			transition(changed, 2, 'resubmit', rolesOf(changed, as('manager', 'staff')), '')
		).toMatchObject({ refused: 'forbidden' });
		expect(
			transition(changed, 2, 'resubmit', rolesOf(changed, as('requester', 'staff')), '', 1)
		).toMatchObject({ next: { status: 'Pending', step: 1 } });
		expect(
			transition(changed, 2, 'resubmit', rolesOf(changed, as('requester', 'staff')), '', 0)
		).toMatchObject({ next: { status: 'Pending', step: 0 } });
		expect(sameFlow(request.route, { ...request.route, steps: [...request.route.steps] })).toBe(
			true
		);
		expect(sameFlow(request.route, { ...request.route, superseded_by: ['different'] })).toBe(true);
		expect(
			sameFlow(request.route, {
				...request.route,
				steps: [{ name: 'Changed', teams: [], users: ['manager'], required: 1 }]
			})
		).toBe(false);
	});
	it('rejects terminal moves and requires reasons for rejection or requested changes', () => {
		const roles = new Set(['approver'] as const);
		for (const move of ['reject', 'request_changes'] as const)
			expect(transition(request, 2, move, roles, '')).toMatchObject({ refused: 'reason' });
		expect(transition({ status: 'Approved', step: 1 }, 2, 'reject', roles, 'No')).toMatchObject({
			refused: 'invalidMove'
		});
		expect(participant({ ...request, status: 'Rejected' }, as('manager', 'staff'))).toBe(false);
	});
	it('withdraws only for the requester, from either open state, with an optional reason and a rollback', () => {
		const mine = rolesOf(request, as('requester', 'staff'));
		for (const status of ['Pending', 'ChangesRequested'] as const)
			expect(transition({ status, step: 1 }, 2, 'withdraw', mine, '')).toMatchObject({
				next: { status: 'Withdrawn', step: 1 },
				edge: { rollback: true }
			});
		for (const auth of [
			as('manager', 'staff'),
			as('leader', 'leadership'),
			as('admin', 'staff', true)
		]) {
			const roles = rolesOf(request, auth);
			expect(decisionsFor('Pending', roles).map((d) => d.decision)).not.toContain('withdraw');
			expect(transition(request, 2, 'withdraw', roles, '')).toMatchObject({
				refused: 'forbidden',
				message: 'Only the requester may withdraw.'
			});
		}
		for (const status of ['Approved', 'Rejected', 'Superseded', 'Withdrawn'] as const)
			expect(transition({ status, step: 0 }, 2, 'withdraw', mine, '')).toMatchObject({
				refused: 'invalidMove'
			});
	});
});
