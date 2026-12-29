import { item_kind, view_schema } from '@norbital-ai/store/kind';
import { Array as Arr, Schema } from 'effect';
import { value_object, type Kind, type Value } from './kind.js';
import { jsonSchemaInitial, resolve_json_schema, type JsonSchema } from './json-schema.js';
import { humanize } from '../text/messages.js';

/** Stable row identities by JSON Pointer; a tuple names a composite identity. */
export type ArrayKeys = Readonly<Record<string, string | readonly string[]>>;
/** One matched, added, or removed list row, retaining each present side's original index. */
export type DataPair =
	| {
			readonly kind: 'matched';
			readonly before: Value;
			readonly value: Value;
			readonly beforeIndex: number;
			readonly index: number;
	  }
	| {
			readonly kind: 'added';
			readonly before: undefined;
			readonly value: Value;
			readonly beforeIndex: undefined;
			readonly index: number;
	  }
	| {
			readonly kind: 'removed';
			readonly before: Value;
			readonly value: undefined;
			readonly beforeIndex: number;
			readonly index: undefined;
	  };

/** Structures only: decimals remain opaque leaves. */
export function dataEntries(value: Value | undefined): Readonly<Record<string, Value>> | undefined {
	return value_object(value) ? value : undefined;
}

/** Equality preserves missing/null and scalar types; object declaration order is immaterial. */
export function data_equal(before: Value | undefined, value: Value | undefined): boolean {
	if (before === value) return true;
	if (before === undefined || value === undefined) return false;
	if (Arr.isArray<Value>(before) || Arr.isArray<Value>(value))
		return (
			Arr.isArray<Value>(before) &&
			Arr.isArray<Value>(value) &&
			before.length === value.length &&
			before.every((item, index) => data_equal(item, value[index]))
		);
	const old = dataEntries(before),
		next = dataEntries(value);
	if (old === undefined || next === undefined) return false;
	const keys = Object.keys(old);
	return (
		keys.length === Object.keys(next).length &&
		keys.every((key) => Object.hasOwn(next, key) && data_equal(old[key], next[key]))
	);
}

type ObservedType = 'null' | 'boolean' | 'integer' | 'number' | 'string' | 'array' | 'object';
const observedType = (value: Value): ObservedType => {
	if (value === null) return 'null';
	if (Arr.isArray<Value>(value)) return 'array';
	switch (typeof value) {
		case 'boolean':
			return 'boolean';
		case 'number':
			return Number.isInteger(value) ? 'integer' : 'number';
		case 'string':
			return 'string';
		default:
			return 'object';
	}
};

function inferValues(values: readonly Value[]): JsonSchema {
	if (values.length === 0) return {};
	const groups = new Map<ObservedType, Value[]>();
	for (const value of values) {
		const type = observedType(value);
		const group = groups.get(type);
		if (group === undefined) groups.set(type, [value]);
		else group.push(value);
	}
	if (groups.has('number') && groups.has('integer')) {
		groups.set('number', [...(groups.get('number') ?? []), ...(groups.get('integer') ?? [])]);
		groups.delete('integer');
	}
	const schemas: JsonSchema[] = [];
	const scalarTypes: string[] = [];
	for (const [type, held] of groups) {
		if (type === 'object') {
			const objects = held.map(dataEntries).filter((object) => object !== undefined);
			const keys = [...new Set(objects.flatMap((object) => Object.keys(object)))];
			schemas.push({
				type: 'object',
				properties: Object.fromEntries(
					keys.map((key) => [
						key,
						inferValues(
							objects.flatMap((object) => (Object.hasOwn(object, key) ? [object[key]] : []))
						)
					])
				)
			});
		} else if (type === 'array') {
			schemas.push({
				type: 'array',
				items: inferValues(held.flatMap((value) => (Arr.isArray<Value>(value) ? value : [])))
			});
		} else scalarTypes.push(type);
	}
	if (scalarTypes.length > 0)
		schemas.push({ type: scalarTypes.length === 1 ? scalarTypes[0] : scalarTypes });
	return schemas.length === 1 ? schemas[0] : { anyOf: schemas };
}

/** Only observed shapes: every list item contributes, with no invented formats, defaults or required keys. */
export function infer_json_schema(value: Value | undefined): JsonSchema {
	return value === undefined ? {} : inferValues([value]);
}

type SchemaObject = Exclude<JsonSchema, boolean>;
const schemaTypes = (schema: SchemaObject): readonly string[] =>
	typeof schema.type === 'string' ? [schema.type] : (schema.type ?? []);
const intersection = (left: JsonSchema, right: JsonSchema): JsonSchema =>
	left === true
		? right
		: right === true
			? left
			: left === false || right === false
				? false
				: { allOf: [left, right] };

const isLower = Schema.is(
	Schema.Literals(['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'])
);
const isUpper = Schema.is(
	Schema.Literals(['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'])
);
/** Merge only intersections whose shared keywords have an unambiguous rendering plan. */
function intersectPlan(left: JsonSchema, right: JsonSchema): JsonSchema | undefined {
	if (left === false || right === false) return false;
	if (left === true) return right;
	if (right === true) return left;
	const merged: { -readonly [K in keyof SchemaObject]: SchemaObject[K] } = { ...right, ...left };
	for (const key of Object.keys(left).filter((key) => Object.hasOwn(right, key))) {
		if (left[key] === right[key] || key === 'title' || key === 'description') continue;
		if (key === 'type') {
			const types = [
				...new Set(
					schemaTypes(left).flatMap((a) =>
						schemaTypes(right).flatMap((b) =>
							a === b
								? [a]
								: (a === 'number' && b === 'integer') || (a === 'integer' && b === 'number')
									? ['integer']
									: []
						)
					)
				)
			];
			if (types.length === 0) return false;
			merged.type = types.length === 1 ? types[0] : types;
		} else if (key === 'properties') {
			const a = left.properties ?? {},
				b = right.properties ?? {};
			merged.properties = Object.fromEntries(
				[...new Set([...Object.keys(a), ...Object.keys(b)])].map((field) => [
					field,
					Object.hasOwn(a, field) && Object.hasOwn(b, field)
						? intersection(a[field], b[field])
						: Object.hasOwn(a, field)
							? a[field]
							: b[field]
				])
			);
		} else if (key === 'required')
			merged.required = [...new Set([...(left.required ?? []), ...(right.required ?? [])])];
		else if (key === 'items' && left.items !== undefined && right.items !== undefined)
			merged.items = intersection(left.items, right.items);
		else if (
			key === 'additionalProperties' &&
			left.additionalProperties !== undefined &&
			right.additionalProperties !== undefined
		)
			merged.additionalProperties = intersection(
				left.additionalProperties,
				right.additionalProperties
			);
		else if (isLower(key) && left[key] !== undefined && right[key] !== undefined)
			merged[key] = Math.max(left[key], right[key]);
		else if (isUpper(key) && left[key] !== undefined && right[key] !== undefined)
			merged[key] = Math.min(left[key], right[key]);
		else if (key === 'enum' && left.enum !== undefined && right.enum !== undefined)
			merged.enum = left.enum.filter((item) =>
				right.enum?.some((other) => data_equal(item, other))
			);
		else if (key === 'const' && left.const !== undefined && right.const !== undefined) {
			if (!data_equal(left.const, right.const)) return false;
		} else return undefined;
	}
	return merged;
}

/** A selectable branch of a JSON Schema `oneOf`/`anyOf` composition. */
export type SchemaVariant = {
	readonly index: number;
	readonly label: string;
	readonly schema: SchemaObject;
};

function schemaCompatible(
	raw: JsonSchema,
	held: Value,
	root: JsonSchema,
	depth: number
): boolean | undefined {
	if (depth >= 24) return undefined;
	const current = resolve_json_schema(raw, root);
	if (typeof current === 'boolean') return current === false ? false : undefined;
	let evidence = false;
	if (current.const !== undefined || Object.hasOwn(current, 'const')) {
		if (!data_equal(current.const, held)) return false;
		evidence = true;
	}
	if (current.enum !== undefined) {
		if (!current.enum.some((item) => data_equal(item, held))) return false;
		evidence = true;
	}
	if (current.type !== undefined) {
		const type = observedType(held);
		if (
			!schemaTypes(current).some(
				(allowed) => allowed === type || (allowed === 'number' && type === 'integer')
			)
		)
			return false;
		evidence = true;
	}
	const entries = dataEntries(held);
	if (entries !== undefined) {
		if (current.required?.some((key) => !Object.hasOwn(entries, key))) return false;
		for (const [key, child] of Object.entries(current.properties ?? {})) {
			if (!Object.hasOwn(entries, key)) continue;
			const match = schemaCompatible(child, entries[key], root, depth + 1);
			if (match === false) return false;
			if (match === true) evidence = true;
		}
	}
	return evidence ? true : undefined;
}

/**
 * A display-only schema plan. Original schemas remain the validator/authoring contract; this folds local structural
 * intersections and chooses a variant only when observed type/const/enum discriminants select exactly one arm.
 */
export function structuredSchema(schema: JsonSchema, root: JsonSchema, value?: Value): JsonSchema {
	function plan(
		raw: JsonSchema,
		held: Value | undefined,
		depth: number,
		seen: ReadonlySet<JsonSchema>
	): JsonSchema {
		if (typeof raw === 'boolean' || depth >= 24 || seen.has(raw)) return raw;
		const nextSeen = new Set(seen).add(raw);
		const resolved = resolve_json_schema(raw, root);
		if (typeof resolved === 'boolean')
			return resolved === false || raw.$ref === undefined ? resolved : raw;
		let current: JsonSchema = resolved;
		if (resolved.allOf !== undefined) {
			const { allOf: parts, ...base } = resolved;
			current = base;
			for (const part of parts) {
				const merged = intersectPlan(current, plan(part, held, depth + 1, nextSeen));
				if (merged === undefined) return resolved;
				current = merged;
			}
		}
		if (typeof current === 'boolean' || held === undefined) return current;
		const variants = current.oneOf ?? current.anyOf;
		if (variants === undefined) return current;
		const candidates = variants.map((branch) => plan(branch, held, depth + 1, nextSeen));
		const matches = candidates.filter(
			(branch) => schemaCompatible(branch, held, root, depth + 1) === true
		);
		// Unknown arms can still match; selecting a known arm beside one would hide a possible shape.
		if (
			matches.length !== 1 ||
			candidates.some((branch) => schemaCompatible(branch, held, root, depth + 1) === undefined)
		)
			return current;
		const { oneOf: _oneOf, anyOf: _anyOf, ...base } = current;
		return intersectPlan(base, matches[0]) ?? current;
	}
	return plan(schema, value, 0, new Set());
}

const variantDiscriminator = (arm: SchemaObject, root: JsonSchema): string | undefined => {
	if (arm.title?.trim()) return arm.title.trim();
	if (typeof arm.const === 'string' && arm.const.trim() !== '') return humanize(arm.const);
	for (const [, prop] of Object.entries(arm.properties ?? {})) {
		const resolved = resolve_json_schema(prop, root);
		if (typeof resolved === 'boolean') continue;
		if (typeof resolved.const === 'string' && resolved.const.trim() !== '')
			return humanize(resolved.const);
		if (resolved.enum?.length === 1 && typeof resolved.enum[0] === 'string')
			return humanize(resolved.enum[0]);
	}
	return undefined;
};

const variantSignature = (arm: SchemaObject, root: JsonSchema): string | undefined => {
	const disc = variantDiscriminator(arm, root);
	if (disc !== undefined) return `d:${disc}`;
	const types = schemaTypes(arm).filter((t) => t !== 'null');
	if (types.length === 1) return `t:${types[0]}`;
	return undefined;
};

/**
 * Selectable non-null arms of a `oneOf`/`anyOf` schema. Returns an empty list when arms are ambiguous
 * (for example, two untitled, undiscriminated object arms) so the renderer stays conservative.
 */
export function schema_variants(
	schema: JsonSchema,
	root: JsonSchema = schema
): readonly SchemaVariant[] {
	const resolved = structuredSchema(schema, root);
	if (typeof resolved === 'boolean') return [];
	const rawArms = resolved.oneOf ?? resolved.anyOf;
	if (!rawArms || rawArms.length < 2) return [];
	const { oneOf: _oneOf, anyOf: _anyOf, ...base } = resolved;
	const resolvedArms: SchemaObject[] = [];
	for (const rawArm of rawArms) {
		const planned = structuredSchema(rawArm, root);
		if (typeof planned === 'boolean') return [];
		const types = schemaTypes(planned);
		if (types.length === 1 && types[0] === 'null') continue;
		const merged = intersectPlan(planned, base);
		if (merged === undefined || typeof merged === 'boolean') return [];
		resolvedArms.push(merged);
	}
	if (resolvedArms.length < 2) return [];
	const signatures = resolvedArms.map((arm) => variantSignature(arm, root));
	if (signatures.some((sig) => sig === undefined)) return [];
	if (new Set(signatures).size !== signatures.length) return [];
	const typeLabel = (type: string) =>
		type === 'string'
			? 'Text'
			: type === 'boolean'
				? 'Boolean'
				: type === 'integer'
					? 'Integer'
					: humanize(type);
	return resolvedArms.map((arm, index) => {
		const types = schemaTypes(arm).filter((t) => t !== 'null');
		const label =
			variantDiscriminator(arm, root) ?? (types[0] ? typeLabel(types[0]) : `Option ${index + 1}`);
		return { index, label, schema: arm };
	});
}

/** Index of the uniquely matching variant for `value`, or `-1` when none or more than one matches. */
export function active_schema_variant(
	variants: readonly SchemaVariant[],
	value: Value | undefined,
	root: JsonSchema
): number {
	if (value === undefined || variants.length === 0) return -1;
	const matches = variants.filter((v) => schemaCompatible(v.schema, value, root, 0) === true);
	return matches.length === 1 ? (matches[0]?.index ?? -1) : -1;
}

/** Initial value when adding an optional field or switching to a JSON Schema variant. */
export function schema_field_initial(
	schema: JsonSchema,
	root: JsonSchema = schema,
	depth = 0
): Value {
	if (depth >= 12) return null;
	const resolved = structuredSchema(schema, root);
	if (typeof resolved === 'boolean') return null;
	if (resolved.default !== undefined) return resolved.default;
	if (resolved.const !== undefined) return resolved.const;
	if (resolved.enum !== undefined && resolved.enum.length > 0) return resolved.enum[0] ?? null;
	const types = schemaTypes(resolved).filter((t) => t !== 'null');
	const primary =
		types[0] ?? (resolved.properties ? 'object' : resolved.items ? 'array' : undefined);
	if (primary === 'object') {
		const out: Record<string, Value> = {};
		const required = new Set(resolved.required ?? []);
		for (const [key, prop] of Object.entries(resolved.properties ?? {})) {
			const child = structuredSchema(prop, root);
			if (typeof child === 'boolean') continue;
			if (child.const !== undefined) out[key] = child.const;
			else if (child.default !== undefined) out[key] = child.default;
			else if (required.has(key)) out[key] = schema_field_initial(child, root, depth + 1);
		}
		return out;
	}
	if (primary === 'array') return [];
	if (primary === 'boolean') return false;
	return jsonSchemaInitial(resolved, root);
}

/**
 * The value a new form starts from: the schema's defaults filled into the absent (or null) places of `value`.
 * Returns `undefined` when every present value already satisfies the schema, so an editor only writes a real change.
 */
export function dataDefaults(
	schema: JsonSchema,
	value: Value | undefined,
	root: JsonSchema = schema
): Value | undefined {
	let changed = false;
	const fill = (input: JsonSchema, held: Value | undefined): Value | undefined => {
		const resolved = structuredSchema(input, root, held);
		if (typeof resolved === 'boolean') return held;
		if (held === undefined || held === null) {
			if (resolved.default !== undefined) {
				changed = true;
				return resolved.default;
			}
			if (resolved.properties !== undefined) {
				const next = Object.fromEntries(
					Object.entries(resolved.properties).flatMap(([key, child]) => {
						const filled = fill(child, undefined);
						return filled === undefined ? [] : [[key, filled]];
					})
				);
				if (Object.keys(next).length > 0) {
					changed = true;
					return next;
				}
			}
			return held;
		}
		if (Arr.isArray<Value>(held)) {
			const items = resolved.items;
			if (items === undefined) return held;
			let changedItems = false;
			const next = held.map((item) => {
				const filled = fill(items, item);
				if (filled === undefined) return item;
				changedItems = true;
				return filled;
			});
			if (changedItems) changed = true;
			return changedItems ? next : held;
		}
		const entries = dataEntries(held);
		if (entries === undefined || resolved.properties === undefined) return held;
		let changedFields = false;
		const next = { ...entries };
		for (const [key, child] of Object.entries(resolved.properties)) {
			const current = entries[key];
			const filled = fill(child, current);
			if (filled !== undefined && filled !== current) {
				next[key] = filled;
				changedFields = true;
			}
		}
		if (changedFields) changed = true;
		return changedFields ? next : held;
	};
	const next = fill(schema, value);
	return changed ? next : undefined;
}

/** The schema's structural description; callers retain the original Kind for native leaf rendering. */
export function kind_json_schema(kind: Kind): JsonSchema {
	const common = {
		...(kind.label === undefined ? {} : { title: kind.label }),
		...(kind.help === undefined ? {} : { description: kind.help })
	};
	const object = (
		fields: Readonly<Record<string, Kind>>,
		rest?: Kind
	): Exclude<JsonSchema, boolean> => {
		const shown = Object.entries(fields).filter(([, child]) => !child.hidden);
		return {
			...common,
			type: 'object',
			properties: Object.fromEntries(shown.map(([key, child]) => [key, kind_json_schema(child)])),
			required: shown.filter(([, child]) => !child.optional).map(([key]) => key),
			...(rest === undefined ? {} : { additionalProperties: kind_json_schema(rest) })
		};
	};
	if (kind.many === true)
		return {
			...common,
			type: 'array',
			items: kind_json_schema(item_kind(kind)),
			...(kind.min_items === undefined ? {} : { minItems: kind.min_items }),
			...(kind.max_items === undefined ? {} : { maxItems: kind.max_items })
		};
	return view_schema(kind, { common, object, project: kind_json_schema });
}

const identityPart = (value: Value | undefined): string | undefined => {
	return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
		? `${typeof value}:${String(value)}`
		: undefined;
};
const identities = (rows: readonly Value[], fields: readonly string[]): string[] | undefined => {
	const keys: string[] = [];
	for (const row of rows) {
		const entries = dataEntries(row);
		if (entries === undefined) return undefined;
		const parts = fields.map((field) =>
			identityPart(Object.hasOwn(entries, field) ? entries[field] : undefined)
		);
		if (parts.some((part) => part === undefined)) return undefined;
		keys.push(JSON.stringify(parts));
	}
	return new Set(keys).size === keys.length ? keys : undefined;
};

/** Match unique explicit identities; ambiguous/missing identities retain positional list semantics. */
export function pair_data_rows(
	before: readonly Value[],
	value: readonly Value[],
	key?: string | readonly string[]
): DataPair[] {
	const fields = typeof key === 'string' ? [key] : key;
	const oldKeys = fields?.length ? identities(before, fields) : undefined;
	const nextKeys = fields?.length ? identities(value, fields) : undefined;
	if (oldKeys === undefined || nextKeys === undefined)
		return Array.from({ length: Math.max(before.length, value.length) }, (_, index): DataPair => {
			const hasBefore = index < before.length;
			const hasValue = index < value.length;
			if (hasBefore && hasValue) {
				return {
					kind: 'matched',
					before: before[index],
					value: value[index],
					beforeIndex: index,
					index
				};
			}
			if (hasValue) {
				return {
					kind: 'added',
					before: undefined,
					value: value[index],
					beforeIndex: undefined,
					index
				};
			}
			return {
				kind: 'removed',
				before: before[index],
				value: undefined,
				beforeIndex: index,
				index: undefined
			};
		});
	const positions = new Map(oldKeys.map((held, index) => [held, index]));
	const kept = new Set(nextKeys);
	return [
		...value.map((held, index): DataPair => {
			const beforeIndex = positions.get(nextKeys[index]);
			return beforeIndex === undefined
				? {
						kind: 'added',
						before: undefined,
						value: held,
						beforeIndex: undefined,
						index
					}
				: {
						kind: 'matched',
						before: before[beforeIndex],
						value: held,
						beforeIndex,
						index
					};
		}),
		...before.flatMap((held, beforeIndex): DataPair[] =>
			kept.has(oldKeys[beforeIndex])
				? []
				: [
						{
							kind: 'removed',
							before: held,
							value: undefined,
							beforeIndex,
							index: undefined
						}
					]
		)
	];
}

const pointerTo = (pointer: string, key: string | number) =>
	`${pointer}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;

/** Keyed record-list reordering is not a value change; all other list order remains meaningful. */
export function data_changed(
	before: Value | undefined,
	value: Value | undefined,
	arrayKeys: ArrayKeys = {},
	pointer = ''
): boolean {
	if (data_equal(before, value)) return false;
	if (before === undefined || value === undefined) return true;
	if (Arr.isArray<Value>(before) && Arr.isArray<Value>(value))
		return pair_data_rows(before, value, arrayKeys[pointer]).some((pair) =>
			data_changed(
				pair.before,
				pair.value,
				arrayKeys,
				pointerTo(pointer, pair.index ?? pair.beforeIndex)
			)
		);
	const old = dataEntries(before),
		next = dataEntries(value);
	return (
		old === undefined ||
		next === undefined ||
		[...new Set([...Object.keys(old), ...Object.keys(next)])].some((key) =>
			data_changed(
				Object.hasOwn(old, key) ? old[key] : undefined,
				Object.hasOwn(next, key) ? next[key] : undefined,
				arrayKeys,
				pointerTo(pointer, key)
			)
		)
	);
}
