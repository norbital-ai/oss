// Direct-import formal verification of production `machine.kernel.ts`.
// Zero model drift: imports and executes real `transition` across all moves, roles, reasons, and steps.
// Proves terminal-state immutability, strict monotonic step advancement, mandatory reasons, and that a resubmission starts
// again at the first step, wherever changes were requested; that no request is sent back to a requester who has left, and
// that one they leave behind still has an approval to take.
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
let resumedPastFirstStep = false;
/** Whether the requester can still answer a request for changes: once they have left, they cannot. */
let answerable = true;
let sentBackToNobody = false;

export const move = (kind: ApprovalMove, role: ApprovalRole, withReason: boolean) => {
	const wasTerminal = !OPEN.includes(status);
	const prevStep = step;
	const res = transition(
		{ status, step },
		STEPS,
		kind,
		new Set<ApprovalRole>([role]),
		withReason ? 'ok' : '',
		answerable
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
	if (kind === 'resubmit' && (res.next.status !== 'Pending' || res.next.step !== 0)) {
		resumedPastFirstStep = true;
	}
	if (res.next.status === 'ChangesRequested' && !answerable) sentBackToNobody = true;
	status = res.next.status;
	step = res.next.step;
	rolledBack = res.edge.rollback === true;
	lastRefused = '';
};

/** The requester is deactivated, whatever became of their request. */
export const requesterLeaves = () => {
	answerable = false;
};

/** An open request always has a move that someone besides its requester may take and that puts nothing back. */
export const anOpenRequestIsNeverStuck = () => {
	if (!OPEN.includes(status) || (status === 'ChangesRequested' && answerable)) return true;
	return (['approver', 'superseder'] as const).every((role) =>
		decisionsFor(status, new Set<ApprovalRole>([role]), answerable).some(
			({ decision }) => decision === 'approve'
		)
	);
};
export const nothingIsSentBackToNobody = () => !sentBackToNobody;
export const stepInBounds = () => step >= 0 && step < STEPS;
export const terminalStatesAreFinal = () => !terminalMutated;
export const approveAdvancesMonotonically = () => !skippedStep;
export const reasonRequiredForRejectAndChanges = () => !emptyReasonAccepted;
export const aResubmissionStartsAtTheFirstStep = () => !resumedPastFirstStep;
export const rollbackOnlyOnRejectOrWithdraw = () =>
	!rolledBack || status === 'Rejected' || status === 'Withdrawn';
export const statusAlwaysValid = () => {
	const isOpen = OPEN.includes(status);
	if (moveOf('approve', new Set<ApprovalRole>(['superseder'])) !== 'supersede') return false;
	const offered = decisionsFor(
		status,
		new Set<ApprovalRole>(['approver', 'requester', 'superseder']),
		answerable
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
