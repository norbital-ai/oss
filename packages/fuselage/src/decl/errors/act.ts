import { Option, Predicate } from 'effect';
import * as Schema from 'effect/Schema';
import { act_failure_tag } from './act-failure-tag.ts';
import { MessageValues } from './refusal.ts';

/**
 * A write refused: `code` is `refused` for an authored refusal, else the engine's code (`forbidden`, `unique`,
 * …), with the field or rows it names and, for tenant code, the `rule` that refused. `message` is the text a person
 * reads; an authored refusal also carries its catalogue `key` and placeholder `values`. The platform's own carry in `values`
 * what a page's sentence names: a rule's `model` and `fields`, a file field's `accept` and `max`, and of a record under
 * approval the `approvers` who may request changes to it or, once they did, `who` may make them.
 */
export class ActRefused extends Schema.TaggedError<ActRefused>()('ActRefused', {
	code: Schema.String,
	message: Schema.String,
	key: Schema.optional(Schema.String),
	values: Schema.optional(MessageValues),
	field: Schema.optional(Schema.String),
	row: Schema.optional(Schema.Number),
	rows: Schema.optional(Schema.Array(Schema.Number)),
	rule: Schema.optional(Schema.String),
	data: Schema.optional(Schema.Struct({ request_id: Schema.String }))
}) {}

/** A write that lost a race: another write changed these records since they were read. */
export class ActConflict extends Schema.TaggedError<ActConflict>()('ActConflict', {
	records: Schema.Array(Schema.Struct({ model: Schema.String, id: Schema.String }))
}) {
	readonly message = 'another write changed these records since they were read';
}

/**
 * A write whose outcome could not be confirmed (a lost connection), or a page's call that failed after it may have written;
 * `invocation` is the id to look it up by.
 */
export class ActUnknown extends Schema.TaggedError<ActUnknown>()('ActUnknown', {
	invocation: Schema.String
}) {
	readonly message = `the outcome of ${this.invocation} could not be confirmed`;
}

/** Every way a write (`ctx.create`, `ctx.update`, `ctx.transaction` …) fails. */
export type ActFailure = ActRefused | ActConflict | ActUnknown;

const decodeAct = Schema.decodeUnknownOption(
	Schema.suspend(() => Schema.Union([ActRefused, ActConflict, ActUnknown]))
);

/** A write's outcome as its failure, by its `kind`: `refused`, `conflict`, `unknown`; none for any other value. */
export const act_failure = (outcome: unknown): Option.Option<ActFailure> => {
	const tag = act_failure_tag(outcome);
	return tag === undefined || !Predicate.isObject(outcome)
		? Option.none()
		: decodeAct({ ...outcome, _tag: tag });
};
