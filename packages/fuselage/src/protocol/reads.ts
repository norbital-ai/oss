// Fuselage's reads beside the store's (`@norbital-ai/store`: read, get, aggregate, similar): history, a read request (one
// layer map over several roots), the transform's `after`, and the shell's agent and inbox reads; a declared (dynamic)
// read and a revision `get`; and the one decoder of a read call off the wire.
import { Effect, Predicate, Result, Schema } from 'effect';
import {
	aggregate,
	catalog_for,
	DEFAULT_QUERY,
	exposure_of,
	get as storeGet,
	query_fields,
	query_of,
	read as storeRead,
	semantic,
	similar,
	order,
	page,
	read_where,
	where,
	type Catalog,
	type ExposureInfo,
	type ListRead,
	type StoreError,
	type Pred,
	type ReadIR as StoreReadIR,
	type RelSelectIR,
	type SelectIR
} from '@norbital-ai/store';
import { FuselageError, from_store } from './errors.ts';
import { RunCause, RunState } from './shell-schemas.ts';
import type { Json } from '../decl/values.ts';
import type { ExposureSpec } from '../decl/model.ts';
import {
	After,
	decode_read_request,
	named_layers,
	plan_read_request,
	READ_LIMIT,
	type LayerRequestJson,
	type ReadLayersJson
} from './read-request.ts';

type Obj = { readonly [k: string]: unknown };
const invalid = (message: string) => FuselageError.make('invalid', 'decode', message);

/** `{ instant } | { revision } | { before }` of `history`. */
type HistoryAt =
	| { readonly _tag: 'Instant'; readonly instant: string }
	| { readonly _tag: 'Revision'; readonly revision: number }
	| { readonly _tag: 'Before'; readonly before: string };
/** Every read a crossing carries (wire discriminant `kind`): the store's, and Fuselage's own. */
export type ReadIR =
	| StoreReadIR
	| {
			readonly kind: 'history';
			readonly model: string;
			/** The query whose root fields each revision shows (`default` when absent). */
			readonly query?: string | undefined;
			readonly id: string;
			readonly at?: HistoryAt | undefined;
			readonly full?: true | undefined;
			readonly view?: true | undefined;
	  }
	/** A read request: each root's read, answered together in one crossing, the answer keyed by root; `one`: a named read, answered as its only root's. */
	| {
			readonly kind: 'request';
			readonly roots: readonly RequestRoot[];
			readonly one?: true | undefined;
	  }
	/** The agent panel's messages of one conversation in `seq` order. */
	| {
			readonly kind: 'transcript';
			readonly model: 'sys_message';
			readonly conversation: string;
			readonly access: 'writable' | 'thread' | 'automation' | 'inspecting';
			readonly from?: number | undefined;
	  }
	/** The shell inbox: own notices, with an optional caller-filtered open request list. */
	| {
			readonly kind: 'inbox';
			readonly model: 'sys_notification';
			readonly member: string;
			readonly requests?: true | undefined;
	  }
	/** The agent panel's conversation list: one member's own conversations, most recently active first. */
	| {
			readonly kind: 'conversations';
			readonly model: 'sys_conversation';
			readonly member: string;
			/** Native row fetch uses the same visibility and projection as the list. */
			readonly id?: string;
			/** Administrator inspection of all members' in-app sessions and other readable AI sessions. */
			readonly workspace?: true;
			/** Filter to one envoy's sessions (`sys_envoy.id`). */
			readonly envoy?: string;
			/** The archived conversations instead of the rest. */
			readonly archived?: boolean;
	  }
	/** The approval requests the caller may see, as their views, newest first. */
	| {
			readonly kind: 'approvals';
			readonly model: 'fus_approvals';
			readonly filter: ApprovalFilter;
	  }
	/** Automation runs as the caller may see them, newest first: one automation's, or one run by id. */
	| {
			readonly kind: 'runs';
			readonly model: 'sys_run';
			readonly limit: number;
			readonly automation?: string | undefined;
			readonly id?: string | undefined;
			/** Without each run's input, result and attempts: a list's columns. */
			readonly brief?: boolean | undefined;
			/** The wire's `where`: only the runs it matches count toward `limit`. */
			readonly match?: RunsWhere | undefined;
			/** The `next` of the page before. */
			readonly after?: string | undefined;
	  };
/** An approvals read's filter (`approvals.list`): open requests unless `all`, by model, records or request ids, the newest `limit` (200). */
export const ApprovalFilter = Schema.Struct({
	model: Schema.optional(Schema.String),
	records: Schema.optional(Schema.Array(Schema.String)),
	ids: Schema.optional(Schema.Array(Schema.String)),
	all: Schema.optional(Schema.Boolean),
	limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })))
});
export type ApprovalFilter = typeof ApprovalFilter.Type;
const InstantText = Schema.String.check(
	Schema.makeFilter((v) => !Number.isNaN(Date.parse(v)) || 'an ISO instant')
);
/**
 * A runs read's `where` (`ctx.runs.list({ where })`): equality on a run's `id`, `status`, `cause` or whole `input`,
 * and when it was due, every condition holding. An `input` condition matches only a run whose input the caller may read.
 */
export const RunsWhere = Schema.Struct({
	id: Schema.optionalKey(Schema.Struct({ eq: Schema.String })),
	status: Schema.optionalKey(Schema.Struct({ eq: RunState })),
	cause: Schema.optionalKey(Schema.Struct({ eq: RunCause })),
	due_at: Schema.optionalKey(
		Schema.Struct({ gte: Schema.optionalKey(InstantText), lt: Schema.optionalKey(InstantText) })
	),
	input: Schema.optionalKey(Schema.Struct({ eq: Schema.Json }))
});
export type RunsWhere = typeof RunsWhere.Type;
/** What a runs read takes: `ctx.runs.list`'s own (`automation`, `where`, `limit`, `after`), and the shell's one run by `id` and `brief` view. */
export const RunsRead = Schema.Struct({
	automation: Schema.optionalKey(Schema.String),
	where: Schema.optionalKey(RunsWhere),
	limit: Schema.optionalKey(Schema.Int),
	after: After,
	id: Schema.optionalKey(Schema.String),
	brief: Schema.optionalKey(Schema.Boolean)
});

/**
 * One root of a read request: its read (a page, an aggregate or a search), or with `as_of` the history fold of each
 * record its `where` pins, as a page of the `fields` asked for. `prospective`: `as_of: 'write'`, a page a write callback
 * reads as the act will leave it (only its bridge answers one). `approved`: `as_of: 'approved'`, the stored rows without
 * what still waits for approval.
 */
export type RequestRoot =
	| {
			readonly root: string;
			readonly read: ReadIR;
			readonly prospective?: true | undefined;
			readonly approved?: true | undefined;
			/** Un-limited 1-arg snapshot read: exceeding `READ_LIMIT` fails `too_large` instead of truncating. */
			readonly strict?: true | undefined;
	  }
	| {
			readonly root: string;
			readonly as_of: readonly Extract<ReadIR, { kind: 'history' }>[];
			readonly fields?: readonly string[] | undefined;
	  };

/** Each root's declared paths as `plan_read_request` checks them, from the catalog (the built-in layer's included). */
const declared = new WeakMap<Catalog, { readonly [root: string]: ExposureSpec }>();
const declarationsOf = (cat: Catalog) => {
	let out = declared.get(cat);
	if (out === undefined) {
		type Paths = { [path: string]: { fields: 'all' } };
		const paths: { [root: string]: Paths } = {};
		for (const root of cat.exposures.keys()) paths[root] = { [root]: { fields: 'all' } };
		for (const path of cat.layers.keys()) {
			const [root] = path.split('.', 1);
			const at = root === undefined ? undefined : paths[root];
			if (at !== undefined) at[path] = { fields: 'all' };
		}
		const named = (root: string): { [query: string]: Paths } =>
			Object.fromEntries(
				[...(cat.queries.get(root) ?? [])].map(([query, info]) => [
					query,
					Object.fromEntries(
						[root, ...info.layers.keys()].map((path) => [path, { fields: 'all' as const }])
					)
				])
			);
		out = Object.fromEntries(
			Object.entries(paths).map(([root, read]) => [
				root,
				{ queries: { default: read, ...named(root) } }
			])
		);
		declared.set(cat, out);
	}
	return out;
};
/** The ids a root `where` pins (`{ id: { eq } }` or `{ id: { in } }`): what an `as_of` read folds. */
function pinned(w: Json | undefined): readonly string[] | undefined {
	if (!Predicate.isObject(w) || Object.keys(w).length !== 1 || !Predicate.isObject(w['id']))
		return undefined;
	const { eq, in: list } = w['id'];
	if (typeof eq === 'string') return [eq];
	return Array.isArray(list) && list.every((x) => typeof x === 'string') ? list : undefined;
}
type RequestJson = { readonly [path: string]: LayerRequestJson };
/**
 * A read request scoped in three tiers, per path: the policy's (or author's) scope, a prefilter, then the caller's.
 * `where`s AND, `fields` intersect, `limit` is the smallest; any other option the later tier states wins, so no tier
 * widens one before it. ui's author scope composes the same way (`@norbital-ai/ui` `compose`).
 */
export function compose(
	policy: RequestJson,
	prefilter: RequestJson,
	user: RequestJson
): RequestJson {
	const paths = new Set([...Object.keys(policy), ...Object.keys(prefilter), ...Object.keys(user)]);
	return Object.fromEntries(
		[...paths].map((path): [string, LayerRequestJson] => {
			const tiers = [policy[path], prefilter[path], user[path]].flatMap((t) =>
				t === undefined ? [] : [t]
			);
			const wheres = tiers.flatMap((t) => (t.where === undefined ? [] : [t.where]));
			const [firstWhere] = wheres;
			const fields = tiers.flatMap((t) => (t.fields === undefined ? [] : [t.fields]));
			const limits = tiers.flatMap((t) => (t.limit === undefined ? [] : [t.limit]));
			const merged = tiers.reduce((a: LayerRequestJson, t) => ({ ...a, ...t }), {});
			const { where: _w, fields: _f, limit: _l, ...rest } = merged;
			return [
				path,
				{
					...rest,
					...(firstWhere === undefined
						? {}
						: { where: wheres.length === 1 ? firstWhere : { and: wheres } }),
					...(fields.length === 0
						? {}
						: { fields: fields.reduce((a, b) => a.filter((f) => b.includes(f))) }),
					...(limits.length === 0 ? {} : { limit: Math.min(...limits) })
				}
			];
		})
	);
}
/** A store normalizer's refusal as Fuselage's. */
const store = <A>(effect: Effect.Effect<A, StoreError>): Effect.Effect<A, FuselageError> =>
	Effect.mapError(effect, from_store);
/**
 * A `where` at level `c` filters on its own fields and crosses only the relations its query joins, for every reader:
 * the workspace's reads too, though they compile unscoped.
 */
const declared_hops = (
	cat: Catalog,
	c: ExposureInfo,
	p: Pred
): Effect.Effect<void, FuselageError> =>
	Effect.gen(function* () {
		switch (p.t) {
			case 'and':
			case 'or':
				for (const of of p.of) yield* declared_hops(cat, c, of);
				return;
			case 'not':
				return yield* declared_hops(cat, c, p.of);
			case 'each':
			case 'arm':
				return yield* declared_hops(cat, c, p.pred);
			case 'one':
			case 'many':
			case 'count':
			case 'agg': {
				const next = cat.layers.get(`${c.path}.${p.rel}`) ?? cat.exposures.get(p.target);
				if ((c.relations !== 'all' && !c.relations.has(p.rel)) || next === undefined)
					return yield* invalid(
						`'${c.path}' joins no '${p.rel}': a where filters on its own fields and crosses only the relations its query joins`
					);
				if (p.t === 'one' || p.t === 'many') yield* declared_hops(cat, next, p.pred);
				return;
			}
			default:
				return;
		}
	});
/**
 * The layers a named read stands for, by the queries `cat` declares. A row still being written has none of the values the
 * database works out for it (a number, a roll-up, a computed field), so an `as_of: 'write'` read leaves them out.
 */
export const declared_layers = (
	cat: Catalog,
	model: string,
	read: unknown
): Result.Result<ReadLayersJson, string> =>
	Result.map(query_layers(cat, model, read), (layers) => {
		const root = layers[model];
		if (root?.as_of !== 'write' || root.fields === undefined) return layers;
		const of = cat.models.get(model)?.fields;
		const stored = (name: string) => {
			const field = of?.get(name);
			return field?.derived !== true && field?.computed !== true;
		};
		return { ...layers, [model]: { ...root, fields: root.fields.filter(stored) } };
	});
const query_layers = (cat: Catalog, model: string, read: unknown) =>
	named_layers(
		model,
		read,
		cat.exposures.has(model) ? [DEFAULT_QUERY, ...(cat.queries.get(model)?.keys() ?? [])] : [],
		(name) => {
			const query = query_of(cat, model, name);
			return query === undefined
				? undefined
				: new Map([
						[model, query_fields(query.root)],
						...[...query.layers].map(([path, level]) => [path, query_fields(level)] as const)
					]);
		}
	);
/** A named read (`query.<model>({ name, … })`): the query's fields and joins, less what it omits, of the rows it asks for. */
export const named = Effect.fn('Fuselage.read.named')(function* (
	cat: Catalog,
	model: string,
	json: Json | undefined
): Effect.fn.Return<ReadIR, FuselageError> {
	const layers = declared_layers(cat, model, json);
	if (Result.isFailure(layers)) return yield* invalid(layers.failure);
	const { roots } = yield* lowered(cat, layers.success);
	return { kind: 'request', roots, one: true };
});
/** A layer map (`view({ ... })`), the shape the kit's own views read in. */
export const request = Effect.fn('Fuselage.read.request')(function* (
	base: Catalog,
	json: Json | undefined
): Effect.fn.Return<ReadIR, FuselageError> {
	const decoded = decode_read_request(json);
	if (Result.isFailure(decoded)) return yield* invalid(decoded.failure);
	return yield* lowered(base, decoded.success);
});
/**
 * Query layers as one IR: their paths checked against the declarations, each root
 * lowered with its named layers nested (a ref layer replaces its FK with the row or `null`, a many-layer lists or
 * measures its rows per parent row). A list with no `limit` answers every row or is refused past `READ_LIMIT`
 * (`too_large`), a root and a layer alike; authority is the reader's scope, per path.
 */
const lowered = Effect.fnUntraced(function* (
	base: Catalog,
	asked: ReadLayersJson
): Effect.fn.Return<Extract<ReadIR, { kind: 'request' }>, FuselageError> {
	const plan = plan_read_request(asked, declarationsOf(base));
	if (Result.isFailure(plan)) return yield* invalid(plan.failure);
	const roots = yield* Effect.forEach(Object.entries(plan.success), ([root, layers]) =>
		Effect.gen(function* (): Effect.fn.Return<RequestRoot, FuselageError> {
			const top = layers[root];
			if (top === undefined) return yield* invalid(`'${root}' is no model to read here`);
			// the root's query: its fields and layers replace the default ones for this root's reads
			const cat = yield* store(catalog_for(base, root, top.query));
			const query = top.query === undefined ? {} : { query: top.query };
			const below = Object.keys(layers).filter((path) => path !== root);
			const only = (what: string) =>
				below.length > 0
					? Effect.fail(
							invalid(
								`'${root}': ${what} names no layers (${below.join(', ')}); remove those keys from this read, or read the layers in a separate read without aggregate/as_of`
							)
						)
					: Effect.void;
			/** A level's `where`, its hops checked against the layers `path` declares. */
			const checked = Effect.fnUntraced(function* (path: string, model: string, json: Json) {
				const w = yield* store(
					path === root ? read_where(cat, model, json) : where(cat, model, json)
				);
				const c = cat.layers.get(path) ?? cat.exposures.get(path);
				if (c === undefined) return yield* invalid(`'${path}' is no relation this query joins`);
				yield* declared_hops(cat, c, w);
				return w;
			});
			const rootWhere = top.where === undefined ? undefined : yield* checked(root, root, top.where);
			const layerWhere = Effect.fnUntraced(function* (
				path: string,
				model: string,
				layer: LayerRequestJson
			): Effect.fn.Return<Pred | undefined, FuselageError> {
				const w = layer.where === undefined ? undefined : yield* checked(path, model, layer.where);
				const text: Pred | undefined =
					typeof layer.search === 'string' && layer.search !== ''
						? { t: 'search', text: layer.search }
						: undefined;
				return w === undefined ? text : text === undefined ? w : { t: 'and', of: [w, text] };
			});
			const sub = (path: string, model: string): Effect.Effect<SelectIR, FuselageError> =>
				Effect.gen(function* (): Effect.fn.Return<SelectIR, FuselageError> {
					const fields = layers[path]?.fields;
					const info = cat.models.get(model);
					const relations: { [rel: string]: RelSelectIR } = {};
					for (const child of below.filter((p) => p.slice(0, p.lastIndexOf('.')) === path)) {
						const rel = child.slice(child.lastIndexOf('.') + 1),
							layer = layers[child];
						if (layer === undefined)
							return yield* invalid(`'${child}' is no relation this query joins`);
						const one = info?.one.get(rel),
							many = info?.many.get(rel);
						const target = one?.targets[0] ?? many?.child;
						if (target === undefined)
							return yield* invalid(`'${child}' is no relation of ${model}`);
						const filter = yield* layerWhere(child, target, layer);
						if (one !== undefined) {
							if (layer.aggregate !== undefined)
								return yield* invalid(`'${child}' is a ref layer: it takes no aggregate`);
							relations[rel] = {
								target,
								many: false,
								select: yield* sub(child, target),
								...(filter === undefined ? {} : { where: filter })
							};
							continue;
						}
						// no `limit`: every row of each parent, refused past the cap (`too_large`), never cut
						const paged = layer.limit === undefined ? { all: true } : { limit: layer.limit };
						const measured =
							layer.aggregate === undefined
								? undefined
								: yield* store(
										aggregate(cat, target, {
											...layer.aggregate,
											...(layer.aggregate.by === undefined ? {} : paged)
										})
									);
						const childSelect = yield* sub(child, target);
						const childPage = yield* store(page(paged));
						relations[rel] =
							measured?.kind === 'aggregate'
								? {
										target,
										many: true,
										select: childSelect,
										page: childPage,
										...(filter === undefined ? {} : { where: filter }),
										aggregate: {
											by: measured.by,
											...(measured.count === undefined ? {} : { count: measured.count }),
											...(measured.sum === undefined ? {} : { sum: measured.sum }),
											...(measured.avg === undefined ? {} : { avg: measured.avg }),
											...(measured.min === undefined ? {} : { min: measured.min }),
											...(measured.max === undefined ? {} : { max: measured.max })
										}
									}
								: {
										target,
										many: true,
										select: childSelect,
										page: childPage,
										...(filter === undefined ? {} : { where: filter }),
										...(layer.order_by === undefined
											? {}
											: { order: yield* store(order(layer.order_by, cat, target)) })
									};
					}
					// `{}` reads every field the layer exposes
					return fields === undefined
						? { fields: null, whole: true, relations }
						: { fields: ['id', ...fields], relations };
				});
			const asOf = top.as_of;
			if (asOf === 'write') {
				yield* only("an as_of 'write' read");
				if (top.aggregate !== undefined || Predicate.isObject(top.search))
					return yield* invalid(`'${root}': as_of 'write' reads a page of rows`);
			} else if (asOf === 'approved') {
				if (Predicate.isObject(top.search))
					return yield* invalid(`'${root}': as_of 'approved' reads a page of rows or an aggregate`);
			} else if (asOf !== undefined) {
				yield* only('an as_of read');
				const ids = pinned(top.where);
				if (ids === undefined)
					return yield* invalid(
						`'${root}': as_of folds the records its where pins: { id: { eq } } or { id: { in } }`
					);
				// ponytail: an as_of read folds pinned ids, root fields only; fold a whole page when a view needs it
				return {
					root,
					as_of: ids.map((id) => ({
						kind: 'history',
						model: root,
						...query,
						id,
						at: { _tag: 'Instant', instant: asOf },
						full: true
					})),
					...(top.fields === undefined ? {} : { fields: top.fields })
				};
			}
			if (top.aggregate !== undefined) {
				yield* only('an aggregate root');
				const { by } = top.aggregate;
				return {
					root,
					read: {
						...(yield* store(
							aggregate(cat, root, {
								...top.aggregate,
								...(top.where === undefined ? {} : { where: top.where }),
								...(by === undefined ? {} : { limit: top.limit ?? READ_LIMIT }),
								...(by === undefined || top.after === undefined ? {} : { after: top.after })
							})
						)),
						...query
					},
					...(asOf === 'approved' ? { approved: true as const } : {})
				};
			}
			const select = yield* sub(root, root);
			const limit = top.limit ?? READ_LIMIT;
			if (Predicate.isObject(top.search)) {
				const entries = Object.entries(top.search);
				const [index, input] = entries[0] ?? [];
				if (entries.length !== 1 || index === undefined || input === undefined)
					return yield* invalid(`'${root}': search names one index: { <index>: input }`);
				const options = { ...(top.where === undefined ? {} : { where: top.where }), limit };
				const ir = yield* store(
					index === 'semantic'
						? semantic(cat, root, { ...options, to: input })
						: similar(cat, root, index, input, options)
				);
				return { root, read: { ...ir, select, ...query } };
			}
			const listed: ListRead = {
				kind: 'read',
				model: root,
				...query,
				select,
				page: yield* store(
					page({ limit, ...(top.after === undefined ? {} : { after: top.after }) })
				),
				// the first page counts every row the read matches (`total`), in the same statement; a later page's rows are
				// the same scope and filter after its cursor, so it keeps the count it started from and counts nothing
				...(top.after === undefined ? { total: true as const } : {}),
				...(rootWhere === undefined ? {} : { where: rootWhere }),
				...(top.order_by === undefined
					? {}
					: { order: yield* store(order(top.order_by, cat, root)) }),
				...(typeof top.search === 'string' && top.search !== '' ? { search: top.search } : {})
			};
			const strict = top.limit === undefined && top.after === undefined;
			return {
				root,
				read: listed,
				...(asOf === 'write' ? { prospective: true as const } : {}),
				...(asOf === 'approved' ? { approved: true as const } : {}),
				...(strict ? { strict: true as const } : {})
			};
		})
	);
	return { kind: 'request', roots };
});

/** The engine's own paged read (never off the wire), with `limit`/`after` or `all`. */
export const read = (cat: Catalog, model: string, q: Obj): Effect.Effect<ReadIR, FuselageError> =>
	store(storeRead(cat, model, q));
/** `get(model, id, { select?, revision? })`; a revision get is the history fold, not a table read. */
export const get = Effect.fn('Fuselage.read.get')(function* (
	cat: Catalog,
	model: string,
	id: string,
	q: Obj = {}
): Effect.fn.Return<ReadIR, FuselageError> {
	if (q.revision === undefined) return yield* store(storeGet(cat, model, id, q));
	yield* store(exposure_of(cat, model));
	// ponytail: `select` does not narrow a revision get
	if (typeof q.revision !== 'number' || !Number.isInteger(q.revision))
		return yield* invalid('revision is an integer');
	return {
		kind: 'history',
		model,
		id,
		at: { _tag: 'Revision', revision: q.revision },
		full: true
	};
});

const HistoryPoint = Schema.Union([
	Schema.Struct({ instant: Schema.String }),
	Schema.Struct({ revision: Schema.Number }),
	Schema.Struct({ before: Schema.String })
]);
const historyOptions = Schema.decodeUnknownEffect(
	Schema.Struct({
		at: Schema.optionalKey(HistoryPoint),
		name: Schema.optionalKey(Schema.String),
		view: Schema.optionalKey(Schema.Literal(true))
	}),
	{ onExcessProperty: 'error' }
);
function history_at(
	at: typeof HistoryPoint.Type
): NonNullable<Extract<ReadIR, { kind: 'history' }>['at']> {
	if ('instant' in at) return { _tag: 'Instant', instant: at.instant };
	if ('revision' in at) return { _tag: 'Revision', revision: at.revision };
	return { _tag: 'Before', before: at.before };
}
/** One boundary for read calls; helpers above normalize already-known parts of a read or grant. */
export const decodeRead = Effect.fn('Fuselage.read.decode')(function* (
	cat: Catalog,
	member: string,
	args: readonly Json[]
): Effect.fn.Return<ReadIR, FuselageError> {
	const model = String(args[0]),
		[, a, b, d] = args;
	const object = (value: Json | undefined): Obj => (Predicate.isObject(value) ? value : {});
	switch (member.replace(/^db\./, '')) {
		case 'read':
			return yield* read(cat, model, object(a));
		case 'get':
			return yield* get(cat, model, String(a), object(b));
		case 'aggregate': {
			// `query` names the reader's view, as a request root's does
			const { query, ...options } = object(a);
			return typeof query === 'string'
				? {
						...(yield* store(
							aggregate(yield* store(catalog_for(cat, model, query)), model, options)
						)),
						query
					}
				: yield* store(aggregate(cat, model, options));
		}
		case 'similar':
			return yield* store(
				a !== null && typeof a === 'object'
					? semantic(cat, model, object(a))
					: similar(cat, model, String(a), b ?? null, object(d))
			);
		case 'history': {
			const options = yield* historyOptions(b === undefined ? {} : b).pipe(
				Effect.mapError((error) => invalid(error.message))
			);
			return {
				kind: 'history',
				model,
				id: String(a),
				...(options.view === true ? { view: true } : {}),
				...(options.at == null ? {} : { at: history_at(options.at) }),
				...(options.name === undefined ? {} : { query: options.name })
			};
		}
		case 'query':
			return yield* named(cat, model, a);
		case 'view':
			return yield* request(cat, args[0]);
		default:
			return yield* invalid(`'${member}' is not a read`);
	}
});
