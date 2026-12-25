// Totals grouped by what a link leads to, `by: ['site.kind']` or `['visit.service.name']`, where the output joins no such
// record: grouped by the link itself, then added up by what the actor's own read of those records says.
import { BigDecimal, Effect, Option, Result } from 'effect';
import * as EffectArray from 'effect/Array';
import type { Json } from '../../../decl/values.ts';
import { READ_LIMIT } from '../../../protocol/read-request.ts';
import type { Authority } from '../../contracts.ts';
import type { EngineManifest } from '../../manifest.ts';
import { isList, isObj } from '../json.ts';
import { beyondLayer, linkedModel } from './reach.ts';

type Row = { readonly [key: string]: Json };
type Through = {
	readonly name: string;
	readonly link: string;
	readonly model: string;
	readonly path: readonly string[];
};

const texts = (of: Json | undefined): readonly string[] =>
	isList(of) ? of.filter((one) => typeof one === 'string') : [];
const bucketsOf = (aggregate: Row): readonly Json[] =>
	aggregate['by'] === undefined ? [] : [aggregate['by']].flat();

/** The links this read of `root` groups by the records of, none of which its output joins with that field. */
export const groupedThrough = (
	m: EngineManifest,
	a: Authority,
	root: string,
	node: Json
): readonly Through[] => {
	if (!isObj(node) || !isObj(node['aggregate']) || root.includes('.')) return [];
	const output = typeof node['output'] === 'string' ? node['output'] : 'default';
	return bucketsOf(node['aggregate']).flatMap((name): readonly Through[] => {
		const [link = '', ...path] = typeof name === 'string' ? name.split('.') : [],
			model = path.length === 0 ? undefined : linkedModel(m, a, root, link);
		if (typeof name !== 'string' || model === undefined) return [];
		const more = path.length > 1 ? undefined : beyondLayer(m, a, `${root}.${link}`, output);
		// (what the layer joined there offers, the engine groups by itself)
		return path.length === 1 && more !== undefined && !more.fields.includes(path[0] ?? '')
			? []
			: [{ name, link, model, path }];
	});
};

const decimal = (value: Json | undefined) =>
	typeof value === 'number' || typeof value === 'string'
		? Option.getOrUndefined(BigDecimal.fromString(String(value)))
		: undefined;
const said = (value: BigDecimal.BigDecimal): string =>
	BigDecimal.format(BigDecimal.normalize(value));
/** A sum of amounts that may each be missing; `undefined` where one is no number. */
const added = (values: readonly (Json | undefined)[]): string | null | undefined => {
	const held = values.filter((value) => value !== null && value !== undefined),
		each = held.map(decimal).filter((value) => value !== undefined);
	return each.length < held.length
		? undefined
		: each.length === 0
			? null
			: said(BigDecimal.sumAll(each));
};
/** The least (`way` 1) or greatest (-1) of values of one kind: amounts as numbers, days and texts as they are written. */
const extreme = (values: readonly (Json | undefined)[], way: 1 | -1): Json => {
	const held = values.filter((value) => value !== null && value !== undefined);
	return held.reduce<Json>((best, value) => {
		if (best === null) return value;
		const [a, b] = [decimal(value), decimal(best)],
			less =
				a !== undefined && b !== undefined
					? BigDecimal.isLessThan(a, b)
					: String(value) < String(best);
		return less === (way === 1) ? value : best;
	}, null);
};

/** `asked`, a read of totals of `root`, grouped `through` these links: `read` answers what it is made of. */
export const addedUp = Effect.fnUntraced(function* <E>(
	root: string,
	asked: Row,
	through: readonly Through[],
	read: (request: { readonly [root: string]: Row }) => Effect.Effect<Result.Result<Json, string>, E>
): Effect.fn.Return<Result.Result<Json, string>, E> {
	const { aggregate, limit, ...rest } = asked,
		measured = isObj(aggregate) ? aggregate : {},
		names = new Set(through.map(({ name }) => name)),
		links = [...new Set(through.map(({ link }) => link))],
		buckets = bucketsOf(measured).filter((one) => typeof one !== 'string' || !names.has(one)),
		by = [...buckets, ...links.filter((link) => !buckets.includes(link))],
		averaged = texts(measured['avg']);
	const groups = (aggregate: Row, where?: Json) =>
		Effect.map(
			read({
				[root]: {
					...rest,
					...(where === undefined ? {} : { where }),
					limit: READ_LIMIT,
					aggregate: { ...aggregate, by }
				}
			}),
			Result.flatMap((answer): Result.Result<readonly Row[], string> => {
				const page = isObj(answer) ? answer[root] : undefined;
				if (!isObj(page) || !isList(page['rows']))
					return Result.fail(`${root}: its totals have no groups.`);
				return typeof page['next'] === 'string'
					? Result.fail(
							`${root}: over ${READ_LIMIT} groups of ${links.join(', ')}: filter the rows more narrowly.`
						)
					: Result.succeed(page['rows'].filter(isObj));
			})
		);
	const { avg: _avg, by: _by, ...others } = measured,
		sums = [...new Set([...texts(measured['sum']), ...averaged])];
	const got = yield* groups({
		...others,
		count: true,
		...(sums.length === 0 ? {} : { sum: sums })
	});
	if (Result.isFailure(got)) return got;
	const keyOf = (row: Row): Row => (isObj(row['key']) ? row['key'] : {}),
		linkKey = (row: Row) =>
			JSON.stringify(
				by.map(
					(one) =>
						keyOf(row)[
							typeof one === 'string' ? one : String(Object.values(isObj(one) ? one : {})[0])
						] ?? null
				)
			);
	// (an average is of the rows that have the value: how many each group holds)
	const having = new Map<string, Map<string, Json>>();
	for (const field of averaged) {
		const held = { [field]: { is_null: false } },
			counted = yield* groups(
				{ count: true },
				rest['where'] === undefined ? held : { and: [rest['where'], held] }
			);
		if (Result.isFailure(counted)) return counted;
		having.set(field, new Map(counted.success.map((row) => [linkKey(row), row['count'] ?? 0])));
	}
	const meant = new Map<string, Map<Json, Json>>();
	for (const { name, link, model, path } of through) {
		const field = path.at(-1) ?? '',
			ids = [
				...new Set(
					got.success.map((row) => keyOf(row)[link]).filter((id) => typeof id === 'string')
				)
			],
			values = new Map<Json, Json>();
		for (const some of EffectArray.chunksOf(ids, READ_LIMIT)) {
			const node = path
					.slice(0, -1)
					.reduceRight<Row>((below, one) => ({ fields: ['id'], [one]: below }), {
						fields: [field]
					}),
				records = yield* read({
					[model]: { ...node, where: { id: { in: some } }, limit: some.length }
				});
			if (Result.isFailure(records)) return records;
			const page = isObj(records.success) ? records.success[model] : undefined;
			for (const row of isObj(page) && isList(page['rows']) ? page['rows'].filter(isObj) : [])
				values.set(
					row['id'] ?? null,
					path.reduce<Json>((at, one) => (isObj(at) ? (at[one] ?? null) : null), row)
				);
		}
		const hidden = ids.filter((id) => !values.has(id)).length;
		if (hidden > 0)
			return Result.fail(
				`${hidden} of the ${model} records these totals link are not yours to read: group by ${link} alone.`
			);
		meant.set(name, values);
	}
	const keys = new Map(
		got.success.map((row) => {
			const { ...key } = keyOf(row),
				whole: { [name: string]: Json } = { ...key };
			for (const { link } of through) if (!buckets.includes(link)) delete whole[link];
			for (const { name, link } of through)
				whole[name] = meant.get(name)?.get(key[link] ?? null) ?? null;
			return [row, whole] as const;
		})
	);
	const rows: Row[] = [];
	for (const [, each] of Map.groupBy(got.success, (row) => JSON.stringify(keys.get(row)))) {
		const [first] = each;
		if (first === undefined) continue;
		const of = (measure: string, field: string) =>
				each.map((row) => (isObj(row[measure]) ? row[measure][field] : undefined)),
			row: { [name: string]: Json } = {
				key: keys.get(first) ?? {},
				count: each.reduce((all, { count }) => all + Number(count), 0)
			};
		const totals = new Map(sums.map((field) => [field, added(of('sum', field))] as const));
		const wrong = sums.find((field) => totals.get(field) === undefined);
		if (wrong !== undefined)
			return Result.fail(`'${wrong}' is in several currencies: add its currency to by.`);
		if (texts(measured['sum']).length > 0)
			row['sum'] = Object.fromEntries(
				texts(measured['sum']).map((field) => [field, totals.get(field) ?? null])
			);
		if (averaged.length > 0)
			row['avg'] = Object.fromEntries(
				averaged.map((field) => {
					const total = decimal(totals.get(field)),
						many = BigDecimal.fromBigInt(
							BigInt(
								each.reduce(
									(all, one) => all + Number(having.get(field)?.get(linkKey(one)) ?? 0),
									0
								)
							)
						),
						mean = total === undefined ? Option.none() : BigDecimal.divide(total, many);
					return [
						field,
						Option.isNone(mean) ? null : said(BigDecimal.round(mean.value, { scale: 10 }))
					];
				})
			);
		for (const [measure, way] of [
			['min', 1],
			['max', -1]
		] as const)
			if (texts(measured[measure]).length > 0)
				row[measure] = Object.fromEntries(
					texts(measured[measure]).map((field) => [field, extreme(of(measure, field), way)])
				);
		rows.push(row);
	}
	const most = typeof limit === 'number' ? limit : READ_LIMIT;
	return Result.succeed({ [root]: { rows: rows.slice(0, most), next: null, total: rows.length } });
});
