// The workspace as names and shapes a script can use: each model's card (its fields, what a row of each query holds,
// its search and what each write takes) and the catalogue note a conversation carries, both read off the manifest and the
// caller's authority.
import { query_fields, query_of } from '@norbital-ai/store';
import { describe_kind } from '@norbital-ai/store/kind';
import { admitMove, exposed, narrowerThan, writable_columns } from '../../access/authority.ts';
import { catalog_of } from '../../access/pred.ts';
import type { Authority } from '../../contracts.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { languagesOf } from '../../runs/translation.ts';
import {
	before,
	callablesFor,
	queryLayers,
	readQueries,
	readPaths,
	relationsBelow,
	skillOf,
	writeArms,
	type Sync
} from './helpers.ts';
import { KEPT, rowKey, rowTexts, rowTypesOf } from './rows.ts';
import { writeKey, type Shapes, type Shown } from './shapes.ts';
import { APPROVE, VERBS, type CatalogueIndex, type Skill, type Spec } from './types.ts';

/** A money field's currency: the code it is fixed in (its own, else the workspace's), or the field each row names it in. */
const currencyOf = (
	m: EngineManifest,
	model: string,
	field: string
): { readonly code: string } | { readonly field: string } | undefined => {
	const fields = layered(m).models[model]?.fields ?? {},
		d = fields[field];
	if (d?.kind !== 'money') return undefined;
	if (d.currency !== undefined && fields[d.currency]?.kind === 'currency')
		return { field: d.currency };
	const code = d.currency ?? m.workspace.currency;
	return code === undefined ? undefined : { code };
};

/** The links of a model that a query answers as the row they point to, not as its id. */
export const joinedLinks = (m: EngineManifest, model: string, query: string): ReadonlySet<string> =>
	new Set(nested(m, model, query).flatMap(({ relation, many }) => (many ? [] : [relation])));

/** The relations a query joins below `path`, each with its model and what it answers: a row or `null`, or a list. */
function nested(m: EngineManifest, path: string, query: string) {
	const root = before(path, '.'),
		models = layers(m)[root] ?? {},
		owner = models[path] ?? root,
		{ relationships } = layered(m);
	return relationsBelow(Object.keys(queryLayers(m, root, query)), path).flatMap((relation) => {
		const below = `${path}.${relation}`,
			model = models[below];
		return model === undefined
			? []
			: [
					{
						relation,
						path: below,
						model,
						many: relationships[`${owner}.${relation}`] === undefined
					}
				];
	});
}

/** The fields a query shows at `path` in place of no joined row: `'all'`, or those it names. */
function shownAt(m: EngineManifest, path: string, query: string): 'all' | readonly string[] {
	const fields = queryLayers(m, before(path, '.'), query)[path]?.fields ?? 'all',
		joined = new Set(nested(m, path, query).map(({ relation }) => relation));
	return fields === 'all'
		? 'all'
		: fields.filter((field) => field !== 'id' && field !== 'revision' && !joined.has(field));
}

/** The model's own fields that the queries this caller holds show between them. */
export const readFields = (m: EngineManifest, a: Authority, model: string): readonly string[] =>
	[
		...new Set(readQueries(m, a, model).flatMap((query) => exposed(m, model, model, model, query)))
	].filter((field) => !OF_THE_ROW.has(field));

/**
 * The queries a read is told of: those this caller holds, less each that shows no more than another they hold. The rest
 * are there for the pages and automations that name them; a read of the wider one leaves out what it does not use.
 */
export const toldQueries = (m: EngineManifest, a: Authority, model: string): readonly string[] => {
	const held = readQueries(m, a, model),
		narrower = narrowerThan(m, model),
		within = (query: string, other: string) => narrower.get(other)?.includes(query) === true;
	return held.filter(
		(query, at) =>
			!held.some(
				(other, i) => i !== at && within(query, other) && (i < at || !within(other, query))
			)
	);
};
/** What the checker is asked of these models: what each write takes. */
export const toldShapes = (
	m: EngineManifest,
	a: Authority,
	models: readonly string[]
): readonly Shown[] => {
	const acts = callablesFor(m, a);
	return models.map((model) => ({
		model,
		writes: SHAPED.filter((verb) => acts.has(`${model}.${verb}`))
	}));
};

/** A message key's text in the workspace's own language; a text no catalogue holds is its own. */
export const said = (m: EngineManifest, key: string): string => m.messages?.[key] ?? key;

/** The words of a name or a label, to tell whether the label says more than the name. */
const wordsOf = (text: string): string =>
	text
		.toLowerCase()
		.replace(/_(?:id|on|at)$/, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
/** What a person reads where it says more than the name in a script: `remaining "Left"`. */
const labelled = (m: EngineManifest, key: string, name: string): readonly string[] => {
	const label = m.messages?.[key];
	return label === undefined || wordsOf(label) === wordsOf(name) ? [] : [`${name} "${label}"`];
};
/** What the pages call a model's fields and their options, where the names alone do not say it. */
const labelLine = (
	m: EngineManifest,
	model: string,
	shown: readonly string[]
): readonly string[] => {
	const fields = layered(m).models[model]?.fields ?? {};
	const labels = shown.flatMap((field) => {
		const key = `models.${model}.fields.${field}`,
			spec = fields[field];
		return [
			...labelled(m, key, field),
			...(spec?.kind === 'enum'
				? spec.values.flatMap((value) => labelled(m, `${key}.${value}`, value))
				: [])
		];
	});
	return labels.length === 0 ? [] : [`  on the pages: ${[...new Set(labels)].join(', ')}`];
};

/** What a model's catalogue line leaves out: how its `where` names a link or a period, what the pages call its fields, how a read searches it and, for a change, what each write takes. */
export function modelDetail(
	m: EngineManifest,
	a: Authority,
	model: string,
	writes: boolean,
	shapes: Shapes
): readonly string[] {
	const queries = toldQueries(m, a, model),
		fields = readFields(m, a, model);
	return [
		...queries.slice(0, 1).flatMap((query) => whereLine(m, model, query)),
		...(queries.length === 0
			? []
			: [...labelLine(m, model, fields), ...searchLines(m, model, fields)]),
		...(writes ? writeLines(m, a, model, shapes) : [])
	];
}

/** The money of a model that is not in the workspace's currency (`turnFacts` names that one), and what it is in. */
const currencyText = (
	m: EngineManifest,
	model: string,
	fields: readonly string[]
): readonly string[] =>
	[
		...Map.groupBy(
			fields.flatMap((field) => {
				const currency = currencyOf(m, model, field);
				return currency === undefined ||
					('code' in currency && currency.code === m.workspace.currency)
					? []
					: [{ field, said: 'field' in currency ? `each row's ${currency.field}` : currency.code }];
			}),
			({ said }) => said
		)
	].map(([currency, of]) => `${of.map(({ field }) => field).join(', ')} in ${currency}`);

/** A shape under its line, what it names (`T1 = …`) below it. */
const shapeLine = (lead: string, shape: string): string =>
	`  ${lead}${shape.replaceAll('\n', '\n    ')}`;
/**
 * How a `where` of a query names what is no plain column, one of each kind the model has, in its own names: a period, a
 * link to one of several models, a joined row and joined rows. A script writes the forms it is shown.
 */
function whereLine(m: EngineManifest, model: string, query: string): readonly string[] {
	const all = layered(m),
		level = query_of(catalog_of(m), model, query)?.root,
		fields = level === undefined ? [] : query_fields(level),
		joins = nested(m, model, query),
		column = (path: string) => {
			const shown = shownAt(m, path, query),
				of = layers(m)[model]?.[path] ?? '';
			return (shown === 'all' ? Object.keys(all.models[of]?.fields ?? {}) : shown).find((field) => {
				const spec = all.models[of]?.fields[field];
				return (spec?.kind === 'text' || spec?.kind === 'enum') && spec.many !== true;
			});
		},
		crossed = (many: boolean) =>
			joins.flatMap((one) => {
				const field = one.many === many ? column(one.path) : undefined;
				return field === undefined
					? []
					: [
							{ relation: one.relation, by: `{ ${many ? 'some' : 'is'}: { ${field}: { eq: … } } }` }
						];
			}),
		period = fields.find((field) => all.models[model]?.fields[field]?.kind === 'period'),
		links = fields.flatMap((field) => {
			const to = [all.relationships[`${model}.${field}`]?.to ?? []].flat();
			return to.length === 0 ? [] : [{ field, to }];
		}),
		several = links.find(({ to }) => to.length > 1),
		rows = crossed(false),
		[list] = crossed(true),
		// a list of values is filtered by one it holds
		lists = fields.filter((field) => {
			const spec = all.models[model]?.fields[field];
			return (spec?.kind === 'text' || spec?.kind === 'enum') && spec.many === true;
		}),
		// a link is filtered by what its row shows only where the query joins it: each is said, so none is taken for another
		alone = links.filter(
			({ field, to }) => to.length === 1 && !joins.some(({ relation }) => relation === field)
		),
		forms = [
			...(period === undefined
				? []
				: [
						`${period}: { starts_within | overlaps: ${all.models[model]?.fields[period]?.kind === 'period' && all.models[model].fields[period].of === 'instant' ? '{ start: "2026-01-05T00:00:00Z", end: "2026-01-06T00:00:00Z" }' : '{ from: "2026-01-05", to: "2026-01-05" }'} }`
					]),
			...(lists.length === 0 ? [] : [`${lists.join(' | ')}: { has: value }`]),
			...(several === undefined ? [] : [`${several.field}: { ${several.to[0]}: { eq: id } }`]),
			...[...Map.groupBy(rows, ({ by }) => by)].map(
				([by, of]) => `${of.map(({ relation }) => relation).join(' | ')}: ${by}`
			),
			...(list === undefined ? [] : [`${list.relation}: ${list.by}`])
		],
		single = links.filter(({ to }) => to.length === 1),
		byId =
			single.length === 0
				? ''
				: `${forms.length === 0 ? '' : '; '}any link by id { ${single[0]?.field}: { in: ["019…"] } }${alone.length === 0 || rows.length === 0 ? '' : `, by id alone ${alone.map(({ field }) => field).join(', ')}`}`;
	return forms.length === 0 && byId === ''
		? []
		: [
				`  where, beside plain fields: ${forms.length === 0 ? '' : `{ ${forms.join(', ')} }`}${byId}${period === undefined ? '' : `; order_by { ${period}: "asc" }`}`
			];
}

const allowedOf = (columns: readonly string[], allowed: ReturnType<typeof writable_columns>) =>
	allowed === 'all' ? columns : columns.filter((column) => allowed.has(column));

/** What every row has of itself, which nobody expects to set. */
const OF_THE_ROW: ReadonlySet<string> = new Set(['id', 'revision', ...KEPT]);
/** The columns of `model` itself this caller sets by `verb`. */
const settable = (
	m: EngineManifest,
	a: Authority,
	model: string,
	verb: 'create' | 'update'
): readonly string[] =>
	allowedOf(
		layered(m).exposures[model]?.[verb]?.columns[model] ?? [],
		writable_columns(a, model, verb)
	);
/** What a read of `model` shows that none of `verbs` sets, each with the moves of a state that fill it. */
const neverSet = (
	m: EngineManifest,
	a: Authority,
	model: string,
	verbs: readonly ('create' | 'update')[]
): readonly { readonly field: string; readonly moves: readonly string[] }[] => {
	const set = new Set(verbs.flatMap((verb) => settable(m, a, model, verb))),
		fields = layered(m).models[model]?.fields ?? {};
	return readFields(m, a, model)
		.filter((field) => !set.has(field))
		.map((field) => {
			const moves = Object.entries(fields).flatMap(([name, spec]) =>
				spec.kind !== 'state'
					? []
					: Object.entries(spec.states).flatMap(([state, { stamp }]) =>
							stamp === field ? [`${name} becomes ${state}`] : []
						)
			);
			return { field, moves };
		});
};
type Verb = (typeof VERBS)[number];

/** What a read shows that one of these writes does not take, or where that is most of it, all it takes: a value asked for another is not dropped unsaid. */
const untakenLine = (
	m: EngineManifest,
	a: Authority,
	model: string,
	verbs: readonly ('create' | 'update')[]
): readonly string[] => {
	const said = verbs.flatMap((verb) => {
		const takes = new Set(settable(m, a, model, verb)),
			untaken = readFields(m, a, model).filter((field) => !takes.has(field));
		if (untaken.length === 0) return [];
		return [
			untaken.length > takes.size
				? `${verb} takes only ${[...takes].join(', ')} of these fields`
				: `${verb} takes no ${untaken.join(', ')}`
		];
	});
	return said.length === 0 ? [] : [`  ${said.join('; ')}`];
};
/** Where an update may take each state from where it stands: a shape lists every state, and most moves are refused. */
const moveLines = (m: EngineManifest, a: Authority, model: string): readonly string[] =>
	settable(m, a, model, 'update').flatMap((field) => {
		const spec = layered(m).models[model]?.fields[field];
		if (spec?.kind !== 'state') return [];
		const from = Object.entries(spec.states).flatMap(([state, { to = [] }]) => {
			const open = to.filter((next) => admitMove(a, model, field, state, next));
			return open.length === 0 ? [] : [`${state} to ${open.join(' or ')}`];
		});
		return [
			`  ${field} moves only from ${from.length === 0 ? 'nowhere: no update changes it' : from.join(', ')}`
		];
	});

/** The policies whose check judges a write; none where a grant lets it through unchecked. */
const judgesOf = (a: Authority, model: string, verb: Verb): readonly string[] => {
	const arms = a.admin ? [] : writeArms(a, model, verb);
	return arms.every((arm) => arm.check) ? [...new Set(arms.map((arm) => arm.policy))] : [];
};

/** The writes whose shape is a model's own: a delete and an erase take targets alone. */
const SHAPED = ['create', 'update'] as const;
/** The writes this caller may make on `model`, each with what it takes and the policies whose check judges it. */
function writeLines(m: EngineManifest, a: Authority, model: string, shapes: Shapes): string[] {
	const acts = callablesFor(m, a),
		moved = neverSet(m, a, model, SHAPED).filter(({ moves }) => moves.length > 0);
	const lines = VERBS.filter((verb) => acts.has(`${model}.${verb}`)).map((verb) => {
		const judges = judgesOf(a, model, verb),
			checked = judges.length === 0 ? '' : ` · checked by ${judges.join(', ')}`;
		return `${shapeLine('', shapes.get(writeKey(model, verb)) ?? writeKey(model, verb))}${checked}`;
	});
	if (lines.length === 0) return lines;
	return [
		...lines,
		...untakenLine(
			m,
			a,
			model,
			SHAPED.filter((verb) => acts.has(`${model}.${verb}`))
		),
		...(acts.has(`${model}.update`) ? moveLines(m, a, model) : []),
		...(moved.length === 0
			? []
			: [
					`  filled by itself: ${moved.map(({ field, moves }) => `${field} when ${moves.join(' or ')}`).join(', ')}`
				])
	];
}

/** How a read of `model` searches: its ranked words, its named indexes and its meaning. */
function searchLines(m: EngineManifest, model: string, fields: readonly string[]): string[] {
	const spec = m.models[model]?.search;
	const text = (spec?.text ?? []).filter((field) => fields.includes(field));
	return [
		...(text.length === 0
			? []
			: [
					`  search: "<words>" ranks over ${text.join(', ')}; where: { $search: "<words>" } keeps the rows that hold every word`
				]),
		...Object.entries(spec?.indexes ?? {}).map(
			([name, index]) =>
				`  search { ${name}: ${JSON.stringify(
					Object.fromEntries(
						Object.entries(index.input).map(([field, kind]) => [
							field,
							describe_kind(kind, (custom) => m.custom_fields[custom]?.shape)
						])
					)
				)} } ${said(m, index.description)}`
		),
		...(spec?.semantic === undefined
			? []
			: [`  search { semantic: "<text>" } by meaning over ${spec.semantic.fields.join(', ')}`])
	];
}

/**
 * A model as a read and a write name it: a row of each query this caller holds, how it searches and what each write
 * takes; `undefined` for a name this caller reaches by neither.
 */
export function modelCard(
	m: EngineManifest,
	a: Authority,
	name: string,
	shapes: Shapes
): string | undefined {
	const queries = toldQueries(m, a, name),
		{ rows, shared } = rowTexts(
			m,
			queries.map((query) => ({ model: name, query }))
		);
	const lines = [
		...[...shared].map(([type, text]) => `  type ${type} = ${text}`),
		...queries.map((query) => `  rows of "${query}": ${rows.get(rowKey(name, query)) ?? ''}`),
		...modelDetail(m, a, name, true, shapes)
	];
	return lines.length === 0 ? undefined : lines.join('\n');
}

const modelOf = (callable: string) => callable.slice(0, callable.lastIndexOf('.'));

/** What a row holds in lists and objects of its own (an invoice's lines): a search looks in none of it, and finding nothing would say it had. */
const UNSEARCHED: ReadonlySet<string> = new Set(['json', 'object', 'custom']);
const searchText = (
	m: EngineManifest,
	model: string,
	fields: readonly string[]
): readonly string[] => {
	const text = m.models[model]?.search?.text ?? [],
		spec = layered(m).models[model]?.fields ?? {},
		beyond = fields.filter(
			(field) => !text.includes(field) && UNSEARCHED.has(spec[field]?.kind ?? '')
		);
	return text.length === 0
		? []
		: [`$search${beyond.length === 0 ? '' : ` (not ${beyond.join(', ')})`}`];
};

/** A model on one line: a row of each query, as `rowTexts` has them, its writes and what they do not set, and its money. */
const modelLine = (
	m: EngineManifest,
	a: Authority,
	model: string,
	rows: readonly string[],
	writes: readonly string[] | undefined
): string => {
	const readable = rows.length === 0 ? [] : readFields(m, a, model),
		verbs = SHAPED.filter((verb) => writes?.includes(`${model}.${verb}`) === true),
		never = verbs.length === 0 ? [] : neverSet(m, a, model, SHAPED).map(({ field }) => field),
		set = [...new Set(SHAPED.flatMap((verb) => settable(m, a, model, verb)))],
		// (where a write sets the fewer, those are said)
		limits =
			never.length === 0
				? ''
				: never.length > set.length
					? ` (${set.length === 0 ? 'no field of its own' : `only ${set.join(', ')}`})`
					: ` (none sets ${never.join(', ')})`;
	return [
		`${model} ${rows.length === 0 ? 'no query' : rows.join('; ')}`,
		...(rows.length === 0 ? [] : searchText(m, model, readable)),
		writes === undefined
			? 'read-only'
			: `writes ${writes.map((callable) => callable.slice(model.length + 1)).join(', ')}${limits}`,
		...currencyText(m, model, readable)
	].join(' · ');
};

/** A line of the catalogue under its key. */
type Line = readonly [key: string, text: string];

const DECIDE: Line = ['native:decide', 'Approvals are decided by ctx.approvals.decide.'];
const WORKSPACE: Line = [
	'native:workspace',
	'Workspace name: read ctx.query.sys_workspace({ name: "default" }), then ctx.update.sys_workspace. No source change.'
];
const settingsLine = (m: EngineManifest): Line => [
	'native:settings',
	`Workspace settings: ctx.settings${m.workspace.signup === undefined ? '; no sign-up is declared' : ''}. Member edits (name, email auto-verifies / null cancels, kind, active, admin, team, handles) use ctx.update.sys_user. Describe 'system.models' for model IDs. Settings owns spending limits, secrets, keys, billing.`
];

/** Where the person's notices go, said to whoever may set it. */
const noticesText = (admin: boolean): string =>
	` Their notices: ctx.settings.notifications switches one channel on or off${admin ? '; `member` names another member' : ''}.`;
const personalLine = (m: EngineManifest, admin: boolean, notices: string): Line => [
	'native:personal',
	`Personal settings: read ctx.query.sys_user({ name: "personal", where: { id: { eq: ctx.actor.id } } }), then ctx.update.sys_user with its id and revision to change name, time_zone (null follows the workspace's) or preferences, merging the existing ones; locale is one of ${languagesOf(m).join(', ')}.${admin ? '' : ' Email and mobile number change only on the account page, which verifies them.'}${notices}`
];

/**
 * The catalogue's lines by key, one per thing this actor may use: skills, models, native operations, automations (each
 * with the input the checker types, `signatures`), syncs and MCP servers (each one line, however many tools).
 * `settings` is what this actor's `settings` changes: nothing, their own notices, or an administrator's workspace too.
 */
export function catalogueIndex(
	m: EngineManifest,
	a: Authority,
	skills: { readonly [name: string]: Skill },
	mcp: readonly McpServerLine[],
	acts: ReadonlyMap<string, Spec>,
	signatures: ReadonlyMap<string, string>,
	syncs: readonly Sync[],
	settings: 'none' | 'own' | 'workspace'
): CatalogueIndex {
	const callables = [...acts.keys()],
		ofModel = (callable: string) =>
			callable !== APPROVE && m.models[modelOf(callable)] !== undefined,
		writes = Map.groupBy(callables.filter(ofModel), modelOf),
		roots = readPaths(m, a).filter((path) => !path.includes('.')),
		reads = roots.flatMap((model) => toldQueries(m, a, model).map((query) => ({ model, query }))),
		{ rows, shared } = rowTexts(m, reads),
		personal = a.actor.kind === 'member' && readQueries(m, a, 'sys_user').includes('personal'),
		notices = settings === 'none' ? '' : noticesText(a.admin);
	const about = (automation: string) =>
		before(said(m, m.automations[automation]?.description ?? ''), '\n').trim();
	const lines: readonly Line[] = [
		...Object.entries(skills).map(([name, skill]): Line => [
			`skill:${name}`,
			`${name} — ${skillOf(skill.text).description}`
		]),
		...callables
			.filter((callable) => !ofModel(callable))
			.map((callable): Line => (callable === APPROVE ? DECIDE : [`native:${callable}`, callable])),
		...[...shared].map(([name, text]): Line => [`type:${name}`, `${name} = ${text}`]),
		...[...new Set([...roots, ...writes.keys()])].map((model): Line => [
			`model:${model}`,
			modelLine(
				m,
				a,
				model,
				reads
					.filter((read) => read.model === model)
					// (a further query's name beside the fields of the first reads as one of them, and is asked for in `omit`)
					.map(
						({ query }, at) =>
							`${at === 0 ? query : `or name: "${query}"`} = ${rows.get(rowKey(model, query)) ?? ''}`
					),
				writes.get(model)
			)
		]),
		...[...signatures].map(([name, signature]): Line => [
			`automation:${name}`,
			`${signature} — ${about(name)}`
		]),
		...syncs.map(({ model, sync, modes }): Line => [
			`sync:${model}.${sync}`,
			`ctx.sync_control(${JSON.stringify(model)}, ${JSON.stringify(sync)}, ${modes.length === 0 ? '{}' : '{ mode, … }'}) — ${modes.length === 0 ? 'refresh' : modes.join(' | ')}`
		]),
		...(a.admin ? [WORKSPACE] : []),
		...(personal ? [personalLine(m, a.admin, notices)] : []),
		...(settings === 'workspace' ? [settingsLine(m)] : []),
		...mcp.map((server): Line => [`mcp:${server.server}`, mcpLine(server)])
	];
	return Object.fromEntries(lines);
}

/** One MCP server as the catalogue names it, with its tools' names. What each does is read when it is asked. */
export type McpServerLine = {
	readonly server: string;
	readonly label: string;
	readonly tools: readonly string[];
	/** Those that wait for their approval: how many are new and how many their server changed, and who approves where. */
	readonly waiting:
		{ readonly said: string; readonly names: readonly string[]; readonly once: string } | undefined;
};
/** As many characters of tool names as a server's line carries: past it the line says how many, and no more. */
const MCP_NAMES = 320;
/** A server costs one line of the catalogue, with three tools or three hundred. */
const mcpLine = ({ server, label, tools, waiting }: McpServerLine): string => {
	const named = (names: readonly string[]) => {
		const said = names.join(', ');
		return said !== '' && said.length <= MCP_NAMES ? `: ${said}` : '';
	};
	const held =
		waiting === undefined
			? ''
			: `; ${waiting.said}, waiting for approval${named(waiting.names)}. Each runs once ${waiting.once}`;
	return `${server} (${label}) — ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}${named(tools)}${held}`;
};

const SECTIONS = [
	['skill:', 'Skills (skill reads one)'],
	['type:', 'Row types the models below share'],
	[
		'model:',
		'Models (model, the name of a query = a row of it, exactly: where, order_by and aggregate name its fields alone; every row, joined too, has id and revision, and without Kept only the times it names. $search: found by words, where: { $search: words }, but for those in the fields after not: read them before saying none; the others by their own text fields. Only the listed writes are there: update is ctx.update.<model>'
	],
	['native:', 'Native operations'],
	['automation:', 'Automations'],
	['sync:', 'Syncs'],
	[
		'mcp:',
		"MCP servers (call mcp { server, tool, input }; describe_workspace 'mcp:<server>' lists a server's tools with what each does, 'mcp:<server>.<tool>' gives one's input)"
	]
] as const;

const NOTE_CHANGES = 10;

/**
 * The catalogue note: at a conversation's start (or after a compaction), every line; once it changes (a merge, a release,
 * a change of the person's grants), only what changed
 * since the last note: added or changed lines, removed names, or counts past `NOTE_CHANGES`; `undefined` when nothing
 * changed since.
 */
export function catalogueNote(
	index: CatalogueIndex,
	previous: CatalogueIndex | undefined
): string | undefined {
	const sec = (keys: readonly string[]) =>
		SECTIONS.flatMap(([prefix, title]) => {
			const lines = keys.filter((key) => key.startsWith(prefix)).map((key) => index[key] ?? '');
			if (lines.length === 0) return [];
			const shown =
					prefix === 'model:'
						? keys.filter((key) => /^(?:model|type):/.test(key)).map((key) => index[key] ?? '')
						: [],
				types = rowTypesOf(shown),
				[, link, to] = /(\w+)\??: \{ model: "(\w+)"; id: /.exec(shown.join('\n')) ?? [],
				several =
					link === undefined
						? ''
						: `. A link to one of several models: where { ${link}: { ${to}: { eq: id } } }`;
			return [
				`${title}${prefix === 'model:' ? `${several}${types === '' ? '' : `. ${types}`})` : ''}:`,
				...lines.map((line) => `- ${line}`)
			];
		});
	if (previous === undefined) return ['[Catalogue]', ...sec(Object.keys(index))].join('\n');
	const changed = Object.keys(index).filter((key) => previous[key] !== index[key]);
	const removed = Object.keys(previous).filter((key) => index[key] === undefined);
	if (changed.length === 0 && removed.length === 0) return undefined;
	const name = (key: string) => key.slice(key.indexOf(':') + 1);
	if (changed.length + removed.length > NOTE_CHANGES) {
		const added = changed.filter((key) => previous[key] === undefined).length;
		return `[Catalogue changed] ${added} added, ${changed.length - added} changed, ${removed.length} removed: describe_workspace and skill read them.`;
	}
	return [
		'[Catalogue changed]',
		...sec(changed),
		...(removed.length === 0 ? [] : [`Removed: ${removed.map(name).join(', ')}`])
	].join('\n');
}
