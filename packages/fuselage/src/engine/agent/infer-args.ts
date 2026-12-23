// `ctx.ai.sys_2.infer`'s arguments as its callers send them.
import { KindSchema, type Kind } from '@norbital-ai/store/kind';
import { Schema } from 'effect';

/** The most tool turns an author's `steps` may grant one inference. */
const MAX_STEPS = 1000;

const Rules = Schema.optionalKey(
	Schema.Array(Schema.Struct({ expression: Schema.String, message: Schema.String }))
);
export const isPlainText = (kind: Kind): boolean => kind.kind === 'text' && kind.many !== true;
/** `output` as a JSON Schema (draft 2020-12) for the structure and CEL `rules` for the logic, or a declared kind. */
const StructuredOutput = Schema.Union([
	Schema.StructWithRest(Schema.Struct({ json_schema: Schema.Json, rules: Rules }), [
		Schema.Record(
			Schema.String.check(Schema.makeFilter((key) => key !== 'json_schema' && key !== 'rules')),
			Schema.Never
		)
	]),
	KindSchema.check(Schema.makeFilter((kind) => !isPlainText(kind)))
]);
const Absent = Schema.optionalKey(Schema.Never);
const Common = {
	model: Schema.optionalKey(Schema.String),
	system: Schema.optionalKey(Schema.String),
	prompt: Schema.optionalKey(Schema.String),
	files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
	label: Schema.optionalKey(Schema.String)
};
const Single = {
	...Common,
	mode: Schema.Literal('single'),
	tools: Absent,
	steps: Absent,
	initial: Absent
};
const Multi = {
	...Common,
	mode: Schema.Literal('multi'),
	tools: Schema.optionalKey(Schema.Array(Schema.String)),
	steps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_STEPS })))
};
const Structured = { output: StructuredOutput, rules: Rules };
const Text = {
	output: Schema.optionalKey(KindSchema.check(Schema.makeFilter(isPlainText))),
	rules: Absent
};
/** `mode` explicitly chooses `'single'` (1-shot) or `'multi'` (multi-turn tool loop). */
export const InferArgs = Schema.Union([
	Schema.Struct({ ...Single, ...Structured }),
	Schema.Struct({ ...Single, ...Text }),
	Schema.Struct({ ...Multi, ...Structured, initial: Schema.optionalKey(Schema.Json) }),
	Schema.Struct({ ...Multi, ...Text, initial: Absent })
]);
export type InferArgs = typeof InferArgs.Type;
export const inferArgsOf = Schema.decodeUnknownOption(InferArgs);
