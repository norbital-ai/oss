import { Schema } from 'effect';

export const ApprovalStateSchema = Schema.Literals([
	'Pending',
	'ChangesRequested',
	'Approved',
	'Rejected',
	'Superseded',
	'Withdrawn'
]);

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
	from: Schema.NullOr(ApprovalStateSchema),
	to: ApprovalStateSchema,
	step: Schema.Number,
	reason: Schema.NullOr(Schema.String),
	/** The record's label as the request or resubmission left it: what names a record its rollback removed. */
	label: Schema.optionalKey(Schema.String),
	/** A resubmission's changed fields: the root record's by name, any other held row's as `<model>.<field>`. */
	changed: Schema.optionalKey(Schema.Array(Schema.String)),
	rolled_back: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				model: Schema.String,
				id: Schema.String,
				action: Schema.Literals(['restored', 'removed', 'recreated'])
			})
		)
	),
	skipped: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				model: Schema.String,
				id: Schema.String,
				field: Schema.String,
				reason: Schema.String
			})
		)
	)
};

const Who = Schema.Struct({ ref: Schema.String, name: Schema.NullOr(Schema.String) });
const Operation = Schema.Literals(['create', 'update', 'delete']);
/** The verb of the act a request holds: a row verb, or an `upsert` or `import` whose rows each say what it did to them. */
export const ApprovalVerbSchema = Schema.Literals(['create', 'update', 'delete', 'upsert', 'import']);
const Names = Schema.Record(Schema.String, Schema.String);
/** The request and its history as the viewer is allowed to read them. */
export const ApprovalViewSchema = Schema.Struct({
	id: Schema.String,
	model: Schema.String,
	record: Schema.String,
	/** The act's verb; `records` say what it did to each row. */
	action: ApprovalVerbSchema,
	/** The record's label snapshot (the latest request or resubmission's), or null when its label follows a relation. */
	label: Schema.NullOr(Schema.String),
	at: Schema.String,
	status: ApprovalStateSchema,
	step: Schema.Int,
	steps: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			teams: Schema.Array(Schema.String),
			users: Schema.Array(Schema.String),
			required: Schema.optionalKey(Schema.Int),
			all: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						name: Schema.optionalKey(Schema.String),
						teams: Schema.Array(Schema.String),
						users: Schema.Array(Schema.String),
						required: Schema.Int
					})
				)
			)
		})
	),
	superseded_by: Schema.Array(Schema.String),
	distinct_approvers: Schema.optionalKey(Schema.Boolean),
	team_names: Names,
	user_names: Names,
	requestor: Who,
	log: Schema.Array(Schema.Struct({ ...ApprovalLogFields, by: Who })),
	/**
	 * The rows the request holds and what it did to each; an update says which fields it changed, from the request's
	 * checkpoint (what rejection restores) to the row as it stands, of the fields the viewer reads.
	 */
	records: Schema.Array(
		Schema.Struct({
			model: Schema.String,
			id: Schema.String,
			op: Operation,
			changes: Schema.optionalKey(
				Schema.Array(Schema.Struct({ field: Schema.String, before: Schema.Json, after: Schema.Json }))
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
