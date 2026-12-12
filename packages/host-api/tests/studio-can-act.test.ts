import { describe, expect, it } from '@effect/vitest';
import { canAct, isPreChecked, type StudioChangeGateView } from '../src/studio.ts';

describe('host-api studio canAct & isPreChecked (RFC 2 Pillar 2)', () => {
	const verified: StudioChangeGateView = { state: 'verified' };

	it('admits merge for verified changes and enforces actor roles', () => {
		expect(isPreChecked(verified)).toBe(true);
		expect(canAct('admin', verified, 'merge')).toEqual({ allowed: true });
		expect(canAct('norbius', verified, 'request_merge')).toEqual({ allowed: true });
		expect(canAct('bulletin_agent', verified, 'request_merge').allowed).toBe(true);
		expect(canAct('bulletin_agent', verified, 'merge').allowed).toBe(false);
		expect(canAct('member', verified, 'merge').allowed).toBe(false);
	});

	it('blocks merge whenever editing, unverified committed, merging, live, or discarded', () => {
		const editing: StudioChangeGateView = { state: 'editing', has_conflicts: false };
		const failedDiag: StudioChangeGateView = {
			state: 'committed',
			diag_passed: false,
			tests_passed: true,
			has_conflicts: false
		};
		const failedTests: StudioChangeGateView = {
			state: 'committed',
			diag_passed: true,
			tests_passed: false,
			has_conflicts: false
		};
		const conflicted: StudioChangeGateView = {
			state: 'committed',
			diag_passed: true,
			tests_passed: true,
			has_conflicts: true
		};
		expect(isPreChecked(editing)).toBe(false);
		expect(canAct('admin', editing, 'open').allowed).toBe(true);
		expect(canAct('admin', editing, 'preview').allowed).toBe(true);
		expect(canAct('bulletin_agent', editing, 'open').allowed).toBe(false);
		expect(isPreChecked(failedDiag)).toBe(false);
		expect(isPreChecked(failedTests)).toBe(false);
		expect(isPreChecked(conflicted)).toBe(false);
		expect(canAct('admin', failedTests, 'merge').allowed).toBe(false);
		expect(canAct('admin', editing, 'merge').allowed).toBe(false);
		expect(canAct('admin', { state: 'merging' }, 'merge').allowed).toBe(false);
	});
});
