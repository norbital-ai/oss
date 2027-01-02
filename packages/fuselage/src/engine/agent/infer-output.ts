// What an inference must answer and the check every submission passes: a declared kind or a JSON Schema for the
// structure, CEL `rules` for the logic. Each problem names the part to edit, so the model can repair its answer.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import { Validator } from '@cfworker/json-schema';
import { FacilityFailure } from '@norbital-ai/host-api';
import { compile, context, evaluate } from '@norbital-ai/store/formula';
import { item_kind, json_schema, type Kind } from '@norbital-ai/store/kind';
import { Effect, Predicate } from 'effect';
import type { Json } from '../../decl/values.ts';
import { decodeInput } from '../callables/decode.ts';
import { isPlainText, type InferArgs } from './infer-args.ts';

/** A rule the answer must hold beside its shape: CEL over the answer's top-level properties, and what to say when it fails. */
type Rule = NonNullable<InferArgs['rules']>[number];
/** An answer as the output reads it, and what keeps it from matching. */
type Checked = { readonly value: Json; readonly problems: readonly string[] };
export type InferOutput =
	| { readonly _tag: 'Text' }
	| {
			readonly _tag: 'Structured';
			/** The answer's JSON Schema, as the model is told it. */
			readonly shape: Json;
			readonly rules: readonly Rule[];
			readonly check: (answer: Json) => Effect.Effect<Checked>;
	  };

const NUMERAL = /^-?\d+(\.\d+)?$/;
/** A model's quoted scalar (`"true"`, `"95"`) read as the kind's own value; anything else is left for the decode to refuse. */
function unquoted(kind: Kind, value: Json): Json {
	if (kind.many === true)
		return isJsonList(value) ? value.map((item) => unquoted(item_kind(kind), item)) : value;
	if (typeof value === 'string') {
		const word = value.trim();
		if (kind.kind === 'bool')
			return /^true$/i.test(word) ? true : /^false$/i.test(word) ? false : value;
		if (kind.kind === 'int' || kind.kind === 'number' || kind.kind === 'count')
			return NUMERAL.test(word) ? Number(word) : value;
	}
	if (kind.kind === 'json') return kind.shape === undefined ? value : unquoted(kind.shape, value);
	if (!isJsonObject(value)) return value;
	const of = (key: string): Kind | undefined => {
		if (kind.kind === 'object') return kind.fields[key] ?? kind.rest;
		if (kind.kind === 'record') return kind.of;
		if (kind.kind !== 'union' || !('arms' in kind)) return undefined;
		const tag = value[kind.by];
		return typeof tag === 'string' ? kind.arms[tag]?.[key] : undefined;
	};
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => {
			const field = of(key);
			return [key, field === undefined ? item : unquoted(field, item)];
		})
	);
}

/** Keywords whose error repeats its children's: the leaves name what to edit. */
const CONTAINERS = new Set([
	'properties',
	'items',
	'prefixItems',
	'additionalProperties',
	'allOf',
	'$ref',
	'dependentSchemas'
]);
/** The structural half of a check, and the top-level properties the rules read. */
type Structure = {
	readonly shape: Json;
	readonly fields: readonly string[];
	/** `written`: the answer in JSON's own scalars, what the rules compare (a decimal's `value` is its text). */
	readonly read: (answer: Json) => Checked & { readonly written: Json };
};
const ofSchema = Effect.fnUntraced(function* (
	schema: Json
): Effect.fn.Return<Structure, FacilityFailure> {
	if (typeof schema !== 'boolean' && !Predicate.isObject(schema))
		return yield* FacilityFailure.invalid('json_schema must be an object or boolean');
	const validator = yield* Effect.try({
		try: () => new Validator(schema, '2020-12', false),
		catch: (error) =>
			FacilityFailure.invalid(error instanceof Error ? error.message : String(error))
	});
	const properties = isJsonObject(schema) ? schema['properties'] : undefined;
	return {
		shape: schema,
		fields: isJsonObject(properties) ? Object.keys(properties) : [],
		read: (value) => {
			const leaves = validator.validate(value).errors.filter((e) => !CONTAINERS.has(e.keyword));
			return {
				value,
				written: value,
				problems: [
					...new Set(
						leaves.map((e) => `${e.instanceLocation.replace(/^#/, '') || '/'}: ${e.error}`)
					)
				]
			};
		}
	};
});
const ofKind = (kind: Kind): Structure => ({
	shape: json_schema(kind),
	fields: kind.kind === 'object' ? Object.keys(kind.fields) : [],
	read: (answer) => {
		const written = unquoted(kind, answer);
		const decoded = decodeInput({ output: kind }, { output: written });
		return {
			value:
				decoded.ok && isJsonObject(decoded.value) ? (decoded.value['output'] ?? null) : written,
			written,
			problems: decoded.problems.map(
				(p) => `${p.path.replace(/^output\.?/, '/') || '/'}: ${p.message}`
			)
		};
	}
});

/**
 * Every rule an answer breaks. A rule that cannot evaluate (it reads a part the answer does not hold) does not apply; one
 * that does not compile is the caller's fault, refused before any model call.
 */
const ruleChecker = Effect.fnUntraced(function* (
	fields: readonly string[],
	rules: readonly Rule[]
) {
	const scope = context(
		Object.fromEntries(fields.map((field) => [field, { kind: 'json', optional: true } as const])),
		{ numbers: 'float' }
	);
	const programs = yield* Effect.forEach(rules, (rule) => {
		const program = compile(scope, rule.expression, 'bool');
		return 'error' in program
			? Effect.fail(
					FacilityFailure.invalid(`rule "${rule.message}" (${rule.expression}): ${program.error}`)
				)
			: Effect.succeed({ rule, program });
	});
	return (value: Json): Effect.Effect<string[]> => {
		const answer: { readonly [field: string]: Json } = isJsonObject(value) ? value : {};
		const values = Object.fromEntries(fields.map((field) => [field, answer[field] ?? null]));
		return Effect.filter(programs, ({ rule, program }) =>
			Effect.try({
				try: () => evaluate(program, values) === false,
				catch: (cause) => (cause instanceof Error ? cause.message : String(cause))
			}).pipe(
				Effect.catch((error) =>
					Effect.logWarning('CEL rule evaluation failed; skipping rule', { ...rule, error }).pipe(
						Effect.as(false)
					)
				)
			)
		).pipe(
			Effect.map((broken) =>
				broken.map(({ rule }) => `rule broken: ${rule.message} (${rule.expression})`)
			)
		);
	};
});

/** The output an inference's arguments ask for; without one, or with a plain text kind, it answers prose. */
export const outputOf = Effect.fnUntraced(function* ({
	output,
	rules = []
}: Pick<InferArgs, 'output' | 'rules'>): Effect.fn.Return<InferOutput, FacilityFailure> {
	if (output === undefined) return { _tag: 'Text' };
	if (!('json_schema' in output) && isPlainText(output)) return { _tag: 'Text' };
	const { shape, fields, read } =
		'json_schema' in output ? yield* ofSchema(output.json_schema) : ofKind(output);
	const all = 'json_schema' in output ? [...(output.rules ?? []), ...rules] : rules;
	const broken = yield* ruleChecker(fields, all);
	return {
		_tag: 'Structured',
		shape,
		rules: all,
		check: (answer) => {
			const { value, written, problems } = read(answer);
			return Effect.map(broken(written), (rest) => ({ value, problems: [...problems, ...rest] }));
		}
	};
});
