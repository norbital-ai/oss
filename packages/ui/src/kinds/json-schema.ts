import { Array as Arr, Predicate, Schema } from 'effect';
import { DATATYPE_SHAPES, type JsonSchema } from '@norbital-ai/store/kind';
import type { Json, Kind } from './kind.js';
export type { JsonSchema } from '@norbital-ai/store/kind';
type JsonSchemaObject = Exclude<JsonSchema, boolean>;

const optional = Schema.optionalKey;
const Node: Schema.Codec<JsonSchema> = Schema.Union([
	Schema.Boolean,
	Schema.StructWithRest(
		Schema.Struct({
			$schema: optional(Schema.String),
			$ref: optional(Schema.String),
			type: optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
			format: optional(Schema.String),
			title: optional(Schema.String),
			description: optional(Schema.String),
			unit: optional(Schema.String),
			properties: optional(
				Schema.Record(
					Schema.String,
					Schema.suspend(() => Node)
				)
			),
			additionalProperties: optional(Schema.suspend(() => Node)),
			required: optional(Schema.Array(Schema.String)),
			items: optional(Schema.suspend(() => Node)),
			prefixItems: optional(Schema.Array(Schema.suspend(() => Node))),
			allOf: optional(Schema.Array(Schema.suspend(() => Node))),
			anyOf: optional(Schema.Array(Schema.suspend(() => Node))),
			oneOf: optional(Schema.Array(Schema.suspend(() => Node))),
			if: optional(Schema.suspend(() => Node)),
			then: optional(Schema.suspend(() => Node)),
			else: optional(Schema.suspend(() => Node)),
			not: optional(Schema.suspend(() => Node)),
			enum: optional(Schema.Array(Schema.Json)),
			const: optional(Schema.Json),
			default: optional(Schema.Json),
			readOnly: optional(Schema.Boolean),
			minimum: optional(Schema.Number),
			maximum: optional(Schema.Number),
			exclusiveMinimum: optional(Schema.Number),
			exclusiveMaximum: optional(Schema.Number),
			minLength: optional(Schema.Number),
			maxLength: optional(Schema.Number),
			minItems: optional(Schema.Number),
			maxItems: optional(Schema.Number),
			minProperties: optional(Schema.Number),
			maxProperties: optional(Schema.Number),
			'x-norbital': optional(
				Schema.Struct({
					datatype: optional(Schema.String),
					section: optional(Schema.String),
					advanced: optional(Schema.Boolean),
					order: optional(Schema.Number)
				})
			)
		}),
		[Schema.Record(Schema.String, Schema.Json)]
	)
]);

/** Whether a stored value is a JSON Schema in the keywords this renderer reads: decode once where a schema enters a page. */
export const is_json_schema: (value: unknown) => value is JsonSchema = Schema.is(Node);

/** A JSON Schema document: an object naming its dialect in `$schema`, the keyword by which a value says it is a schema. */
export const is_json_schema_document = (value: unknown): value is Exclude<JsonSchema, boolean> =>
	is_json_schema(value) && typeof value !== 'boolean' && value.$schema !== undefined;

const COMPOSITIONS = [
	'allOf',
	'anyOf',
	'oneOf',
	'if',
	'then',
	'else',
	'not',
	'dependentSchemas',
	'patternProperties',
	'prefixItems'
] as const;
/** A conditional whose arms only add `required` keys: it changes no control, only what a validator demands. */
const requiresOnly = (part: JsonSchema) => {
	if (typeof part === 'boolean') return false;
	const { if: _when, then, else: otherwise, ...rest } = part;
	return (
		Object.values(rest).every((keyword) => keyword === undefined) &&
		[then, otherwise].every(
			(arm) =>
				arm === undefined ||
				(typeof arm !== 'boolean' && Object.keys(arm).every((keyword) => keyword === 'required'))
		)
	);
};
/**
 * Whether a schema composes others in a way that changes its shape. Conditionals (top-level or in `allOf`) that only
 * require keys do not: the base object renders and the caller's validator enforces them.
 */
function composesJsonSchema(schema: Exclude<JsonSchema, boolean>): boolean {
	const { if: when, then, else: otherwise, allOf, ...rest } = schema;
	if (COMPOSITIONS.some((keyword) => keyword in rest)) return true;
	const conditionals: JsonSchema[] = [
		...(when === undefined && then === undefined && otherwise === undefined
			? []
			: [{ if: when, then, else: otherwise }]),
		...(allOf ?? [])
	];
	return !conditionals.every(requiresOnly);
}

/** Whether a node's `type` admits `null`, so clearing it writes null instead of removing the key. */
export const nullableJsonSchema = (schema: JsonSchema) =>
	typeof schema !== 'boolean' &&
	(schema.type === 'null' || (Arr.isArray(schema.type) && schema.type.includes('null')));

type Pointed = Json | JsonSchema | readonly JsonSchema[] | undefined;
/** One JSON Pointer step through the decoded document: a member or an index, else nothing. */
const step = (at: Pointed, key: string): Pointed =>
	at === null || typeof at !== 'object' || !Object.hasOwn(at, key)
		? undefined
		: Arr.isArray<Pointed>(at)
			? at[Number(key)]
			: at[key];

/** Resolve local JSON Pointers, with cycle detection. Unsupported references keep their JSON editor. */
export function resolve_json_schema(schema: JsonSchema, root: JsonSchema = schema): JsonSchema {
	const seen = new Set<string>();
	while (typeof schema !== 'boolean' && schema.$ref !== undefined) {
		const ref = schema.$ref;
		if (!ref.startsWith('#/') || seen.has(ref)) return true;
		seen.add(ref);
		const target = ref
			.slice(2)
			.split('/')
			.reduce((at: Pointed, part) => step(at, part.replace(/~1/g, '/').replace(/~0/g, '~')), root);
		// a pointer may land under any keyword, `$defs` included: what it names is decoded there
		if (!is_json_schema(target)) return true;
		const { $ref: _ref, ...siblings } = schema;
		// Sibling assertions are intersections, not overrides. Keep ambiguous intersections in JSON.
		if (typeof target === 'boolean') return Object.keys(siblings).length === 0 ? target : true;
		const resolved = target;
		if (
			Object.keys(siblings).some(
				(key) => key in resolved && !['title', 'description', 'x-norbital'].includes(key)
			)
		)
			return true;
		schema = { ...resolved, ...siblings };
	}
	return schema;
}

const isPlainTextFormat = Schema.is(Schema.Literals(['email', 'url', 'phone', 'zone']));

const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((item) => b.includes(item));
const typesOf = (schema: JsonSchemaObject): readonly string[] => {
	const type = schema.type;
	return type === undefined ? [] : typeof type === 'string' ? [type] : type;
};
/**
 * The datatype an object schema's shape is exactly, if any (implicit: no metadata names it): the same keys, value
 * types and required keys as one of the kind table's `DATATYPE_SHAPES`. Anything extra or different stays a plain object.
 */
function shapedKind(schema: JsonSchemaObject): Kind | undefined {
	if (!sameSet(typesOf(schema), ['object'])) return undefined;
	if (schema.additionalProperties !== undefined && schema.additionalProperties !== false)
		return undefined;
	const properties = schema.properties ?? {};
	return DATATYPE_SHAPES.find(
		(shape) =>
			'properties' in shape &&
			sameSet(Object.keys(properties), Object.keys(shape.properties)) &&
			sameSet(schema.required ?? [], shape.required) &&
			Object.entries(shape.properties).every(([key, expected]) => {
				const actual = properties[key];
				return (
					actual !== undefined &&
					typeof actual !== 'boolean' &&
					sameSet(typesOf(actual), expected.type) &&
					actual.format === expected.format &&
					actual.properties === undefined &&
					actual.items === undefined &&
					actual.enum === undefined
				);
			})
	)?.kind;
}
/**
 * The datatype a schema names explicitly: `format: '<datatype>'` on any schema (JSON Schema's own annotation for a
 * value's semantic type). A period's end names pick its kind (`start`/`end`: an instant period); on a string,
 * `format: 'duration'` stays JSON Schema's ISO 8601 duration. `fuselage check` holds a named shape to the datatype's.
 */
function namedKind(schema: JsonSchemaObject): Kind | undefined {
	const named = DATATYPE_SHAPES.filter((shape) => shape.name === schema.format);
	if (named.length > 1)
		return schema.properties?.['start'] === undefined ? named[0]?.kind : named[1]?.kind;
	return named[0]?.kind;
}
/**
 * A conservative rendering plan. Validation remains the caller/server's JSON Schema validator. A datatype is chosen
 * explicitly (`format: '<datatype>'`, or `x-norbital.datatype` for a custom one) or implicitly by an exact shape
 * (`DATATYPE_SHAPES`); explicit wins. An exact shape matches required keys, key set and types (`{from,to}` dates,
 * `{start,end}` instants, `{lat,lng}` numbers); a near-miss stays an ordinary object, while an explicit name whose
 * shape mismatches fails `fuselage check` on a seeded schema. A string `duration` keeps JSON Schema's ISO meaning.
 */
export function json_schema_kind(schema: JsonSchema): Kind {
	if (typeof schema === 'boolean') return { kind: 'json' };
	const common = { label: schema.title, help: schema.description };
	if (composesJsonSchema(schema)) return { ...common, kind: 'json' };
	if (schema['x-norbital']?.datatype)
		return { ...common, kind: 'custom', of: schema['x-norbital'].datatype };
	const datatype = namedKind(schema) ?? shapedKind(schema);
	if (datatype !== undefined) return { ...common, ...datatype };
	const values = schema.enum;
	if (values?.every(Predicate.isString)) return { ...common, kind: 'enum', values };
	const type = Arr.isArray(schema.type) ? schema.type.filter((t) => t !== 'null') : [schema.type];
	if (type.length !== 1) return { ...common, kind: 'json' };
	switch (type[0]) {
		case 'object':
			return { ...common, kind: 'object', fields: {} };
		case 'array':
			return schema.items === undefined
				? { ...common, kind: 'json' }
				: {
						kind: 'json',
						many: true,
						...common,
						min_items: schema.minItems,
						max_items: schema.maxItems
					};
		case 'boolean':
			return { ...common, kind: 'bool' };
		case 'integer':
			return {
				...common,
				kind: 'int',
				min: schema.minimum,
				max: schema.maximum
			};
		case 'number':
			return {
				...common,
				kind: 'number',
				min: schema.minimum,
				max: schema.maximum
			};
		case 'string': {
			if (schema.format === 'date') return { ...common, kind: 'date' };
			if (schema.format === 'time') return { ...common, kind: 'time' };
			if (schema.format === 'date-time') return { ...common, kind: 'instant' };
			const format = schema.format === 'uri' ? 'url' : schema.format;
			if (format === 'markdown')
				return {
					...common,
					kind: 'text',
					format: 'markdown',
					max: schema.maxLength
				};
			return {
				...common,
				kind: 'text',
				max: schema.maxLength,
				...(isPlainTextFormat(format) ? { format } : {})
			};
		}
		default:
			return { ...common, kind: 'json' };
	}
}

export function jsonSchemaInitial(schema: JsonSchema, root: JsonSchema = schema): Json {
	const resolved = resolve_json_schema(schema, root);
	if (typeof resolved === 'boolean') return null;
	if (resolved.default !== undefined) return resolved.default;
	if (resolved.const !== undefined) return resolved.const;
	if (resolved.type === 'object') return {};
	if (resolved.type === 'array') return [];
	return null;
}

/** Within each disclosure level, unassigned fields lead unless explicit order places a section first. */
export function jsonSchemaGroups(schema: Exclude<JsonSchema, boolean>, root: JsonSchema = schema) {
	const groups = new Map<
		string,
		{
			title: string;
			advanced: boolean;
			fields: { name: string; schema: JsonSchema; required: boolean }[];
		}
	>();
	const fields = Object.entries(schema.properties ?? {}).map(([name, child]) => ({
		name,
		schema: resolve_json_schema(child, root),
		required: schema.required?.includes(name) ?? false
	}));
	fields.sort((a, b) => {
		const left = typeof a.schema === 'boolean' ? undefined : a.schema['x-norbital'];
		const right = typeof b.schema === 'boolean' ? undefined : b.schema['x-norbital'];
		return (
			(left?.order ?? 0) - (right?.order ?? 0) ||
			Number(Boolean(left?.section)) - Number(Boolean(right?.section))
		);
	});
	for (const field of fields) {
		const meta = typeof field.schema === 'boolean' ? undefined : field.schema['x-norbital'];
		const advanced = meta?.advanced ?? false,
			title = meta?.section ?? '',
			key = `${advanced}:${title}`;
		const group = groups.get(key);
		if (group === undefined) groups.set(key, { title, advanced, fields: [field] });
		else group.fields.push(field);
	}
	return [...groups.values()].sort((a, b) => Number(a.advanced) - Number(b.advanced));
}
