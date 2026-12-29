// Direct-import formal verification of production `machine.kernel.ts`.
// Zero model drift: imports and executes real `transition` across all moves, roles, reasons, and steps.
// Proves terminal-state immutability, strict monotonic step advancement, mandatory reasons, and resubmit bounds.
import {
	OPEN,
	decisionsFor,
	moveOf,
	transition,
	type ApprovalMove,
	type ApprovalRole,
	type Step
} from './machine.kernel.ts';

const STEPS = 2;

let status: Step['status'] = 'Pending';
let step = 0;
let rolledBack = false;
let lastRefused = '';
let terminalMutated = false;
let skippedStep = false;
let emptyReasonAccepted = false;

export const move = (
	kind: ApprovalMove,
	role: ApprovalRole,
	withReason: boolean,
	resubmitTo: 0 | 1
) => {
	const wasTerminal = !OPEN.includes(status);
	const prevStep = step;
	const res = transition(
		{ status, step },
		STEPS,
		kind,
		new Set<ApprovalRole>([role]),
		withReason ? 'ok' : '',
		resubmitTo
	);
	if ('refused' in res) {
		lastRefused = res.refused;
		return;
	}
	if (wasTerminal) terminalMutated = true;
	if (kind === 'approve') {
		if (prevStep + 1 < STEPS && (res.next.status !== 'Pending' || res.next.step !== prevStep + 1)) {
			skippedStep = true;
		}
		if (prevStep + 1 === STEPS && res.next.status !== 'Approved') {
			skippedStep = true;
		}
	}
	if ((kind === 'reject' || kind === 'request_changes') && !withReason) {
		emptyReasonAccepted = true;
	}
	status = res.next.status;
	step = res.next.step;
	rolledBack = res.edge.rollback === true;
	lastRefused = '';
};

export const stepInBounds = () => step >= 0 && step < STEPS;
export const terminalStatesAreFinal = () => !terminalMutated;
export const approveAdvancesMonotonically = () => !skippedStep;
export const reasonRequiredForRejectAndChanges = () => !emptyReasonAccepted;
export const rollbackOnlyOnRejectOrWithdraw = () =>
	!rolledBack || status === 'Rejected' || status === 'Withdrawn';
export const statusAlwaysValid = () => {
	const isOpen = OPEN.includes(status);
	if (moveOf('approve', new Set<ApprovalRole>(['superseder'])) !== 'supersede') return false;
	const offered = decisionsFor(
		status,
		new Set<ApprovalRole>(['approver', 'requester', 'superseder'])
	);
	if (!isOpen && offered.length !== 0) return false;
	return (
		isOpen ||
		status === 'Approved' ||
		status === 'Rejected' ||
		status === 'Superseded' ||
		status === 'Withdrawn'
	);
};
export const refusedReasonValid = () =>
	lastRefused === '' ||
	lastRefused === 'invalidMove' ||
	lastRefused === 'forbidden' ||
	lastRefused === 'reason';
