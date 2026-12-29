// What a row of a query holds, written as the TypeScript type a script sees it by. The catalogue carries it for every
// model, so no script names a field it was not shown. `agent-rows.test.ts` has the type checker itself hold each text
// equal to the SDK's own `QueryRow`.
import { query_fields, query_of } from '@norbital-ai/store';
import type { Kind } from '@norbital-ai/store/kind';
import { computed_kind } from '../../../decl/model.ts';
import { catalog_of } from '../../access/pred.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { queryLayers, relationsBelow } from './helpers.ts';

/** What the catalogue's heading says once of every row that names no `id`, joined ones too. */
const EVERY_ROW = ['id', 'revision'] as const;
/** Who made and last changed a row, and when: `Kept` where a row has all four. */
export const KEPT = ['created_at', 'updated_at', 'created_by', 'updated_by'] as const;
/** What a connection's row has by its integration: `Configured` where it has both. */
const CONFIGURED = ['integration', 'configuration'] as const;
/** The types a row's text names, each as the catalogue's heading says it; one names only those after it. */
const ROW_TYPES = {
	Kept: '{ created_at, updated_at: Instant; created_by, updated_by: Id<"sys_user"> | null }',
	Configured: '{ integration: IntegrationName; configuration: as that integration declares it }',
	ConnectionStatus:
		'{ state?, since?, account?, code?, error?: string; health?: { state: "ready" | "attention"; code?, message?: string }; failing?, observed?: { [sync]: ISO text } }',
	IntegrationName: 'a declared one, or "mcp"',
	DatePeriod: '{ from: PlainDate; to: PlainDate | null }',
	InstantPeriod: '{ start: Instant; end: Instant | null }',
	PlainDate: '"2026-01-31"',
	PlainTime: '"09:30"',
	Instant: 'ISO text',
	Decimal: 'text "12.50"',
	CurrencyCode: '"SGD"',
	ZoneValue: '"Asia/Singapore"',
	Point: '{ lat, lng: number }',
	FileRef: '{ id: Id<"sys_file">; name, mime: string; size?: number } (never written out)',
	Vector: 'number[]'
} as const;
/** No shape of a workspace is called by one of these. */
const ROW_TYPE_NAMES = [...Object.keys(ROW_TYPES), 'Json', 'Id', 'InstanceId'];
/** `Kept = { … }, Instant = ISO text`: the types that `lines` name, and those these name. */
export const rowTypesOf = (lines: readonly string[]): string =>
	Object.entries(ROW_TYPES)
		.reduce<readonly string[]>(
			(told, [name, type]) =>
				[...lines, ...told].some((text) => new RegExp(`\\b${name}\\b`).test(text))
					? [...told, `${name} = ${type}`]
					: told,
			[]
		)
		.join(', ');

const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(' | ');
const keyText = (name: string) => (/^[$\w]+$/.test(name) ? name : JSON.stringify(name));
/** `{ a, b: string; c: number }`: members of one type are named together, in the order the first of them stands. */
const objectText = (members: readonly (readonly [key: string, type: string])[]): string =>
	members.length === 0
		? '{}'
		: `{ ${[...Map.groupBy(members, ([, type]) => type)].map(([type, of]) => `${of.map(([key]) => key).join(', ')}: ${type}`).join('; ')} }`;

/** What a type is written with: the workspace's custom shapes, and where each shape written is noted, by what it is a shape of. */
type Writing = {
	readonly custom: (name: string) => Kind | undefined;
	readonly note: (text: string) => string;
};
/** The one definition a connection link holds instances of. */
const instancesOf = ({ where }: Extract<Kind, { kind: 'ref' }>): string | undefined => {
	const pinned = where?.['integration'],
		eq = typeof pinned === 'object' && pinned !== null && 'eq' in pinned ? pinned['eq'] : undefined;
	return typeof eq === 'string' ? eq : undefined;
};
/** An object kind's members: an optional or defaulted one may be missing. */
const membersOf = (fields: { readonly [name: string]: Kind }, writing: Writing) =>
	Object.entries(fields).map(
		([name, kind]) =>
			[
				`${keyText(name)}${kind.optional === true || kind.default !== undefined ? '?' : ''}`,
				kindText(kind, writing)
			] as const
	);
/** The type of each kind that has one, whatever its options. */
const PLAIN = {
	int: 'number',
	number: 'number',
	count: 'number',
	decimal: 'Decimal',
	money: 'Decimal',
	sum: 'Decimal',
	currency: 'CurrencyCode',
	bool: 'boolean',
	date: 'PlainDate',
	instant: 'Instant',
	time: 'PlainTime',
	file: 'FileRef',
	point: 'Point',
	vector: 'Vector'
} as const;
const oneText = (kind: Kind, writing: Writing): string => {
	switch (kind.kind) {
		case 'text':
			return kind.format === 'zone' ? 'ZoneValue' : 'string';
		case 'seq':
			return 'pattern' in kind && kind.pattern !== undefined ? 'string' : 'number';
		case 'state':
			return quoted(Object.keys(kind.states));
		case 'enum':
			return quoted(kind.values);
		case 'period':
			return kind.of === 'date' ? 'DatePeriod' : 'InstantPeriod';
		case 'json':
			return kind.shape === undefined ? 'Json' : kindText(kind.shape, writing);
		case 'custom': {
			const shape = writing.custom(kind.of);
			return shape === undefined ? 'Json' : kindText(shape, writing);
		}
		case 'ref': {
			const definition = instancesOf(kind);
			if (definition !== undefined) return `InstanceId<${JSON.stringify(definition)}>`;
			return typeof kind.to === 'string'
				? `Id<${JSON.stringify(kind.to)}>`
				: kind.to
						.map((to) => `{ model: ${JSON.stringify(to)}; id: Id<${JSON.stringify(to)}> }`)
						.join(' | ');
		}
		case 'record':
			return `{ [key: string]: ${kindText(kind.of, writing)} }`;
		case 'object': {
			const members = objectText(membersOf(kind.fields, writing));
			return kind.rest === undefined
				? members
				: `${members} & { [key: string]: ${[...new Set([kind.rest, ...Object.values(kind.fields)].map((one) => kindText(one, writing)))].join(' | ')} }`;
		}
		case 'union':
			return 'of' in kind
				? kind.of.map((arm) => kindText(arm, writing)).join(' | ')
				: Object.entries(kind.arms)
						.map(([tag, fields]) =>
							objectText([[keyText(kind.by), JSON.stringify(tag)], ...membersOf(fields, writing)])
						)
						.join(' | ');
		default:
			return PLAIN[kind.kind];
	}
};
/** Whether a type is one word or one pair of braces, so that `[]` after it is a list of the whole. */
const isWhole = (type: string): boolean => {
	if (!/[ |&]/.test(type)) return true;
	let depth = 0;
	return (
		type.startsWith('{') &&
		[...type].every(
			(at, i) => (depth += at === '{' ? 1 : at === '}' ? -1 : 0) > 0 || i === type.length - 1
		)
	);
};
const listOf = (type: string): string => (isWhole(type) ? `${type}[]` : `(${type})[]`);
/** A kind's value as TypeScript writes its type. */
const kindText = (kind: Kind, writing: Writing): string => {
	const one = writing.note(oneText(kind, writing)),
		many = kind.many === true ? listOf(one) : one;
	return kind.optional === true ? `${many} | null` : many;
};

/** What the SDK types a connection's own columns as, beyond their kinds. */
const CONNECTION: { readonly [column: string]: string } = {
	integration: 'IntegrationName',
	status: 'ConnectionStatus | null'
};
/** A model's own column as its type: a stored field, a computed one, a link, or who made and last changed the row, and when. */
const columnText = (
	m: EngineManifest,
	model: string,
	field: string,
	writing: Writing
): string | undefined => {
	const all = layered(m),
		link = all.relationships[`${model}.${field}`],
		spec = all.models[model],
		stored = spec?.fields[field],
		computed = spec?.computed?.[field];
	if (link !== undefined) return kindText({ kind: 'ref', ...link }, writing);
	if (model === 'sys_integration' && CONNECTION[field] !== undefined) return CONNECTION[field];
	if (stored !== undefined) return kindText(stored, writing);
	if (spec !== undefined && computed !== undefined)
		return kindText(computed_kind(computed, spec), writing);
	if (field === 'id') return `Id<${JSON.stringify(model)}>`;
	if (field === 'created_at' || field === 'updated_at') return 'Instant';
	return field === 'created_by' || field === 'updated_by' ? 'Id<"sys_user"> | null' : undefined;
};

/** A query of a model. */
type Read = { readonly model: string; readonly query: string };
/** The row `query` of `model` answers: its fields, and each relation it joins as the row or rows there. */
function rowText(
	m: EngineManifest,
	{ model, query }: Read,
	noted: (about: string, text: string) => string
): string {
	const read = query_of(catalog_of(m), model, query),
		paths = Object.keys(queryLayers(m, model, query)),
		models = layers(m)[model] ?? {},
		{ relationships } = layered(m);
	const at = (path: string): string => {
		const level = path === model ? read?.root : read?.layers.get(path),
			of = path === model ? model : (models[path] ?? ''),
			joins = relationsBelow(paths, path),
			held =
				level === undefined ? [] : query_fields(level).filter((field) => !joins.includes(field)),
			kept = KEPT.every((field) => held.includes(field)),
			// (a joined connection is not told apart by its integration)
			configured = path === 'sys_integration' && CONFIGURED.every((field) => held.includes(field)),
			// (a message has an id and no revision: such a row names its own)
			said: ReadonlySet<string> = new Set([
				...(EVERY_ROW.every((field) => held.includes(field)) ? EVERY_ROW : []),
				...(kept ? KEPT : []),
				...(configured ? CONFIGURED : [])
			]),
			own = held.flatMap((field) => {
				if (said.has(field)) return [];
				const type = columnText(m, of, field, {
					custom: (name) => m.custom_fields[name]?.shape,
					note: (text) => noted(`${of}_${field}`, text)
				});
				return type === undefined ? [] : [[keyText(field), type] as const];
			}),
			joined = joins.map((relation) => {
				const row = at(`${path}.${relation}`);
				return [
					keyText(relation),
					relationships[`${of}.${relation}`] === undefined ? listOf(row) : `${row} | null`
				] as const;
			});
		// a joined row has fewer fields than its model's own: its name says so
		return noted(
			path === model ? of : `joined_${of}`,
			`${kept ? 'Kept & ' : ''}${configured ? 'Configured & ' : ''}${objectText([...own, ...joined])}`
		);
	};
	return at(model);
}

export const rowKey = (model: string, query: string) => `${model}.${query}`;
/** A shape shorter than this is written where it stands, however often. */
const NAMED_FROM = 60;
/** What a type is called after `sites_house_type`: `SitesHouseType`, like no field, model or value. */
const typeName = (of: string): string =>
	of
		.split('_')
		.map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
		.join('');
type Texts = readonly (readonly [name: string, text: string])[];
/** How often `text` stands in these. */
const standsIn = (all: Texts, text: string): number =>
	all.reduce((sum, [, one]) => sum + one.split(text).length - 1, 0);
/** The rows of `reads` by `rowKey`, and the shapes they share: one that stands more than once is written once, by a name. */
export function rowTexts(
	m: EngineManifest,
	reads: readonly Read[]
): { readonly rows: ReadonlyMap<string, string>; readonly shared: ReadonlyMap<string, string> } {
	const about = new Map<string, string>(),
		noted = (of: string, text: string) => {
			if (text.length >= NAMED_FROM && !about.has(text)) about.set(text, of);
			return text;
		};
	let rows: Texts = reads.map((read) => [rowKey(read.model, read.query), rowText(m, read, noted)]),
		shared: Texts = [];
	// from the innermost out: a shape is counted, and measured, with what it holds already named
	for (const [whole, of] of [...about].toSorted(([a], [b]) => a.length - b.length)) {
		const text = shared.reduce(
			(one, [name, inner]) => one.replaceAll(`(${inner})`, name).replaceAll(inner, name),
			whole
		);
		if (text.length < NAMED_FROM || standsIn([...rows, ...shared], text) < 2) continue;
		const base = typeName(of),
			taken = new Set([...shared.map(([name]) => name), ...ROW_TYPE_NAMES]);
		let name = base;
		for (let at = 2; taken.has(name); at++) name = `${base}${at}`;
		const named: (one: Texts[number]) => Texts[number] = ([key, one]) => [
			key,
			one.replaceAll(`(${text})`, name).replaceAll(text, name)
		];
		rows = rows.map(named);
		shared = [...shared.map(named), [name, text]];
	}
	// one that stands once, now that what held it is named, goes back to where it stands
	for (const [name, text] of shared.toReversed()) {
		const others = shared.filter(([other]) => other !== name),
			word = new RegExp(`\\b${name}\\b(\\[\\])?`, 'g');
		if ([...rows, ...others].reduce((sum, [, one]) => sum + [...one.matchAll(word)].length, 0) > 1)
			continue;
		const back: (one: Texts[number]) => Texts[number] = ([key, one]) => [
			key,
			one.replace(word, (_, list) => (list === undefined ? text : listOf(text)))
		];
		rows = rows.map(back);
		shared = others.map(back);
	}
	return { rows: new Map(rows), shared: new Map(shared) };
}
