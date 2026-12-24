// `read`: the caller's own reads as one request over models, relations and totals.
import * as EffectArray from 'effect/Array';
import { Effect, Result, Schema } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { READ_LIMIT, type ReadRequestJson } from '../../../protocol/read-request.ts';
import type { ReadIR } from '../../../protocol/reads.ts';
import { actorVarsOf } from '../../access/authority.ts';
import type { EngineError } from '../../errors.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { lower_read } from '../../query/engine.ts';
import { materializeEach } from '../../runs/time.ts';
import type { InferTool, ToolAnswer } from '../ai.ts';
import { given, isObj } from '../json.ts';
import { currencyOf } from './catalogue.ts';
import { recordsTool } from './definitions.ts';
import { before, err, guard, ok, readPaths } from './helpers.ts';
import { apart, recordsAt, rowsAt, type Beyond } from './reach.ts';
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
type Mixed = { readonly key: string; readonly message: string };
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
				message: `'${path}' is money in each row's own currency ('${key}'): a ${measure} across currencies adds unlike amounts. Group it by that currency: aggregate: { ${measure}: ['${path}'], by: ['${key}'] }.`
			};
};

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
			const root = before(path, '.'),
				model = layers(m)[root]?.[path] ?? root,
				by = new Set(texts([aggregate['by']].flat()));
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

const readRequest = Effect.fn('AgentTool.read')(function* (
	x: ReadToolContext,
	request: ReadRequestJson
): Effect.fn.Return<Answered, EngineError> {
	// rows that all name one currency are one amount: only those of several are refused
	for (const { path, key, message, where, output } of mixedCurrency(x.engine.manifest, request)) {
		const several = path.includes('.') || (yield* currenciesOf(x, path, key, { where, output })) > 1;
		if (several) return Result.fail(message);
	}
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
	return Result.succeed(whole);
});

/** `answer` with what a second read asks of the rows of `root` it stands below, read by their ids from their own model. */
const readOwn = Effect.fnUntraced(function* (
	x: ReadToolContext,
	answer: Json,
	root: string,
	{ at: relations, model, node, linked }: Beyond
): Effect.fn.Return<Answered, EngineError> {
	const at = [root, 'rows', ...relations],
		ids = new Set<string>();
	const rows = linked ? recordsAt(answer, at) : answer;
	rowsAt(rows, at, (row) => {
		if (typeof row['id'] === 'string') ids.add(row['id']);
		return row;
	});
	const own = new Map<unknown, { readonly [field: string]: Json }>();
	for (const some of EffectArray.chunksOf(ids, READ_LIMIT)) {
		const got: Answered = yield* readRequest(x, {
			[model]: { ...node, where: { id: { in: some } }, limit: some.length }
		});
		if (Result.isFailure(got)) return got;
		rowsAt(got.success, [model, 'rows'], (row) => {
			own.set(row['id'], row);
			return row;
		});
	}
	const hidden = [...ids].filter((id) => !own.has(id)).length;
	if (hidden > 0)
		return Result.fail(
			`${hidden} of the ${model} rows at ${[root, ...relations].join('.')} are not yours to read: leave ${[node['fields']].flat().join(', ')} out there.`
		);
	return Result.succeed(rowsAt(rows, at, (row) => ({ ...row, ...own.get(row['id']) })));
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
