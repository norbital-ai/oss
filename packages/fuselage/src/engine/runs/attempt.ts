// A run's stored attempts (`sys_run.results`), shared by the engine that appends them and the shell that shows them.
import { Schema } from 'effect';

/** A run's failure: either a native database failure (`sqlstate`) or a refusal/application failure. */
const DbRunError = Schema.Struct({
	code: Schema.String,
	message: Schema.optionalKey(Schema.String),
	sqlstate: Schema.String,
	outcome_unknown: Schema.optionalKey(Schema.Literal(true)),
	field: Schema.optionalKey(Schema.Never),
	path: Schema.optionalKey(Schema.Never),
	row: Schema.optionalKey(Schema.Never),
	rows: Schema.optionalKey(Schema.Never),
	rule: Schema.optionalKey(Schema.Never),
	data: Schema.optionalKey(Schema.Never),
	records: Schema.optionalKey(Schema.Never),
	invocation: Schema.optionalKey(Schema.Never)
});
const RefusalRunError = Schema.Struct({
	code: Schema.String,
	message: Schema.optionalKey(Schema.String),
	sqlstate: Schema.optionalKey(Schema.Never),
	outcome_unknown: Schema.optionalKey(Schema.Never),
	field: Schema.optionalKey(Schema.String),
	path: Schema.optionalKey(Schema.String),
	row: Schema.optionalKey(Schema.Number),
	rows: Schema.optionalKey(Schema.Array(Schema.Number)),
	rule: Schema.optionalKey(Schema.String),
	data: Schema.optionalKey(Schema.Struct({ request_id: Schema.String })),
	records: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				model: Schema.String,
				id: Schema.String
			})
		)
	),
	invocation: Schema.optionalKey(Schema.String)
});
export const RunError = Schema.Union([DbRunError, RefusalRunError]);
export type RunError = typeof RunError.Type;
const RunAttemptCommon = {
	attempt: Schema.Number,
	at: Schema.String,
	warnings: Schema.optionalKey(Schema.Array(Schema.String)),
	missed: Schema.optionalKey(Schema.Literal(true))
};
/** One attempt of a run (`sys_run.results`): its number, when it finished, the state it left, its output or error, the
 * warnings it raised and whether a cron run started over a minute late. */
export const RunAttempt = Schema.Union([
	Schema.Struct({
		...RunAttemptCommon,
		state: Schema.Literal('succeeded'),
		output: Schema.optionalKey(Schema.Json),
		error: Schema.optionalKey(Schema.Never)
	}),
	Schema.Struct({
		...RunAttemptCommon,
		state: Schema.Literals(['queued', 'failed']),
		output: Schema.optionalKey(Schema.Never),
		error: Schema.optionalKey(RunError)
	})
]);
export type RunAttempt = typeof RunAttempt.Type;
