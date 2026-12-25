// What a read asks of a joined record that its layer does not offer: the record's own model answers it, by the row's id,
// as the same actor. A layer answers what its owner declared for pages; a person who may read a product may ask its name
// wherever it is joined, and filter by it wherever it is linked.
import { SYSTEM_COLUMN_SET } from '@norbital-ai/store';
import { filterWord, saysFilled } from '@norbital-ai/host-api';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { Json } from '../../../decl/values.ts';
import { SYSTEM } from '../../../system/index.ts';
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

/** The columns every row of a workspace's model has beside those it declares; a system table names the ones it has. */
const columnsOf = (model: string): readonly string[] => (Object.hasOwn(SYSTEM.models, model) ? [] : [...SYSTEM_COLUMN_SET]);
/** Who made a record and who last changed it: links to a person that no model declares. */
const MADE_BY: ReadonlySet<string> = new Set(['created_by', 'updated_by']);
/** The model a link `field` of `model` names, where the actor may read it. */
export const linkedModel = (m: EngineManifest, a: Authority, model: string, field: string) => {
	const { models, relationships } = layered(m),
		made = MADE_BY.has(field) && [...columnsOf(model), ...Object.keys(models[model]?.fields ?? {})].includes(field),
		to = relationships[`${model}.${field}`]?.to ?? (made ? 'sys_user' : undefined);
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
			[...offered, ...columnsOf(model)].flatMap((field) => {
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
	if (model === undefined || ![...exposed(m, root, path, model, output), ...columnsOf(model)].includes(link)) return undefined;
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
	return furtherThan(m, a, path, output, filters(where));
}
/** `filteredBeyond` for the `names` a filter or an order asks the rows by. */
const furtherThan = (m: EngineManifest, a: Authority, path: string, output: string, names: readonly string[]) => {
	const more = beyondLayer(m, a, path, output);
	return more !== undefined && names.some((name) => more.fields.includes(name) || more.joins.includes(name))
		? { model: more.model, output: more.output }
		: undefined;
};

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
				// (rows the layer lists are its own to give, but for a filter or an order by what it does not offer of them)
				const listed =
					joined.includes(relation) &&
					furtherThan(m, a, `${path}.${relation}`, output, [...filters(below['where'] ?? null), ...askedBy(below['order_by'], false)]) === undefined;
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

/**
 * `node`, a read of `model`, searched as that model can be, and what was made of it: one that keeps no search of its own is
 * searched by the words of its texts, one with none by meaning by its words.
 */
const searched = (m: EngineManifest, model: string, fields: ReadonlySet<string>, node: ReadNode): { readonly node: ReadNode; readonly said?: string } => {
	const { search: asked, where = {}, ...rest } = node,
		{ $search: words, $similar: near, ...filter } = isObj(where) ? where : {},
		{ indexes = {}, semantic, text = [] } = layered(m).models[model]?.search ?? {},
		meant = isObj(asked) ? asked['semantic'] : undefined,
		to = isObj(near) ? near['to'] : near;
	if (isObj(asked) && meant === undefined) return { node };
	const wanted = [asked, meant, words, to].filter((one) => typeof one === 'string' && one.trim() !== ''),
		byMeaning = meant !== undefined || near !== undefined;
	const [sought] = wanted;
	if (typeof sought !== 'string' || Object.hasOwn(indexes, 'text')) return { node };
	// (totals are of a filter, which holds the words of a search too)
	if (text.length > 0 && rest['aggregate'] !== undefined && asked !== undefined) return { node: { ...rest, where: { ...filter, $search: sought } }, said: `totals of a search are of where: { $search }` };
	if (byMeaning ? semantic !== undefined : text.length > 0) return { node };
	const held = { ...rest, ...(Object.keys(filter).length === 0 ? {} : { where: filter }) };
	if (text.length > 0) return { node: { ...held, search: sought }, said: `it has no search by meaning, so '${sought}' was searched by its words` };
	const texts = Object.entries(layered(m).models[model]?.fields ?? {}).flatMap(([name, kind]) =>
		fields.has(name) && !kind.many && (kind.kind === 'text' || (kind.kind === 'seq' && kind.pattern !== undefined)) ? [name] : []
	);
	if (texts.length === 0) return { node };
	const each = sought.trim().split(/\s+/).map((word): Json => ({ or: texts.map((name) => ({ [name]: { like: `%${word.replaceAll(/[%_]/g, '')}%` } })) }));
	return { node: { ...held, where: { and: [...each, ...(Object.keys(filter).length === 0 ? [] : [filter])] } }, said: `it keeps no search, so the words of '${sought}' were found in its ${texts.join(', ')}` };
};

/** The names an order or a grouping asks by: `'due'`, `{ due: 'desc' }`, `{ month: 'due' }` or a list of these. */
const askedBy = (asked: Json | undefined, unit: boolean): readonly string[] =>
	[asked ?? []].flat().flatMap((one: Json) => {
		if (typeof one === 'string') return [one];
		const names = isObj(one) ? (unit ? Object.values(one) : Object.keys(one)) : [];
		return names.filter((name) => typeof name === 'string');
	});
/**
 * `node`, a read of `root`, without the fields its rows do not have, a line on each (`left`) and on what was read otherwise
 * than asked (`made`), and the names it filters,
 * orders or groups by that they do not have either (`unanswered`): no row answers those.
 */
export function without(
	m: EngineManifest,
	a: Authority,
	root: string,
	node: Json
): { readonly node: Json; readonly left: readonly string[]; readonly made: readonly string[]; readonly unanswered: readonly string[] } {
	if (!isObj(node)) return { node, left: [], made: [], unanswered: [] };
	const output = typeof node['output'] === 'string' ? node['output'] : 'default',
		left: string[] = [],
		made: string[] = [];
	const namesOf = (model: string, path: string | undefined) => {
		const own = ownRead(m, a, model);
		return {
			fields: new Set([...(path === undefined ? [] : exposed(m, root, path, model, output)), ...(own?.fields ?? []), ...columnsOf(model)]),
			joins: new Set([
				...(path === undefined ? [] : relationsBelow(Object.keys(outputLayers(m, root, output)), path)),
				...(own?.joins ?? []),
				...linkingModels(m, a, model)
			])
		};
	};
	/** The name rows have for `asked`: a link's with or without `_id`. */
	const nameOf = (asked: string, has: (name: string) => boolean): string => {
		const other = asked.endsWith('_id') ? asked.slice(0, -'_id'.length) : `${asked}_id`;
		return !has(asked) && has(other) ? other : asked;
	};
	/** What holds a field, by the words a filter here has for it. */
	const compared = (value: Json, at: string): Json => {
		if (!isObj(value)) return value;
		return Object.fromEntries(
			Object.entries(value).map(([op, held]): [string, Json] => {
				const word = filterWord(op);
				if (word === op || (word === undefined && !saysFilled(op))) return [op, held];
				made.push(`${at}: '${op}' is ${word ?? 'is_null: false'}`);
				return word === undefined ? ['is_null', held === false] : [word, held];
			})
		);
	};
	/**
	 * A filter by the words and names it has here: its links' ids as they are said, by the link's name with or without `_id`, as
	 * `{ id: … }`, and by what is no id; a comparison of another query language; nothing asked beside what is.
	 */
	const byId = (where: Json, model: string, at: string): Json => {
		if (isList(where)) return where.map((one) => byId(one, model, at));
		if (!isObj(where)) return where;
		const { fields, joins } = namesOf(model, undefined),
			has = (name: string) => fields.has(name) || joins.has(name);
		return Object.fromEntries(
			Object.entries(where).flatMap(([asked, given]): [string, Json][] => {
				const joint = has(asked) ? undefined : filterWord(asked);
				if (joint === 'and' && isList(given)) {
					const each = given.map((one) => byId(one, model, at)).filter((one) => !isObj(one) || Object.keys(one).length > 0);
					return each.length === 0 ? [] : [[joint, each]];
				}
				if (joint === 'and' || joint === 'or' || joint === 'not') return [[joint, byId(given, model, at)]];
				return [held(asked, given)];
			})
		);
		function held(asked: string, given: Json): [string, Json] {
			const key = nameOf(asked, has),
				value = compared(given, `${at}.${key}`),
				to = key === 'id' ? model : linkedModel(m, a, model, key);
			if (key !== asked) made.push(`${at}: '${asked}' is ${key}`);
			if (to === undefined || !isObj(value)) return [key, value];
			if (value['is'] !== undefined) return [key, { ...value, is: byId(value['is'], to, `${at}.${key}`) }];
			const { id, ...rest } = value,
				own = key !== 'id' && isObj(id) && Object.keys(rest).length === 0 ? id : value,
				asId = (one: Json) => typeof one !== 'string' || Object.hasOwn(SYSTEM.models, to) || UUID_PATTERN.test(one),
				{ eq, in: any, ...others } = own,
				wrong = [eq ?? [], isList(any) ? any : []].flat().filter((one) => !asId(one));
			if (own !== value) made.push(`${at}: a filter by ${key} takes its id itself`);
			if (wrong.length === 0) return [key, own];
			made.push(`${at}: ${wrong.map((one) => JSON.stringify(one)).join(', ')} is no id, so no record has it`);
			return [key, { ...others, in: isList(any) && (eq === undefined || asId(eq)) ? any.filter(asId) : [], ...(eq !== undefined && asId(eq) ? { eq } : {}) }];
		}
	};
	const layer = (written: ReadNode, model: string, path: string | undefined, at: string): ReadNode => {
		const given = written['where'] === undefined ? written : { ...written, where: byId(written['where'], model, at) },
			{ fields, joins } = namesOf(model, path),
			{ node: asked, said } = searched(m, model, fields, given),
			// (a link is a field and a join of one name, which its rows are read by)
			called = (name: string, has: (name: string) => boolean): string => {
				const own = nameOf(name, has);
				if (own !== name) made.push(`${at}: its rows hold '${name}' as ${own}: read it there`);
				return own;
			},
			names = isList(asked['fields']) ? asked['fields'].map((name) => (typeof name === 'string' && !joins.has(name) ? called(name, (one) => fields.has(one)) : name)) : undefined,
			kept = names?.filter((name) => {
				if (typeof name !== 'string' || fields.has(name)) return true;
				left.push(
					joins.has(name)
						? `${at}: '${name}' is joined, not a field, so its rows are here without it. Ask for it beside fields, ${name}: { fields: […] }`
						: `${at}: its rows have no '${name}', so they are here without it. They have ${[...fields].join(', ')}`
				);
				return false;
			});
		if (said !== undefined) made.push(`${at}: ${said}`);
		return Object.fromEntries(
			Object.entries(asked).flatMap(([name, below]): readonly (readonly [string, Json])[] => {
				if (name === 'fields' && kept !== undefined) return [[name, kept.length === 0 && names?.length !== 0 ? ['id'] : kept]];
				if (Object.hasOwn(ReadOptions.fields, name) || !isObj(below)) return [[name, below]];
				// (what is counted and summed has no rows to join to)
				if (at === root && isObj(asked['aggregate'])) {
					made.push(`${at}: totals have no rows, so '${name}' is not joined. A group is named by it: by: ['${name}.<field>']`);
					return [];
				}
				const key = called(name, (one) => joins.has(one) || linkedModel(m, a, model, one) !== undefined);
				const layered = path === undefined ? undefined : modelAt(m, root, `${path}.${key}`),
					to = layered ?? modelAt(m, model, `${model}.${key}`) ?? linkedModel(m, a, model, key) ?? linkingModel(m, a, model, key)?.model;
				return [[key, to === undefined ? below : layer(below, to, layered === undefined ? undefined : `${path}.${key}`, `${at}.${key}`)]];
			})
		);
	};
	const { fields, joins } = namesOf(root, root),
		aggregate = node['aggregate'],
		meant = layer(node, root, root, root),
		asked = [...filters(meant['where'] ?? null), ...askedBy(node['order_by'], false), ...(isObj(aggregate) ? askedBy(aggregate['by'], true) : [])];
	return {
		node: meant,
		left,
		made,
		unanswered: [...new Set(asked.filter((name) => !/[$.{]/.test(name) && !fields.has(name) && !joins.has(name)))]
	};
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
