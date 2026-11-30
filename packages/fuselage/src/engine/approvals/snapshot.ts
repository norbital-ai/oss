import { Schema } from 'effect';
import { StoredReadGuards } from './read-guards.ts';

const Step = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String)
});
/**
 * The flow a request stores (`fus_approvals.route`): the `steps` arm of `ApprovalSnapshot`, with each step's name,
 * `sys_team` ids and `sys_user` ids, so a later release cannot restate it.
 */
export const Snapshot = Schema.Struct({
	kind: Schema.Literal('steps'),
	steps: Schema.Array(Step).check(Schema.isMinLength(1)),
	superseded_by: Schema.Array(Schema.String)
});
export type Snapshot = typeof Snapshot.Type;

/** Only the native database route decoder accepts stored read plans; authored flow decoding uses Snapshot above. */
export const StoredSnapshot = Schema.Struct({
	...Snapshot.fields,
	__fuselageReadGuards: Schema.optionalKey(StoredReadGuards)
});
export type StoredSnapshot = typeof StoredSnapshot.Type;

// Stored records keep `collection` for the audit trigger; decoded checkpoints use the engine's `model`.
export const Checkpoint = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	op: Schema.Literals(['create', 'update', 'delete']),
	before: Schema.NullOr(Schema.Number)
}).pipe(Schema.encodeKeys({ model: 'collection' }));
export type Checkpoint = typeof Checkpoint.Type;
