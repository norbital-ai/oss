import { Schema } from 'effect';
import { ApprovalStep } from './approval-flow.ts';

/** Where a request stands: `Pending` and `ChangesRequested` are open, every other status is final. */
export const ApprovalStatus = Schema.Literals([
	'Pending',
	'ChangesRequested',
	'Approved',
	'Rejected',
	'Superseded',
	'Withdrawn'
]);
export type ApprovalStatus = typeof ApprovalStatus.Type;

/** A held record a rollback put back. */
export const RolledBack = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	action: Schema.Literals(['restored', 'removed', 'recreated'])
});
export type RolledBack = typeof RolledBack.Type;
/** A held record's field a decision left as it is, and why; `field` `*` is the whole record. */
export const Skipped = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	field: Schema.String,
	reason: Schema.String
});
export type Skipped = typeof Skipped.Type;

export const ApprovalLogFields = {
	move: Schema.Literals([
		'request',
		'approve',
		'reject',
		'request_changes',
		'resubmit',
		'supersede',
		'withdraw'
	]),
	at: Schema.String,
	from: Schema.NullOr(ApprovalStatus),
	to: ApprovalStatus,
	step: Schema.Number,
	reason: Schema.NullOr(Schema.String),
	/** The record's label as the request or resubmission left it: what names a record its rollback removed. */
	label: Schema.optionalKey(Schema.String),
	/** Distinct subject summary for a multi-row request on a relation-labelled model (e.g. "Ahmad, Siti +3"). */
	summary: Schema.optionalKey(Schema.String),
	/** A resubmission's changed fields: the root record's by name, any other held row's as `<model>.<field>`. */
	changed: Schema.optionalKey(Schema.Array(Schema.String)),
	rolled_back: Schema.optionalKey(Schema.Array(RolledBack)),
	skipped: Schema.optionalKey(Schema.Array(Skipped))
};

const Who = Schema.Struct({ ref: Schema.String, name: Schema.NullOr(Schema.String) });
const Operation = Schema.Literals(['create', 'update', 'delete']);
/** The verb of the act a request holds: a row verb, or an `upsert` or `import` whose rows each say what it did to them. */
export const ApprovalVerbSchema = Schema.Literals([
	'create',
	'update',
	'delete',
	'upsert',
	'import'
]);
const Names = Schema.Record(Schema.String, Schema.String);
/** The request and its history as the viewer is allowed to read them. */
export const ApprovalViewSchema = Schema.Struct({
	revision: Schema.Int,
	id: Schema.String,
	model: Schema.String,
	record: Schema.String,
	/** The act's verb; `records` say what it did to each row. */
	action: ApprovalVerbSchema,
	/** The record's label snapshot (the latest request or resubmission's), or null when its label follows a relation. */
	label: Schema.NullOr(Schema.String),
	/** Distinct subject summary for a multi-row request on a relation-labelled model (e.g. "Ahmad, Siti +3"). */
	summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
	at: Schema.String,
	status: ApprovalStatus,
	step: Schema.Int,
	steps: Schema.Array(ApprovalStep),
	superseded_by: Schema.Array(Schema.String),
	distinct_approvers: Schema.optionalKey(Schema.Boolean),
	team_names: Names,
	user_names: Names,
	requester: Who,
	log: Schema.Array(Schema.Struct({ ...ApprovalLogFields, by: Who })),
	/**
	 * The rows the request holds and what it did to each. An update says which fields it changed, from the request's
	 * checkpoint (what rejection restores) to the row as it stands, and a row already taken out with it what each field
	 * held; both of the fields the viewer reads. Whoever takes part sees every row, anyone else those they may read.
	 * Once it has closed, its requester and whoever decided a step still see every row, each with the changes they acted
	 * on in place of the row as it stands.
	 */
	records: Schema.Array(
		Schema.Struct({
			model: Schema.String,
			id: Schema.String,
			op: Operation,
			rebased: Schema.optionalKey(Schema.Literal(true)),
			changes: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({ field: Schema.String, before: Schema.Json, after: Schema.Json })
				)
			)
		})
	),
	moves: Schema.Array(
		Schema.Struct({
			decision: Schema.Literals(['approve', 'reject', 'request_changes', 'withdraw']),
			reason: Schema.Literals(['required', 'optional'])
		})
	),
	mine: Schema.Boolean,
	participant: Schema.Boolean,
	/** Pending, and no active member but the requester may decide its current step. */
	stalled: Schema.Boolean
});
/** The request and its history as the viewer is allowed to read them. */
export type ApprovalView = typeof ApprovalViewSchema.Type;

/** What a decision that was taken answers (`approvals.decide`). */
export const ApprovalDecided = Schema.Struct({
	request_id: Schema.String,
	status: ApprovalStatus,
	/** What it left as it is: a held record whose model a release removed, or a field a rollback could not restore. */
	skipped: Schema.Array(Skipped)
});
export type ApprovalDecided = typeof ApprovalDecided.Type;

/** A row's `$approval`: the open request holding it. */
export const RowApprovalSchema = Schema.Struct({
	revision: Schema.Int,
	request_id: Schema.String,
	status: ApprovalStatus.pick(['Pending', 'ChangesRequested']),
	/** The step it waits on (from 0), of `steps`. */
	step: Schema.Int,
	steps: Schema.Array(ApprovalStep).check(Schema.isMinLength(1)),
	/** The name of who asked. */
	requester: Schema.String,
	/** The request deletes this row: it stays, marked, until the approving decision deletes it. */
	pending_delete: Schema.optionalKey(Schema.Literal(true))
});
