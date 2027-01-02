// A read row's `$approval` (the host attaches it to every record an open approval request holds) and its one-line text.
import type { ApprovalView, RowApproval, ViewFuselage } from '../client/contract.js';
import { msg, catalogText, humanize, label } from '../text/messages.js';
import { Predicate, Schema } from 'effect';

const Gate = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.Int
});
const RowApprovalSchema: Schema.Codec<RowApproval> = Schema.Struct({
	request_id: Schema.String,
	revision: Schema.Int,
	status: Schema.Literals(['Pending', 'ChangesRequested']),
	step: Schema.Number,
	steps: Schema.Array(
		Schema.Union([
			Schema.Struct({ name: Schema.String, all: Schema.Array(Gate) }),
			Schema.Struct({ ...Gate.fields, name: Schema.String })
		])
	),
	requester: Schema.String,
	pending_delete: Schema.optionalKey(Schema.Literal(true))
});
// `$approval` is a host-attached system member no model declares: it arrives untyped on the row and decodes here once.
const decodeApproval = Schema.decodeUnknownSync(RowApprovalSchema);

/** The row's open approval, or null; one the host did not shape throws rather than show the row as free. */
export const approvalOf = (row: unknown): RowApproval | null =>
	Predicate.hasProperty(row, '$approval') && row.$approval != null
		? decodeApproval(row.$approval)
		: null;

/** Who the request waits on: the current step's translated name, or the requester while changes are requested. */
const waiting = (fuselage: Pick<ViewFuselage, 't'>, a: RowApproval): string => {
	if (a.status !== 'Pending') return a.requester;
	const name = a.steps[a.step]?.name ?? '';
	return name === '' ? '' : fuselage.t(name);
};

/** "Requested by Ada · Pending step 1/2 · waiting on Controller review" (or "Changes requested · waiting on Ada"). */
export function approvalText(fuselage: Pick<ViewFuselage, 't'>, a: RowApproval): string {
	const status =
		a.status === 'Pending'
			? msg(fuselage, 'approval.pendingStep', {
					k: a.step + 1,
					n: a.steps.length
				})
			: msg(fuselage, 'approval.status.ChangesRequested');
	return [
		...(a.pending_delete === true ? [msg(fuselage, 'table.pendingDelete')] : []),
		msg(fuselage, 'approval.requested_by', { who: a.requester }),
		status,
		msg(fuselage, 'approval.waitingOn', { who: waiting(fuselage, a) })
	].join(' · ');
}

/**
 * Whether nobody may change the row, its approvers included: a request waits to be decided on it, or one would delete
 * it. No view offers a change of it then.
 */
export const frozen = (row: unknown): boolean => {
	const held = approvalOf(row);
	return held !== null && (held.status === 'Pending' || held.pending_delete === true);
};

/** The lock's reason as the record shows it: what its request waits for, or who may change the record now. */
export const lockText = (fuselage: Pick<ViewFuselage, 't'>, a: RowApproval | null): string =>
	a === null
		? msg(fuselage, 'approval.locked')
		: a.status === 'Pending'
			? msg(fuselage, 'approval.lockedStep', {
					step: waiting(fuselage, a)
				})
			: msg(fuselage, 'approval.lockedBy', { who: waiting(fuselage, a) });

/** A record the viewer may edit while its request asks for changes: saving it resubmits the request. */
export const resubmits = (row: unknown): boolean => approvalOf(row)?.status === 'ChangesRequested';

const APPROVAL_STATUS_WORDS: Readonly<Record<ApprovalView['status'], string>> = {
	Pending: 'Pending',
	ChangesRequested: 'Changes requested',
	Approved: 'Approved',
	Rejected: 'Rejected',
	Superseded: 'Superseded',
	Withdrawn: 'Withdrawn'
};

/** One status label for a request (the scope selector, the panel's head). */
export function approvalStatus(
	fuselage: Pick<ViewFuselage, 't'>,
	status: ApprovalView['status']
): string {
	return catalogText(fuselage, `approval.status.${status}`, APPROVAL_STATUS_WORDS[status]);
}

const VERB_WORDS: Readonly<Record<string, string>> = {
	create: 'Create',
	update: 'Update',
	delete: 'Delete',
	upsert: 'Upsert',
	import: 'Import'
};
/** The rows of its model a request holds: more than one names the request by its verb and their count. */
export const heldRows = (v: Pick<ApprovalView, 'model' | 'records'>) =>
	v.records.filter((r) => r.model === v.model);
/**
 * A request holding more than one row of its model, by its act's verb, their count and the model's label ("Import · 60
 * Person-days"); null for one row, which its record names.
 */
export function requestTitle(
	fuselage: Pick<ViewFuselage, 't'>,
	model: string,
	action: string,
	rows: number
): string | null {
	if (rows <= 1) return null;
	const verb = catalogText(
		fuselage,
		`approval.verb.${action}`,
		VERB_WORDS[action] ?? humanize(action)
	);
	return msg(fuselage, 'approval.bulk', { verb, n: rows, rows: label(fuselage, model) });
}
/** What is about to happen to a row a list draws: it is put in, or taken out. */
export type RowChange = 'added' | 'removed';
/** That in a word: "New", "Removed". */
export const changeText = (fuselage: Pick<ViewFuselage, 't'>, change: RowChange): string =>
	msg(fuselage, change === 'added' ? 'row.added' : 'row.removed');

/** Where a request stands in a record's history: "Waiting for approval" while pending, else its status in words. */
export const historyStatus = (
	fuselage: Pick<ViewFuselage, 't'>,
	status: ApprovalView['status']
): string =>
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
export const moveText = (
	fuselage: Pick<ViewFuselage, 't'>,
	move: ApprovalView['log'][number]['move']
): string => catalogText(fuselage, `approval.move.${move}`, MOVE_TEXT[move]);
