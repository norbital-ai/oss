import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { Verdict } from '../src/decl/access/policy.ts';
import { ApprovalSnapshot } from '../src/protocol/approval-flow.ts';
import { compareFlows, totalSignatures } from '../src/engine/approvals/snapshot.ts';
import {
	canApprove,
	firstEligibleGate,
	isExactRequester,
	rolesOf,
	stepSatisfied,
	type Request
} from '../src/engine/approvals/route.ts';
import { coalesceOps, diffRow } from '../src/engine/live/patch.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { id_of } from '../src/decl/id.ts';

const tid = (s: string) => Schema.decodeUnknownSync(id_of('sys_team'))(s);
const uid = (s: string) => Schema.decodeUnknownSync(id_of('sys_user'))(s);

const memberAuth = (id: string, teams: readonly string[], previewBy?: string): Authority => ({
	actor: {
		kind: 'member',
		id,
		email: `${id}@test`,
		phone: null,
		external: false,
		teams,
		team_path: teams,
		admin: false,
		party: null
	},
	policies: [],
	admin: false,
	key: `m:${id}`,
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: teams,
	...(previewBy === undefined ? {} : { preview: { by: previewBy, team: null, impersonate: true } })
});

describe('RFC 1 Pillar 2: diffRow & coalesceOps', () => {
	it('computes minimal field-level set/unset diff', () => {
		const diff = diffRow(
			{ id: '1', title: 'Old', note: 'Keep', drop: 'Gone' },
			{ id: '1', title: 'New', note: 'Keep', added: 42 }
		);
		expect(diff).toEqual({ set: { title: 'New', added: 42 }, unset: ['drop'] });
	});

	it('coalesces sequential patches, merges patch into upsert, and drops patches before remove', () => {
		const coalesced = coalesceOps([
			{ op: 'patch', path: ['orders'], id: 'o1', set: { a: 1, b: 2 } },
			{ op: 'patch', path: ['orders'], id: 'o1', set: { b: 3 }, unset: ['a'] },
			{ op: 'upsert', path: ['orders'], index: 0, row: { id: 'o2', title: 'Draft' } },
			{ op: 'patch', path: ['orders'], id: 'o2', set: { title: 'Live' } },
			{ op: 'patch', path: ['orders'], id: 'o3', set: { title: 'X' } },
			{ op: 'remove', path: ['orders'], id: 'o3' },
			{ op: 'upsert', path: ['orders'], index: 1, row: { id: 'o4', title: 'Temp' } },
			{ op: 'remove', path: ['orders'], id: 'o4' },
			{ op: 'patch', path: ['orders'], id: 'o5', set: {} }
		]);
		expect(coalesced).toEqual([
			{ op: 'patch', path: ['orders'], id: 'o1', set: { b: 3 }, unset: ['a'] },
			{ op: 'upsert', path: ['orders'], index: 0, row: { id: 'o2', title: 'Live' } },
			{ op: 'remove', path: ['orders'], id: 'o3' },
			{ op: 'remove', path: ['orders'], id: 'o4' }
		]);
	});
});

describe('RFC 1 Pillar 3: Commutative Policy Lattice & Generalized Approvals', () => {
	it('orders approval flows deterministically by totalSignatures, steps, then canonical key', () => {
		const oneSig = Verdict.dataOf(
			Verdict.approve({ steps: [{ name: 'Mgr', teams: [tid('t-mgr')] }] })
		);
		const twoSig = Verdict.dataOf(
			Verdict.approve({ steps: [{ name: 'Board', teams: [tid('t-board')], required: 2 }] })
		);
		const twoSteps = Verdict.dataOf(
			Verdict.approve({
				steps: [
					{ name: 'Fin', teams: [tid('t-fin')] },
					{ name: 'CFO', teams: [tid('t-cfo')] }
				]
			})
		);
		if (oneSig.kind !== 'approve' || twoSig.kind !== 'approve' || twoSteps.kind !== 'approve')
			throw new Error('expected approve verdicts');
		expect(totalSignatures(oneSig.flow)).toBe(1);
		expect(totalSignatures(twoSig.flow)).toBe(2);
		expect(totalSignatures(twoSteps.flow)).toBe(2);
		expect(compareFlows(oneSig.flow, twoSig.flow)).toBeLessThan(0);
		expect(compareFlows(twoSig.flow, twoSteps.flow)).toBeLessThan(0);
		// Reversing teams produces identical canonical key (comparison === 0)
		const revA = Verdict.dataOf(
			Verdict.approve({ steps: [{ name: 'A', teams: [tid('t1'), tid('t2')] }] })
		);
		const revB = Verdict.dataOf(
			Verdict.approve({ steps: [{ name: 'A', teams: [tid('t2'), tid('t1')] }] })
		);
		if (revA.kind !== 'approve' || revB.kind !== 'approve') throw new Error('expected approve');
		expect(compareFlows(revA.flow, revB.flow)).toBe(0);
	});

	it('rejects C12 users-only quorum where required > unique users at decode time', () => {
		expect(() =>
			Verdict.approve({
				steps: [{ name: 'Bad', users: [uid('u1'), uid('u1')], required: 2 }]
			})
		).toThrow();
		expect(() =>
			Schema.decodeUnknownSync(ApprovalSnapshot)({
				steps: [{ name: 'Bad', teams: [], users: ['u1'], required: 2 }],
				superseded_by: []
			})
		).toThrow();
	});

	it('enforces parallel-AND gates, firstEligibleGate, distinct_approvers, and preview requester lock', () => {
		const verdict = Verdict.dataOf(
			Verdict.approve({
				distinct_approvers: true,
				steps: [
					{
						name: 'Dual Sign-off',
						all: [
							{ name: 'Security', teams: [tid('sec')], required: 1 },
							{ name: 'Finance', teams: [tid('fin')], required: 2 }
						]
					}
				]
			})
		);
		if (verdict.kind !== 'approve') throw new Error('expected approve');
		const req: Request = {
			status: 'Pending',
			step: 0,
			requester: 'member:alice',
			user: 'alice',
			route: Schema.decodeUnknownSync(ApprovalSnapshot)(verdict.flow)
		};
		const dualHat = memberAuth('bob', ['sec', 'fin']);
		const finTwo = memberAuth('carol', ['fin']);
		const finThree = memberAuth('dave', ['fin']);

		// Dual-hat bob gets gate 0 first
		expect(firstEligibleGate(req, dualHat)).toBe(0);
		// After bob signs gate 0, distinct_approvers blocks bob from also signing gate 1
		const afterBob: Request = {
			...req,
			route: { ...req.route, __fuselageGateSigners: [['bob'], []] }
		};
		expect(canApprove(afterBob, dualHat)).toBe(false);
		expect(firstEligibleGate(afterBob, finTwo)).toBe(1);
		const step0 = afterBob.route.steps[0];
		if (step0 === undefined) throw new Error('expected step 0');
		expect(stepSatisfied(step0, [['bob'], ['carol']])).toBe(false);
		expect(stepSatisfied(step0, [['bob'], ['carol', 'dave']])).toBe(true);
		expect(
			canApprove(
				{ ...afterBob, route: { ...afterBob.route, __fuselageGateSigners: [['bob'], ['carol']] } },
				finThree
			)
		).toBe(true);

		// Previewing as requester on ChangesRequested never grants requester role
		const rework: Request = { ...req, status: 'ChangesRequested' };
		expect(isExactRequester(rework, memberAuth('alice', []))).toBe(true);
		expect(isExactRequester(rework, memberAuth('alice', [], 'admin1'))).toBe(false);
		expect(rolesOf(rework, memberAuth('alice', [], 'admin1')).has('requester')).toBe(false);
	});
});
