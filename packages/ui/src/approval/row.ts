// A read row's `$approval` (the host attaches it to every record an open approval request holds) and its one-line text.
import type { ApprovalView, RowApproval, ViewFuselage } from '../client/contract.js';
import { msg, catalogText } from '../text/messages.js';
import { Option, Schema } from 'effect';

const RowApprovalSchema: Schema.Codec<RowApproval> = Schema.Struct({
	request_id: Schema.String,
	state: Schema.Literals(['Pending', 'ChangesRequested']),
	step: Schema.Number,
	steps: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			teams: Schema.Array(Schema.String),
			users: Schema.Array(Schema.String)
		})
	),
	requested_by: Schema.String,
	pending_delete: Schema.optionalKey(Schema.Literal(true))
});
// `$approval` is a host-attached system member no model declares: it arrives untyped on the row and decodes here once.
const decodeApproval = Schema.decodeUnknownOption(Schema.Struct({ $approval: RowApprovalSchema }));

/** The row's open approval, or null. */
export const approvalOf = (row: unknown): RowApproval | null =>
	Option.getOrNull(Option.map(decodeApproval(row), (held) => held.$approval));

/** Who the request waits on: the current step's name, or the requester while changes are requested. */
const waiting = (a: RowApproval): string =>
	a.state === 'Pending' ? (a.steps[a.step]?.name ?? '') : a.requested_by;

/** "Requested by Ada · Pending step 1/2 · waiting on Controller review" (or "Changes requested · waiting on Ada"). */
export function approvalText(fuselage: Pick<ViewFuselage, 't'>, a: RowApproval): string {
	const status =
		a.state === 'Pending'
			? msg(fuselage, 'approval.pendingStep', {
					k: a.step + 1,
					n: a.steps.length
				})
			: msg(fuselage, 'approval.status.ChangesRequested');
	return [
		...(a.pending_delete === true ? [msg(fuselage, 'table.pendingDelete')] : []),
		msg(fuselage, 'approval.requested_by', { who: a.requested_by }),
		status,
		msg(fuselage, 'approval.waitingOn', { who: waiting(a) })
	].join(' · ');
}

/** The lock's reason as the record shows it: who may change the record now. */
export const lockText = (fuselage: Pick<ViewFuselage, 't'>, a: RowApproval | null): string =>
	a === null
		? msg(fuselage, 'approval.locked')
		: a.state === 'Pending'
			? msg(fuselage, 'approval.lockedStep', {
					step: waiting(a)
				})
			: msg(fuselage, 'approval.lockedBy', { who: waiting(a) });

/** A record the viewer may edit while its request asks for changes: saving it resubmits the request. */
export const resubmits = (row: unknown): boolean => approvalOf(row)?.state === 'ChangesRequested';

const APPROVAL_STATUS_WORDS: Readonly<Record<ApprovalView['status'], string>> = {
	Pending: 'Pending',
	ChangesRequested: 'Changes requested',
	Approved: 'Approved',
	Rejected: 'Rejected',
	Superseded: 'Superseded',
	Withdrawn: 'Withdrawn'
};

export const isApprovalStatus = (status: string): status is ApprovalView['status'] =>
	Object.hasOwn(APPROVAL_STATUS_WORDS, status);

/** One status label for a request (the scope selector, the panel's head). */
export function approvalStatus(fuselage: Pick<ViewFuselage, 't'>, status: ApprovalView['status']): string {
	return catalogText(fuselage, `approval.status.${status}`, APPROVAL_STATUS_WORDS[status]);
}

/** Where a request stands in a record's history: "Waiting for approval" while pending, else its status in words. */
export const historyStatus = (fuselage: Pick<ViewFuselage, 't'>, status: ApprovalView['status']): string =>
	status === 'Pending' ? msg(fuselage, 'approval.waiting') : approvalStatus(fuselage, status);

const MOVE_TEXT: Readonly<Record<ApprovalView['log'][number]['move'], string>> = {
	request: 'Requested',
	approve: 'Approved',
	reject: 'Rejected',
	request_changes: 'Requested changes',
	resubmit: 'Resubmitted',
	supersede: 'Superseded',
	withdraw: 'Withdrew'
};
/** One log entry's move in words ("Requested changes"). */
export const moveText = (fuselage: Pick<ViewFuselage, 't'>, move: ApprovalView['log'][number]['move']): string =>
	catalogText(fuselage, `approval.move.${move}`, MOVE_TEXT[move]);
