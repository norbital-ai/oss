// The workspace as names and shapes a script can use: each model's card (its fields, what a row of each query holds,
// its search and what each write takes) and the catalogue note a conversation carries, both read off the manifest and the
// caller's authority.
import { query_fields, query_of } from '@norbital-ai/store';
import { describe_kind, kind_label } from '@norbital-ai/store/kind';
import { admitMove, exposed, narrowerThan, writable_columns } from '../../access/authority.ts';
import { catalog_of } from '../../access/pred.ts';
import type { Authority } from '../../contracts.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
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
import { rowKey, writeKey, type Shapes, type Shown } from './shapes.ts';
import {
	APPROVE,
	VERBS,
	type CatalogueIndex,
	type Skill,
	type Spec
} from './types.ts';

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
			: [{ relation, path: below, model, many: relationships[`${owner}.${relation}`] === undefined }];
	});
}

/** The fields a query shows at `path` in place of no joined row: `'all'`, or those it names. */
function shownAt(m: EngineManifest, path: string, query: string): 'all' | readonly string[] {
	const fields = queryLayers(m, before(path, '.'), query)[path]?.fields ?? 'all',
		joined = new Set(nested(m, path, query).map(({ relation }) => relation));
	return fields === 'all' ? 'all' : fields.filter((field) => field !== 'id' && field !== 'revision' && !joined.has(field));
}

/** The model's own fields that the queries this caller holds show between them. */
export const readFields = (m: EngineManifest, a: Authority, model: string): readonly string[] => [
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
		(query, at) => !held.some((other, i) => i !== at && within(query, other) && (i < at || !within(other, query)))
	);
};
/** What the checker is asked of these models: a row of each query told and, for a change, what each write takes. */
export const toldShapes = (
	m: EngineManifest,
	a: Authority,
	models: readonly string[],
	writes: boolean
): readonly Shown[] => {
	const acts = callablesFor(m, a);
	return models.map((model) => ({
		model,
		queries: toldQueries(m, a, model),
		writes: writes ? SHAPED.filter((verb) => acts.has(`${model}.${verb}`)) : []
	}));
};

/** What a joined row holds, as the catalogue lists it: its fields (`…` for every one of its model's), then its own joins. */
function joinGives(m: EngineManifest, one: ReturnType<typeof nested>[number], query: string): string {
	const shown = shownAt(m, one.path, query);
	return `{ ${[...(shown === 'all' ? ['…'] : shown), ...nested(m, one.path, query).map((next) => joinShown(m, next, query))].join(', ')} }${one.many ? '[]' : ''}`;
}
const joinShown = (m: EngineManifest, one: ReturnType<typeof nested>[number], query: string) =>
	`${one.relation}: ${joinGives(m, one, query)}`;

/** Who made and last changed a row, and when. */
const KEPT_OF_A_ROW = ['created_at', 'created_by', 'updated_at', 'updated_by'] as const;
/** How many of a model's fields a query may leave out and still be told by what it leaves out. */
const LEFT_OUT = 6;
/** What a row of a query holds, against the model's `fields` as the line before lists them: `list { every field, party: { name } }`. */
export function queryGives(m: EngineManifest, model: string, query: string, fields: readonly string[]): string {
	const joins = nested(m, model, query),
		joined = new Set(joins.map(({ relation }) => relation)),
		own = shownAt(m, model, query),
		shown = own === 'all' ? new Set(fields) : new Set(own),
		level = query_of(catalog_of(m), model, query)?.root,
		held = new Set(level === undefined ? [] : query_fields(level)),
		without = fields.filter((field) => !shown.has(field) && !joined.has(field)),
		// (the heading says a row of every field has those too)
		but = [...without, ...KEPT_OF_A_ROW.filter((field) => !held.has(field))],
		told =
			without.length > LEFT_OUT || (without.length > 0 && without.length >= shown.size)
				? [...shown]
				: [`every field${but.length === 0 ? '' : ` but ${but.join(' and ')}`}`];
	return `${query} { ${[...told, ...joins.map((one) => joinShown(m, one, query))].join(', ')} }`;
}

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
const labelLine = (m: EngineManifest, model: string, shown: readonly string[]): readonly string[] => {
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

/** What a model's catalogue line leaves out: a row of each query spelled out, how its `where` names a link or a period, what the pages call its fields, how a read searches it and, for a change, what each write takes. */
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
		...rowLines(model, queries, shapes),
		...queries.slice(0, 1).flatMap((query) => whereLine(m, model, query)),
		...amountLine(m, model, fields),
		...(queries.length === 0 ? [] : [...labelLine(m, model, fields), ...searchLines(m, model, fields)]),
		...(writes ? writeLines(m, a, model, shapes) : [])
	];
}

/** A model's column in words: a link by its target, money by its currency, a period by the names of its ends. */
const columnKind = (m: EngineManifest, model: string, field: string): string => {
	const all = layered(m),
		link = all.relationships[`${model}.${field}`],
		spec = all.models[model]?.fields[field];
	if (link !== undefined) return `link to ${[link.to].flat().join(' | ')}`;
	if (spec === undefined) return 'computed';
	if (spec.kind === 'period') return spec.of === 'date' ? 'period { from, to }' : 'period { start, end }';
	// money says its currency: a sum of it is in that one, or per row in the field that names it
	const kind = kind_label(spec),
		currency = currencyOf(m, model, field);
	if (currency === undefined) return kind;
	return 'field' in currency
		? `${kind} in each row's ${currency.field}`
		: `${kind} ${currency.code}`;
};

/** The kinds whose value is a number written as text. */
const AMOUNTS: ReadonlySet<string> = new Set(['decimal', 'money', 'sum']);
/** A shape says `string` of an amount as it does of a name: which fields hold one. */
const amountLine = (m: EngineManifest, model: string, fields: readonly string[]): readonly string[] => {
	const amounts = fields.filter((field) => AMOUNTS.has(layered(m).models[model]?.fields[field]?.kind ?? ''));
	return amounts.length === 0 ? [] : [`  amounts, text like "12.50" and never a number: ${amounts.join(', ')}`];
};

/** A model's fields by name, each with its kind. */
export const fieldKinds = (
	m: EngineManifest,
	model: string,
	fields: readonly string[]
): Record<string, string> => Object.fromEntries(fields.map((field) => [field, columnKind(m, model, field)]));

/** An object's or a custom field's own shape, which its label leaves out. */
const insideOf = (m: EngineManifest, model: string, field: string): string => {
	const spec = layered(m).models[model]?.fields[field];
	return spec === undefined || (spec.kind !== 'object' && spec.kind !== 'custom')
		? ''
		: ` ${JSON.stringify(describe_kind(spec, (custom) => m.custom_fields[custom]?.shape))}`;
};

/** Whether a read may answer null for a model's own column. */
const mayBeNull = (m: EngineManifest, model: string, field: string): boolean => {
	const all = layered(m);
	return (all.relationships[`${model}.${field}`] ?? all.models[model]?.fields[field])?.optional === true;
};

/** A shape under its line, what it names (`T1 = …`) below it. */
const shapeLine = (lead: string, shape: string): string => `  ${lead}${shape.replaceAll('\n', '\n    ')}`;
/** A row of each query told of `model`. */
const rowLines = (model: string, queries: readonly string[], shapes: Shapes): readonly string[] =>
	queries.flatMap((query) => {
		const row = shapes.get(rowKey(model, query));
		return row === undefined ? [] : [shapeLine(`rows of "${query}": `, row)];
	});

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
				return field === undefined ? [] : [{ relation: one.relation, by: `{ ${many ? 'some' : 'is'}: { ${field}: { eq: … } } }` }];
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
		alone = links.filter(({ field, to }) => to.length === 1 && !joins.some(({ relation }) => relation === field)),
		forms = [
			...(period === undefined ? [] : [`${period}: { starts_within | overlaps: ${columnKind(m, model, period).slice('period '.length)} }`]),
			...(lists.length === 0 ? [] : [`${lists.join(' | ')}: { has: value }`]),
			...(several === undefined ? [] : [`${several.field}: { ${several.to[0]}: { eq: id } }`]),
			...[...Map.groupBy(rows, ({ by }) => by)].map(([by, of]) => `${of.map(({ relation }) => relation).join(' | ')}: { in: ids } or ${by}`),
			...(alone.length === 0 ? [] : [`${alone.map(({ field }) => field).join(' | ')}: { in: ids }${rows.length === 0 ? '' : ' alone, not joined'}`]),
			...(list === undefined ? [] : [`${list.relation}: ${list.by}`])
		];
	return forms.length === 0
		? []
		: [
				`  where of "${query}", by the fields its rows show: { ${forms.join(', ')} }${period === undefined ? '' : `; order_by { ${period}: "asc" }`}`
			];
}

const allowedOf = (columns: readonly string[], allowed: ReturnType<typeof writable_columns>) =>
	allowed === 'all' ? columns : columns.filter((column) => allowed.has(column));

/** What every row has of itself, which nobody expects to set. */
const OF_THE_ROW: ReadonlySet<string> = new Set(['id', 'revision', ...KEPT_OF_A_ROW]);
/** The kinds a field's own label says are worked out. */
const WORKED_OUT: ReadonlySet<string> = new Set(['seq', 'sum', 'count']);
/** The columns of `model` itself this caller sets by `verb`. */
const settable = (m: EngineManifest, a: Authority, model: string, verb: 'create' | 'update'): readonly string[] =>
	allowedOf(layered(m).exposures[model]?.[verb]?.columns[model] ?? [], writable_columns(a, model, verb));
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
				spec.kind !== 'state' ? [] : Object.entries(spec.states).flatMap(([state, { stamp }]) => (stamp === field ? [`${name} becomes ${state}`] : []))
			);
			return { field, moves };
		});
};
type Verb = (typeof VERBS)[number];

/** What a read shows that one of these writes does not take, or where that is most of it, all it takes: a value asked for another is not dropped unsaid. */
const untakenLine = (m: EngineManifest, a: Authority, model: string, verbs: readonly ('create' | 'update')[]): readonly string[] => {
	const said = verbs.flatMap((verb) => {
		const takes = new Set(settable(m, a, model, verb)),
			untaken = readFields(m, a, model).filter((field) => !takes.has(field));
		if (untaken.length === 0) return [];
		return [untaken.length > takes.size ? `${verb} takes only ${[...takes].join(', ')} of these fields` : `${verb} takes no ${untaken.join(', ')}`];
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
		return [`  ${field} moves only from ${from.length === 0 ? 'nowhere: no update changes it' : from.join(', ')}`];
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
		...untakenLine(m, a, model, SHAPED.filter((verb) => acts.has(`${model}.${verb}`))),
		...(acts.has(`${model}.update`) ? moveLines(m, a, model) : []),
		...(moved.length === 0
			? []
			: [`  filled by itself: ${moved.map(({ field, moves }) => `${field} when ${moves.join(' or ')}`).join(', ')}`])
	];
}

/** How a read of `model` searches: its ranked words, its named indexes and its meaning. */
function searchLines(m: EngineManifest, model: string, fields: readonly string[]): string[] {
	const spec = m.models[model]?.search;
	const text = (spec?.text ?? []).filter((field) => fields.includes(field));
	return [
		...(text.length === 0
			? []
			: [`  search: "<words>" ranks over ${text.join(', ')}; where: { $search: "<words>" } keeps the rows that hold every word`]),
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
 * A model as a read and a write name it: its fields, a row of each query this caller holds, how it searches and what each
 * write takes; `undefined` for a name this caller reaches by neither.
 */
export function modelCard(m: EngineManifest, a: Authority, name: string, shapes: Shapes): string | undefined {
	const queries = toldQueries(m, a, name),
		fields = readFields(m, a, name);
	const lines = [
		...(queries.length === 0
			? []
			: [
					`  fields ${Object.entries(fieldKinds(m, name, fields))
						.map(([field, kind]) => `${field} ${kind}${insideOf(m, name, field)}`)
						.join(', ')}`,
					...rowLines(name, queries, shapes),
					...queries.slice(0, 1).flatMap((query) => whereLine(m, name, query)),
					...searchLines(m, name, fields)
				]),
		...writeLines(m, a, name, shapes)
	];
	return lines.length === 0 ? undefined : lines.join('\n');
}

const modelOf = (callable: string) => callable.slice(0, callable.lastIndexOf('.'));

/** A model on one line. It names every field and what a row of each query holds: a name left off is one Norbius guesses or probes for. */
const modelLine = (
	m: EngineManifest,
	model: string,
	queries: readonly string[],
	readable: readonly string[],
	writes: readonly string[] | undefined,
	unset: { readonly never: readonly string[]; readonly set: readonly string[] } | undefined
): string => {
	const fields = Object.entries(fieldKinds(m, model, readable));
	// (a seq or a total says so by its kind; where a write sets the fewer, those are said)
	const never = (unset?.never ?? []).filter((field) => !WORKED_OUT.has(layered(m).models[model]?.fields[field]?.kind ?? '') && !fields.some(([name, kind]) => name === field && kind === 'computed')),
		set = unset?.set ?? [],
		limits = never.length === 0 ? '' : never.length > set.length ? ` (${set.length === 0 ? 'no field of its own' : `only ${set.join(', ')}`})` : ` (none sets ${never.join(', ')})`;
	const shown = ([field, kind]: readonly [string, string]) =>
		`${field}: ${kind.replace(/^link to /, 'id of ')}${mayBeNull(m, model, field) ? ' | null' : ''}`;
	return [
		`${model}(${fields.map(shown).join(', ')})`,
		queries.length === 0 ? 'no query' : `queries ${queries.map((query) => queryGives(m, model, query, readable)).join('; ')}`,
		writes === undefined
			? 'read-only'
			: `writes ${writes.map((callable) => callable.slice(model.length + 1)).join(', ')}${limits}`
	].join(' ');
};

/** A line of the catalogue under its key. */
type Line = readonly [key: string, text: string];

const DECIDE: Line = ['native:decide', 'ctx.approvals.decide(request_id, { revision, decision, reason? })'];
const WORKSPACE: Line = [
	'native:workspace',
	'Workspace display settings: read ctx.query.sys_workspace({ name: "default" }), then ctx.update.sys_workspace with its id and revision to change name. Administrator only; no source change. Private sys_config is not an editable model.'
];
const settingsLine = (m: EngineManifest): Line => [
	'native:settings',
	`Workspace settings { op, input } (confirmed): inviteMany { invitations: [{ email?, phone?, team? }] }; revokeInvitation, resendInvitation { id };${m.workspace.signup === undefined ? '' : ' setSignup { open };'} set_agent { system1?, system2?, models?, system?: { automations } }; set_retention { every_days?, hour?, notifications_days?, runs_days? }; set_access { invitation_days?, session_days? }. Member edits (name, email auto-verifies / null cancels, kind, active, admin, team, handles) use confirmed ctx.update.sys_user. Describe 'system' for settings, 'system.models' for model IDs. Settings owns spending limits, secrets, keys, billing.`
];

/** Where the person's notices go, said to whoever may set it. */
const noticesText = (admin: boolean): string =>
	` Notices: settings { op: 'notifications', input: { channel?: 'email' | 'sms', approvals?: boolean${admin ? ', alerts?: boolean' : ''} } } sets where the person's notices go and whether approval requests${admin ? ' and workspace alerts (a failed automation or sync, the AI limit)' : ''} reach them there.`;
const personalLine = (m: EngineManifest, admin: boolean, notices: string): Line => [
	'native:personal',
	`Personal settings: read ctx.query.sys_user({ name: "personal", where: { id: { eq: ctx.actor.id } } }), then ctx.update.sys_user with its id and revision to change name, time_zone (IANA, e.g. Asia/Singapore; null follows the workspace's) or preferences, merging the existing ones: appearance light, dark or system; locale one of ${(m.workspace.languages ?? ['en']).join(', ')}; sounds a boolean.${admin ? '' : ' Email and mobile number change only on the account page, which verifies them.'}${notices}`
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
		...[...new Set([...roots, ...writes.keys()])].map((model): Line => {
			const queries = roots.includes(model) ? toldQueries(m, a, model) : [];
			const sets = writes.get(model)?.some((callable) => /\.(?:create|update)$/.test(callable)) === true;
			return [`model:${model}`, modelLine(m, model, queries, queries.length === 0 ? [] : readFields(m, a, model), writes.get(model), sets ? { never: neverSet(m, a, model, ['create', 'update']).map(({ field }) => field), set: [...new Set([...settable(m, a, model, 'create'), ...settable(m, a, model, 'update')])] } : undefined)];
		}),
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

/** One MCP server as the catalogue names it: the calls its tools answer to. What each does is read when it is asked. */
export type McpServerLine = {
	readonly server: string;
	readonly label: string;
	readonly tools: readonly string[];
};
/** As many characters of tool names as a server's line carries: past it the line says how many, and no more. */
const MCP_NAMES = 320;
/** A server costs one line of the catalogue, with three tools or three hundred. */
const mcpLine = ({ server, label, tools }: McpServerLine): string => {
	const names = tools.join(', ');
	return `${server} (${label}) — ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}${names.length <= MCP_NAMES ? `: ${names}` : ''}`;
};

const SECTIONS = [
	['skill:', 'Skills (skill reads one)'],
	[
		'model:',
		"Models (name(fields): `id of` is an id. Each query is a name to read by and what its rows hold, joined rows in braces, … being all their fields: where, order_by and aggregate name nothing else. Rows have id and revision, and with every field created_at, updated_at, created_by and updated_by, but those left out by name. Only the listed writes are there: update is ctx.update.<model>)"
	],
	['native:', 'Native operations'],
	['automation:', 'Automations'],
	['sync:', 'Syncs'],
	[
		'mcp:',
		"MCP servers (call tools.<name>; describe_workspace 'mcp:<server>' lists a server's tools with what each does, 'tools.<name>' gives one's input)"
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
			return lines.length === 0 ? [] : [`${title}:`, ...lines.map((line) => `- ${line}`)];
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
