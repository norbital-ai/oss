import { Effect, Schema } from 'effect';
import { WriteOutcome } from '../../protocol/schema.ts';
import type { Outcome } from '../contracts.ts';
import { Captured } from '../db/captured.ts';
import type { EngineError } from '../errors.ts';
import type { ActResult } from '../services.ts';

/** A row the statement kept history for; its images are its `captured` row's. */
const AuditedRow = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	revision: Schema.Number,
	op: Schema.String,
	cause: Schema.String
});

/** Wire schema for one commit statement's returned row. */
export const CommitAnswer = Schema.Struct({
	outcome: Schema.NullOr(WriteOutcome),
	captured: Schema.Array(Captured),
	next_due: Schema.NullOr(Schema.String),
	timer_disarmed: Schema.optionalKey(Schema.Boolean),
	settled_due: Schema.optionalKey(Schema.NullOr(Schema.String)),
	changed_instances: Schema.Array(Schema.String),
	approval_decided: Schema.optionalKey(Schema.Number),
	read_guards_applied: Schema.optionalKey(Schema.Boolean),
	audited: Schema.optionalKey(
		Schema.Struct({
			at: Schema.String,
			committed_at: Schema.String,
			records: Schema.Array(AuditedRow)
		})
	)
});
export type CommitAnswer = typeof CommitAnswer.Type;

export const LOST_OUTCOME: Extract<Outcome, { kind: 'refused' }> = {
	kind: 'refused',
	code: 'refused',
	message: 'The outcome was lost.'
};

/**
 * One commit's answer as its act's result at lane position `v`; an outcome the statement left to a read is the key's
 * stored one.
 */
export const settleCommit = Effect.fn('Fuselage.settleCommit')(function* (
	answer: CommitAnswer,
	v: number,
	stored: () => Effect.Effect<Outcome | null, EngineError>
): Effect.fn.Return<ActResult, EngineError> {
	const outcome: Outcome = answer.outcome ?? (yield* stored()) ?? LOST_OUTCOME;
	const result: ActResult = { outcome, captured: answer.captured, v };
	return answer.read_guards_applied === true &&
		(outcome.kind === 'committed' || outcome.kind === 'pending_approval')
		? { ...result, readGuardsConsumed: true }
		: result;
});
