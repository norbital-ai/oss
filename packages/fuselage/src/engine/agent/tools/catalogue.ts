// The workspace as names and shapes a script can use: each model's card (its fields, the relations it nests, its
// search and what each write takes) and the catalogue note a conversation carries, both read off the manifest and the
// caller's authority.
import { describe_kind, kind_label } from '@norbital-ai/store/kind';
import { exposed, writable_columns } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import {
	before,
	callablesFor,
	outputLayers,
	readOutputs,
	readPaths,
	relationsBelow,
	skillOf,
	writeArms,
	type FileSync
} from './helpers.ts';
import { beyondLayer, linkedModel, linkingModels } from './reach.ts';
import type { CallTypes } from '../code-mode-takes.ts';
import {
	APPROVE,
	VERBS,
	type CatalogueIndex,
	type Skill,
	type Spec
} from './types.ts';

/** A money field's currency: the code it is fixed in (its own, else the workspace's), or the field each row names it in. */
export const currencyOf = (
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

/** The relations a read may nest below `path` in an output, each with its model and what it holds: one of it, or a list. */
export function nested(m: EngineManifest, path: string, output: string) {
	const root = before(path, '.'),
		models = layers(m)[root] ?? {},
		owner = models[path] ?? root,
		{ relationships } = layered(m);
	return relationsBelow(Object.keys(outputLayers(m, root, output)), path).flatMap((relation) => {
		const below = `${path}.${relation}`,
			model = models[below];
		if (model === undefined) return [];
		const holds = relationships[`${owner}.${relation}`] === undefined ? `${model}[]` : model;
		return [{ relation, path: below, model, holds }];
	});
}

/** What this caller's reads offer at `path`, in the first output they hold or the one `named`; `undefined` where `path` is no model or relation path of theirs. */
export function layerAt(
	m: EngineManifest,
	a: Authority,
	path: string,
	named?: string
): ReturnType<CallTypes['layerOf']> {
	const root = before(path, '.'),
		held = readOutputs(m, a, root),
		output = held.find((one) => named === undefined || one === named);
	if (output === undefined || !readPaths(m, a).includes(path)) return undefined;
	const totals = exposed(m, root, path, layers(m)[root]?.[path] ?? root, output),
		more = beyondLayer(m, a, path, output);
	return {
		totals,
		fields: [...totals, ...(more?.fields ?? [])],
		joins: [
			...nested(m, path, output).map(({ relation }) => relation),
			...(more?.joins ?? []),
			...(more?.links.keys() ?? []),
			...(more === undefined ? [] : linkingModels(m, a, more.model))
		]
	};
}

/** What a read named `tools.read.<path>` joins, each relation with the fields and joins it answers there. */
export function joinsText(m: EngineManifest, a: Authority, call: string): string {
	const path = /^tools\.read\.(.+)$/.exec(call)?.[1] ?? '';
	if (!layerAt(m, a, path)?.joins.length) return '';
	const [output = 'default'] = readOutputs(m, a, before(path, '.'));
	return ` joins these, each with the fields written here:\n${joinShapes(
		m,
		a,
		path,
		output
	)
		.map((join) => `  ${join}\n`)
		.join('')}It`;
}

/** The links an output answers as an id, which no layer of it joins: each with the models it may name. */
const unjoined = (m: EngineManifest, model: string, output: string): readonly (readonly [string, readonly string[]])[] => {
	const joined = new Set(nested(m, model, output).map(({ relation }) => relation)),
		links = layered(m).relationships;
	return exposed(m, model, model, model, output).flatMap((field) => {
		const link = joined.has(field) ? undefined : links[`${model}.${field}`];
		return link === undefined ? [] : [[field, [link.to].flat()] as const];
	});
};
const joinLines = (m: EngineManifest, a: Authority, model: string, output: string): readonly string[] => {
	const joins = joinShapes(m, a, model, output),
		listed = nested(m, model, output).map((one) => one.model),
		linking = linkingModels(m, a, model).filter((name) => !listed.includes(name)),
		ids: string[] = [];
	for (const [field, models] of unjoined(m, model, output)) {
		const to = linkedModel(m, a, model, field),
			[own = 'default'] = to === undefined ? [] : readOutputs(m, a, to);
		if (to === undefined) ids.push(`${field} (${models.join(' | ')})`);
		else
			joins.push(
				`${field}: { fields: [${own === 'default' ? `any of ${to}` : exposed(m, to, to, to, own).join(', ')}] }`
			);
	}
	return [
		...(joins.length === 0 ? ['  joins nothing'] : ['  joins:', ...joins.map((join) => `    ${join}`)]),
		...(ids.length === 0 ? [] : [`  no join, only an id: ${ids.join(', ')}`]),
		...(linking.length === 0 ? [] : [`  joins as a list, and filters by some, none, every or count, by one link to this: ${linking.join(', ')}`])
	];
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
const labelLine = (m: EngineManifest, model: string, output: string): readonly string[] => {
	const fields = layered(m).models[model]?.fields ?? {};
	const labels = exposed(m, model, model, model, output).flatMap((field) => {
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

/** What a model's catalogue line leaves out: how a read joins and searches it and, for a change, what each write takes. */
export function modelDetail(
	m: EngineManifest,
	a: Authority,
	model: string,
	writes: boolean
): readonly string[] {
	const [output] = readOutputs(m, a, model),
		changes = writes ? writeLines(m, a, model) : [];
	return [
		...(output === undefined
			? []
			: [
					...labelLine(m, model, output),
					...joinLines(m, a, model, output),
					...searchLines(m, model, output)
				]),
		...changes
	];
}

/** A model's column in words: a link by its target, money by its currency. */
const columnKind = (m: EngineManifest, model: string, field: string): string => {
	const all = layered(m),
		link = all.relationships[`${model}.${field}`],
		spec = all.models[model]?.fields[field];
	if (link !== undefined) return `link to ${[link.to].flat().join(' | ')}`;
	if (spec === undefined) return 'computed';
	// money says its currency: a sum of it is in that one, or per row in the field that names it
	const kind = kind_label(spec),
		currency = currencyOf(m, model, field);
	if (currency === undefined) return kind;
	return 'field' in currency
		? `${kind} in each row's ${currency.field}`
		: `${kind} ${currency.code}`;
};

/** The fields an output answers at `path`, by name. */
export const fieldKinds = (
	m: EngineManifest,
	path: string,
	output: string
): Record<string, string> => {
	const root = before(path, '.'),
		model = layers(m)[root]?.[path] ?? root;
	return Object.fromEntries(
		exposed(m, root, path, model, output).map((field) => [field, columnKind(m, model, field)])
	);
};

/** An object's or a custom field's own shape, which its label leaves out. */
const insideOf = (m: EngineManifest, model: string, field: string): string => {
	const spec = layered(m).models[model]?.fields[field];
	return spec === undefined || (spec.kind !== 'object' && spec.kind !== 'custom')
		? ''
		: ` ${JSON.stringify(describe_kind(spec, (custom) => m.custom_fields[custom]?.shape))}`;
};

/** The fields a relation answers this caller where they are fewer than its model's own. */
function offered(
	m: EngineManifest,
	a: Authority,
	one: ReturnType<typeof nested>[number],
	output: string
): readonly string[] | undefined {
	const fields = [
			...exposed(m, before(one.path, '.'), one.path, one.model, output),
			...(beyondLayer(m, a, one.path, output)?.fields ?? [])
		],
		all = exposed(m, one.model, one.model, one.model, 'default');
	return all.length === fields.length && all.every((field) => fields.includes(field))
		? undefined
		: fields;
}

/** The relations a read nests at `path`, each with its fields where it answers fewer than its model does. */
function relationShapes(m: EngineManifest, a: Authority, path: string, output: string): string[] {
	return nested(m, path, output).map((one) => {
		const inside = [...(offered(m, a, one, output) ?? ['…']), ...relationShapes(m, a, one.path, output)];
		return `${one.relation}: ${one.holds} { ${inside.join(', ')} }`;
	});
}

/** The same relations as a request writes them. */
function joinShapes(m: EngineManifest, a: Authority, path: string, output: string): string[] {
	return nested(m, path, output).map((one) => {
		const fields = offered(m, a, one, output)?.join(', ') ?? `any of ${one.model}`;
		return `${one.relation}: { ${[`fields: [${fields}]`, ...joinShapes(m, a, one.path, output)].join(', ')} }`;
	});
}

/** The kinds a create never has to give: the engine sets them. */
const FILLED: ReadonlySet<string> = new Set(['seq', 'sum', 'count', 'state']);

/** Whether a create of `model` may leave `column` out: it is optional, has a default or is set for it. */
const omittable = (m: EngineManifest, model: string, column: string): boolean => {
	const all = layered(m),
		fields = all.models[model]?.fields ?? {},
		link = all.relationships[`${model}.${column}`] ?? fields[column];
	if (link === undefined || link.optional === true || link.default !== undefined) return true;
	const stamped = Object.values(fields).some(
		(d) => d.kind === 'state' && d.states[d.initial]?.stamp === column
	);
	return stamped || ('kind' in link && FILLED.has(link.kind));
};

const allowedOf = (columns: readonly string[], allowed: ReturnType<typeof writable_columns>) =>
	allowed === 'all' ? columns : columns.filter((column) => allowed.has(column));

/** What every row has of itself, which nobody expects to set. */
const OF_THE_ROW: ReadonlySet<string> = new Set(['id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by']);
/** The kinds a field's own label says are worked out. */
const WORKED_OUT: ReadonlySet<string> = new Set(['seq', 'sum', 'count']);
/** How many fields no write sets are said by name. */
export const UNSET_SAID = 12;
/** The columns of `model` itself this caller sets by `verb`. */
const settable = (m: EngineManifest, a: Authority, model: string, verb: 'create' | 'update'): readonly string[] =>
	allowedOf(layered(m).exposures[model]?.[verb]?.columns[model] ?? [], writable_columns(a, model, verb));
/** What a read of `model` shows that none of `verbs` sets, each with the state whose move fills it. */
const neverSet = (m: EngineManifest, a: Authority, model: string, verbs: readonly ('create' | 'update')[]): readonly string[] => {
	const [output] = readOutputs(m, a, model),
		set = new Set(verbs.flatMap((verb) => settable(m, a, model, verb))),
		fields = layered(m).models[model]?.fields ?? {};
	return (output === undefined ? [] : exposed(m, model, model, model, output))
		.filter((field) => !set.has(field) && !OF_THE_ROW.has(field))
		.map((field) => {
			const moves = Object.entries(fields).flatMap(([name, spec]) =>
				spec.kind !== 'state' ? [] : Object.entries(spec.states).flatMap(([state, { stamp }]) => (stamp === field ? [`${name} becomes ${state}`] : []))
			);
			return moves.length === 0 ? field : `${field} (filled when ${moves.join(' or ')})`;
		});
};
/** What the write `callable` cannot do without and what it never sets, said where its input is described. */
export const writeLimits = (m: EngineManifest, a: Authority, callable: string): { readonly needs: readonly string[]; readonly never: readonly string[] } => {
	const model = modelOf(callable),
		verb = callable.slice(model.length + 1),
		create = layered(m).exposures[model]?.create;
	return {
		needs: verb === 'create' ? settable(m, a, model, 'create').filter((column) => create?.filled?.[model]?.includes(column) !== true && !omittable(m, model, column)) : [],
		// (a create's own type says the one state a row starts in)
		never: verb === 'create' || verb === 'update' ? neverSet(m, a, model, [verb]).filter((field) => verb === 'update' || layered(m).models[model]?.fields[field]?.kind !== 'state') : []
	};
};

/** What a create takes at `path`: its columns, `?` where one may be left out, a kind where no read shows it. */
function createShape(m: EngineManifest, a: Authority, path: string): string {
	const root = before(path, '.'),
		model = layers(m)[root]?.[path] ?? root,
		create = layered(m).exposures[root]?.create,
		filled = create?.filled?.[path] ?? [];
	const shown = readOutputs(m, a, model)
		.slice(0, 1)
		.flatMap((output) => exposed(m, model, model, model, output));
	const columns = allowedOf(
		create?.columns[path] ?? [],
		path === root ? writable_columns(a, root, 'create') : 'all'
	).map((column) => {
		const optional = filled.includes(column) || omittable(m, model, column),
			name = optional ? `${column}?` : column;
		return shown.includes(column)
			? name
			: `${name}: ${columnKind(m, model, column)}${insideOf(m, model, column)}`;
	});
	const relations = relationsBelow(Object.keys(create?.columns ?? {}), path).map(
		(relation) => `${relation}?: ${createShape(m, a, `${path}.${relation}`)}[]`
	);
	return `{ ${[...columns, ...relations].join(', ')} }`;
}

type Verb = (typeof VERBS)[number];

/** What a write of `model` takes, after its verb. */
const takenBy = (m: EngineManifest, a: Authority, model: string, verb: Verb): string => {
	if (verb === 'create') return ` ${createShape(m, a, model)}`;
	if (verb !== 'update') return '';
	const paths = Object.entries(layered(m).exposures[model]?.update?.columns ?? {});
	const set = paths.flatMap(([path, columns]) =>
		path === model
			? allowedOf(columns, writable_columns(a, model, 'update'))
			: [`${path.slice(model.length + 1)} { ${columns.join(', ')} }`]
	);
	return ` set: ${set.join(', ')}`;
};

/** The policies whose check judges a write; none where a grant lets it through unchecked. */
const judgesOf = (a: Authority, model: string, verb: Verb): readonly string[] => {
	const arms = a.admin ? [] : writeArms(a, model, verb);
	return arms.every((arm) => arm.check) ? [...new Set(arms.map((arm) => arm.policy))] : [];
};

/** The writes this caller may make on `model`, each with what it takes and the policies whose check judges it. */
function writeLines(m: EngineManifest, a: Authority, model: string): string[] {
	const acts = callablesFor(m, a),
		never = neverSet(m, a, model, ['create', 'update']),
		sets = acts.has(`${model}.create`) || acts.has(`${model}.update`);
	// (past so many, what each write takes above is the shorter say)
	const lines = VERBS.filter((verb) => acts.has(`${model}.${verb}`)).map((verb) => {
		const judges = judgesOf(a, model, verb),
			checked = judges.length === 0 ? '' : ` · checked by ${judges.join(', ')}`;
		return `  ${verb}${takenBy(m, a, model, verb)}${checked}`;
	});
	return sets && never.length > 0 ? [...lines, never.length > UNSET_SAID ? '  no write sets any other field' : `  no write sets ${never.join(', ')}`] : lines;
}

/** How a read of `model` searches: its ranked words, its named indexes and its meaning. */
function searchLines(m: EngineManifest, model: string, output: string): string[] {
	const spec = m.models[model]?.search,
		fields = exposed(m, model, model, model, output);
	const text = (spec?.text ?? []).filter((field) => fields.includes(field));
	return [
		...(text.length === 0
			? []
			: [`  search "<words>" ranks over ${text.join(', ')}; where $search requires every word`]),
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

/** What a read of `name` answers and nests, and how a read of a whole model searches. */
function readLines(m: EngineManifest, a: Authority, name: string, output: string): string[] {
	const root = before(name, '.'),
		model = layers(m)[root]?.[name] ?? root;
	const fields = Object.entries(fieldKinds(m, name, output)).map(
		([field, kind]) => `${field} ${kind}${insideOf(m, model, field)}`
	);
	return [
		`  fields${output === 'default' ? '' : ` of output ${output}`} ${fields.join(', ')}`,
		...relationShapes(m, a, name, output).map((relation) => `  nests ${relation}`),
		...(name === root ? searchLines(m, root, output) : [])
	];
}

/**
 * A model, or a relation path (`orders.lines`), as a request and a write name it: what a read answers (`…` for every
 * field of a nested model), how it searches and what each write takes; `undefined` for a name this caller reaches by neither.
 */
export function modelCard(m: EngineManifest, a: Authority, name: string): string | undefined {
	const [output = 'default'] = readOutputs(m, a, before(name, '.')),
		reads = readPaths(m, a).includes(name) ? readLines(m, a, name, output) : [];
	const lines = [...reads, ...writeLines(m, a, name)];
	return lines.length === 0 ? undefined : lines.join('\n');
}

const modelOf = (callable: string) => callable.slice(0, callable.lastIndexOf('.'));

/** A model on one line. It names every field and relation the actor reads: a name left off is one Norbius guesses or probes for. */
const modelLine = (
	m: EngineManifest,
	model: string,
	outputs: readonly string[],
	writes: readonly string[] | undefined,
	unset: { readonly never: readonly string[]; readonly set: readonly string[] } | undefined
): string => {
	const first = outputs.slice(0, 1),
		fields = first.flatMap((output) => Object.entries(fieldKinds(m, model, output))),
		all = first.flatMap((output) => nested(m, model, output)),
		links = new Set(all.map(({ relation }) => relation)),
		joins = all.filter(({ relation }) => !fields.some(([field]) => field === relation)),
		reads = outputs.join(', ');
	// a link a read cannot follow is only the id it holds
	// (a seq or a total says so by its kind; where a write sets the fewer, those are said)
	const never = (unset?.never ?? []).filter((field) => !WORKED_OUT.has(layered(m).models[model]?.fields[field]?.kind ?? '') && !fields.some(([name, kind]) => name === field && kind === 'computed')),
		set = unset?.set ?? [],
		limits = never.length === 0 ? '' : never.length > set.length ? ` (${set.length === 0 ? 'no field of its own' : `only ${set.join(', ')}`})` : ` (none sets ${never.join(', ')})`;
	const kindOf = (field: string, kind: string) =>
		links.has(field) ? kind : kind.replace(/^link to /, 'id of ');
	return [
		`${model}(${fields.map(([field, kind]) => `${field}: ${kindOf(field, kind)}`).join(', ')})`,
		...(joins.length === 0
			? []
			: [`nests ${joins.map((one) => `${one.relation}: ${one.holds}`).join(', ')}`]),
		...(reads === 'default' ? [] : [`reads ${reads || 'none'}`]),
		writes === undefined
			? 'read-only'
			: `writes ${writes.map((callable) => callable.slice(model.length + 1)).join(', ')}${limits}`
	].join(' ');
};

/** A line of the catalogue under its key. */
type Line = readonly [key: string, text: string];

const DECIDE: Line = ['native:decide', 'decide(request_id, revision, decision, reason?)'];
const WORKSPACE: Line = [
	'native:workspace',
	'Workspace display settings: read sys_workspace, then act sys_workspace.update with its id and revision to change name. Administrator only; no source change. Private sys_config is not an editable model.'
];
const settingsLine = (m: EngineManifest): Line => [
	'native:settings',
	`Workspace settings { op, input } (confirmed): inviteMany { invitations: [{ email?, phone?, team? }] }; revokeInvitation, resendInvitation { id };${m.workspace.signup === undefined ? '' : ' setSignup { open };'} set_agent { system1?, system2?, models?, system?: { automations } }; set_retention { every_days?, hour?, notifications_days?, runs_days? }; set_access { invitation_days?, session_days? }. Member edits (name, email auto-verifies / null cancels, kind, active, admin, team, handles) use confirmed act sys_user.update. Describe 'system' for settings, 'system.models' for model IDs. Settings owns spending limits, secrets, keys, billing.`
];

/** Where the person's notices go, said to whoever may set it. */
const noticesText = (admin: boolean): string =>
	` Notices: settings { op: 'notifications', input: { channel?: 'email' | 'sms', approvals?: boolean${admin ? ', alerts?: boolean' : ''} } } sets where the person's notices go and whether approval requests${admin ? ' and workspace alerts (a failed automation or sync, the AI limit)' : ''} reach them there.`;
const personalLine = (m: EngineManifest, admin: boolean, notices: string): Line => [
	'native:personal',
	`Personal settings: read sys_user output personal (your id is actor.id), then act sys_user.update with its id and revision to change name, time_zone (IANA, e.g. Asia/Singapore; null follows the workspace's) or preferences, merging the existing ones: appearance light, dark or system; locale one of ${(m.workspace.languages ?? ['en']).join(', ')}; sounds a boolean.${admin ? '' : ' Email and mobile number change only on the account page, which verifies them.'}${notices}`
];

/**
 * The catalogue's lines by key, one per thing this actor may use: skills, models, native operations, automations (each
 * with the `run` input the checker types, `signatures`), file syncs and MCP servers (each one line, however many tools).
 * `settings` is what this actor's `settings` changes: nothing, their own notices, or an administrator's workspace too.
 */
export function catalogueIndex(
	m: EngineManifest,
	a: Authority,
	skills: { readonly [name: string]: Skill },
	mcp: readonly McpServerLine[],
	acts: ReadonlyMap<string, Spec>,
	signatures: ReadonlyMap<string, string>,
	syncs: readonly FileSync[],
	settings: 'none' | 'own' | 'workspace'
): CatalogueIndex {
	const callables = [...acts.keys()],
		ofModel = (callable: string) =>
			callable !== APPROVE && m.models[modelOf(callable)] !== undefined,
		writes = Map.groupBy(callables.filter(ofModel), modelOf),
		roots = readPaths(m, a).filter((path) => !path.includes('.')),
		personal = a.actor.kind === 'member' && readOutputs(m, a, 'sys_user').includes('personal'),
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
			const outputs = roots.includes(model) ? readOutputs(m, a, model) : [];
			const sets = writes.get(model)?.some((callable) => /\.(?:create|update)$/.test(callable)) === true;
			return [`model:${model}`, modelLine(m, model, outputs, writes.get(model), sets ? { never: neverSet(m, a, model, ['create', 'update']).map((one) => before(one, ' ')), set: [...new Set([...settable(m, a, model, 'create'), ...settable(m, a, model, 'update')])] } : undefined)];
		}),
		...[...signatures].map(([name, signature]): Line => [
			`automation:${name}`,
			`${signature} — ${about(name)}`
		]),
		...syncs.map(({ model, sync, modes }): Line => [
			`sync:${model}.${sync}`,
			`${model}.${sync} — ${modes.join(' | ')}`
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
		'Models (name(fields) nests relations. `link to` joins its model under that field name, `id of` is only the id. Workspace models also have id, revision, created_at, updated_at, created_by, updated_by. Only listed writes are available)'
	],
	['native:', 'Native operations'],
	['automation:', 'Automations (tools.run)'],
	['sync:', 'File syncs (tools.sync)'],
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
