// `describe_workspace` and `skill`: the workspace as a map, one name's card, and the skills this caller may read.
import { Effect } from 'effect';
import { Port, SKILL_FILE, type TypingPort } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { EFFECT_VERBS } from '../../../decl/model.ts';
import { scope_of } from '../../../decl/runtime/integration.ts';
import { SYSTEM_UI, envoyPolicyHint, workspaceChoice } from '../../../protocol/system-ui.ts';
import { can_open } from '../../../shell/nav.ts';
import type { Authority } from '../../contracts.ts';
import { accessSettings } from '../../identity/settings.ts';
import { integrationChoices } from '../../integrations/instances.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { retentionState } from '../../runs/retention.ts';
import type { CallTypes } from '../code-mode-takes.ts';
import { size } from '../context.ts';
import { isObj } from '../json.ts';
import { agentSettings } from '../settings.ts';
import type { ModelListing } from '../models.ts';
import { fieldKinds, joinsText, modelCard, nested, said, UNSET_SAID } from './catalogue.ts';
import { internal } from './consent.ts';
import { connectTool, describeTool, grepSource, skillTool } from './definitions.ts';
import { before, callablesFor, err, mcpNames, ok, readOutputs, readPaths, skillOf } from './helpers.ts';
import type { readTool } from './read.ts';
import { OVERVIEW_BYTES, type AddTool, type Skill, type ToolContext } from './types.ts';

/** What the catalogue declares beside models: each automation's call on one line, and the type of one call's input. */
export type Declarations = {
	readonly signatures: ReadonlyMap<string, string>;
	/** The declarations a script is checked under. */
	readonly scopeDts: string;
	readonly fallbackNames: string;
	/** `inputType` for this caller. */
	readonly inputOf: CallTypes['inputOf'];
	readonly layerOf: CallTypes['layerOf'];
	readonly limitsOf: CallTypes['limitsOf'];
};

// A settings link must have a usable destination, including in a blank workspace.
export function setupBlock(m: EngineManifest, setup: string, record?: string) {
	if (setup === 'envoy.create' && !Object.keys(m.policies).length) return envoyPolicyHint;
	if (setup !== 'secret.set') return undefined;
	const secrets = Object.keys(m.workspace.secrets ?? {});
	const usable = record === undefined ? secrets.length > 0 : secrets.includes(record);
	return usable ? undefined : 'Choose a declared secret.';
}

/** Why a form opens nothing yet: it needs an envoy or a shared connection to attach to, else `setupBlock`'s reason. */
const formBlock = (
	m: EngineManifest,
	setup: string,
	has: { readonly envoys: boolean; readonly connections: boolean }
) => {
	if (setup === 'channel.create' && !has.envoys)
		return 'No envoys exist. Channels attach to an existing envoy.';
	if (setup === 'integration.manage' && !has.connections) return 'No shared connection exists.';
	return setupBlock(m, setup);
};

const clipped = (text: string) => (text.length > 160 ? text.slice(0, 159) + '…' : text);

// A missing account does not mean the provider needs to be authored.
function forms(
	m: EngineManifest,
	has: { readonly envoys: boolean; readonly connections: boolean },
	canSearch: boolean
) {
	// A short list of declared options for an administrator. Grants still come from the access compiler.
	const names = Object.keys(m.policies);
	const shown = names
		.slice(0, 12)
		.map((name) => [name, clipped(m.policies[name]?.description ?? '')]);
	return [
		'Copy one form into connect. Replace <…> only.',
		'Use returned account states. Check missing settings here.',
		...(shown.length
			? [
					`Declared policies (${shown.length}/${names.length}): ${JSON.stringify(Object.fromEntries(shown))}`
				]
			: []),
		...(canSearch
			? [
					`Before filling one in, check the workspace's instructions with ${grepSource.name} on "*.md" for the relevant terms.`
				]
			: []),
		...Object.entries(SYSTEM_UI).map(([setup, ui]) => {
			const reason = formBlock(m, setup, has);
			if (reason) return `BLOCKED ${ui.label}: ${reason}`;
			const record = 'record' in ui ? { record: ui.record } : {};
			return `${JSON.stringify({ request: { capability: setup, ...record } })} ${ui.label}`;
		}),
		'Shared providers. No source edits needed. Give "name" and, of "configuration", what the person already told you; never a credential.',
		...integrationChoices(m)
			.filter(workspaceChoice)
			.map(({ integration, description, definition }) => {
				// the settings its form asks for, so that what the person already said opens in it
				const asked = Object.entries(definition.configuration ?? {}).filter(
					([, kind]) => kind.optional !== true && kind.default === undefined
				);
				const configuration = Object.fromEntries(asked.map(([name, kind]) => [name, `<${kind.kind}>`]));
				return (
					JSON.stringify({
						request: {
							capability: 'integration.create',
							integration,
							...(asked.length === 0 ? {} : { name: '<name>', configuration })
						}
					}) +
					' ' +
					description.split('\n', 1)[0]?.slice(0, 240)
				);
			})
	];
}

/** What the map's lines read: the manifest and the caller's grants, texts by message key, and what the caller asked for. */
type MapView = {
	readonly m: EngineManifest;
	readonly a: Authority;
	readonly t: (key: string) => string;
	readonly signatures: ReadonlyMap<string, string>;
	readonly totals: ReadonlyMap<string, number>;
	/** The writes the caller may make, as `<model>.<verb>`. */
	readonly acts: readonly string[];
	/** The models the caller reads. */
	readonly roots: ReadonlySet<string>;
	/** Whether names were asked for: a named model's fields, relations and searches are its card's. */
	readonly named: boolean;
};
type MapSection = {
	readonly title: string;
	readonly names: readonly string[];
	readonly render: (view: MapView, name: string) => string;
};

/** `group "Title" ▸ ` before an app that a group holds. */
const groupLead = ({ m, t }: MapView, app: string): string => {
	if (!app.includes('/')) return '';
	const group = before(app, '/'),
		label = m.groups?.[group]?.title;
	return label === undefined ? `${group} ▸ ` : `${group} "${t(label)}" ▸ `;
};

const appItem = (view: MapView, name: string): string => {
	const { m, t } = view,
		spec = m.apps[name];
	if (spec === undefined) return name;
	return [
		`${groupLead(view, name)}${name} "${t(spec.title)}": ${t(spec.description)}`,
		...Object.entries(spec.pages).map(
			([page, p]) =>
				`  ├ /app/${name}/${page} "${t(p.title)}"${p.section === undefined ? '' : ` section "${t(p.section)}"`}${p.portal === true ? ' portal' : ''}`
		)
	].join('\n');
};

const line = (label: string, items: readonly string[]) =>
	items.length === 0 ? [] : [`  ${label} ${items.join(' · ')}`];

const modelItem = ({ m, a, t, acts, roots, totals, named }: MapView, name: string): string => {
	const all = layered(m),
		spec = all.models[name],
		ex = all.exposures[name];
	if (spec === undefined) return name;
	const outputs = roots.has(name) ? readOutputs(m, a, name) : [],
		shown = named ? undefined : outputs[0],
		writes = acts.filter((c) => c.startsWith(`${name}.`)).map((c) => c.slice(name.length + 1)),
		effects = EFFECT_VERBS.filter((verb) => ex?.[verb]?.effect === true),
		total = totals.get(name);
	const overview =
		shown === undefined
			? []
			: [
					...line(
						'fields',
						Object.entries(fieldKinds(m, name, shown)).map((pair) => pair.join(' '))
					),
					...line(
						'nests',
						nested(m, name, shown).map((one) => `${one.relation}: ${one.holds}`)
					),
					...line('search', Object.keys(spec.search?.indexes ?? {}))
				];
	return [
		`${name} "${before(t(spec.description), '\n').trim()}"${total === undefined ? '' : ` · ${total} ${total === 1 ? 'row' : 'rows'}`}`,
		...(outputs.length === 0 ? ['  write-only'] : line('reads', outputs)),
		...(writes.length === 0 ? ['  read-only'] : line('writes', writes)),
		...overview,
		...line('effects and notices on', effects),
		...line(
			'syncs',
			Object.entries(ex?.syncs ?? {}).map(([sync, x]) => `${sync} (${x.with})`)
		)
	].join('\n');
};

type Trigger = NonNullable<EngineManifest['automations'][string]['on']>[number];
const triggerText = (on: Trigger): string => {
	if ('cron' in on) return `cron ${on.cron}`;
	if ('at' in on) return `at ${on.model}.${on.at}`;
	return `on ${on.model} ${(on.verbs ?? ['create', 'update', 'delete']).join('|')}`;
};

const automationItem = ({ m, t, signatures }: MapView, name: string): string => {
	const spec = m.automations[name];
	if (spec === undefined) return name;
	return [
		`${signatures.get(name) ?? name} "${t(spec.description)}"`,
		...(spec.on?.length ? [spec.on.map(triggerText).join(', ')] : []),
		...(spec.agent === undefined ? [] : [`agent ${spec.agent}`])
	].join(' · ');
};

const integrationItem = ({ m, t }: MapView, name: string): string => {
	const spec = layered(m).integrations[name];
	if (spec === undefined) return name;
	const owner = scope_of(spec) === 'personal' ? 'me' : 'workspace';
	return `${name} "${before(t(spec.description), '\n').trim()}" · owner ${owner}`;
};

/** Everything the caller reaches, by kind. */
const mapSections = ({ m, a, acts, roots }: MapView): readonly MapSection[] => [
	{
		title: '# Apps (group ▸ app ▸ pages)',
		names: [...new Set([...(m.workspace.apps ?? []), ...Object.keys(m.apps)])].filter(
			(name) => m.apps[name] !== undefined && can_open(m, a, name)
		),
		render: appItem
	},
	{
		title: '# Models',
		names: Object.keys(layered(m).models).filter(
			(name) => roots.has(name) || acts.some((c) => c.startsWith(`${name}.`))
		),
		render: modelItem
	},
	{
		title: '# Automations (start with run { automation: "<name>" })',
		names: a.automations.filter((name) => m.automations[name] !== undefined),
		render: automationItem
	},
	{
		title: a.admin
			? "# Integrations (sys_integration). For setup, envoys and their channels inspect names: ['system']."
			: '# Integrations (connections are sys_integration rows)',
		names: Object.keys(layered(m).integrations).sort(),
		render: integrationItem
	}
];

/** One asked name in full: its item of the map, then its card. */
const namedItem = (view: MapView, sections: readonly MapSection[], name: string): string => {
	const item = sections.find((one) => one.names.includes(name))?.render(view, name);
	const parts = [item, modelCard(view.m, view.a, name)].filter((part) => part !== undefined);
	return parts.length === 0 ? `Nothing named ${name} that you can reach.` : parts.join('\n');
};

/** The items the overview had no room for: by name while `used` leaves room, then counted. */
const alsoLine = (names: readonly string[], used: number): string => {
	let also = 'Also (describe_workspace { names }):',
		listed = 0;
	for (const name of names) {
		if (used + size(also) + size(name) + 200 > OVERVIEW_BYTES) break;
		also += `${listed === 0 ? ' ' : ', '}${name}`;
		listed++;
	}
	return listed === names.length ? also : `${also} … and ${names.length - listed} more`;
};

/** A section's items after `used` bytes of the overview: whole ones up to the first that does not fit, then `alsoLine`. */
const sectionItems = (view: MapView, { names, render }: MapSection, used: number) => {
	const items: string[] = [];
	let bytes = used;
	for (const name of names) {
		const text = render(view, name);
		if (bytes + size(text) > OVERVIEW_BYTES - 1_000) break;
		items.push(text);
		bytes += size(text);
	}
	const rest = names.slice(items.length);
	if (rest.length === 0) return { items, bytes };
	const also = alsoLine(rest, bytes);
	return { items: [...items, also], bytes: bytes + size(also) };
};

/**
 * The workspace as a map, scoped to the caller: its basics, the apps they open (group ▸ app ▸ pages), the models they
 * read or write (description, outputs, writes, links, states, effects, syncs, search, notices) and the automations they
 * start (signature, description, trigger, agent use). `names` answers each named item in full with its declaration: a
 * model or layer path (with its search, layers and your writes), an app, an automation, a file sync or an MCP tool.
 */
export function describeWorkspace(
	m: EngineManifest,
	a: Authority,
	signatures: ReadonlyMap<string, string>,
	names: readonly string[] = [],
	totals: ReadonlyMap<string, number> = new Map()
): string {
	const view: MapView = {
		m,
		a,
		t: (key) => said(m, key),
		signatures,
		totals,
		acts: [...callablesFor(m, a).keys()],
		roots: new Set(readPaths(m, a).filter((path) => !path.includes('.'))),
		named: names.length > 0
	};
	const sections = mapSections(view);
	if (names.length > 0) return names.map((name) => namedItem(view, sections, name)).join('\n\n');
	const { tz, locale, currency } = m.workspace;
	const header = `# Workspace tz ${tz} · locale ${locale}${currency === undefined ? '' : ` · currency ${currency}`}`;
	const out = [header];
	let used = size(header);
	for (const section of sections.filter((one) => one.names.length > 0)) {
		const { items, bytes } = sectionItems(view, section, used);
		out.push('', section.title, ...items);
		used = bytes;
	}
	return out.join('\n');
}

/** Safe to show a workspace administrator. Personal accounts and provider error payloads stay private. */
export const sharedConnections = (
	filter: { provider?: string | undefined; instance?: string; envoy?: string } = {}
) => ({
	text: `SELECT i.id, i.name, i.integration,
		CASE WHEN NOT i.active THEN 'paused' ELSE coalesce(i.status->>'state','unpaired') END AS state,
		coalesce((SELECT array_agg(ec.envoy::text ORDER BY ec.envoy) FROM sys_envoy_channel ec
			WHERE ec.integration = i.id AND ec.active), ARRAY[]::text[]) AS envoys
		FROM sys_integration i WHERE i.owner IS NULL
			AND ($1::text IS NULL OR i.integration = $1)
			AND ($2::text IS NULL OR i.id = $2)
			AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM sys_envoy_channel ec
				WHERE ec.integration = i.id AND ec.active AND ec.envoy::text = $3))
		ORDER BY i.name, i.id`,
	params: [filter.provider ?? null, filter.instance ?? null, filter.envoy ?? null]
});

/** The tools whose call is typed by what it is for, never by the tool's name alone. */
const FAMILIES: ReadonlySet<string> = new Set(['tools.read', 'tools.act', 'tools.run']);
const noCall = (path: string) =>
	`Nothing named ${path} that you can call.${FAMILIES.has(path) ? ' Say what for: tools.read.<model>, tools.act.<model>.<verb>, tools.run.<automation>.' : ''}`;

/** What a write needs and what it never sets, said after what it takes. */
const limits = ({ limitsOf }: Declarations, path: string): string => {
	if (!path.startsWith('tools.act.')) return '';
	const { needs, never } = limitsOf(path.slice('tools.act.'.length));
	return `${needs.length === 0 ? '' : `\nIt needs ${needs.join(', ')}: find or ask for what you lack before you write.`}${never.length === 0 ? '' : `\nIt ${never.length > UNSET_SAID ? 'sets no other field a read shows' : `never sets ${never.join(', ')}`}: asked for one of these, say so and write the rest.`}`;
};
/** What each named call takes, as the checker holds it: the shape an editor shows on hover, before any script is written. */
const inputsOf = Effect.fnUntraced(function* (
	typing: TypingPort | undefined,
	declared: Declarations,
	paths: readonly string[],
	/** What a read of a path joins, said before what it takes. */
	joins: (path: string) => string
) {
	const known = paths.flatMap((path) => {
		const type = declared.inputOf(path);
		return type === undefined ? [] : [{ path, type }];
	});
	if (known.length === 0) return paths.map(noCall);
	if (typing === undefined)
		return ['This host runs no type checker: write calls from the Code Mode API.'];
	const described = yield* Port.attempt('typing', (signal) =>
		typing.describe_types(
			{
				preamble: declared.scopeDts,
				expressions: known.map(({ type }) => type.shown),
				fallbackNames: declared.fallbackNames
			},
			signal
		)
	);
	const shown = new Map(known.map(({ path }, at) => [path, described[at]]));
	return paths.map((path) => {
		const one = shown.get(path);
		return one?.ok === true && one.type !== 'never'
			? `${path}${joins(path)} takes ${one.type}${limits(declared, path)}`
			: noCall(path);
	});
});

type DescribeContext = Pick<
	ToolContext,
	'authority' | 'bindings' | 'inApp' | 'child' | 'aiModels' | 'typeService' | 'mcpTools'
> & {
	readonly engine: Pick<ToolContext['engine'], 'manifest' | 'read'> & {
		readonly db: Pick<ToolContext['engine']['db'], 'read' | 'one'>;
	};
};

/** The names that answer the workspace's setup rather than an item of the map. */
const SYSTEM_NAMES: ReadonlySet<string> = new Set(['system', 'system.models']);

const setsUp = ({ authority: a, child, inApp }: DescribeContext): boolean =>
	!child && a.admin && (a.actor.kind === 'system' || (inApp && internal(a)));

const modelIds = (listing: ModelListing): string =>
	listing._tag === 'Unavailable'
		? `unavailable (${listing.reason})`
		: listing.models.map((model) => model.id).join(', ') || 'none';

/** The models an administrator may pick, by system. */
const offeredModels = (x: DescribeContext) =>
	Effect.map(x.aiModels, ({ deciders, models }) => [
		`System 1 models: ${modelIds(deciders)}`,
		`System 2 and members' models: ${modelIds(models)}`
	]);

/** The workspace's settings as they stand, under the operation that changes each. */
export const settingsNow = Effect.fnUntraced(function* (db: DescribeContext['engine']['db']) {
	const { system1, system2, models, system } = yield* agentSettings(db),
		access = yield* accessSettings(db),
		{ settings: retention } = yield* retentionState(db);
	return [
		`assistant now (set_agent): ${JSON.stringify({ system1, system2, models, system: { automations: system.automations } })}`,
		`access now, in days (set_access): ${JSON.stringify(access)}`,
		`retention cleanup now, workspace time (set_retention): ${JSON.stringify(retention)}`
	];
});

/** `system` and `system.models`: the setup as it stands, and the forms that change it. */
const systemReport = Effect.fnUntraced(function* (
	x: DescribeContext,
	names: readonly string[],
	offers: (tool: string) => boolean
) {
	if (!setsUp(x)) return 'system: nothing you may set up.';
	const models = names.includes('system.models') ? yield* offeredModels(x) : [];
	if (!names.includes('system')) return models.join('\n');
	const { db, manifest } = x.engine;
	const [connected, envoys, channels] = yield* db.read([
		sharedConnections(),
		{
			text: 'SELECT id, name, audience, task, policies, group_messages, delegation, triage, triage_scope, dm, active, revision FROM sys_envoy ORDER BY name',
			params: []
		},
		{
			text: 'SELECT id, envoy, integration, scope, group_messages, active, revision FROM sys_envoy_channel ORDER BY envoy, integration',
			params: []
		}
	]);
	const has = { envoys: !!envoys?.rows.length, connections: !!connected?.rows.length };
	return [
		'# System',
		...(offers(connectTool.name) ? forms(manifest, has, offers(grepSource.name)) : []),
		`connections: ${JSON.stringify(connected?.rows ?? [])}`,
		`envoys: ${JSON.stringify(envoys?.rows ?? [])}`,
		`envoy channels: ${JSON.stringify(channels?.rows ?? [])}`,
		...(yield* settingsNow(db)),
		...(models.length ? models : ["Describe 'system.models' for available model IDs."]),
		`secrets: ${Object.keys(manifest.workspace.secrets ?? {}).join(', ') || 'none'}`
	].join('\n');
});

/** How many rows of each model in `roots` the caller reads. */
const rowTotals = Effect.fnUntraced(function* (
	read: ReturnType<typeof readTool>,
	roots: readonly string[]
) {
	if (read === undefined || roots.length === 0) return new Map<string, number>();
	const counted = yield* read.run({
		request: Object.fromEntries(roots.map((root) => [root, { limit: 1 }]))
	});
	const pages: { readonly [root: string]: Json } =
		'result' in counted && isObj(counted.result) ? counted.result : {};
	return new Map(
		roots.flatMap((root) => {
			const page = pages[root],
				total = isObj(page) ? page['total'] : undefined;
			return typeof total === 'number' ? [[root, total] as const] : [];
		})
	);
});

/** As many of a server's tools as one answer lists: words after the server's name narrow the rest. */
const MCP_LISTED = 40;
/**
 * An MCP server's tools, a line each with what it does (`mcp:<server>`). Words after the name keep the tools that hold
 * them all (`mcp:github pull request`): a server with hundreds of tools is read a few at a time, never whole.
 */
function mcpReport(x: DescribeContext, asked: string, offers: (tool: string) => boolean): string {
	const [server = '', ...words] = asked.slice('mcp:'.length).trim().split(/\s+/);
	const tools = [...mcpNames(x.mcpTools)]
		.flatMap(([tool, call]) => (tool.server === server && offers(call) ? [{ call, tool }] : []))
		.sort((a, b) => (a.call < b.call ? -1 : a.call > b.call ? 1 : 0));
	const [first] = tools;
	if (first === undefined) return `No MCP server named '${server}' that you can use.`;
	const wanted = words.map((word) => word.toLowerCase());
	const matched = tools.filter(({ call, tool }) => {
		const text = `${call} ${tool.description}`.toLowerCase();
		return wanted.every((word) => text.includes(word));
	});
	const lines = matched
		.slice(0, MCP_LISTED)
		.map(({ call, tool }) => `- tools.${call} — ${clipped(before(tool.description, '\n').trim())}`);
	const more = matched.length - lines.length;
	return [
		`${first.tool.label}: ${matched.length} of ${tools.length} tools${wanted.length === 0 ? '' : ` hold '${words.join(' ')}'`}. describe_workspace 'tools.<name>' gives one's input.`,
		...lines,
		...(more > 0
			? [`${more} more: put words after the server's name to narrow them ('mcp:${server} <words>').`]
			: [])
	].join('\n');
}

export function bindDescribeWorkspaceTool(
	x: DescribeContext,
	read: ReturnType<typeof readTool>,
	add: AddTool,
	/** The catalogue's declarations, read when a call asks (the catalogue binds its tools first). */
	declarations: () => Declarations,
	offers: (tool: string) => boolean = () => false
): void {
	const { authority: a } = x,
		{ manifest } = x.engine;
	add(describeTool, function* ({ names = [] }) {
		const declared = declarations(),
			calls = names.filter(
				(name) => name.startsWith('tools.') || declared.inputOf(name) !== undefined
			),
			servers = names.filter((name) => name.startsWith('mcp:')),
			other = names.filter(
				(name) => !SYSTEM_NAMES.has(name) && !calls.includes(name) && !servers.includes(name)
			);
		const setup = [
			...servers.map((name) => mcpReport(x, name, offers)),
			...(names.some((name) => SYSTEM_NAMES.has(name)) ? [yield* systemReport(x, names, offers)] : [])
		];
		const inputs = yield* inputsOf(x.typeService, declared, calls, (path) =>
			joinsText(manifest, a, path)
		);
		if (names.length > 0 && other.length === 0) return ok([...inputs, ...setup].join('\n\n'));
		const roots =
			names.length > 0 ? [] : readPaths(manifest, a).filter((path) => !path.includes('.'));
		const totals = yield* rowTotals(read, roots);
		const described = describeWorkspace(manifest, a, declared.signatures, other, totals);
		return ok([described, ...inputs, ...setup].join('\n\n'));
	});
}

const filesOf = ({ files }: Skill) =>
	files.filter((f) => f !== SKILL_FILE && !f.split('/').includes('node_modules'));
/** A skill's SKILL.md and the files it holds. */
export const skillText = (skill: Skill): string => {
	const { body } = skillOf(skill.text),
		files = filesOf(skill);
	return files.length === 0 ? body : `${body}\n\nFiles: ${files.join(', ')}`;
};

/** `skill`: a skill's SKILL.md and the files it holds, or one of those files by its exact path. */
export function bindSkillTool(skillsMap: ToolContext['skills'], add: AddTool): void {
	const names = Object.keys(skillsMap);
	if (names.length === 0) return;
	add(skillTool, function* ({ name, file }) {
		const skill = Object.hasOwn(skillsMap, name) ? skillsMap[name] : undefined;
		if (skill === undefined) return err(`No skill '${name}'. Skills: ${names.join(', ')}`);
		if (file === undefined) return ok(skillText(skill));
		const files = filesOf(skill),
			text = (path: string) => Effect.map(skill.read(path), (bytes) => new TextDecoder().decode(bytes));
		if (files.includes(file)) return ok(yield* text(file));
		// (named without its folder or its ending)
		const plain = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, ''),
			[near, second] = files.filter((one) => plain(one) === plain(file));
		if (near !== undefined && second === undefined) return ok(`${file} is ${near}:\n\n${yield* text(near)}`);
		return ok(`${name} has no file '${file}': this is the skill itself.\n\n${skillText(skill)}`);
	});
}
