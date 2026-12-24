// What a read asks of a joined record that its layer does not offer: the record's own model answers it, by the row's id,
// as the same actor. A layer answers what its owner declared for pages; a person who may read a product may ask its name
// wherever it is joined.
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { isList, isObj } from '../json.ts';
import { outputLayers, readOutputs, relationsBelow } from './helpers.ts';
import { ReadOptions } from './types.ts';

type ReadNode = { readonly [key: string]: Json };
/**
 * A second read: of `model`, for the rows the answer holds at `at` (the relations below its root). `linked` where the
 * answer holds only their ids there: a link no layer joins.
 */
export type Beyond = {
	readonly at: readonly string[];
	readonly model: string;
	readonly node: ReadNode;
	readonly linked: boolean;
};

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

/** What the actor's own read of the model behind `path` offers beyond the layer `output` declares there. */
export function beyondLayer(m: EngineManifest, a: Authority, path: string, output: string) {
	const [root = ''] = path.split('.', 1),
		model = path === root ? root : layers(m)[root]?.[path],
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
			linked: string[] = [];
		const as_of = node['as_of'] === undefined ? {} : { as_of: node['as_of'] };
		for (const [relation, below] of relations) {
			const to = more?.links.get(relation);
			if (!isObj(below)) kept.push([relation, below]);
			else if (to !== undefined) {
				linked.push(relation);
				beyond.push({ at: [...at, relation], model: to, node: { ...below, ...as_of }, linked: true });
			} else if (more !== undefined && (more.joins.includes(relation) || more.fields.includes(relation)))
				away.push([relation, below]);
			else kept.push([relation, layer([...at, relation], below)]);
		}
		if (more !== undefined && far.length + away.length > 0)
			beyond.push({
				at,
				model: more.model,
				node: {
					output: more.output,
					fields: far.length === 0 ? ['id'] : far,
					...as_of,
					...Object.fromEntries(away)
				},
				linked: false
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
