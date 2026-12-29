// The two shapes a read crosses in. Authors and Norbius read by name: `['orders', { name: 'list', where, … }]`, one of the
// queries the model declares; `named_layers` turns the name into what it shows, less what the read omits. The kit's own
// views, whose columns a person picks, read a layer map (`view`): model roots, each reading one query's fields and
// layers. `decode_read_request` refuses anything but that JSON (an unknown option, a sixth level, `query`/`as_of`/`after`
// below a root, a function); `plan_read_request` checks the paths against the declarations and groups them by root,
// implied parents filled in.
import { Option, Predicate, Result, Schema, SchemaGetter } from 'effect';
import type { Json } from '../decl/values.ts';
import { LAYER_MAX_DEPTH, type ExposureSpec } from '../decl/model.ts';

/** Every list's largest `limit`, and the most rows a list without one answers: a root page and each nested many-layer per parent row. */
export const READ_LIMIT = 10_000;
/** A text search's most bytes: PostgreSQL refuses a query word of 2,047 or more. */
const SEARCH_MAX_BYTES = 2_000;
const Fields = Schema.Array(Schema.String);
const Aggregate = Schema.Struct({
	count: Schema.optionalKey(Schema.Literal(true)),
	sum: Schema.optionalKey(Fields),
	avg: Schema.optionalKey(Fields),
	min: Schema.optionalKey(Fields),
	max: Schema.optionalKey(Fields),
	/** A field, a list of fields, or a calendar bucket (`{ month: 'issued_on' }`) on a root. */
	by: Schema.optionalKey(Schema.Json)
});
/** A search's text, refused before PostgreSQL would. */
const searched = (search: unknown): string | undefined =>
	typeof search === 'string' && new TextEncoder().encode(search).length > SEARCH_MAX_BYTES
		? `search takes at most ${SEARCH_MAX_BYTES} bytes of text`
		: undefined;
/** A page goes on from the `next` of the one before; null, what a last page answers, asks for the first. */
export const After = Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)).pipe(
	Schema.decodeTo(Schema.optionalKey(Schema.NonEmptyString), {
		decode: SchemaGetter.transformOptional(Option.filter(Predicate.isNotNull)),
		encode: SchemaGetter.passthrough()
	})
);
/** One layer's value; `query`, `as_of` and `after` belong to a root only. `{}` reads every exposed field with the defaults. */
export const LayerRequestSchema = Schema.Struct({
	/** The root's named query (`default` when absent): its fixed fields and layers. */
	query: Schema.optionalKey(Schema.String),
	where: Schema.optionalKey(Schema.JsonObject),
	fields: Schema.optionalKey(Fields),
	order_by: Schema.optionalKey(Schema.Json),
	limit: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: READ_LIMIT }))
	),
	after: After,
	/** Text over `search.text`; on a root also `{ <index>: input }` or `{ semantic }`. */
	search: Schema.optionalKey(Schema.Union([Schema.String, Schema.JsonObject])),
	aggregate: Schema.optionalKey(Aggregate),
	/** An ISO instant: the root and its layers as they stood then. */
	as_of: Schema.optionalKey(Schema.String)
});
export type LayerRequestJson = typeof LayerRequestSchema.Type;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPTIONS = new Set(Object.keys(LayerRequestSchema.fields));
const decodeLayer = Schema.decodeUnknownResult(LayerRequestSchema, { onExcessProperty: 'error' });
/** Resolved paths are native IR only; a request crosses every author boundary as nested nodes. */
export type ReadLayersJson = Readonly<Record<string, LayerRequestJson>>;
function layersOf(request: Readonly<Record<string, Json>>): Result.Result<ReadLayersJson, string> {
	const layers = new Map<string, LayerRequestJson>();
	const visit = (path: string, node: Json, depth: number): string | undefined => {
		if (depth > LAYER_MAX_DEPTH || !Predicate.isObject(node) || Array.isArray(node))
			return `${path}: expected a read node at most ${LAYER_MAX_DEPTH} levels deep`;
		const entries = Object.entries<Json>(node);
		const decoded = decodeLayer(Object.fromEntries(entries.filter(([key]) => OPTIONS.has(key))));
		if (Result.isFailure(decoded)) return `${path}: ${decoded.failure.message}`;
		// a field named twice is read once (a column per name would pass PostgreSQL's 1,664-column list)
		const layer =
			decoded.success.fields === undefined
				? decoded.success
				: { ...decoded.success, fields: [...new Set(decoded.success.fields)] };
		const wordy = searched(layer.search);
		if (wordy !== undefined) return `${path}: ${wordy}`;
		if (
			depth > 1 &&
			(layer.query !== undefined || layer.as_of !== undefined || layer.after !== undefined)
		)
			return `${path}: query, as_of and after belong to a root`;
		layers.set(path, layer);
		for (const [relation, child] of entries) {
			if (OPTIONS.has(relation)) continue;
			if (!NAME.test(relation)) return `${path}.${relation}: use a nested relation name`;
			const error = visit(`${path}.${relation}`, child, depth + 1);
			if (error !== undefined) return error;
		}
		return undefined;
	};
	if (Object.keys(request).length === 0)
		return Result.fail('a read request names at least one root');
	for (const [root, node] of Object.entries(request)) {
		if (!NAME.test(root)) return Result.fail(`${root}: expected a model name and nested relations`);
		const error = visit(root, node, 1);
		if (error !== undefined) return Result.fail(error);
	}
	return Result.succeed(Object.fromEntries(layers));
}
const { query: _query, fields: _fields, ...rowsOf } = LayerRequestSchema.fields;
/** A read of one model's named query as it crosses: which query, which rows, and what it does without. */
export const NamedReadSchema = Schema.Struct({
	name: Schema.String,
	...rowsOf,
	/** Fields, joined relations or fields of one (`'notes'`, `'lines'`, `'lines.notes'`) the answer leaves out. */
	omit: Schema.optionalKey(Fields)
});
const decodeNamed = Schema.decodeUnknownResult(NamedReadSchema, { onExcessProperty: 'error' });
/** What a named query shows: its fields by path, the root's under the model's own name, a parent before its layers. */
export type QueryShape = ReadonlyMap<string, readonly string[]>;
/**
 * A named read as the layers it stands for: every field and relation its query shows, less what it omits. Totals, and rows
 * as they stood or as an act leaves them, are of the model's own fields: no relation is joined.
 */
export function named_layers(
	model: string,
	read: unknown,
	names: readonly string[],
	shape: (name: string) => QueryShape | undefined
): Result.Result<ReadLayersJson, string> {
	const queries = `its queries: ${names.join(', ')}`;
	if (names.length === 0) return Result.fail(`'${model}' is no model to read here`);
	if (!Predicate.isObject(read) || typeof Reflect.get(read, 'name') !== 'string')
		return Result.fail(
			`'${model}': a read names a query, as { name: '${names[0] ?? 'default'}' }; ${queries}`
		);
	const decoded = decodeNamed(read);
	if (Result.isFailure(decoded)) return Result.fail(`${model}: ${decoded.failure.message}`);
	const { name, omit = [], ...rows } = decoded.success;
	const shows = shape(name);
	if (shows === undefined) return Result.fail(`'${model}' has no query '${name}'; ${queries}`);
	const wordy = searched(rows.search);
	if (wordy !== undefined) return Result.fail(`${model}: ${wordy}`);
	const at = (path: string) => (path === model ? '' : `${path.slice(model.length + 1)}.`);
	const omitted = new Set(omit);
	const known = new Set(
		[...shows].flatMap(([path, fields]) => [
			...(path === model ? [] : [at(path).slice(0, -1)]),
			...fields.filter((field) => field !== 'id').map((field) => `${at(path)}${field}`)
		])
	);
	const stray = omit.filter((path) => !known.has(path));
	if (stray.length > 0)
		return Result.fail(
			`'${model}': ${stray.map((path) => `'${path}'`).join(', ')} is nothing to omit from '${name}'; it shows: ${[...known].join(', ')}`
		);
	if (rows.aggregate !== undefined) {
		if (omit.length > 0)
			return Result.fail(`'${model}': aggregate answers totals, not rows, and omits nothing`);
		return Result.succeed({ [model]: { query: name, ...rows } });
	}
	const joined = rows.as_of === undefined || rows.as_of === 'approved';
	const layers: { [path: string]: LayerRequestJson } = {};
	for (const [path, fields] of shows) {
		const parent = path.slice(0, path.lastIndexOf('.'));
		if (
			path !== model &&
			(!joined || layers[parent] === undefined || omitted.has(at(path).slice(0, -1)))
		)
			continue;
		// (a joined relation answers its row under the link's own name)
		const kept = fields.filter(
			(field) => !omitted.has(`${at(path)}${field}`) && !(joined && shows.has(`${path}.${field}`))
		);
		layers[path] = { ...(path === model ? { query: name, ...rows } : {}), fields: kept };
	}
	return Result.succeed(layers);
}
/** Schema of a read request as JSON (an agent's `infer` reads by one): model roots and nested relations that lower to valid query layers. Host-internal; authors write typed literals. */
export const ReadRequestJson = Schema.JsonObject.check(
	Schema.makeFilter((request) => {
		const decoded = layersOf(request);
		return Result.isFailure(decoded) ? decoded.failure : undefined;
	})
);
export type ReadRequestJson = typeof ReadRequestJson.Type;
const decode = Schema.decodeUnknownResult(ReadRequestJson);
/** Decode the single public tree shape, then lower to native paths. */
export const decode_read_request = (u: unknown): Result.Result<ReadLayersJson, string> =>
	Result.flatMap(
		Result.mapError(decode(u), (error) => error.message),
		layersOf
	);

/** A decoded request grouped by root: each root's layers by path, every implied parent present (`{}`). */
export type ReadPlan = {
	readonly [root: string]: { readonly [path: string]: LayerRequestJson };
};
/**
 * The request checked against the declarations (`exposures`, the built-in layer's included): each root is a model with
 * `read` other than a ledger reading a query it declares, each path one that query declares. Naming
 * `'orders.lines.product'` implies `'orders'` and `'orders.lines'`. Authority, defaults and lowering are the host's
 * (`ReadEngine`).
 */
export function plan_read_request(
	request: ReadLayersJson,
	exposures: { readonly [model: string]: ExposureSpec }
): Result.Result<ReadPlan, string> {
	const plan: { [root: string]: { [path: string]: LayerRequestJson } } = {};
	for (const [path, layer] of Object.entries(request)) {
		if (layer.search !== undefined && layer.aggregate !== undefined)
			return Result.fail(
				`'${path}': search cannot be combined with aggregate; a read's total already counts its matches`
			);
		if (layer.fields !== undefined && layer.aggregate !== undefined)
			return Result.fail(
				`'${path}': aggregate answers measures, not rows, so it takes no fields; a read's total already counts its matches`
			);
		const segments = path.split('.');
		const [root] = segments;
		if (root === undefined) return Result.fail(`'${path}' is no model to read here`);
		const spec = Object.hasOwn(exposures, root) ? exposures[root] : undefined;
		if (spec === undefined || root === 'sys_run')
			return Result.fail(`'${root}' is no model to read here`);
		const query = request[root]?.query ?? 'default';
		const read = Object.hasOwn(spec.queries, query) ? spec.queries[query] : undefined;
		if (read === undefined)
			return Result.fail(
				`'${root}' declares no query '${query}'; it declares: ${Object.keys(spec.queries).join(', ')}`
			);
		if (!Object.hasOwn(read, path))
			return Result.fail(`'${path}' is no relation ${root}'s query '${query}' joins`);
		const layers = (plan[root] ??= {});
		for (let i = 1; i < segments.length; i++) layers[segments.slice(0, i).join('.')] ??= {};
		layers[path] = layer;
	}
	return Result.succeed(plan);
}
