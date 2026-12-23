// The line `fuselage test --results=<file>` appends as each test file finishes: what a host reads to run a long suite in
// parts, and to keep the finished files of a run that was stopped.
import { Schema } from 'effect';

const State = Schema.Literals(['passed', 'failed', 'skipped']);
/** One finished test file. A named file without a line did not finish. */
export const TestFileResult = Schema.Struct({
	/** Relative to the workspace, as `fuselage test --list` prints it. */
	path: Schema.String,
	state: State,
	/** What failed outside a test: the file did not load, or a hook of a suite threw. */
	failure: Schema.optionalKey(Schema.String),
	/** Milliseconds, the file's imports included. */
	duration: Schema.Number,
	/** In the file's order. Past 2,000 the failed ones are kept first, and `omitted` counts the rest. */
	tests: Schema.Array(
		Schema.Struct({
			/** The suites' names and its own, joined by ` > `. */
			name: Schema.String,
			state: State,
			duration: Schema.Number,
			failure: Schema.optionalKey(Schema.String)
		})
	),
	omitted: Schema.optionalKey(Schema.Number)
});
export type TestFileResult = typeof TestFileResult.Type;
