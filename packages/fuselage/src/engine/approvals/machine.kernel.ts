// The approval state machine: the one table the engine enforces and the approval view's buttons
// read. A routed write is committed at once (provisional); the request decides whether that change stands or rolls back.

import type { ApprovalStatus } from '../../protocol/approval-view.ts';

/** `resubmit` is the engine's own move: the requester's save in ChangesRequested takes it (approvals.ts `resubmit`). */
export type ApprovalMove =
	'approve' | 'reject' | 'request_changes' | 'resubmit' | 'supersede' | 'withdraw';
/**
 * Who takes a move: the current step's approver (its teams or users), the requester, a superseder (an administrator or a
 * `superseded_by` team).
 */
export type ApprovalRole = 'approver' | 'requester' | 'superseder';
type Edge = {
	readonly by: readonly ApprovalRole[];
	/** `next`: the following step, or `Approved` after the last one; `resubmit` lands on the first step. */
	readonly to: ApprovalStatus | 'next';
	readonly reason: 'required' | 'optional';
	/** The provisional change is rolled back to the request's checkpoint. */
	readonly rollback?: true;
};
const DECIDERS: readonly ApprovalRole[] = ['approver', 'superseder'];
const approve: Edge = { by: ['approver'], to: 'next', reason: 'optional' };
const supersede: Edge = { by: ['superseder'], to: 'Superseded', reason: 'required' };
const reject: Edge = { by: DECIDERS, to: 'Rejected', reason: 'required', rollback: true };
/** The requester takes their own open request back: the same restore as a rejection. */
const withdraw: Edge = { by: ['requester'], to: 'Withdrawn', reason: 'optional', rollback: true };

type Moves = { readonly [M in ApprovalMove]?: Edge };
const MACHINE: { readonly [S in ApprovalStatus]: Moves } = {
	Pending: {
		approve,
		reject,
		request_changes: { by: DECIDERS, to: 'ChangesRequested', reason: 'required' },
		supersede,
		withdraw
	},
	ChangesRequested: {
		resubmit: { by: ['requester'], to: 'Pending', reason: 'optional' },
		reject,
		withdraw
	},
	Approved: {},
	Rejected: {},
	Superseded: {},
	Withdrawn: {}
};
/**
 * An open request whose requester cannot answer: nothing is sent back to them, and one that was is decided as it stands,
 * like one that waits.
 */
const UNANSWERABLE: Moves = { approve, reject, supersede, withdraw };
/** Pending and ChangesRequested hold the record's lock; every other status is final. */
export const OPEN: readonly ApprovalStatus[] = ['Pending', 'ChangesRequested'];
/** The moves of `status`, by whether the requester can answer (`route.kernel.ts` `answerable`). */
const movesAt = (status: ApprovalStatus, answerable: boolean) =>
	answerable || !OPEN.includes(status) ? MACHINE[status] : UNANSWERABLE;

/** What a caller decides (`fuselage.approvals.decide`): the approve button is a superseder's supersede; `withdraw` is the requester's. */
export type ApprovalDecision = 'approve' | 'reject' | 'request_changes' | 'withdraw';
/** The move `decision` takes for `roles`: an approver approves, a superseder who is not one supersedes. */
export const moveOf = (
	decision: ApprovalDecision,
	roles: ReadonlySet<ApprovalRole>
): ApprovalMove =>
	decision === 'approve' && !roles.has('approver') && roles.has('superseder')
		? 'supersede'
		: decision;
/** The decisions `roles` may take at `status`, with their reason requirement: the approval view's buttons. */
export const decisionsFor = (
	status: ApprovalStatus,
	roles: ReadonlySet<ApprovalRole>,
	answerable: boolean
) =>
	(['approve', 'reject', 'request_changes', 'withdraw'] as const).flatMap((decision) => {
		const edge = movesAt(status, answerable)[moveOf(decision, roles)];
		return edge !== undefined && edge.by.some((role) => roles.has(role))
			? [{ decision, reason: edge.reason }]
			: [];
	});

export type Step = { status: ApprovalStatus; step: number };
/** The edge `move` takes from `at`, or why it is refused. */
export function transition(
	at: Step,
	steps: number,
	move: ApprovalMove,
	roles: ReadonlySet<ApprovalRole>,
	reason: string,
	answerable: boolean
):
	| { next: Step; edge: Edge }
	| { refused: 'invalidMove' | 'forbidden' | 'reason'; message: string } {
	const edge = movesAt(at.status, answerable)[move];
	if (edge === undefined)
		return {
			refused: 'invalidMove',
			message: !OPEN.includes(at.status)
				? `This request is ${at.status}; it no longer changes.`
				: move === 'request_changes' && !answerable
					? 'Whoever asked for this can no longer change it. Approve or reject it instead.'
					: `A request in ${at.status} cannot ${move}.`
		};
	if (!edge.by.some((role) => roles.has(role)))
		return { refused: 'forbidden', message: `Only the ${edge.by.join(' or ')} may ${move}.` };
	if (edge.reason === 'required' && reason === '')
		return { refused: 'reason', message: 'This decision needs a reason.' };
	const next: Step =
		edge.to === 'next'
			? at.step + 1 < steps
				? { status: 'Pending', step: at.step + 1 }
				: { status: 'Approved', step: at.step }
			: { status: edge.to, step: move === 'resubmit' ? 0 : at.step };
	return { next, edge };
}
