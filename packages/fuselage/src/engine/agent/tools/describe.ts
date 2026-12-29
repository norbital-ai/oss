// `describe_workspace` and `skill`: the workspace as a map, one name's card, and the skills this caller may read.
import { Effect, Option, Schema } from 'effect';
import { SKILL_FILE, type TypingPort } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { EFFECT_VERBS } from '../../../decl/model.ts';
import { scope_of } from '../../../decl/runtime/integration.ts';
import { SYSTEM_UI, envoyPolicyHint, workspaceChoice } from '../../../protocol/system-ui.ts';
import { can_open } from '../../../shell/nav.ts';
import { settingsNow } from '../../../shell/settings/data.ts';
import {
	PLATFORM_SECURITY_LIMITS,
	policyCatalogue
} from '../../../shell/settings/policy-catalogue.ts';
import type { Authority } from '../../contracts.ts';
import { integrationChoices } from '../../integrations/instances.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { size } from '../context.ts';
import { memberCall, settingCall } from '../code-mode-sdk.ts';
import { isObj } from '../json.ts';
import type { ModelListing } from '../models.ts';
import { modelCard, said, toldShapes } from './catalogue.ts';
import { internal } from './consent.ts';
import { connectTool, describeTool, grepSource, mcpTool, skillTool } from './definitions.ts';
import { before, callablesFor, err, ok, readQueries, readPaths, skillOf } from './helpers.ts';
import { mcpReport } from './mcp.ts';
import { clientRead } from './read.ts';
import { shapesOf, typeTexts, type Declarations, type Shapes } from './shapes.ts';
import { OVERVIEW_BYTES, type AddTool, type Skill, type ToolContext } from './types.ts';

// A settings link must have a usable destination, including in a blank workspace.
export function setupBlock(m: EngineManifest, setup: string, record?: string) {
	if (setup === 'envoy.create' && !Object.keys(m.policies).length) return envoyPolicyHint;
	if (setup !== 'secret.set') return undefined;
	const secrets = Object.keys(m.workspace.secrets ?? {});
	const usable = record === undefined ? secrets.length > 0 : secrets.includes(record);
	return usable ? undefined : 'Choose a declared secret.';
}

/** Why a form opens nothing yet: it needs a shared connection to manage, else `setupBlock`'s reason. */
const formBlock = (
	m: EngineManifest,
	setup: string,
	has: { readonly envoys: boolean; readonly connections: boolean }
) => {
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
				const configuration = Object.fromEntries(
					asked.map(([name, kind]) => [name, `<${kind.kind}>`])
				);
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
	/** The rows and writes of the models named, as the checker spells them out. */
	readonly shapes: Shapes;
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
	const queries = roots.has(name) ? readQueries(m, a, name) : [],
		writes = acts.filter((c) => c.startsWith(`${name}.`)).map((c) => c.slice(name.length + 1)),
		effects = EFFECT_VERBS.filter((verb) => ex?.[verb]?.effect === true),
		total = totals.get(name);
	return [
		`${name} "${before(t(spec.description), '\n').trim()}"${total === undefined ? '' : ` · ${total} ${total === 1 ? 'row' : 'rows'}`}`,
		...(queries.length === 0 ? ['  write-only'] : line('queries', queries)),
		...(writes.length === 0 ? ['  read-only'] : line('writes', writes)),
		...(named ? [] : line('search', Object.keys(spec.search?.indexes ?? {}))),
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
		title: '# Automations',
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
	const parts = [item, modelCard(view.m, view.a, name, view.shapes)].filter(
		(part) => part !== undefined
	);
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
 * read or write (description, queries, writes, links, states, effects, syncs, search, notices) and the automations they
 * start (signature, description, trigger, agent use). `names` answers each named item in full with its declaration: a
 * model (with a row of each query, its search and your writes), an app, an automation or a file sync.
 */
export function describeWorkspace(
	m: EngineManifest,
	a: Authority,
	signatures: ReadonlyMap<string, string>,
	names: readonly string[] = [],
	totals: ReadonlyMap<string, number> = new Map(),
	shapes: Shapes = new Map()
): string {
	const view: MapView = {
		m,
		a,
		t: (key) => said(m, key),
		signatures,
		totals,
		acts: [...callablesFor(m, a).keys()],
		roots: new Set(readPaths(m, a).filter((path) => !path.includes('.'))),
		named: names.length > 0,
		shapes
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
		i.state,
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

/** A part of `ctx` told on demand, by name (`partOf`). */
type PartOf = (name: string) => string | undefined;
/** A member of `ctx` whose call no workspace changes, or that the path names nothing. */
const noCall = (path: string, part: PartOf) =>
	(path.split('.').length === 2 ? part(path.slice('ctx.'.length)) : undefined) ??
	memberCall(path) ??
	`Nothing named ${path} that you can call.${/^ctx\.(?:\w+$|run\.|sync_control\.)/.test(path) ? ' Name ctx.query.<model> or ctx.update.<model>, and an automation or a <model>.<sync> alone.' : ''}`;

/** What each named call takes, as the checker holds it: the shape an editor shows on hover, before any script is written. */
const inputsOf = Effect.fnUntraced(function* (
	typing: TypingPort | undefined,
	declared: Declarations,
	paths: readonly string[],
	part: PartOf
) {
	const known = paths.flatMap((path) => {
		const input = declared.inputOf(path);
		return input === undefined ? [] : [{ path, ...input }];
	});
	if (known.length === 0) return paths.map((path) => noCall(path, part));
	if (typing === undefined)
		return ['This host runs no type checker: write calls from the Code Mode API.'];
	const types = yield* typeTexts(
			typing,
			declared,
			known.map(({ path, type }) => [path, type] as const)
		),
		calls = new Map(
			known.map(({ path, call }) => {
				const type = types.get(path);
				return [path, type === undefined ? noCall(path, part) : call(type)];
			})
		);
	return paths.map((path) => calls.get(path) ?? noCall(path, part));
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

/** The workspace's settings as they stand, each under the call that changes it, and the calls for invitations. */
export const settingsLines = (
	host: Parameters<typeof settingsNow>[0],
	manifest?: Parameters<typeof settingsNow>[1]
) =>
	Effect.map(
		settingsNow(host, manifest),
		({ agent, access, retention, theme, signup, disabled_automations }) => [
			`assistant now: ${JSON.stringify(agent)}; ${settingCall('set_agent')}`,
			`access now, in days: ${JSON.stringify(access)}; ${settingCall('set_access')}`,
			`retention cleanup now, workspace time: ${JSON.stringify(retention)}; ${settingCall('set_retention')}`,
			`theme now: ${JSON.stringify(theme)}; ${settingCall('set_theme')}`,
			`disabled automations now: ${JSON.stringify(disabled_automations)}; ${settingCall('set_automation_enabled')}`,
			...(signup === null
				? []
				: [`sign-up now: ${JSON.stringify(signup)}; ${settingCall('setSignup')}`]),
			...['notifications', 'inviteMany', 'revokeInvitation', 'resendInvitation'].map(settingCall)
		]
	);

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
	const [connected, envoys, channels, teams, mcpInstances] = yield* db.read([
		sharedConnections(),
		{
			text: 'SELECT id, name, audience, task, policies, group_messages, delegation, triage, triage_scope, dm, active, revision FROM sys_envoy ORDER BY name',
			params: []
		},
		{
			text: 'SELECT id, envoy, integration, scope, group_messages, active, revision FROM sys_envoy_channel ORDER BY envoy, integration',
			params: []
		},
		{
			text: 'SELECT id::text AS id, name, policies FROM sys_team ORDER BY name, id',
			params: []
		},
		{
			text: "SELECT id::text AS id, name, integration, owner, configuration FROM sys_integration WHERE integration = 'mcp' AND owner IS NULL ORDER BY name, id",
			params: []
		}
	]);
	const has = { envoys: !!envoys?.rows.length, connections: !!connected?.rows.length };
	const asStrings = (value: unknown): readonly string[] =>
		Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
	const policyLimits = policyCatalogue(manifest, {
		teams: (teams?.rows ?? []).map((row) => ({
			id: String(row['id'] ?? ''),
			name: String(row['name'] ?? ''),
			policies: asStrings(row['policies'])
		})),
		envoys: (envoys?.rows ?? []).map((row) => ({
			id: String(row['id'] ?? ''),
			name: String(row['name'] ?? ''),
			policies: asStrings(row['policies'])
		})),
		instances: (mcpInstances?.rows ?? []).map((row) => ({
			id: String(row['id'] ?? ''),
			name: String(row['name'] ?? ''),
			integration: String(row['integration'] ?? 'mcp'),
			owner: typeof row['owner'] === 'string' ? row['owner'] : null,
			configuration: Option.getOrElse(
				Schema.decodeUnknownOption(Schema.Json)(row['configuration']),
				() => ({})
			)
		}))
	}).map((policy) => ({
		policy: policy.name,
		has_custom_limits: policy.has_custom_limits,
		limits: policy.limits
	}));
	return [
		'# System',
		...(offers(connectTool.name) ? forms(manifest, has, offers(grepSource.name)) : []),
		`connections: ${JSON.stringify(connected?.rows ?? [])}`,
		`envoys: ${JSON.stringify(envoys?.rows ?? [])}`,
		`envoy channels: ${JSON.stringify(channels?.rows ?? [])}`,
		...(yield* settingsLines({ db, signup: manifest.workspace.signup }, manifest)),
		`policy rate limits: ${JSON.stringify({ policies: policyLimits, platform: PLATFORM_SECURITY_LIMITS })}`,
		...(models.length ? models : ["Describe 'system.models' for available model IDs."]),
		`secrets: ${Object.keys(manifest.workspace.secrets ?? {}).join(', ') || 'none'}`
	].join('\n');
});

/** How many rows of each model in `roots` the caller reads. */
const rowTotals = Effect.fnUntraced(function* (x: DescribeContext, roots: readonly string[]) {
	if (roots.length === 0) return new Map<string, number>();
	// (the map stands without its counts)
	const pages = yield* clientRead(x, 'view', [
		Object.fromEntries(roots.map((root) => [root, { limit: 1 }]))
	]).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.orElseSucceed((): Json => ({}))
	);
	return new Map(
		roots.flatMap((root) => {
			const page = isObj(pages) ? pages[root] : undefined,
				total = isObj(page) ? page['total'] : undefined;
			return typeof total === 'number' ? [[root, total] as const] : [];
		})
	);
});

export function bindDescribeWorkspaceTool(
	x: DescribeContext,
	add: AddTool,
	/** The catalogue's declarations, read when a call asks (the catalogue binds its tools first). */
	declarations: () => Declarations,
	offers: (tool: string) => boolean = () => false,
	part: PartOf = () => undefined
): void {
	const { authority: a } = x,
		{ manifest } = x.engine;
	add(describeTool, function* ({ names = [] }) {
		const declared = declarations(),
			calls = names.filter(
				(name) => name.startsWith('ctx.') || declared.inputOf(name) !== undefined
			),
			servers = names.filter((name) => name.startsWith('mcp:')),
			other = names.filter(
				(name) => !SYSTEM_NAMES.has(name) && !calls.includes(name) && !servers.includes(name)
			);
		const setup = [
			...servers.map((name) => mcpReport(offers(mcpTool.name) ? x.mcpTools : [], name)),
			...(names.some((name) => SYSTEM_NAMES.has(name))
				? [yield* systemReport(x, names, offers)]
				: [])
		];
		const inputs = yield* inputsOf(x.typeService, declared, calls, part);
		if (names.length > 0 && other.length === 0) return ok([...inputs, ...setup].join('\n\n'));
		const roots =
			names.length > 0 ? [] : readPaths(manifest, a).filter((path) => !path.includes('.'));
		const totals = yield* rowTotals(x, roots),
			shapes = yield* shapesOf(x.typeService, declared, toldShapes(manifest, a, other));
		const described = describeWorkspace(manifest, a, declared.signatures, other, totals, shapes);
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
			text = (path: string) =>
				Effect.map(skill.read(path), (bytes) => new TextDecoder().decode(bytes));
		if (files.includes(file)) return ok(yield* text(file));
		// (named without its folder or its ending)
		const plain = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, ''),
			[near, second] = files.filter((one) => plain(one) === plain(file));
		if (near !== undefined && second === undefined)
			return ok(`${file} is ${near}:\n\n${yield* text(near)}`);
		return ok(`${name} has no file '${file}': this is the skill itself.\n\n${skillText(skill)}`);
	});
}
