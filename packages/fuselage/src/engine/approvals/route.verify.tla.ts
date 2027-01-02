// Direct-import formal verification of production `route.kernel.ts`
// + `machine.kernel.ts`. Verifies multi-step, multi-gate parallel approval routing with `required: 2` quorum:
// zero self-approval (including via preview), zero double-signing, strict `distinct_approvers` across steps,
// exact-requester isolation under preview, and parallel gate quorum soundness.
import {
	canApprove,
	canSupersede,
	firstEligibleGate,
	gateSigners,
	isExactRequester,
	participant,
	rolesOf,
	stepGates,
	stepSatisfied,
	type ApprovalRequestState
} from './route.kernel.ts';
import { transition } from './machine.kernel.ts';
import type { Authority } from '../contracts.ts';
import type { ApprovalStep } from '../../protocol/approval-flow.ts';

type MemberId = 'req' | 'm1' | 'm2' | 'm3' | 'm4' | 'sup';

// Step 0 requires BOTH Gate 0 (team t1, quorum 2) AND Gate 1 (team t2, quorum 1); Step 1 requires 1 signer from t1|t2.
const STEPS: readonly ApprovalStep[] = [
	{
		name: 'dual_review',
		all: [
			{ teams: ['t1'], users: [], required: 2 },
			{ teams: ['t2'], users: [], required: 1 }
		]
	},
	{ name: 'final', teams: ['t1', 't2'], users: [], required: 1 }
];

const teamsFor = (id: MemberId): readonly string[] => {
	switch (id) {
		case 'sup':
			return ['exec'];
		case 'm1':
		case 'm2':
		case 'm4':
			return ['t1'];
		case 'm3':
			return ['t2'];
		case 'req':
			return ['t1', 't2'];
	}
};

const authOf = (id: MemberId, previewBy?: MemberId): Authority => ({
	key: `${id}:${previewBy ?? 'direct'}`,
	actor: {
		kind: 'member',
		id,
		email: `${id}@example.test`,
		phone: null,
		external: false,
		party: null,
		teams: [...teamsFor(id)],
		team_path: [],
		admin: false
	},
	admin: false,
	policies: [],
	models: {},
	automations: [],
	capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
	limits: [],
	teamTree: [],
	...(previewBy === undefined ? {} : { preview: { by: previewBy, team: null } })
});

let status: ApprovalRequestState['status'] = 'Pending';
let step: 0 | 1 = 0;
let distinctApprovers = true;
let gate0Signers: string[] = [];
let gate1Signers: string[] = [];
let priorSigners: string[] = [];
let invariantBroken = false;

const currentGateSigners = (): string[][] =>
	step === 0 ? [gate0Signers, gate1Signers] : [gate0Signers];

const currentRequest = (): ApprovalRequestState => ({
	status,
	step,
	requester: 'member:req',
	user: 'req',
	requester_active: true,
	route: {
		steps: [...STEPS],
		superseded_by: ['exec'],
		distinct_approvers: distinctApprovers,
		__fuselageGateSigners: currentGateSigners(),
		__fuselagePriorSigners: priorSigners.length === 0 ? [] : [{ step: 0, signers: priorSigners }]
	}
});

export function toggleDistinct() {
	if (
		status === 'Pending' &&
		step === 0 &&
		gate0Signers.length === 0 &&
		gate1Signers.length === 0 &&
		priorSigners.length === 0
	) {
		distinctApprovers = !distinctApprovers;
	}
}

export function approveAs(who: MemberId, previewed: boolean) {
	const req = currentRequest();
	const auth = authOf(who, previewed ? 'req' : undefined);
	const eligible = canApprove(req, auth);
	// Self-approval or preview-by-requester must ALWAYS be refused
	if ((who === 'req' || previewed) && eligible) {
		invariantBroken = true;
		return;
	}
	// Previewed actor must NEVER be treated as exact requester
	if (previewed && isExactRequester(req, auth)) {
		invariantBroken = true;
		return;
	}
	// Double-signing the same gate must NEVER be allowed
	if ((gate0Signers.includes(who) || gate1Signers.includes(who)) && eligible) {
		invariantBroken = true;
		return;
	}
	// Under distinct_approvers, anyone who signed step 0 must NEVER be eligible for step 1
	if (distinctApprovers && priorSigners.includes(who) && eligible) {
		invariantBroken = true;
		return;
	}
	if (!eligible || status !== 'Pending') return;

	const gateIdx = firstEligibleGate(req, auth);
	if (gateIdx < 0) {
		invariantBroken = true;
		return;
	}
	const nextGate0 = gateIdx === 0 ? [...gate0Signers, who] : gate0Signers;
	const nextGate1 = gateIdx === 1 ? [...gate1Signers, who] : gate1Signers;
	const nextGates = step === 0 ? [nextGate0, nextGate1] : [nextGate0];
	const currentStep = STEPS[step];
	if (currentStep === undefined) return;

	if (stepSatisfied(currentStep, nextGates)) {
		// Step 0 must NEVER satisfy without 2 distinct t1 signers AND 1 t2 signer
		if (step === 0 && (nextGate0.length < 2 || nextGate1.length < 1)) {
			invariantBroken = true;
			return;
		}
		const outcome = transition(
			{ status, step },
			STEPS.length,
			'approve',
			rolesOf(req, auth),
			'ok',
			true
		);
		if ('refused' in outcome) {
			invariantBroken = true;
			return;
		}
		status = outcome.next.status;
		if (step === 0 && outcome.next.step === 1) {
			priorSigners = [...priorSigners, ...nextGate0, ...nextGate1];
			gate0Signers = [];
			gate1Signers = [];
			step = 1;
		} else {
			gate0Signers = nextGate0;
			gate1Signers = nextGate1;
		}
	} else {
		gate0Signers = nextGate0;
		gate1Signers = nextGate1;
	}
}

export function supersedeAs(who: MemberId, previewed: boolean) {
	const req = currentRequest();
	const auth = authOf(who, previewed ? 'req' : undefined);
	const may = canSupersede(req, auth);
	if ((who === 'req' || previewed) && may) {
		invariantBroken = true;
		return;
	}
	if (!may || status !== 'Pending') return;
	const outcome = transition(
		{ status, step },
		STEPS.length,
		'supersede',
		rolesOf(req, auth),
		'override',
		true
	);
	if ('refused' in outcome) {
		invariantBroken = true;
		return;
	}
	status = outcome.next.status;
}

export function requestChangesOrWithdraw(move: 'request_changes' | 'withdraw', previewed: boolean) {
	const req = currentRequest();
	const auth = move === 'withdraw' ? authOf('req', previewed ? 'req' : undefined) : authOf('m1');
	const roles = rolesOf(req, auth);
	if (move === 'withdraw' && previewed && roles.has('requester')) {
		invariantBroken = true;
		return;
	}
	const outcome = transition({ status, step }, STEPS.length, move, roles, 'reason', true);
	if (!('refused' in outcome)) {
		status = outcome.next.status;
	}
}

export function noSecurityInvariantViolated() {
	return !invariantBroken;
}

export function stepZeroQuorumRequiredBeforeStepOne() {
	return step === 0 || priorSigners.length >= 3;
}

export function distinctSignersAcrossStepsWhenEnabled() {
	if (!distinctApprovers) return true;
	for (const s of gate0Signers) {
		if (priorSigners.includes(s)) return false;
	}
	return true;
}

export function requesterNeverSigned() {
	const req = currentRequest();
	const currentStep = STEPS[step];
	if (currentStep === undefined) return false;
	const gates = stepGates(currentStep);
	const signers = gateSigners(req);
	if (signers.length !== gates.length) return false;
	const reqParticipates = participant(req, authOf('req'));
	if (reqParticipates !== (status === 'Pending' || status === 'ChangesRequested')) return false;
	return (
		!gate0Signers.includes('req') && !gate1Signers.includes('req') && !priorSigners.includes('req')
	);
}
