import { Result, Schema } from 'effect';
import { FieldSpec, input_schema, type Value } from '@norbital-ai/store/kind';
import type { Json } from '@norbital-ai/store';
import { ReadFailed } from '../decl/errors.ts';
import {
	decode_read_request,
	named_layers,
	type LayerRequestJson,
	type ReadLayersJson
} from './read-request.ts';
import { RowLevelFields, RowStateFields } from './record-contracts.ts';
import { kind_value } from './output-contract.ts';

/**
 * What a client decodes its reads by: each model's fields once, and by query name the fields and joined relations the
 * caller may read. A joined level reads under its root's grant, never its target's own.
 */
export const ReadCatalog = Schema.Struct({
	models: Schema.Record(
		Schema.String,
		Schema.Struct({
			fields: Schema.Record(Schema.String, FieldSpec),
			/** Its columns every reader may name: `id`, and `revision` and the times and writers where it has them. */
			always: Schema.Array(Schema.String),
			/** Those a list leaves out unless asked: json, custom and file values. */
			heavy: Schema.Array(Schema.String)
		})
	),
	/** Root model → query name → path → the level there; `fields`: what the query shows, `'all'` for every one. */
	queries: Schema.Record(
		Schema.String,
		Schema.Record(
			Schema.String,
			Schema.Record(
				Schema.String,
				Schema.Struct({
					model: Schema.String,
					many: Schema.optionalKey(Schema.Literal(true)),
					fields: Schema.Union([Schema.Literal('all'), Schema.Array(Schema.String)])
				})
			)
		)
	)
});
export type ReadCatalog = typeof ReadCatalog.Type;
type Codec = Schema.Codec<Value, Json>;
type Field = Codec | Schema.optionalKey<Codec>;
/** One path of a query: the model there, every field a read may name, those the query shows and those a list shows. */
type Level = {
	readonly model: string;
	readonly many: boolean;
	readonly fields: { readonly [field: string]: FieldSpec };
	readonly shown: readonly string[];
	readonly list_fields: readonly string[];
};
type Levels = { readonly [path: string]: Level };
const levels = new WeakMap<ReadCatalog, Map<string, Levels>>();
/** A query's levels by path, made once per catalog. */
export function query_levels(
	catalog: ReadCatalog,
	model: string,
	name: string
): Levels | undefined {
	const paths = own(own(catalog.queries, model) ?? {}, name);
	if (paths === undefined) return undefined;
	const known = levels.get(catalog) ?? new Map<string, Levels>(),
		key = `${model}\u0000${name}`;
	levels.set(catalog, known);
	const made = known.get(key);
	if (made !== undefined) return made;
	const out: Levels = Object.fromEntries(
		Object.entries(paths).map(([path, at]): [string, Level] => {
			const of =
				own(catalog.models, at.model) ?? failed(`No read schema is available for '${at.model}'.`);
			const { fields } = at,
				heavy = new Set(of.heavy);
			const readable =
				fields === 'all' ? Object.keys(of.fields) : [...new Set([...fields, ...of.always])];
			return [
				path,
				{
					model: at.model,
					many: at.many === true,
					fields: Object.fromEntries(
						readable.map((field) => [
							field,
							own(of.fields, field) ??
								failed(`No declared schema exists for '${at.model}.${field}'.`)
						])
					),
					shown: fields === 'all' ? readable : fields,
					list_fields: readable.filter((field) => !heavy.has(field))
				}
			];
		})
	);
	known.set(key, out);
	return out;
}

function failed(message: string): never {
	throw new ReadFailed({ code: 'protocol', message });
}
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decimal = input_schema({ kind: 'decimal', scale: 0 });
const date = input_schema({ kind: 'date' });
const PlainObject = Schema.declare((value: unknown): value is Readonly<Record<string, unknown>> => {
	if (value === null || typeof value !== 'object') return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return (
		(prototype === null || prototype === Object.prototype) &&
		Reflect.ownKeys(value).every(
			(key) =>
				typeof key === 'string' &&
				Object.getOwnPropertyDescriptor(value, key)?.enumerable === true &&
				Object.getOwnPropertyDescriptor(value, key)?.get === undefined
		)
	);
});
const PlainArray = Schema.declare((value: unknown): value is readonly unknown[] => {
	if (!Array.isArray(value)) return false;
	const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
	if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return false;
	const keys = Reflect.ownKeys(value);
	return (
		keys.length === length + 1 &&
		keys.every((key) => {
			if (key === 'length') return true;
			if (typeof key !== 'string') return false;
			const index = Number(key),
				descriptor = Object.getOwnPropertyDescriptor(value, key);
			return (
				Number.isInteger(index) &&
				index >= 0 &&
				index < length &&
				String(index) === key &&
				descriptor?.enumerable === true &&
				descriptor.get === undefined
			);
		})
	);
});
const WireInput: Schema.Decoder<Json> = Schema.suspend(() =>
	Schema.Union([
		Schema.Null,
		Schema.Boolean,
		Schema.Finite,
		Schema.String,
		PlainArray.pipe(Schema.decodeTo(Schema.Array(WireInput))),
		PlainObject.pipe(Schema.decodeTo(Schema.Record(Schema.String, WireInput)))
	])
);
/** Validate rich authored inputs before encoding, so invalid functions and non-JSON values cannot silently disappear. */
export function read_wire(value: unknown): Json {
	const decoded = Schema.decodeUnknownResult(WireInput)(value);
	return Result.isSuccess(decoded) ? decoded.success : failed('A read takes plain JSON values.');
}
const own = <A>(record: Readonly<Record<string, A>>, key: string): A | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined;
const levels_of = (catalog: ReadCatalog, model: string, query: string): Levels =>
	query_levels(catalog, model, query) ??
	failed(
		own(catalog.queries, model) === undefined
			? `No read schema is available for '${model}'.`
			: `No granted read schema is available for '${model}.${query}'.`
	);
/** A field an aggregate names: the layer's own, or one through declared `one` relations (`rel.field`, `rel.rel.field`), which no row may have. */
const aggregated = (
	level: Level,
	through: (relation: string) => Level | undefined,
	name: string
): FieldSpec | undefined => {
	const at = name.indexOf('.');
	if (at < 0) return own(level.fields, name);
	const relation = name.slice(0, at),
		period = own(level.fields, relation);
	if (period?.kind === 'period')
		return period.of === 'date'
			? { kind: 'date', optional: true }
			: { kind: 'instant', optional: true };
	const target = through(relation);
	const kind =
		target === undefined || target.many
			? undefined
			: aggregated(target, (next) => through(`${relation}.${next}`), name.slice(at + 1));
	return kind === undefined ? undefined : { ...kind, optional: true };
};
const field_of = (level: Level, name: string): Codec => {
	const kind = own(level.fields, name);
	return kind === undefined
		? failed(`'${level.model}.${name}' is not a field of this query.`)
		: kind_value(kind);
};
const page = (row: Codec, total = false): Codec =>
	total
		? Schema.Struct({ rows: Schema.Array(row), next: Schema.NullOr(Schema.String), total: count })
		: Schema.Struct({ rows: Schema.Array(row), next: Schema.NullOr(Schema.String) });

/** Aggregate keys and measures are validated by the same selected layer's field kinds as ordinary rows. */
function aggregate(
	level: Level,
	options: NonNullable<LayerRequestJson['aggregate']>,
	root: boolean,
	through: (relation: string) => Level | undefined
): Codec {
	const kind_of = (name: string) => aggregated(level, through, name);
	const value_of = (name: string) => {
		const kind = kind_of(name);
		return kind === undefined ? field_of(level, name) : kind_value(kind);
	};
	const fields = new Map<string, Field>();
	const by: readonly Json[] =
		options.by === undefined ? [] : Array.isArray(options.by) ? options.by : [options.by];
	if (options.by !== undefined && by.length === 0)
		failed('An aggregate names at least one bucket.');
	if (options.count === true || by.length > 0) fields.set('count', count);
	if (by.length > 0) {
		const keys = new Map<string, Codec>();
		for (const bucket of by) {
			if (typeof bucket === 'string') keys.set(bucket, value_of(bucket));
			else {
				const entries: readonly [string, Json][] =
					bucket !== null && typeof bucket === 'object' && !Array.isArray(bucket)
						? Object.entries<Json>(bucket)
						: [];
				const [entry] = entries;
				if (entries.length !== 1 || entry === undefined || typeof entry[1] !== 'string')
					failed('An aggregate bucket does not name one field.');
				const [unit, field] = entry;
				if (!['day', 'week', 'month', 'quarter', 'year'].includes(unit))
					failed(`Unknown aggregate bucket '${unit}'.`);
				const kind = kind_of(field);
				if (
					kind === undefined ||
					(kind.kind !== 'date' && kind.kind !== 'instant' && kind.kind !== 'period') ||
					kind.many === true
				)
					failed(`'${level.model}.${field}' is not a calendar aggregate field.`);
				keys.set(field, kind.optional === true ? Schema.NullOr(date) : date);
			}
		}
		fields.set('key', Schema.Struct(Object.fromEntries(keys)));
	}
	for (const measure of ['sum', 'avg', 'min', 'max'] as const) {
		const picked = options[measure];
		if (picked === undefined) continue;
		const values = new Map<string, Codec>();
		for (const field of picked) {
			const kind = kind_of(field);
			if (kind === undefined) failed(`'${level.model}.${field}' is not a field of this query.`);
			if (
				(measure === 'sum' || measure === 'avg') &&
				(!['int', 'number', 'decimal', 'money', 'sum', 'count'].includes(kind.kind) ||
					kind.many === true)
			)
				failed(`'${level.model}.${field}' is not a numeric aggregate field.`);
			values.set(
				field,
				Schema.NullOr(measure === 'sum' || measure === 'avg' ? decimal : value_of(field))
			);
		}
		fields.set(measure, Schema.Struct(Object.fromEntries(values)));
	}
	const row: Codec = Schema.Struct(Object.fromEntries(fields));
	return by.length === 0 ? row : root ? page(row) : Schema.Array(row);
}

/** A layer map's decoder. Its output is structural values; callers cannot select an unrelated type. */
export function read_answer(catalog: ReadCatalog, request: unknown): Codec {
	const decoded = decode_read_request(read_wire(request));
	return Result.isFailure(decoded)
		? failed(decoded.failure)
		: Schema.Struct(Object.fromEntries(answers_of(catalog, decoded.success)));
}
/** A named read's decoder: what its query shows, less what it omits. */
export function query_answer(catalog: ReadCatalog, model: string, read: unknown): Codec {
	const layers = named_layers(
		model,
		read_wire(read),
		Object.keys(own(catalog.queries, model) ?? {}),
		(name) => {
			const at = query_levels(catalog, model, name);
			return at === undefined
				? undefined
				: new Map(Object.entries(at).map(([path, level]) => [path, level.shown]));
		}
	);
	if (Result.isFailure(layers)) return failed(layers.failure);
	return (
		answers_of(catalog, layers.success).get(model) ??
		failed(`No read schema is available for '${model}'.`)
	);
}
function answers_of(catalog: ReadCatalog, layers: ReadLayersJson): ReadonlyMap<string, Codec> {
	const answers = new Map<string, Codec>();
	for (const [root, top] of Object.entries(layers)) {
		if (root.includes('.')) continue;
		const query = levels_of(catalog, root, top.query ?? 'default');
		const layer = (path: string): Level =>
			own(query, path) ?? failed(`'${path}' is not joined by this query.`);
		const row = (path: string, distance = false): Codec => {
			const level = layer(path),
				node = own(layers, path);
			if (node === undefined) return failed(`'${path}' has no read node.`);
			const children = Object.keys(layers).filter(
				(child) => child.slice(0, child.lastIndexOf('.')) === path
			);
			const fields = new Map<string, Field>();
			for (const field of new Set(['id', ...(node.fields ?? Object.keys(level.fields))])) {
				if (children.includes(`${path}.${field}`)) continue;
				fields.set(field, field_of(level, field));
			}
			for (const child of children) {
				const target = layer(child),
					child_node = own(layers, child);
				if (child_node === undefined) return failed(`'${child}' has no read node.`);
				const name = child.slice(path.length + 1);
				if (!target.many && child_node.aggregate !== undefined)
					return failed(`'${child}' is a ref, not an aggregate layer.`);
				fields.set(
					name,
					child_node.aggregate !== undefined
						? aggregate(target, child_node.aggregate, false, (relation) =>
								own(query, `${child}.${relation}`)
							)
						: target.many
							? Schema.Array(row(child))
							: Schema.NullOr(row(child))
				);
			}
			for (const [name, field] of Object.entries(path === root ? RowStateFields : RowLevelFields))
				fields.set(name, field);
			if (distance) fields.set('$distance', Schema.Finite);
			return Schema.Struct(Object.fromEntries(fields));
		};
		if (top.aggregate !== undefined) {
			if (Object.keys(layers).some((path) => path.startsWith(`${root}.`)))
				failed('An aggregate root cannot select relationship layers.');
			answers.set(
				root,
				aggregate(layer(root), top.aggregate, true, (relation) => own(query, `${root}.${relation}`))
			);
		} else {
			const search = top.search !== null && typeof top.search === 'object';
			// a later page (`after`) carries no total: the first page counted the same rows
			answers.set(root, page(row(root, search), !search && top.after === undefined));
		}
	}
	return answers;
}

const AggregateArguments = Schema.Struct({
	query: Schema.optionalKey(Schema.String),
	count: Schema.optionalKey(Schema.Literal(true)),
	sum: Schema.optionalKey(Schema.Array(Schema.String)),
	avg: Schema.optionalKey(Schema.Array(Schema.String)),
	min: Schema.optionalKey(Schema.Array(Schema.String)),
	max: Schema.optionalKey(Schema.Array(Schema.String)),
	by: Schema.optionalKey(Schema.Json)
});
export const aggregate_answer = (catalog: ReadCatalog, model: string, args: unknown): Codec => {
	const decoded = Schema.decodeUnknownResult(AggregateArguments)(read_wire(args));
	if (Result.isFailure(decoded)) return failed(decoded.failure.message);
	const options = decoded.success;
	const query = levels_of(catalog, model, options.query ?? 'default');
	const level = own(query, model) ?? failed(`'${model}' has no root read schema.`);
	const { query: _query, ...measures } = options;
	return aggregate(level, measures, true, (relation) => own(query, `${model}.${relation}`));
};
