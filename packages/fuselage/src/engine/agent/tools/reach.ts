// What a read asks of a joined record that its layer does not offer: the record's own model answers it, by the row's id,
// as the same actor. A layer answers what its owner declared for pages; a person who may read a product may ask its name
// wherever it is joined, and filter by it wherever it is linked.
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import { layered, layers, relations, type EngineManifest } from '../../manifest.ts';
import { isList, isObj } from '../json.ts';
import { outputLayers, readOutputs, relationsBelow } from './helpers.ts';
import { ReadOptions } from './types.ts';

type ReadNode = { readonly [key: string]: Json };
/** A second read: `node` of `model`, for the rows the answer holds at `at` (the relations below its root). */
export type Beyond = {
	readonly at: readonly string[];
	readonly model: string;
	readonly node: ReadNode;
} & (
	| { readonly kind: 'more' }
	/** The answer holds only their ids there: a link no layer joins. */
	| { readonly kind: 'linked' }
	/** The rows of `model` whose link `by` names each row at `at`, answered under `as`. */
	| { readonly kind: 'children'; readonly as: string; readonly by: string }
);

/** The actor's own read of `model`: its output, and the fields and joins that one offers. */
const ownRead = (m: EngineManifest, a: Authority, model: string) => {
	const [output] = readOutputs(m, a, model);
	return output === undefined
		? undefined
		: {
				output,
				fields: exposed(m, model, model, model, output),
				joins: relationsBelow(Object.keys(outputLayers(m, model, output)), model)
			};
};

/** The model a link `field` of `model` names, where the actor may read it. */
export const linkedModel = (m: EngineManifest, a: Authority, model: string, field: string) => {
	const to = layered(m).relationships[`${model}.${field}`]?.to;
	return typeof to === 'string' && readOutputs(m, a, to).length > 0 ? to : undefined;
};

/**
 * The model behind `name` below `model`, whose rows link back to it `by` one field the actor reads: the other side of a
 * link, by the name that link gives it or, where it has one link to `model`, by the linking model's own.
 */
export const linkingModel = (m: EngineManifest, a: Authority, model: string, name: string) => {
	const { from, inverse } = relations(layered(m)),
		named = inverse.get(`${model}.${name}`),
		links = named === undefined ? (from.get(name) ?? []).filter(({ targets }) => targets.includes(model)) : [named],
		[link] = links;
	if (link === undefined || links.length > 1 || link.targets.length > 1) return undefined;
	return ownRead(m, a, link.from)?.fields.includes(link.fk) === true ? { model: link.from, by: link.fk } : undefined;
};
/** The models of the workspace whose rows link to `model` by one field, which a read of it joins by their names. */
export const linkingModels = (m: EngineManifest, a: Authority, model: string): readonly string[] =>
	Object.keys(m.models).filter((name) => linkingModel(m, a, model, name) !== undefined);

/** The model whose rows stand at `path`, a root or a layer declared below it. */
const modelAt = (m: EngineManifest, root: string, path: string) => (path === root ? root : layers(m)[root]?.[path]);

/** What the actor's own read of the model behind `path` offers beyond the layer `output` declares there. */
export function beyondLayer(m: EngineManifest, a: Authority, path: string, output: string) {
	const [root = ''] = path.split('.', 1),
		model = modelAt(m, root, path),
		own = model === undefined ? undefined : ownRead(m, a, model);
	if (model === undefined || own === undefined) return undefined;
	const offered = new Set(exposed(m, root, path, model, output)),
		joined = new Set(relationsBelow(Object.keys(outputLayers(m, root, output)), path));
	return {
		model,
		output: own.output,
		fields: own.fields.filter((field) => !offered.has(field)),
		joins: own.joins.filter((relation) => !joined.has(relation)),
		/** The links the layer answers as an id alone, each with its model. */
		links: new Map(
			[...offered].flatMap((field) => {
				const to = joined.has(field) || own.joins.includes(field) ? undefined : linkedModel(m, a, model, field);
				return to === undefined ? [] : [[field, to] as const];
			})
		)
	};
}

/** The fields and links a filter names of its own rows. */
const filters = (where: Json): readonly string[] =>
	isObj(where)
		? Object.entries(where).flatMap(([key, value]) =>
				key === 'and' || key === 'or' || key === 'not' ? [value].flat().flatMap(filters) : [key]
			)
		: [];

/**
 * The read that answers `where`, a filter of the rows at `path` through their `link`, when the layer joined there does not
 * offer all it names: the actor's own, of the model the link leads to. `undefined` where the layer answers it, or where the
 * rows do not say which record they link.
 */
export function filteredApart(m: EngineManifest, a: Authority, path: string, output: string, link: string, where: Json) {
	const [root = ''] = path.split('.', 1),
		model = modelAt(m, root, path);
	if (model === undefined || !exposed(m, root, path, model, output).includes(link)) return undefined;
	const to = linkedModel(m, a, model, link),
		own = to === undefined ? undefined : ownRead(m, a, to);
	if (to === undefined || own === undefined) return undefined;
	const more = beyondLayer(m, a, `${path}.${link}`, output);
	return more === undefined || filters(where).some((name) => more.fields.includes(name) || more.joins.includes(name))
		? { model: to, output: own.output }
		: undefined;
}

/**
 * The actor's own read of the model behind the layer `path`, where `where`, a filter of the rows there, names what that
 * layer does not offer: `undefined` where it offers all of it.
 */
export function filteredBeyond(m: EngineManifest, a: Authority, path: string, output: string, where: Json) {
	const more = beyondLayer(m, a, path, output);
	return more !== undefined && filters(where).some((name) => more.fields.includes(name) || more.joins.includes(name))
		? { model: more.model, output: more.output }
		: undefined;
}

/** The rows that link to those at `path` under `name`, which no layer lists there: their model as the actor's own read gives it, and the field that links. */
export function linkedFrom(m: EngineManifest, a: Authority, path: string, output: string, name: string) {
	const [root = ''] = path.split('.', 1),
		model = modelAt(m, root, path);
	if (
		model === undefined ||
		exposed(m, root, path, model, output).includes(name) ||
		relationsBelow(Object.keys(outputLayers(m, root, output)), path).includes(name)
	)
		return undefined;
	const linking = linkingModel(m, a, model, name),
		own = linking === undefined ? undefined : ownRead(m, a, linking.model);
	return linking === undefined || own === undefined ? undefined : { ...linking, output: own.output };
}

/** `node`, a read of `root`, as its layers answer it, with the second reads of what they do not offer. */
export function apart(
	m: EngineManifest,
	a: Authority,
	root: string,
	node: Json
): { readonly node: Json; readonly beyond: readonly Beyond[] } {
	if (!isObj(node)) return { node, beyond: [] };
	const beyond: Beyond[] = [],
		output = typeof node['output'] === 'string' ? node['output'] : 'default';
	const layer = (at: readonly string[], asked: ReadNode): ReadNode => {
		const path = [root, ...at].join('.'),
			more = asked['aggregate'] === undefined ? beyondLayer(m, a, path, output) : undefined;
		const relations = Object.entries(asked).filter(([key]) => !Object.hasOwn(ReadOptions.fields, key)),
			options = Object.fromEntries(Object.entries(asked).filter(([key]) => Object.hasOwn(ReadOptions.fields, key))),
			names = isList(asked['fields']) ? asked['fields'] : [],
			far = names.filter((name) => typeof name === 'string' && more?.fields.includes(name) === true),
			kept: [string, Json][] = [],
			away: [string, Json][] = [],
			linked: string[] = [],
			joined = relationsBelow(Object.keys(outputLayers(m, root, output)), path);
		const as_of = node['as_of'] === undefined ? {} : { as_of: node['as_of'] };
		for (const [relation, below] of relations) {
			const to = more?.links.get(relation);
			if (!isObj(below)) kept.push([relation, below]);
			else if (to !== undefined) {
				linked.push(relation);
				beyond.push({ kind: 'linked', at: [...at, relation], model: to, node: { ...below, ...as_of } });
			} else if (more !== undefined && (more.joins.includes(relation) || more.fields.includes(relation)))
				away.push([relation, below]);
			else {
				// (rows the layer lists are its own to give, but for a filter by what it does not offer of them)
				const listed =
					joined.includes(relation) &&
					(below['where'] === undefined || filteredBeyond(m, a, `${path}.${relation}`, output, below['where']) === undefined);
				const linking = more === undefined || listed ? undefined : linkingModel(m, a, more.model, relation);
				if (linking === undefined) kept.push([relation, layer([...at, relation], below)]);
				else beyond.push({ kind: 'children', at, as: relation, ...linking, node: { ...below, ...as_of } });
			}
		}
		if (more !== undefined && far.length + away.length > 0)
			beyond.push({
				kind: 'more',
				at,
				model: more.model,
				node: {
					output: more.output,
					fields: far.length === 0 ? ['id'] : far,
					...as_of,
					...Object.fromEntries(away)
				}
			});
		const near = [...names.filter((name) => !far.includes(name)), ...linked];
		return {
			...options,
			...(asked['fields'] === undefined ? {} : { fields: near.length === 0 ? ['id'] : near }),
			...Object.fromEntries(kept)
		};
	};
	return { node: layer([], node), beyond };
}

type Row = { readonly [field: string]: Json };
/** `answer` with each row at `at`, below lists and links alike, as `each` makes it. */
export const rowsAt = (answer: Json, at: readonly string[], each: (row: Row) => Row): Json => {
	if (isList(answer)) return answer.map((one) => rowsAt(one, at, each));
	if (!isObj(answer)) return answer;
	const [relation, ...below] = at;
	if (relation === undefined) return each(answer);
	const next = answer[relation];
	return next === undefined ? answer : { ...answer, [relation]: rowsAt(next, below, each) };
};

/** `answer` with each id at `at` as the record it names, still empty but for it. */
export const recordsAt = (answer: Json, at: readonly string[]): Json => {
	const link = at.at(-1) ?? '';
	return rowsAt(answer, at.slice(0, -1), (row) => {
		const id = row[link];
		return typeof id === 'string' ? { ...row, [link]: { id } } : row;
	});
};
