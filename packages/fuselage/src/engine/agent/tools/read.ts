// `read`: the caller's own reads as one request over models, relations and totals.
import * as EffectArray from 'effect/Array';
import { is_plain_date } from '@norbital-ai/store/kind';
import { Effect, Result, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { READ_LIMIT, type ReadRequestJson } from '../../../protocol/read-request.ts';
import type { ReadIR } from '../../../protocol/reads.ts';
import { actorVarsOf } from '../../access/authority.ts';
import type { EngineError } from '../../errors.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { lower_read } from '../../query/engine.ts';
import { midnight } from '../../query/eval.ts';
import { bindingsAt } from '../../query/reader.ts';
import { materializeEach } from '../../runs/time.ts';
import type { InferTool, ToolAnswer } from '../ai.ts';
import { given, isObj } from '../json.ts';
import { currencyOf } from './catalogue.ts';
import { HOLDS } from './ledger-rows.ts';
import { recordsTool } from './definitions.ts';
import { before, err, guard, ok, readPaths } from './helpers.ts';
import { apart, filteredApart, filteredBeyond, linkedFrom, recordsAt, rowsAt, type Beyond } from './reach.ts';
import { addedUp, groupedThrough } from './grouped.ts';
import { ReadInput, ReadOptions, type ReadToolContext } from './types.ts';

export const readAs = (x: ReadToolContext) => (ir: ReadIR) =>
	x.engine
		.read([ir], { as: 'caller', authority: x.authority }, x.bindings)
		.pipe(Effect.map(([got]) => got ?? null));

export const StoredReadBack = Schema.Record(
	Schema.String,
	Schema.Struct({
		rows: Schema.Array(
			Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
				Schema.Record(Schema.String, Schema.Json)
			])
		)
	})
);

/** Rows the caller reads, by a request the engine itself makes. */
export const readStored = (x: ReadToolContext, request: { readonly [model: string]: Json }) =>
	lower_read(x.engine.manifest, 'query', [request]).pipe(
		Effect.mapError(undecoded),
		Effect.flatMap(readAs(x)),
		Effect.flatMap((rows) => Effect.mapError(Schema.decodeUnknownEffect(StoredReadBack)(rows), undecoded))
	);
const undecoded = (cause: unknown) => FuselageError.make('internal', 'decode', 'Could not decode this read.', cause);

const MEASURES = ['sum', 'avg', 'min', 'max'] as const;

const texts = (value: unknown): readonly string[] =>
	Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];

/** The model `links` lead to from `model`, one after the other; none past a link that holds several models. */
const linkedModel = (m: EngineManifest, model: string, links: readonly string[]) =>
	links.reduce<string | undefined>((at, link) => {
		const to = layered(m).relationships[`${at}.${link}`]?.to;
		return typeof to === 'string' ? to : undefined;
	}, model);

/** Whether `where` holds the field at `path` (its links, then itself) to one value on every row. */
const heldToOne = (where: unknown, path: readonly string[]): boolean => {
	if (!isObj(where)) return false;
	const [key = '', ...rest] = path,
		at = where[key];
	if ([where['and']].flat().some((each) => heldToOne(each, path))) return true;
	return isObj(at) && (rest.length === 0 ? typeof at['eq'] === 'string' : heldToOne(at['is'], rest));
};

/** A measure that may add unlike amounts: the currency its rows name, and how to group it. */
type Mixed = {
	readonly key: string;
	readonly message: string;
	readonly measure: (typeof MEASURES)[number];
	readonly money: string;
};
/** Why `measure` over `path` adds unlike amounts, said with how to group it; `undefined` when it does not. */
const mixedMeasure = (
	m: EngineManifest,
	model: string,
	where: unknown,
	by: ReadonlySet<string>,
	measure: (typeof MEASURES)[number],
	path: string
): Mixed | undefined => {
	const links = path.split('.'),
		field = links.pop() ?? '',
		at = linkedModel(m, model, links),
		currency = at === undefined ? undefined : currencyOf(m, at, field);
	if (currency === undefined || !('field' in currency)) return undefined;
	const key = [...links, currency.field].join('.');
	return by.has(key) || heldToOne(where, [...links, currency.field])
		? undefined
		: {
				key,
				measure,
				money: path,
				message: `'${path}' is money in each row's own currency ('${key}'): a ${measure} across currencies adds unlike amounts. Group it by that currency: aggregate: { ${measure}: ['${path}'], by: ['${key}'] }.`
			};
};

type JsonObject = { readonly [key: string]: Json };
/** Each node of a read request under its path, an outer one before those it nests. */
const nodesOf = (
	path: string,
	node: unknown
): readonly { readonly path: string; readonly node: { readonly [key: string]: Json } }[] => {
	if (!isObj(node)) return [];
	const nested = Object.entries(node).filter(([key]) => !Object.hasOwn(ReadOptions.fields, key));
	return [{ path, node }, ...nested.flatMap(([key, child]) => nodesOf(`${path}.${key}`, child))];
};

/**
 * A money measure (sum, avg, min, max) over rows that each name their own currency adds unlike amounts unless the
 * aggregate groups by that currency field or `where` holds the rows to one currency: each such in a read request.
 */
const mixedCurrency = (
	m: EngineManifest,
	request: Readonly<Record<string, unknown>>
): readonly (Mixed & { readonly path: string; readonly where: Json | undefined; readonly output: Json | undefined })[] =>
	Object.entries(request)
		.flatMap(([root, node]) => nodesOf(root, node))
		.flatMap(({ path, node: { aggregate, where, output } }) => {
			if (!isObj(aggregate)) return [];
			// (what no layer joins is a read of its own, checked when that one is made)
			const model = path.includes('.') ? layers(m)[before(path, '.')]?.[path] : path;
			if (model === undefined) return [];
			const by = new Set(texts([aggregate['by']].flat()));
			return MEASURES.flatMap((measure) =>
				texts(aggregate[measure]).flatMap((money) => {
					const mixed = mixedMeasure(m, model, where, by, measure, money);
					return mixed === undefined ? [] : [{ ...mixed, path, where, output }];
				})
			);
		});

type VarsAt = Parameters<typeof materializeEach>[1];
/** `node` with the values its filters name (`now`, the actor) in place, at every layer. */
const materialized = (node: Json, at: VarsAt): Result.Result<Json, FuselageError> =>
	isObj(node)
		? Result.all(
				Object.fromEntries(
					Object.entries<Json>(node).map(([key, value]) => [key, materializedKey(key, value, at)] as const)
				)
			)
		: Result.succeed(node);
const materializedKey = (key: string, value: Json, at: VarsAt): Result.Result<Json, FuselageError> => {
	if (key === 'where' && isObj(value)) return materializeEach(value, at);
	return Object.hasOwn(ReadOptions.fields, key) ? Result.succeed(value) : materialized(value, at);
};

/** The rows of every root in `request`, read at once as the actor. */
const answerOf = (x: ReadToolContext, request: ReadRequestJson) => {
	const at = { ...x.bindings, actor: actorVarsOf(x.authority) };
	const roots = Object.entries(request).map(([root, node]) => [root, materialized(node, at)] as const);
	return Effect.fromResult(Result.all(Object.fromEntries(roots))).pipe(
		Effect.flatMap((lowered) => lower_read(x.engine.manifest, 'query', [lowered])),
		Effect.flatMap(readAs(x))
	);
};

const isInvalid = (failure: EngineError): failure is FuselageError =>
	failure instanceof FuselageError && failure.code === 'invalid';

/** Why a request was refused: of several roots, each one's own refusal, since the engine stops at the first. */
const refusalsOf = (x: ReadToolContext, request: ReadRequestJson, failure: FuselageError) => {
	const byRoot = Map.groupBy(Object.entries(request), ([path]) => before(path, '.'));
	if (byRoot.size < 2) return Effect.succeed([failure.message]);
	return Effect.forEach([...byRoot.values()], (part) =>
		answerOf(x, Object.fromEntries(part)).pipe(
			Effect.match({
				onSuccess: () => [],
				onFailure: (cause) => (cause instanceof FuselageError ? [cause.message] : [])
			})
		)
	).pipe(Effect.map((each) => each.flat()));
};

/** An answer, or why the actor has none. */
type Answered = Result.Result<Json, string>;

/** The keys of a filter that say how, not what: what they hold is of the rows they stand on. */
const JOINS_FILTERS: ReadonlySet<string> = new Set(['and', 'or', 'not', 'is', 'some', 'none', 'every']);
/** The times every row has. */
const WRITTEN_AT: ReadonlySet<string> = new Set(['created_at', 'updated_at']);
/** The day after `date`. */
const dayAfter = (date: string): string => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
/** What a time is held to, where a filter names a day for it: that whole day in the workspace's zone. */
const wholeDay = (held: Json, tz: string): Json => {
	const asked = isObj(held) ? held : { eq: held },
		said: [string, Json][] = Object.entries(asked).flatMap(([op, value]): [string, Json][] => {
			// (the last day a date can say has no day after it)
			if (typeof value !== 'string' || !is_plain_date(value) || !is_plain_date(dayAfter(value))) return [[op, value]];
			const from = midnight(value, tz),
				to = midnight(dayAfter(value), tz);
			if (op === 'eq') return [['gte', from], ['lt', to]];
			if (op === 'gte' || op === 'lt') return [[op, from]];
			return op === 'gt' ? [['gte', to]] : op === 'lte' ? [['lt', to]] : [[op, value]];
		});
	// (two bounds of one side stay as they were written, and are refused)
	return new Set(said.map(([op]) => op)).size === said.length ? Object.fromEntries(said) : held;
};
/**
 * What a period is held to, where a filter names days for one of instants, each its first moment in the workspace's zone (a
 * span of one day that whole day), or instants for one of days, each the day it falls on.
 */
const spanMeant = (held: Json, of: 'date' | 'instant', tz: string): Json => {
	if (!isObj(held)) return held;
	const isDay = (value: Json | undefined): value is string => typeof value === 'string' && is_plain_date(value),
		dayOf = (value: Json): Json =>
			typeof value === 'string' && !isDay(value) && !Number.isNaN(Date.parse(value)) ? bindingsAt(Date.parse(value), tz).today : value,
		[first, last] = of === 'date' ? ['from', 'to'] : ['start', 'end'];
	return Object.fromEntries(
		Object.entries(held).map(([op, value]): [string, Json] => {
			if (op === 'contains') {
				if (of === 'date') return [op, dayOf(value)];
				return isDay(value) ? ['overlaps', { start: midnight(value, tz), end: midnight(dayAfter(value), tz) }] : [op, value];
			}
			if (!isObj(value)) return [op, value];
			const { from, to, start = from, end = to, ...rest } = value;
			if (Object.keys(rest).length > 0 || start === undefined || end === undefined) return [op, value];
			if (of === 'date') return [op, { [first]: dayOf(start), [last]: dayOf(end) }];
			const until = isDay(start) && isDay(end) && end <= start ? dayAfter(start) : end;
			return [op, { [first]: isDay(start) ? midnight(start, tz) : start, [last]: isDay(until) ? midnight(until, tz) : until }];
		})
	);
};
/** What a list is held to, where a filter names one value for it: it holds that one. */
const oneOfList = (held: Json): Json => {
	if (!isObj(held)) return held === null || Array.isArray(held) ? held : { has: held };
	const { eq, ...rest } = held;
	return eq === undefined || eq === null || typeof eq === 'object' || 'has' in rest ? held : { ...rest, has: eq };
};
/** What a field is held to, where a filter names several values for it, bare or as `{ eq }`: any of them. */
const anyOfThese = (held: Json): Json => {
	if (!Array.isArray(held)) return held;
	const each = held.map((one: Json) => (isObj(one) && Object.keys(one).length === 1 && one['eq'] !== undefined ? one['eq'] : one));
	return each.every((one) => typeof one === 'string' || typeof one === 'number') ? { in: each } : held;
};
/** What a link is compared by, as the id it holds. */
const LINK_HELD: ReadonlySet<string> = new Set(['eq', 'ne', 'in', 'not_in', 'is_null']);
/** `where`, a filter of the rows of `model`, with a day it names for a time, one value for a list, or several for one, as the engine takes them. */
const valuesMeant = (m: EngineManifest, model: string | undefined, where: Json, tz: string): Json => {
	if (model === undefined) return where;
	if (Array.isArray(where)) return where.map((one: Json) => valuesMeant(m, model, one, tz));
	if (!isObj(where)) return where;
	return Object.fromEntries(
		Object.entries(where).map(([key, value]) => {
			if (JOINS_FILTERS.has(key)) return [key, valuesMeant(m, model, value, tz)];
			const field = layered(m).models[model]?.fields[key];
			if (WRITTEN_AT.has(key) || (field?.kind === 'instant' && field.many !== true)) return [key, wholeDay(value, tz)];
			if (field?.kind === 'period' && field.many !== true) return [key, spanMeant(value, field.of ?? 'date', tz)];
			if (field?.many === true) return [key, oneOfList(value)];
			const linked = linkedModel(m, model, [key]),
				through = isObj(value) && Object.keys(value).length === 1 ? value['is'] : undefined;
			// (`{ is: { is_null: true } }`: what the link itself is held to)
			if (linked !== undefined && isObj(through) && Object.keys(through).length > 0 && Object.keys(through).every((one) => LINK_HELD.has(one) && layered(m).models[linked]?.fields[one] === undefined))
				return [key, through];
			// (`in` and the like stand under a link too, each with a list of its own)
			return [key, valuesMeant(m, linked, field === undefined && linked === undefined ? value : anyOfThese(value), tz)];
		})
	);
};

/** Those that hold a whole filter of the rows a relation lists. */
const OF_MANY: ReadonlySet<string> = new Set(['some', 'none', 'every']);
/** `where`, a whole filter of the rows the layer `path` lists: by the ids the actor's own read finds, where it names what the layer does not offer. */
const listHeld = Effect.fnUntraced(function* (
	x: ReadToolContext,
	path: string,
	output: string,
	where: Json,
	at: { readonly as_of?: Json }
): Effect.fn.Return<Answered, EngineError> {
	const own = filteredBeyond(x.engine.manifest, x.authority, path, output, where);
	return own === undefined
		? yield* linksHeld(x, path, output, where, at)
		: Result.map(yield* idsWhere(x, own, where, at), (ids) => ({ id: { in: ids } }));
});
/**
 * `where`, a filter of the rows at `path`, with each relation filtered by what its layer does not offer held to the ids of
 * the records the actor's own read finds.
 */
const linksHeld: (
	x: ReadToolContext,
	path: string,
	output: string,
	where: Json,
	at: { readonly as_of?: Json }
) => Effect.Effect<Answered, EngineError> = Effect.fnUntraced(function* (x, path, output, where, at) {
	if (Array.isArray(where))
		return Result.all(yield* Effect.forEach(where, (one: Json) => linksHeld(x, path, output, one, at)));
	if (!isObj(where)) return Result.succeed(where);
	const held: [string, Json][] = [],
		counted: Json[] = [];
	for (const [key, value] of Object.entries(where)) {
		if (isObj(value) && value['name'] !== undefined) {
			const files = yield* filesNamed(x, path, output, key, value['name'], at);
			if (files !== undefined) {
				if (Result.isFailure(files)) return Result.fail(files.failure);
				const { name: _name, ...rest } = value;
				counted.push(files.success, ...(Object.keys(rest).length === 0 ? [] : [{ [key]: rest }]));
				continue;
			}
		}
		const linking = JOINS_FILTERS.has(key) || !isObj(value) ? undefined : linkedFrom(x.engine.manifest, x.authority, path, output, key);
		if (linking !== undefined && isObj(value)) {
			const rows = yield* countHeld(x, linking, value, at);
			if (Result.isFailure(rows)) return Result.fail(rows.failure);
			counted.push(...rows.success);
			continue;
		}
		const is = isObj(value) ? value['is'] : undefined,
			own = is === undefined ? undefined : filteredApart(x.engine.manifest, x.authority, path, output, key, is);
		const below: Answered =
			own === undefined || is === undefined
				? yield* (OF_MANY.has(key) ? listHeld : linksHeld)(x, JOINS_FILTERS.has(key) ? path : `${path}.${key}`, output, value, at)
				: Result.map(yield* idsWhere(x, own, is, at), (ids) => ({ in: ids }));
		if (Result.isFailure(below)) return below;
		held.push([key, below.success]);
	}
	const own = Object.fromEntries(held);
	if (counted.length === 0) return Result.succeed(own);
	// (an empty filter stands nowhere but alone)
	return Result.succeed({ and: [...(held.length === 0 ? [] : [own]), ...counted] });
});

/** The ids of the rows of `answer` at `at`. */
const idsAt = (answer: Json, at: readonly string[]): readonly string[] => {
	const ids: string[] = [];
	rowsAt(answer, at, (row) => {
		if (typeof row['id'] === 'string') ids.push(row['id']);
		return row;
	});
	return ids;
};
/** The rows `answer` gives of `model`. */
const rowsIn = (answer: Json, model: string): readonly JsonObject[] => {
	const page = isObj(answer) ? answer[model] : undefined,
		rows = isObj(page) ? page['rows'] : undefined;
	return Array.isArray(rows) ? rows.filter(isObj) : [];
};

/** The ids of the records of `model` the actor reads that match `where`. */
const idsWhere = Effect.fnUntraced(function* (
	x: ReadToolContext,
	{ model, output }: { readonly model: string; readonly output: string },
	where: Json,
	at: { readonly as_of?: Json }
): Effect.fn.Return<Result.Result<readonly string[], string>, EngineError> {
	const got: Answered = yield* readRequest(x, { [model]: { output, fields: ['id'], where, limit: READ_LIMIT, ...at } });
	if (Result.isFailure(got)) return Result.fail(got.failure);
	const ids = idsAt(got.success, [model, 'rows']);
	return ids.length < READ_LIMIT
		? Result.succeed(ids)
		: Result.fail(`${READ_LIMIT} or more ${model} rows match: filter them more narrowly, or read from ${model} itself.`);
});

/** Rows by the name of the file they hold at `field`, as a filter by id; `undefined` where that is no file. */
const filesNamed = Effect.fnUntraced(function* (
	x: ReadToolContext,
	path: string,
	output: string,
	field: string,
	named: Json,
	at: { readonly as_of?: Json }
): Effect.fn.Return<Result.Result<Json, string> | undefined, EngineError> {
	const [root = '', ...links] = path.split('.'),
		model = linkedModel(x.engine.manifest, root, links);
	if (model === undefined || layered(x.engine.manifest).models[model]?.fields[field]?.kind !== 'file') return undefined;
	const got: Answered = yield* readRequest(x, {
		[model]: { output: links.length === 0 ? output : 'default', fields: ['id', field], where: { [field]: { is_null: false } }, limit: READ_LIMIT, ...at }
	});
	if (Result.isFailure(got)) return Result.fail(got.failure);
	const rows = rowsIn(got.success, model);
	if (rows.length >= READ_LIMIT) return Result.fail(`${READ_LIMIT} or more ${model} rows hold a ${field}: read them a page at a time, and compare its name in the script.`);
	const asked = isObj(named) ? named : { eq: named },
		wrong = Object.keys(asked).find((op) => HOLDS[op] === undefined);
	if (wrong !== undefined) return Result.fail(`a file's name is held by eq, ne, in and like, not '${wrong}'.`);
	const fits = (file: Json) => isObj(file) && Object.entries(asked).every(([op, to]) => HOLDS[op]?.(file['name'] ?? null, to) === true),
		ids = rows.filter((row) => [row[field] ?? []].flat().some(fits)).flatMap(({ id }) => id ?? []);
	return Result.succeed({ id: { in: ids } });
});

const COMPARED: { readonly [op: string]: (count: number, to: number) => boolean } = {
	eq: (count, to) => count === to,
	ne: (count, to) => count !== to,
	lt: (count, to) => count < to,
	lte: (count, to) => count <= to,
	gt: (count, to) => count > to,
	gte: (count, to) => count >= to
};
/**
 * A filter by the rows of `model` that link `by` one field, as filters by id: the actor's own read counts those that match
 * for each record they link. A record no row links counts none.
 */
const countHeld = Effect.fnUntraced(function* (
	x: ReadToolContext,
	{ model, output, by }: { readonly model: string; readonly output: string; readonly by: string },
	asked: JsonObject,
	at: { readonly as_of?: Json }
): Effect.fn.Return<Result.Result<readonly Json[], string>, EngineError> {
	const held: Json[] = [];
	for (const [key, value] of Object.entries(asked)) {
		const bounds = key === 'count' ? (isObj(value) ? value : { eq: value }) : key === 'some' ? { gt: 0 } : { eq: 0 },
			fits = (count: number) => Object.entries(bounds).every(([op, to]) => typeof to === 'number' && COMPARED[op]?.(count, to) === true);
		if (!OF_MANY.has(key) && key !== 'count') return Result.fail(`${model} rows filter by some, none, every or count, not '${key}'.`);
		const got: Answered = yield* readRequest(x, {
			[model]: {
				output,
				...(key === 'count' ? {} : { where: key === 'every' ? { not: value } : value }),
				aggregate: { count: true, by: [by] },
				limit: READ_LIMIT,
				...at
			}
		});
		if (Result.isFailure(got)) return Result.fail(got.failure);
		const counts = rowsIn(got.success, model);
		if (counts.length >= READ_LIMIT)
			return Result.fail(`${READ_LIMIT} or more records have ${model} rows that match: filter them more narrowly, or read from ${model} itself.`);
		// (where none is enough, only those whose count is not are left out)
		const without = fits(0),
			ids = counts.flatMap(({ key: of, count }) => {
				const id = isObj(of) ? of[by] : undefined;
				return typeof id === 'string' && typeof count === 'number' && fits(count) !== without ? [id] : [];
			});
		held.push(without ? { not: { id: { in: ids } } } : { id: { in: ids } });
	}
	return Result.succeed(held);
});

/** A read of the rows at `path` with every filter in it, its own and its relations', as `linksHeld` gives it. */
const nodeHeld: (
	x: ReadToolContext,
	path: string,
	output: string,
	node: Json,
	at: { readonly as_of?: Json }
) => Effect.Effect<Answered, EngineError> = Effect.fnUntraced(function* (x, path, output, node, at) {
	if (!isObj(node)) return Result.succeed(node);
	const [root = '', ...links] = path.split('.'),
		{ manifest } = x.engine;
	const held: [string, Json][] = [],
		totals = isObj(node['aggregate']);
	for (const [key, value] of Object.entries(node)) {
		// (totals answer no rows, so the fields named beside them ask nothing)
		if (key === 'fields' && totals) continue;
		const each: Answered =
			key === 'where'
				? yield* linksHeld(x, path, output, valuesMeant(manifest, linkedModel(manifest, root, links), value, x.bindings.tz), at)
				: Object.hasOwn(ReadOptions.fields, key)
					? Result.succeed(key === 'limit' && typeof value === 'number' ? Math.min(value, READ_LIMIT) : value)
					: yield* nodeHeld(x, `${path}.${key}`, output, value, at);
		if (Result.isFailure(each)) return each;
		held.push([key, each.success]);
	}
	return Result.succeed(Object.fromEntries(held));
});

const readRequest = Effect.fn('AgentTool.read')(function* (
	x: ReadToolContext,
	asked: ReadRequestJson
): Effect.fn.Return<Answered, EngineError> {
	const request: Record<string, Json> = {},
		apartRead: { [root: string]: Json } = {};
	for (const [root, node] of Object.entries(asked)) {
		const through = groupedThrough(x.engine.manifest, x.authority, root, node);
		if (through.length > 0 && isObj(node)) {
			const totals: Answered = yield* addedUp(root, node, through, (one) => readRequest(x, one));
			if (Result.isFailure(totals)) return totals;
			Object.assign(apartRead, totals.success);
			continue;
		}
		const output = isObj(node) && typeof node['output'] === 'string' ? node['output'] : 'default',
			held = yield* nodeHeld(x, root, output, node, isObj(node) && node['as_of'] !== undefined ? { as_of: node['as_of'] } : {});
		if (Result.isFailure(held)) return held;
		// a page and its `next`, as the tool says, where the engine would refuse a read of more rows than one page holds
		request[root] =
			isObj(held.success) && held.success['limit'] === undefined && held.success['aggregate'] === undefined
				? { ...held.success, limit: READ_LIMIT }
				: held.success;
	}
	if (Object.keys(request).length === 0) return Result.succeed(apartRead);
	// rows that all name one currency are one amount; of several, a root's are told by currency, a relation's are refused
	const told: { readonly root: string; readonly node: JsonObject; readonly mixed: Mixed }[] = [];
	for (const { path, where, output, ...mixed } of mixedCurrency(x.engine.manifest, request)) {
		if (path.includes('.')) return Result.fail(mixed.message);
		const node = request[path];
		if (!isObj(node) || (yield* currenciesOf(x, path, mixed.key, { where, output })) < 2) continue;
		told.push({ root: path, node, mixed });
	}
	for (const { root, mixed } of told) request[root] = unmeasured(request[root] ?? {}, mixed);
	const parts = Object.entries(request).map(([root, node]) => ({
		root,
		...apart(x.engine.manifest, x.authority, root, node)
	}));
	const layers = Object.fromEntries(parts.map(({ root, node }) => [root, node]));
	const answer = yield* answerOf(x, layers).pipe(
		Effect.map((rows): Answered => Result.succeed(rows)),
		Effect.catchIf(isInvalid, (failure) =>
			Effect.map(refusalsOf(x, layers, failure), (refusals): Answered => Result.fail(refusals.join('\n')))
		)
	);
	if (Result.isFailure(answer)) return answer;
	let whole = answer.success;
	for (const { root, beyond } of parts)
		for (const one of beyond) {
			const rows = yield* readOwn(x, whole, root, one);
			if (Result.isFailure(rows)) return rows;
			whole = rows.success;
		}
	for (const { root, node, mixed } of told) {
		const each = yield* byCurrency(x, whole, root, node, mixed);
		if (Result.isFailure(each)) return each;
		whole = each.success;
	}
	return Result.succeed(isObj(whole) ? { ...whole, ...apartRead } : whole);
});

/** A read of totals without one measure, counting at least. */
const unmeasured = (node: Json, { measure, money }: Mixed): Json => {
	if (!isObj(node) || !isObj(node['aggregate'])) return node;
	const { [measure]: asked, ...rest } = node['aggregate'],
		others = texts(asked).filter((one) => one !== money);
	return { ...node, aggregate: { count: true, ...rest, ...(others.length === 0 ? {} : { [measure]: others }) } };
};
/**
 * `answer` with one measure of the totals at `root` over rows of several currencies, each said with its own: `12.50 CNY,
 * 3.00 USD`, which no arithmetic takes for a number.
 */
const byCurrency = Effect.fnUntraced(function* (
	x: ReadToolContext,
	answer: Json,
	root: string,
	{ where, output, as_of, aggregate }: JsonObject,
	{ key, measure, money, message }: Mixed
): Effect.fn.Return<Answered, EngineError> {
	const by = isObj(aggregate) && aggregate['by'] !== undefined ? [aggregate['by']].flat() : [],
		got = yield* answerOf(x, {
			[root]: {
				...given({ where, output, as_of }),
				aggregate: { by: [...by, key], [measure]: [money] },
				limit: READ_LIMIT
			}
		}),
		page = isObj(got) ? got[root] : undefined;
	if (!isObj(page) || !Array.isArray(page['rows']) || typeof page['next'] === 'string') return Result.fail(message);
	const groupOf = (of: Json | undefined) =>
			JSON.stringify(
				Object.entries(isObj(of) ? of : {})
					.filter(([name]) => name !== key)
					.sort(([a], [b]) => (a < b ? -1 : 1))
			),
		amounts = new Map<string, string[]>();
	for (const row of page['rows']) {
		if (!isObj(row) || !isObj(row['key']) || !isObj(row[measure])) continue;
		const amount = row[measure][money];
		if (amount === null || amount === undefined) continue;
		const group = groupOf(row['key']);
		amounts.set(group, [...(amounts.get(group) ?? []), `${String(amount)} ${String(row['key'][key])}`]);
	}
	const measured = (row: JsonObject): JsonObject => ({
		...row,
		[measure]: {
			...(isObj(row[measure]) ? row[measure] : {}),
			[money]: amounts.get(groupOf(row['key']))?.join(', ') ?? null
		}
	});
	const totals = isObj(answer) ? answer[root] : undefined;
	if (!isObj(answer) || !isObj(totals)) return Result.succeed(answer);
	return Result.succeed({
		...answer,
		[root]: Array.isArray(totals['rows'])
			? { ...totals, rows: totals['rows'].map((row: Json) => (isObj(row) ? measured(row) : row)) }
			: measured(totals)
	});
});

/** `answer` with what a second read asks of the rows of `root` it stands below, read by their ids from their own model. */
const readOwn = Effect.fnUntraced(function* (
	x: ReadToolContext,
	answer: Json,
	root: string,
	one: Beyond
): Effect.fn.Return<Answered, EngineError> {
	const { at: relations, model, node } = one,
		at = [root, 'rows', ...relations],
		rows = one.kind === 'linked' ? recordsAt(answer, at) : answer,
		ids = [...new Set(idsAt(rows, at))];
	if (one.kind === 'children') {
		const children = yield* childrenOf(x, one, ids);
		return Result.map(children, (of) => rowsAt(rows, at, (row) => ({ ...row, [one.as]: of(row['id']) })));
	}
	const own = new Map<unknown, JsonObject>();
	for (const some of EffectArray.chunksOf(ids, READ_LIMIT)) {
		const got: Answered = yield* readRequest(x, {
			[model]: { ...node, where: { id: { in: some } }, limit: some.length }
		});
		if (Result.isFailure(got)) return got;
		for (const row of rowsIn(got.success, model)) own.set(row['id'], row);
	}
	const hidden = ids.filter((id) => !own.has(id)).length;
	if (hidden > 0)
		return Result.fail(
			`${hidden} of the ${model} rows at ${[root, ...relations].join('.')} are not yours to read: leave ${[node['fields']].flat().join(', ')} out there.`
		);
	return Result.succeed(rowsAt(rows, at, (row) => ({ ...row, ...own.get(row['id']) })));
});

/** What a read of the rows linking to `ids` answers for each: its rows, or their totals. */
const childrenOf = Effect.fnUntraced(function* (
	x: ReadToolContext,
	{ model, by, node }: Extract<Beyond, { readonly kind: 'children' }>,
	ids: readonly string[]
): Effect.fn.Return<Result.Result<(id: Json | undefined) => Json, string>, EngineError> {
	const { aggregate, fields, limit, where, ...rest } = node,
		groups = isObj(aggregate) ? [aggregate['by'] ?? []].flat() : [];
	const got: Answered = yield* readRequest(x, {
		[model]: {
			...rest,
			where: { and: [...(isObj(where) && Object.keys(where).length > 0 ? [where] : []), { [by]: { in: ids } }] },
			limit: READ_LIMIT,
			...(isObj(aggregate)
				? { aggregate: { ...aggregate, by: [by, ...groups] } }
				: Array.isArray(fields)
					? { fields: [...new Set([...fields, by])] }
					: {})
		}
	});
	if (Result.isFailure(got)) return Result.fail(got.failure);
	const rows = rowsIn(got.success, model);
	if (rows.length >= READ_LIMIT)
		return Result.fail(`${READ_LIMIT} or more ${model} rows link to these: read ${model} itself, a page at a time.`);
	if (!isObj(aggregate)) {
		const named = !Array.isArray(fields) || fields.includes(by),
			of = Map.groupBy(rows, (row) => row[by]);
		return Result.succeed((id) =>
			(of.get(id) ?? [])
				.slice(0, typeof limit === 'number' ? limit : undefined)
				.map(({ [by]: link = null, ...row }) => (named ? { ...row, [by]: link } : row))
		);
	}
	const keyOf = (row: JsonObject): JsonObject => (isObj(row['key']) ? row['key'] : {}),
		of = Map.groupBy(rows, (row) => keyOf(row)[by]);
	const totals = (id: Json | undefined) =>
		(of.get(id) ?? []).map((row) => {
			const { key: _key, ...measured } = row,
				{ [by]: _link, ...key } = keyOf(row);
			return groups.length === 0 ? measured : { key, ...measured };
		});
	if (groups.length > 0) return Result.succeed(totals);
	const none = {
		count: 0,
		...Object.fromEntries(
			MEASURES.flatMap((measure) => {
				const measured = texts(aggregate[measure]);
				return measured.length === 0
					? []
					: [[measure, Object.fromEntries(measured.map((field) => [field, null]))] as const];
			})
		)
	};
	return Result.succeed((id) => totals(id)[0] ?? none);
});

/** How many currencies the rows of `root` that a request takes name in `key`. */
const currenciesOf = (x: ReadToolContext, root: string, key: string, of: { readonly [key: string]: Json | undefined }) =>
	answerOf(x, {
		[root]: { ...given(of), aggregate: { count: true, by: [key] } }
	}).pipe(
		Effect.map((answer) => {
			const page = isObj(answer) ? answer[root] : undefined,
				rows = isObj(page) ? page['rows'] : undefined;
			return Array.isArray(rows) ? rows.length : 0;
		})
	);

/** What the actor reads instead of `asked`, which is none of `paths`. */
const readable = (paths: readonly string[], asked: string): string => {
	const roots = paths.filter((path) => !path.includes('.'));
	if (asked.includes('.')) {
		const root = before(asked, '.'),
			nested = paths.filter((path) => path.startsWith(`${root}.`));
		return nested.length > 0
			? `Readable layers on '${root}': ${nested.join(', ')}`
			: `'${root}' has no nested layers you may read.`;
	}
	return `Models: ${roots.join(', ')}. A read under a name of your own says its model: ${asked}: { model: '<model>', … }`;
};

/**
 * `read`: one read request, a layer map over the models and declared layers the actor may read, answered as the
 * actor in one engine read (each root's page is its `limit`), and one more for each joined model asked beyond its layer
 * (`apart`); `undefined` when nothing is readable.
 */
export function readTool(x: ReadToolContext) {
	const { manifest } = x.engine,
		paths = readPaths(manifest, x.authority);
	if (paths.length === 0) return undefined;
	return {
		tool: recordsTool,
		run: (
			{ request }: typeof ReadInput.Type,
			enrich: (full: Json) => Effect.Effect<Json, EngineError> = Effect.succeed
		): Effect.Effect<ToolAnswer> => {
			const unknown = Object.keys(request).find((path) => !paths.includes(path));
			if (unknown !== undefined)
				return Effect.succeed(err(`You read no '${unknown}'. ${readable(paths, unknown)}`));
			return guard(
				Effect.gen(function* () {
					const answer = yield* readRequest(x, request);
					return Result.isFailure(answer) ? err(answer.failure) : ok(yield* enrich(answer.success));
				})
			);
		}
	};
}

/** `read` as a tool an inference is lent (`ai.sys_2.infer` naming `read`): the same tool, as the actor. */
export function readInferTool(x: ReadToolContext): InferTool | undefined {
	const read = readTool(x);
	if (read === undefined) return undefined;
	return {
		name: read.tool.name,
		description: read.tool.description,
		input: read.tool.input,
		behavior: read.tool.behavior,
		call: (input) =>
			read.tool.decode(input).pipe(
				Effect.matchEffect({
					onFailure: (error) => Effect.succeed<Json>({ error: error.message }),
					onSuccess: (request) =>
						read
							.run(request)
							.pipe(
								Effect.map((answer) =>
									'result' in answer ? answer.result : { error: 'confirmation needed' }
								)
							)
				})
			)
	};
}
