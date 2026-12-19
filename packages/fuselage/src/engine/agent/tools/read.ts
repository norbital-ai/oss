import { Effect, Option, Predicate, Result, Schema } from 'effect';
import { AuditQuery, Port, SKILL_FILE, type PortFailure } from '@norbital-ai/host-api';
import { describe_kind, kind_label } from '@norbital-ai/store/kind';
import { EFFECT_VERBS } from '../../../decl/model.ts';
import { scope_of } from '../../../decl/runtime/integration.ts';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import type { ReadRequestJson } from '../../../protocol/read-request.ts';
import type { ReadIR } from '../../../protocol/reads.ts';
import { can_open } from '../../../shell/nav.ts';
import { actor_ref } from '../../access/actor.ts';
import { actorVarsOf, exposed, writable_columns } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import { MadeBy, readLog, runLog } from '../../log.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import { lower_read, readableBy } from '../../query/engine.ts';
import { accessSettings } from '../../identity/settings.ts';
import { retentionState } from '../../runs/retention.ts';
import { RUN_VIEW_COLUMNS, RunViewRow, run_view, visible_run_names } from '../../runs/rows.ts';
import { materializeEach } from '../../runs/time.ts';
import type { InferTool, ToolAnswer } from '../ai.ts';
import { size } from '../context.ts';
import { isList, isObj } from '../json.ts';
import { agentSettings } from '../settings.ts';
import type { ModelListing } from '../shared.ts';
import { integrationChoices } from '../../integrations/instances.ts';
import { SYSTEM_UI, envoyPolicyHint, workspaceChoice } from '../../../protocol/system-ui.ts';
import { connectTool, describeTool, grepSource, HistoryRevisions, recordsTool, skillTool } from './definitions.ts';
import {
	before,
	callablesFor,
	err,
	guard,
	ok,
	outputLayers,
	readOutputs,
	readPaths,
	skillOf,
	type FileSync
} from './helpers.ts';
import {
	APPROVE,
	CLOSED,
	OVERVIEW_BYTES,
	ReadInput,
	ReadOptions,
	type AddTool,
	type AgentTool,
	type CatalogueIndex,
	type ReadToolContext,
	type Skill,
	type Spec,
	type ToolContext
} from './types.ts';

export const readAs = (x: ReadToolContext) => (ir: ReadIR) =>
	x.engine
		.read([ir], { as: 'caller', authority: x.authority }, x.bindings)
		.pipe(Effect.map(([got]) => got ?? null));

export const StoredReadBack = Schema.Record(
	Schema.String,
	Schema.Struct({
		rows: Schema.Array(
			Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
				Schema.Record(Schema.String, Schema.Json)
			])
		)
	})
);
const decodeRunsAfter = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
);
const MemberLabelRow = Schema.Struct({
	id: Schema.String,
	label: Schema.NullOr(Schema.String)
});

function searchOf(m: EngineManifest, model: string, readable: readonly string[]): Json {
	const spec = m.models[model]?.search;
	const text = (spec?.text ?? []).filter((f) => readable.includes(f));
	const indexes = Object.entries(spec?.indexes ?? {});
	if (text.length === 0 && indexes.length === 0 && spec?.semantic === undefined) return null;
	return {
		...(text.length === 0
			? {}
			: {
					text: {
						fields: text,
						use: 'search: "<words>" ranks, not proof; where: { "$search": "<words>" } requires each'
					}
				}),
		...Object.fromEntries(
			indexes.map(([name, index]) => [
				name,
				{
					about: index.description,
					input: Object.fromEntries(
						Object.entries(index.input).map(([f, k]) => [
							f,
							describe_kind(k, (custom) => m.custom_fields[custom]?.shape)
						])
					),
					use: `search: { "${name}": <input> }`
				}
			])
		),
		...(spec?.semantic === undefined
			? {}
			: {
					semantic: { fields: spec.semantic.fields, use: 'search: { "semantic": "<text>" }' }
				})
	};
}

/** A money field's currency: the code it is fixed in (its own, else the workspace's), or the field each row names it in. */
const currencyOf = (
	m: EngineManifest,
	model: string,
	field: string
): { readonly code: string } | { readonly field: string } | undefined => {
	const fields = layered(m).models[model]?.fields ?? {},
		d = fields[field];
	if (d?.kind !== 'money') return undefined;
	if (d.currency === undefined)
		return m.workspace.currency === undefined ? undefined : { code: m.workspace.currency };
	return fields[d.currency]?.kind === 'currency' ? { field: d.currency } : { code: d.currency };
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A money measure (sum, avg, min, max) over rows that each name their own currency adds unlike amounts unless the
 * aggregate groups by that currency field: the first such in a read request, said with how to group it.
 */
function mixedCurrency(m: EngineManifest, request: Readonly<Record<string, unknown>>): string | undefined {
	const all = layered(m);
	const check = (model: string, aggregate: unknown): string | undefined => {
		if (!isRecord(aggregate)) return undefined;
		const by = new Set(
			[aggregate['by']].flat().filter((bucket): bucket is string => typeof bucket === 'string')
		);
		for (const measure of ['sum', 'avg', 'min', 'max'] as const) {
			const named = aggregate[measure];
			for (const path of Array.isArray(named) ? named : []) {
				if (typeof path !== 'string') continue;
				const hops = path.split('.'),
					field = hops.pop() ?? '';
				let at: string | undefined = model;
				for (const hop of hops) {
					const to: string | readonly string[] | undefined = at === undefined ? undefined : all.relationships[`${at}.${hop}`]?.to;
					at = typeof to === 'string' ? to : undefined;
				}
				const currency = at === undefined ? undefined : currencyOf(m, at, field);
				if (currency === undefined || !('field' in currency)) continue;
				const key = [...hops, currency.field].join('.');
				if (!by.has(key))
					return `'${path}' is money in each row's own currency ('${key}'): a ${measure} across currencies adds unlike amounts. Group it by that currency: aggregate: { ${measure}: ['${path}'], by: ['${key}'] }.`;
			}
		}
		return undefined;
	};
	const walk = (path: string, node: unknown): string | undefined => {
		if (!isRecord(node)) return undefined;
		const root = before(path, '.');
		const found = check(layers(m)[root]?.[path] ?? root, node['aggregate']);
		if (found !== undefined) return found;
		for (const [key, child] of Object.entries(node)) {
			if (Object.hasOwn(ReadOptions.fields, key)) continue;
			const below = walk(`${path}.${key}`, child);
			if (below !== undefined) return below;
		}
		return undefined;
	};
	for (const [path, node] of Object.entries(request)) {
		const found = walk(path, node);
		if (found !== undefined) return found;
	}
	return undefined;
}

function fieldKinds(m: EngineManifest, path: string, output: string): Record<string, string> {
	const root = before(path, '.'),
		model = layers(m)[root]?.[path] ?? root,
		all = layered(m);
	const kind = (f: string): string => {
		const link = all.relationships[`${model}.${f}`];
		if (link !== undefined) return `link to ${[link.to].flat().join(' | ')}`;
		const d = all.models[model]?.fields[f];
		if (d === undefined) return 'system';
		// money says its currency: a sum of it is in that one, or per row in the field that names it
		const currency = currencyOf(m, model, f);
		return currency === undefined
			? kind_label(d)
			: 'field' in currency
				? `${kind_label(d)} in each row's ${currency.field}`
				: `${kind_label(d)} ${currency.code}`;
	};
	return Object.fromEntries(exposed(m, root, path, model, output).map((f) => [f, kind(f)]));
}

/** What a read root or layer path is to this actor beyond its fields (its declaration's): output, search, layers, writes. */
function factsOf(m: EngineManifest, a: Authority, path: string, output = 'default'): Json {
	const root = before(path, '.'),
		model = layers(m)[root]?.[path] ?? root,
		all = layered(m);
	const kinds = fieldKinds(m, path, output),
		fields = Object.keys(kinds);
	const below = Object.keys(outputLayers(m, root, output)).filter(
		(p) => p.startsWith(`${path}.`) && !p.slice(path.length + 1).includes('.')
	);
	const writes = path.includes('.')
		? []
		: [...callablesFor(m, a).keys()].filter((c) => c.startsWith(`${root}.`));
	const columns = (verb: 'create' | 'update') => all.exposures[root]?.[verb]?.columns;
	const requiredOf = (owner: string) => (f: string) => {
		const link = all.relationships[`${owner}.${f}`];
		if (link !== undefined) return link.optional !== true && link.default === undefined;
		const d = all.models[owner]?.fields[f];
		return (
			d !== undefined &&
			d.optional !== true &&
			d.default === undefined &&
			!['seq', 'sum', 'count', 'state'].includes(d.kind)
		);
	};
	const outputs = path.includes('.') ? [] : readOutputs(m, a, root);
	return {
		model,
		...(output === 'default' ? {} : { output }),
		...(outputs.length > 1 || outputs[0] !== output ? { outputs } : {}),
		...(path.includes('.') ? {} : { search: searchOf(m, model, fields) }),
		...(below.length === 0
			? {}
			: { layers: Object.fromEntries(below.map((p) => [p, layers(m)[root]?.[p] ?? ''])) }),
		...(writes.length === 0
			? {}
			: {
					writes: Object.fromEntries(
						writes.map((c) => {
							const verb = c.slice(root.length + 1);
							const arms = a.admin
								? []
								: (
										verb === 'import'
											? (['create', 'update'] as const)
											: verb === 'create' || verb === 'update' || verb === 'delete'
												? ([verb] as const)
												: []
									).flatMap((v) => a.models[root]?.[v] ?? []);
							const judges =
								arms.length > 0 && arms.every((arm) => arm.check)
									? [...new Set(arms.map((arm) => arm.policy))]
									: [];
							const checks = judges.length === 0 ? {} : { checks: judges };
							const cols = verb === 'create' || verb === 'update' ? columns(verb) : undefined;
							if (cols === undefined) return [c, judges.length === 0 ? true : checks];
							const allowed = writable_columns(a, root, verb === 'create' ? 'create' : 'update');
							const own =
								allowed === 'all'
									? cols
									: { ...cols, [root]: (cols[root] ?? []).filter((f) => allowed.has(f)) };
							const filledSpec = verb === 'create' ? all.exposures[root]?.create?.filled : undefined;
							const initialStamps = Object.values(all.models[root]?.fields ?? {}).flatMap((f) => {
								if (f.kind !== 'state') return [];
								const stamp = f.states[f.initial]?.stamp;
								return stamp === undefined ? [] : [stamp];
							});
							const rootFilled =
								verb === 'create'
									? new Set([...(filledSpec?.[root] ?? []), ...initialStamps])
									: new Set<string>();
							const required =
								verb === 'create'
									? (own[root] ?? []).filter((f) => requiredOf(root)(f) && !rootFilled.has(f))
									: [];
							const filledOut =
								verb === 'create' && filledSpec !== undefined
									? Object.fromEntries(
											Object.entries(filledSpec)
												.map(([p, fs]) => [p, fs.filter((f) => (own[p] ?? []).includes(f))] as const)
												.filter(([, fs]) => fs.length > 0)
										)
									: {};
							return [
								c,
								{
									columns: own,
									...(required.length === 0 ? {} : { required }),
									...(Object.keys(filledOut).length === 0 ? {} : { filled: filledOut }),
									...checks
								}
							];
						})
					)
				})
	};
}

/** The checker's declarations as describe_workspace answers with them. */
export type Declarations = {
	/** Each automation's `run` input on one line (`automationSignatures`). */
	readonly signatures: ReadonlyMap<string, string>;
	/** A name's declaration: a model's, an automation's, a file sync's, an SDK tool's or an MCP tool's. */
	readonly of: (name: string) => string | undefined;
};

/** Async batched declaration resolver backed by the unified TS 7 `TypingPort`. */
export type AsyncDeclarations = {
	readonly signatures: ReadonlyMap<string, string>;
	readonly resolve: (names: readonly string[]) => Effect.Effect<ReadonlyMap<string, string>>;
};

/** The base message catalogue's `'key': 'text'` pairs, read from its source. */
export const messageCatalogue = (source: string | null): ReadonlyMap<string, string> =>
	new Map(
		[...(source ?? '').matchAll(/'([^'\n]+)':\s*'((?:[^'\\\n]|\\.)*)'/g)].flatMap(
			([, key, value]) => (key === undefined || value === undefined ? [] : [[key, value] as const])
		)
	);

// A settings link must have a usable destination, including in a blank workspace.
export function setupBlock(m: EngineManifest, setup: string, record?: string) {
	if (setup === 'envoy.create' && !Object.keys(m.policies).length) return envoyPolicyHint;
	const entries = setup === 'mcp.configure' ? m.mcp : setup === 'secret.set' ? m.workspace.secrets ?? {} : undefined;
	if (entries && (record === undefined ? !Object.keys(entries).length : !Object.hasOwn(entries, record)))
		return setup === 'mcp.configure' ? 'Choose a declared MCP server.' : 'Choose a declared secret.';
	return undefined;
}

// A missing account does not mean the provider needs to be authored.
function forms(m: EngineManifest, hasEnvoys: boolean, hasConnections: boolean, canSearch: boolean) {
	// A short list of declared options for an administrator. Grants still come from the access compiler.
	const names = Object.keys(m.policies);
	const shown = names.slice(0, 12).map((name) => {
		const text = m.policies[name]?.description ?? '';
		return [name, text.length > 160 ? text.slice(0, 159) + '…' : text];
	});
	return [
		'Copy one form into connect. Replace <…> only.',
		'Use returned account states. Check missing settings here.',
		...(shown.length ? [`Declared policies (${shown.length}/${names.length}): ${JSON.stringify(Object.fromEntries(shown))}`] : []),
		...(canSearch ? [`Before choosing settings, check workspace instructions with ${grepSource.name} on "*.md" for the relevant terms.`] : []),
		...Object.entries(SYSTEM_UI).map(([setup, ui]) => {
			const reason = setup === 'channel.create' && !hasEnvoys
				? 'No envoys exist. Channels attach to an existing envoy.'
				: setup === 'integration.manage' && !hasConnections
					? 'No shared connection exists.'
					: setupBlock(m, setup);
			return reason ? 'BLOCKED ' + ui.label + ': ' + reason
				: JSON.stringify({ request: { capability: setup, ...('record' in ui ? { record: ui.record } : {}) } }) + ' ' + ui.label;
		}),
		'Shared providers. No source edits needed.',
		...integrationChoices(m).filter(workspaceChoice).map(({ integration, description }) =>
			JSON.stringify({ request: { capability: 'integration.create', integration } }) + ' ' + description.split('\n', 1)[0]?.slice(0, 240)
		)
	];
}

/**
 * The workspace as a map, scoped to the caller: its basics, the apps they open (group ▸ app ▸ pages), the models they
 * read or write (description, outputs, writes, links, states, effects, syncs, search, notices) and the automations they
 * start (signature, description, trigger, agent use). `names` answers each named item in full with its declaration: a
 * model or layer path (with its search, layers and your writes), an app, an automation, a file sync or an MCP tool.
 */
export function describeWorkspace(
	m: EngineManifest,
	a: Authority,
	messages: ReadonlyMap<string, string>,
	declarations: Declarations,
	names: readonly string[] = [],
	totals: ReadonlyMap<string, number> = new Map()
): string {
	const all = layered(m),
		t = (key: string) => messages.get(key) ?? key,
		acts = [...callablesFor(m, a).keys()];
	const roots = new Set(readPaths(m, a).filter((path) => !path.includes('.')));
	const apps = [...new Set([...(m.workspace.apps ?? []), ...Object.keys(m.apps)])].filter(
		(name) => m.apps[name] !== undefined && can_open(m, a, name)
	);
	const models = Object.keys(all.models).filter(
		(name) => roots.has(name) || acts.some((c) => c.startsWith(`${name}.`))
	);
	const automations = a.automations.filter((name) => m.automations[name] !== undefined);
	const definitions = all.integrations;
	const app = (name: string) => {
		const spec = m.apps[name];
		if (spec === undefined) return name;
		const group = name.includes('/') ? name.slice(0, name.indexOf('/')) : undefined,
			label = group === undefined ? undefined : m.groups?.[group]?.title;
		return [
			`${group === undefined ? '' : `${group}${label === undefined ? '' : ` "${t(label)}"`} ▸ `}${name} "${t(spec.title)}": ${t(spec.description)}`,
			...Object.entries(spec.pages).map(
				([page, p]) =>
					`  ├ /app/${name}/${page} "${t(p.title)}"${p.section === undefined ? '' : ` section "${t(p.section)}"`}${p.portal === true ? ' portal' : ''}`
			)
		].join('\n');
	};
	const model = (name: string) => {
		const spec = all.models[name],
			ex = all.exposures[name];
		if (spec === undefined) return name;
		const links = Object.entries(all.relationships).flatMap(([key, r]) => [
			...(key.startsWith(`${name}.`)
				? [`${key.slice(name.length + 1)} → ${[r.to].flat().join(' | ')}`]
				: []),
			...([r.to].flat().includes(name) && r.inverse !== undefined
				? [`${r.inverse} (many ${key.slice(0, key.indexOf('.'))})`]
				: [])
		]);
		const states = Object.entries(spec.fields).flatMap(([f, d]) =>
			d.kind === 'state' ? [`${f}: ${Object.keys(d.states).join(' | ')}`] : []
		);
		const writes = acts
			.filter((c) => c.startsWith(`${name}.`))
			.map((c) => c.slice(name.length + 1));
		const line = (label: string, items: readonly string[]) =>
			items.length === 0 ? [] : [`  ${label} ${items.join(' · ')}`];
		const outputs = roots.has(name) ? readOutputs(m, a, name) : [],
			total = totals.get(name);
		return [
			`${name} "${before(t(spec.description), '\n').trim()}"${total === undefined ? '' : ` · ${total} ${total === 1 ? 'row' : 'rows'}`}`,
			...(outputs.length ? line('reads', outputs) : ['  write-only']),
			writes.length ? '  writes ' + writes.join(' · ') : '  read-only',
			...line(
				'fields',
				outputs[0] === undefined || names.length > 0
					? []
					: Object.entries(fieldKinds(m, name, outputs[0])).map(
							([field, kind]) => `${field} ${kind}`
						)
			),
			...line('links', links),
			...line('state', states),
			...line('effects', EFFECT_VERBS.filter((verb) => ex?.[verb]?.effect === true)),
			...line(
				'syncs',
				Object.entries(ex?.syncs ?? {}).map(([sync, x]) => `${sync} (${x.with})`)
			),
			...line('search', Object.keys(spec.search?.indexes ?? {})),
			...line(
				'notices',
				EFFECT_VERBS.some((verb) => ex?.[verb]?.effect === true)
					? ['on its write and approval events']
					: []
			)
		].join('\n');
	};
	const automation = (name: string) => {
		const spec = m.automations[name];
		if (spec === undefined) return name;
		const on = (spec.on ?? []).map((x) =>
			'cron' in x
				? `cron ${x.cron}`
				: 'at' in x
					? `at ${x.model}.${x.at}`
					: `on ${x.model} ${(x.verbs ?? ['create', 'update', 'delete']).join('|')}`
		);
		return `${declarations.signatures.get(name) ?? name} "${t(spec.description)}"${on.length === 0 ? '' : ` · ${on.join(', ')}`}${spec.agent === undefined ? '' : ` · agent ${spec.agent}`}`;
	};
	const sections = {
		app: { title: '# Apps (group ▸ app ▸ pages)', names: apps, render: app },
		model: { title: '# Models', names: models, render: model },
		automation: {
			title: '# Automations (start with run { automation: "<name>" })',
			names: automations,
			render: automation
		},
		integration: {
			title: a.admin
				? "# Integrations (sys_integration). For setup, envoys and their channels inspect names: ['system']."
				: '# Integrations (connections are sys_integration rows)',
			names: Object.keys(definitions).sort(),
			render: (name: string) => {
				const spec = definitions[name];
				return spec === undefined
					? name
					: `${name} "${before(t(spec.description), '\n').trim()}" · owner ${scope_of(spec) === 'personal' ? 'me' : 'workspace'}`;
			}
		}
	};
	if (names.length > 0) {
		const paths = readPaths(m, a);
		return names
			.map((name) => {
				const root = before(name, '.');
				const reached = paths.includes(name) || (a.admin && all.models[name] !== undefined);
				const facts = reached
					? JSON.stringify(factsOf(m, a, name, readOutputs(m, a, root)[0]))
					: undefined;
				// a layer path is declared by the model it reaches
				const declaration = declarations.of(reached ? (layers(m)[root]?.[name] ?? root) : name);
				const parts = [
					Object.values(sections)
						.find((one) => one.names.includes(name))
						?.render(name),
					facts,
					declaration
				].filter((part): part is string => part !== undefined);
				return parts.length === 0 ? `Nothing named ${name} that you can reach.` : parts.join('\n');
			})
			.join('\n\n');
	}
	const header = `# Workspace tz ${m.workspace.tz} · locale ${m.workspace.locale}${m.workspace.currency === undefined ? '' : ` · currency ${m.workspace.currency}`}`;
	const out = [header];
	let used = size(header);
	for (const sec of Object.values(sections)) {
		if (sec.names.length === 0) continue;
		out.push('', sec.title);
		const rest: string[] = [];
		for (const name of sec.names) {
			const text = rest.length > 0 ? undefined : sec.render(name);
			if (text !== undefined && used + size(text) <= OVERVIEW_BYTES - 1_000) {
				out.push(text);
				used += size(text);
			} else rest.push(name);
		}
		if (rest.length === 0) continue;
		let also = `Also (describe_workspace { names }):`,
			named = 0;
		for (const name of rest) {
			if (used + size(also) + size(name) + 200 > OVERVIEW_BYTES) break;
			also += `${named === 0 ? ' ' : ', '}${name}`;
			named++;
		}
		if (named < rest.length) also += ` … and ${rest.length - named} more`;
		out.push(also);
		used += size(also);
	}
	return out.join('\n');
}

/**
 * `read`: one read request, a layer map over the models and declared layers the actor may read, answered whole in one
 * engine read as the actor (each root's page is its `limit`); `undefined` when nothing is readable.
 */
export function readTool(x: ReadToolContext) {
	const e = x.engine,
		a = x.authority,
		paths = readPaths(e.manifest, a);
	if (paths.length === 0) return undefined;
	const materialize = (node: Json): Result.Result<Json, FuselageError> => {
		if (!isObj(node)) return Result.succeed(node);
		const entries: [string, Json][] = [];
		for (const [key, value] of Object.entries<Json>(node)) {
			const next =
				key === 'where' && isObj(value)
					? materializeEach(value, { ...x.bindings, actor: actorVarsOf(a) })
					: Object.hasOwn(ReadOptions.fields, key)
						? Result.succeed(value)
						: materialize(value);
			if (Result.isFailure(next)) return next;
			entries.push([key, next.success]);
		}
		return Result.succeed(Object.fromEntries(entries));
	};
	const answer = (request: ReadRequestJson) =>
		Effect.fromResult(
			(() => {
				const entries: [string, Json][] = [];
				for (const [root, node] of Object.entries(request)) {
					const next = materialize(node);
					if (Result.isFailure(next)) return next;
					entries.push([root, next.success]);
				}
				return Result.succeed(Object.fromEntries(entries));
			})()
		).pipe(
			Effect.flatMap((materialized) => lower_read(e.manifest, 'query', [materialized])),
			Effect.flatMap(readAs(x))
		);
	const run = Effect.fn('AgentTool.read')(function* (
		request: ReadRequestJson,
		enrich: (full: Json) => Effect.Effect<Json, EngineError> = Effect.succeed
	) {
		return yield* Effect.map(Effect.flatMap(answer(request), enrich), (result) => ({ result })).pipe(
			Effect.catch((failure) =>
				Effect.gen(function* () {
					if (!(failure instanceof FuselageError) || failure.code !== 'invalid')
						return yield* Effect.fail(failure);
					const roots = [
						...new Set(Object.keys(request).map((path) => path.split('.')[0] ?? path))
					];
					const refusals =
						roots.length < 2
							? [failure.message]
							: yield* Effect.forEach(roots, (root) =>
									answer(
										Object.fromEntries(
											Object.entries(request).filter(
												([path]) => path === root || path.startsWith(`${root}.`)
											)
										)
									).pipe(
										Effect.match({
											onSuccess: () => [],
											onFailure: (cause) => (cause instanceof FuselageError ? [cause.message] : [])
										})
									)
								).pipe(Effect.map((each) => each.flat()));
					return { result: { error: refusals.join('\n') } };
				})
			)
		);
	});
	return {
		tool: recordsTool,
		run: (
			{ request }: typeof ReadInput.Type,
			enrich?: (full: Json) => Effect.Effect<Json, EngineError>
		): Effect.Effect<ToolAnswer> => {
			const unknown = Object.keys(request).find((path) => !paths.includes(path));
			if (unknown === undefined) {
				const mixed = mixedCurrency(e.manifest, request);
				return mixed === undefined ? guard(run(request, enrich)) : Effect.succeed(err(mixed));
			}
			const twice =
				unknown in e.manifest.models
					? undefined
					: paths.find((path) => !path.includes('.') && unknown.startsWith(path));
			const root = before(unknown, '.');
			const rootLayers = unknown.includes('.')
				? paths.filter((p) => p.startsWith(`${root}.`))
				: [];
			return Effect.succeed(
				err(
					`You read no '${unknown}'. ${
						unknown.includes('.')
							? rootLayers.length > 0
								? `Readable layers on '${root}': ${rootLayers.join(', ')}`
								: `'${root}' has no nested layers you may read.`
							: twice !== undefined
								? `A request reads '${twice}' once: aggregate.by groups its counts, and another read call in the same step reads it again.`
								: `Models: ${paths.filter((p) => !p.includes('.')).join(', ')}`
					}`
				)
			);
		}
	};
}

/** `read` as a tool an inference is lent (`ai.sys_2.infer` naming `read`): the same tool, as the actor. */
export function readInferTool(x: ReadToolContext): InferTool | undefined {
	const read = readTool(x);
	if (read === undefined) return undefined;
	return {
		name: read.tool.name,
		description: read.tool.description,
		input: read.tool.input,
		behavior: read.tool.behavior,
		call: (input) =>
			read.tool.decode(input).pipe(
				Effect.matchEffect({
					onFailure: (error) => Effect.succeed<Json>({ error: error.message }),
					onSuccess: (request) =>
						read
							.run(request)
							.pipe(
								Effect.map((answer) =>
									'result' in answer ? answer.result : { error: 'confirmation needed' }
								)
							)
				})
			)
	};
}

const Instant = Schema.String.check(
	Schema.makeFilter((v) => !Number.isNaN(Date.parse(v)) || 'an ISO instant')
);
const Limit = Schema.Number.check(Schema.isInt());
const RunsNode = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	automation: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(
		Schema.Literals(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped'])
	),
	cause: Schema.optionalKey(Schema.String),
	since: Schema.optionalKey(Instant),
	until: Schema.optionalKey(Instant),
	limit: Schema.optionalKey(Limit),
	after: Schema.optionalKey(Schema.String)
});
const LogsNode = Schema.Struct({
	level: Schema.optionalKey(Schema.Literals(['info', 'warn', 'error'])),
	text: Schema.optionalKey(Schema.String),
	...MadeBy.fields,
	run: Schema.optionalKey(Schema.String),
	conversation: Schema.optionalKey(Schema.String),
	since: Schema.optionalKey(Schema.String),
	until: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(Limit),
	after: Schema.optionalKey(Schema.String)
});
const {
	actor_kind: _kind,
	invocation: _invocation,
	order: _order,
	after: _after,
	...AUDIT_FILTERS
} = AuditQuery.fields;
const AuditNode = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	after: Schema.optionalKey(Schema.NonEmptyString),
	...AUDIT_FILTERS
});
const ApprovalsNode = Schema.Struct({
	model: Schema.optionalKey(Schema.String),
	ids: Schema.optionalKey(Schema.Array(Schema.String)),
	all: Schema.optionalKey(Schema.Boolean)
});
const RunList = Schema.Struct({ ...RunViewRow.fields, finished: Schema.NullOr(Schema.String) });

const ledgerNode = <S extends Schema.Top & { readonly DecodingServices: never }>(
	schema: S,
	root: string,
	node: unknown
) =>
	root === '$runs' && Predicate.isObject(node) && 'aggregate' in node
		? Effect.fail(
				FuselageError.make(
					'invalid_input',
					'decode',
					'$runs does not support aggregate; pass { automation?, status?, cause?, since?, until?, limit?, after? } and summarize rows in memory or run_js.'
				)
			)
		: Schema.decodeUnknownEffect(schema, CLOSED)(node).pipe(
				Effect.mapError((error) =>
					FuselageError.make('invalid_input', 'decode', `${root}: ${error.message}`, error)
				)
			);

export function ledgerRoots(
	x: ToolContext
): { readonly [root: string]: (node: unknown) => Effect.Effect<ToolAnswer> } {
	const e = x.engine,
		a = x.authority;
	if (a.actor.kind !== 'member') return {};
	const member = a.actor;
	const readable = readableBy(e.read, e.manifest, a, x.bindings);
	const head = (row: typeof RunList.Type, view: NonNullable<ReturnType<typeof run_view>>) => ({
		id: view.id,
		automation: view.automation,
		status: view.status === 'stopped' ? 'cancelled' : view.status,
		cause: view.cause,
		due: view.due_at,
		alive_at: view.alive_at,
		finished: row.finished,
		attempt_count: view.attempt_count
	});
	const runs = Effect.fn('AgentTool.runs')(function* (node: unknown) {
		const i = yield* ledgerNode(RunsNode, '$runs', node);
		const after = Option.getOrNull(decodeRunsAfter(i.after ?? ''));
		if (i.after !== undefined && after === null)
			return err('$runs: after is a next a page answered.');
		const limit = Math.min(Math.max(1, i.limit ?? 20), 100),
			name = i.automation;
		const rows = yield* e.db.rows(RunList, {
			text: `SELECT ${RUN_VIEW_COLUMNS}, finished_at::text AS finished
	FROM sys_run
	WHERE ($1 OR actor = $2 OR automation IN (SELECT jsonb_array_elements_text($3::jsonb)))
		AND ($4::text IS NULL OR id = $4)
		AND ($5::text IS NULL OR automation = $5) AND ($6::text IS NULL OR starts_with(automation, $6))
		AND ($7::text IS NULL OR state = $7) AND ($8::text IS NULL OR cause = $8)
		AND ($9::timestamptz IS NULL OR due_at >= $9::timestamptz) AND ($10::timestamptz IS NULL OR due_at < $10::timestamptz)
		AND ($11::timestamptz IS NULL OR (due_at, id) < ($11::timestamptz, $12::text))
	ORDER BY due_at DESC, id DESC LIMIT ${limit + 1}`,
			params: [
				a.admin,
				actor_ref(member),
				JSON.stringify(visible_run_names(a)),
				i.id ?? null,
				name === undefined || name.endsWith('*') ? null : name,
				name !== undefined && name.endsWith('*') ? name.slice(0, -1) : null,
				i.status === 'cancelled' ? 'stopped' : (i.status ?? null),
				i.cause ?? null,
				i.since ?? null,
				i.until ?? null,
				after?.[0] ?? null,
				after?.[1] ?? null
			]
		});
		const shown = rows.slice(0, limit).flatMap((row) => {
			const view = run_view(a, row);
			return view === null ? [] : [{ row, view }];
		});
		if (i.id !== undefined) {
			const one = shown[0];
			if (one === undefined) return err(`$runs: no automation run ${i.id} you may read.`);
			const { row, view } = one;
			const lines =
				view.detail !== 'full'
					? []
					: yield* runLog({ logs: x.logs, db: e.db }, view.id).pipe(
							Effect.map((entries) =>
								typeof entries === 'string'
									? entries
									: entries.map(({ id, at, severity, event, attributes }): Json => ({
											id,
											at,
											severity,
											event,
											attributes
										}))
							)
						);
			return ok({
				rows: [
					{
						...head(row, view),
						progress: view.progress,
						error: view.error,
						...(view.detail !== 'full'
							? {}
							: {
									input: view.input,
									result: view.result ?? null,
									attempts: view.attempts,
									logs: lines
								})
					}
				],
				next: null
			});
		}
		const last = rows.length > limit ? rows[limit - 1] : undefined;
		return ok({
			rows: shown.map(({ row, view }) => ({
				...head(row, view),
				error:
					view.error === null
						? null
						: {
								code: view.error.code,
								...('message' in view.error && view.error.message !== undefined
									? { message: view.error.message }
									: {})
							},
				progress: view.progress
			})),
			next: last === undefined ? null : JSON.stringify([last.due_at, last.id])
		});
	});
	const approvals = Effect.fn('AgentTool.approvals')(function* (node: unknown) {
		const i = yield* ledgerNode(ApprovalsNode, '$approvals', node);
		return ok({
			rows: yield* e.approvals.list({ model: i.model, ids: i.ids, all: i.all }, a, readable),
			next: null
		});
	});
	const logs = Effect.fn('AgentTool.logs')(function* (node: unknown) {
		const { level, after, limit: asked, ...rest } = yield* ledgerNode(LogsNode, '$logs', node);
		const limit = Math.min(Math.max(1, asked ?? 50), 200);
		const rows = yield* readLog({ logs: x.logs, db: e.db }, {
			...rest,
			...(level === undefined ? {} : { min: level }),
			...(after === undefined ? {} : { before: after }),
			limit
		});
		const last = rows.length === limit ? rows.at(-1) : undefined;
		return ok({
			rows: rows.map((row) => ({
				id: row.id,
				at: row.at,
				level: row.severity,
				event: row.event,
				invocation: row.invocation,
				run: row.run,
				conversation: row.conversation,
				attributes: row.attributes
			})),
			next: last === undefined ? null : last.id
		});
	});
	const audit = e.audit;
	const trail =
		audit === undefined || !a.admin || member.external
			? undefined
			: Effect.fn('AgentTool.audit')(function* (node: unknown) {
					const { id, ...query } = yield* ledgerNode(AuditNode, '$audit', node);
					if (id === undefined) return ok(yield* audit.query({ order: 'newest', ...query }));
					const event = yield* audit.detail(id);
					return event === null
						? err(`$audit: no event ${id}.`)
						: ok({ rows: [event], next: null });
				});
	const guarded =
		(work: (node: unknown) => Effect.Effect<ToolAnswer, EngineError | PortFailure>) =>
		(node: unknown) =>
			guard(work(node));
	return {
		$runs: guarded(runs),
		$approvals: guarded(approvals),
		...(a.admin ? { $logs: guarded(logs) } : {}),
		...(trail === undefined ? {} : { $audit: guarded(trail) })
	};
}

/** Each record's revisions as the caller may read them, all in one read. */
const recordHistories = Effect.fn('AgentTool.recordHistories')(function* (
	x: ToolContext,
	model: string,
	ids: readonly string[],
	output: string | undefined
) {
	const irs = yield* Effect.forEach(ids, (id) =>
		lower_read(x.engine.manifest, 'history', [model, id, output === undefined ? {} : { output }])
	);
	return yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRevisions))(
		yield* x.engine.read(irs, { as: 'caller', authority: x.authority }, x.bindings)
	).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'decode', error.message, error))
	);
});

/** Each record's revisions with who made them: every member they name, read in one statement. */
const namedHistories = Effect.fn('AgentTool.namedHistories')(function* (
	x: ToolContext,
	histories: readonly (typeof HistoryRevisions.Type)[]
) {
	const people = [
		...new Set(
			histories.flatMap((revisions) =>
				revisions.flatMap((r) => (r.actor?.kind === 'member' ? [r.actor.id] : []))
			)
		)
	];
	const named =
		people.length === 0
			? []
			: yield* x.engine.db.rows(
					MemberLabelRow,
					{
						text: 'SELECT id, coalesce(name, email, phone) AS label FROM sys_user WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
						params: [JSON.stringify(people)]
					}
				);
	const label = new Map(named.map((p) => [p.id, p.label]));
	return histories.map((revisions) =>
		revisions.map(({ actor, ...revision }): Json => ({
			...revision,
			by:
				actor === null
					? null
					: actor.kind === 'member'
						? (label.get(actor.id) ?? 'a member')
						: actor.kind
		}))
	);
});

export const withExtras = Effect.fn('AgentTool.readExtras')(function* (
	x: ToolContext,
	full: Json,
	extras: {
		readonly [root: string]: {
			readonly history: boolean;
			readonly approvals: boolean;
			readonly output: string | undefined;
		};
	}
) {
	if (Object.keys(extras).length === 0) return full;
	const e = x.engine,
		a = x.authority,
		readable = readableBy(e.read, e.manifest, a, x.bindings);
	const pages: { readonly [root: string]: Json } = isObj(full) ? full : {};
	const out: { [root: string]: Json } = {};
	for (const [root, page] of Object.entries(pages)) {
		const want = extras[root],
			rows = isObj(page) && isList(page['rows']) ? page['rows'] : undefined;
		if (want === undefined || rows === undefined || !isObj(page)) {
			out[root] = page;
			continue;
		}
		const ids = rows.flatMap((row) =>
			isObj(row) && typeof row['id'] === 'string' ? [row['id']] : []
		);
		const requests = want.approvals
			? yield* e.approvals.list({ model: root, records: ids, all: true }, a, readable)
			: [];
		const named = want.history
			? yield* namedHistories(x, yield* recordHistories(x, root, ids, want.output))
			: [];
		const histories = new Map(ids.map((id, n) => [id, named[n] ?? []] as const));
		out[root] = {
			...page,
			rows: rows.map((row) => {
				if (!isObj(row) || typeof row['id'] !== 'string') return row;
				const id = row['id'];
				return {
					...row,
					...(want.history ? { $history: histories.get(id) ?? [] } : {}),
					...(want.approvals
						? {
								$approvals: requests.filter((request) =>
									request.records.some((r) => r.model === root && r.id === id)
								)
							}
						: {})
				};
			})
		};
	}
	return out;
});

/**
 * The catalogue's lines by key, one per thing this actor may use: skills, models, native operations, automations (each
 * with the `run` input the checker types, `signatures`), file syncs and MCP tools (each with its description's first line).
 * `settings` is what this actor's `settings` changes: nothing, their own notices, or an administrator's workspace too.
 */
export function catalogueIndex(
	m: EngineManifest,
	a: Authority,
	skills: { readonly [name: string]: Skill },
	mcp: readonly AgentTool[],
	acts: ReadonlyMap<string, Spec>,
	signatures: ReadonlyMap<string, string>,
	syncs: readonly FileSync[],
	settings: 'none' | 'own' | 'workspace'
): CatalogueIndex {
	const index: { [key: string]: string } = {};
	for (const [name, skill] of Object.entries(skills))
		index[`skill:${name}`] = `${name} — ${skillOf(skill.text).description}`;
	const roots = readPaths(m, a).filter((path) => !path.includes('.'));
	const writes = new Map<string, string[]>();
	for (const callable of acts.keys()) {
		const dot = callable.lastIndexOf('.'),
			model = callable.slice(0, dot);
		if (callable === APPROVE) index['native:decide'] = 'decide(request_id, revision, decision, reason?)';
		else if (m.models[model] === undefined) index[`native:${callable}`] = callable;
		else writes.set(model, [...(writes.get(model) ?? []), callable.slice(dot + 1)]);
	}
	for (const model of new Set([...roots, ...writes.keys()])) {
		const outputs = roots.includes(model) ? readOutputs(m, a, model) : [],
			fields = outputs[0] === undefined ? [] : Object.entries(fieldKinds(m, model, outputs[0]));
		// every field the actor reads, system fields included: a field left off is one Norbius guesses or probes for
		index[`model:${model}`] = [
			`${model}(${fields.map(([field, kind]) => `${field}: ${kind}`).join(', ')})`,
			outputs.length === 1 && outputs[0] === 'default'
				? ''
				: ` reads ${outputs.join(', ') || 'none'}`,
			writes.has(model) ? ` writes ${writes.get(model)?.join(', ')}` : ' read-only'
		].join('');
	}
	const labelOf = (key: string) => m.messages?.[key] ?? key;
	for (const [name, signature] of signatures)
		index[`automation:${name}`] = `${signature} — ${before(labelOf(m.automations[name]?.description ?? ''), '\n').trim()}`;
	for (const sync of syncs)
		index[`sync:${sync.model}.${sync.sync}`] = `${sync.model}.${sync.sync} — ${sync.modes.join(' | ')}`;
	if (a.admin)
		index['native:workspace'] =
			'Workspace display settings: read sys_workspace, then act sys_workspace.update with its id and revision to change name. Administrator only; no source change. Private sys_config is not an editable model.';
	if (a.actor.kind === 'member' && readOutputs(m, a, 'sys_user').includes('personal'))
		index['native:personal'] =
			`Personal settings: read sys_user output personal (your id is actor.id), then act sys_user.update with its id and revision to change name, time_zone (IANA, e.g. Asia/Singapore; null follows the workspace's) or preferences, merging the existing ones: appearance light, dark or system; locale one of ${(m.workspace.languages ?? ['en']).join(', ')}; sounds a boolean.` +
			(a.admin ? '' : ' Email and mobile number change only on the account page, which verifies them.') +
			(settings === 'none'
				? ''
				: ` Notices: settings { op: 'notifications', input: { channel?: 'email' | 'sms', approvals?: boolean${a.admin ? ', alerts?: boolean' : ''} } } sets where the person's notices go and whether approval requests${a.admin ? ' and workspace alerts (a failed automation or sync, the AI limit)' : ''} reach them there.`);
	if (settings === 'workspace')
		index['native:settings'] =
			"Workspace settings { op, input } (confirmed): inviteMany { invitations: [{ email?, phone?, team? }] }; revokeInvitation, resendInvitation { id }; setSignup { open }; set_agent { system1?, system2?, models?, system?: { automations } }; set_retention { every_days?, hour?, notifications_days?, runs_days? }; set_access { invitation_days?, session_days? }. Member edits (name, email auto-verifies / null cancels, kind, active, admin, team, handles) use confirmed act sys_user.update. Describe 'system' for settings, 'system.models' for model IDs. Settings owns spending limits, secrets, keys, billing.";
	for (const tool of mcp) index[`mcp:${tool.name}`] = `${tool.name} — ${before(tool.description, '\n').trim()}`;
	return index;
}

const SECTIONS = [
	['skill:', 'Skills (skill reads one)'],
	['model:', 'Models (all have id, revision, created_at, updated_at, created_by, updated_by. Only listed writes are available.)'],
	['native:', 'Native operations'],
	['automation:', 'Automations (tools.run)'],
	['sync:', 'File syncs (tools.sync)'],
	['mcp:', "MCP tools (tools.<name>; describe_workspace gives a tool's input)"]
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

/** Safe to show a workspace administrator. Personal accounts and provider error payloads stay private. */
export const sharedConnections = (filter: { provider?: string | undefined; instance?: string; envoy?: string } = {}) => ({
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

export function bindDescribeWorkspaceTool(
	x: Pick<ToolContext, 'authority' | 'bindings' | 'inApp' | 'child' | 'workspace' | 'aiModels'> & {
		readonly engine: Pick<ToolContext['engine'], 'manifest' | 'read'> & {
			readonly db: Pick<ToolContext['engine']['db'], 'read' | 'one'>;
		};
	},
	read: ReturnType<typeof readTool>,
	add: AddTool,
	/** The catalogue's declarations, read when a call asks (the catalogue binds its tools first). */
	declarations: () => AsyncDeclarations,
	offers: (tool: string) => boolean = () => false
): void {
	const e = x.engine,
		a = x.authority;
	add(describeTool, function* (i) {
		const names = i.names ?? [];
		const other = names.filter((name) => name !== 'system' && name !== 'system.models');
		const setup = names.length === other.length
			? undefined
			: x.child ||
				  !a.admin ||
				  !(
						(x.inApp && a.actor.kind === 'member' && !a.actor.external) ||
						a.actor.kind === 'system'
				  )
				? 'system: nothing you may set up.'
				: yield* Effect.gen(function* () {
						const models: string[] = [];
						if (names.includes('system.models')) {
							const offered = yield* x.aiModels;
							const ids = (listing: ModelListing) =>
								listing._tag === 'Unavailable'
									? `unavailable (${listing.reason})`
									: listing.models.map((model) => model.id).join(', ') || 'none';
							models.push(`System 1 models: ${ids(offered.deciders)}`, `System 2 and members' models: ${ids(offered.models)}`);
							if (!names.includes('system')) return models.join('\n');
						}
						const [connected, envoys, channels] = yield* e.db.read([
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
						const agent = yield* agentSettings(e.db),
							access = yield* accessSettings(e.db),
							{ settings: retention } = yield* retentionState(e.db);
						return [
							'# System',
							...(offers(connectTool.name) ? forms(e.manifest, !!envoys?.rows.length, !!connected?.rows.length, offers(grepSource.name)) : []),
							`connections: ${JSON.stringify(connected?.rows ?? [])}`,
							`envoys: ${JSON.stringify(envoys?.rows ?? [])}`,
							`envoy channels: ${JSON.stringify(channels?.rows ?? [])}`,
							`assistant: ${JSON.stringify({ system1: agent.system1, system2: agent.system2, models: agent.models, system: { automations: agent.system.automations } })}`,
							...(models.length ? models : ["Describe 'system.models' for available model IDs."]),
							`Access (days) · access: ${JSON.stringify(access)}`,
							`Retention cleanup (workspace time) · retention: ${JSON.stringify(retention)}`,
							`secrets: ${Object.keys(e.manifest.workspace.secrets ?? {}).join(', ') || 'none'}`,
							`mcp: ${Object.keys(e.manifest.mcp).join(', ') || 'none'}`
						].join('\n');
					});
		if (setup !== undefined && !other.length) return ok(setup);
		const workspace = x.workspace;
		const source =
			workspace === undefined
				? null
				: yield* Port.attempt('workspace', () => workspace.read('src/i18n/+messages.ts')).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.orElseSucceed(() => null)
					);
		const roots =
			names.length > 0 ? [] : readPaths(e.manifest, a).filter((path) => !path.includes('.'));
		const counted =
			roots.length === 0 || read === undefined
				? undefined
				: yield* read.run({
						request: Object.fromEntries(roots.map((root) => [root, { limit: 1 }]))
					});
		const whole = counted === undefined || !('result' in counted) ? undefined : counted.result;
		const totals = new Map(
			roots.flatMap((root) => {
				const total = isObj(whole) && isObj(whole[root]) ? whole[root]['total'] : undefined;
				return typeof total === 'number' ? [[root, total] as const] : [];
			})
		);
		const decl = declarations();
		const paths = other.length === 0 ? [] : readPaths(e.manifest, a);
		const all = layered(e.manifest);
		const targetNames = [
			...new Set(
				other.map((name) => {
					const root = before(name, '.');
					const reached = paths.includes(name) || (a.admin && all.models[name] !== undefined);
					return reached ? (layers(e.manifest)[root]?.[name] ?? root) : name;
				})
			)
		];
		const resolved = targetNames.length === 0 ? new Map<string, string>() : yield* decl.resolve(targetNames);
		const described = describeWorkspace(
			e.manifest,
			a,
			messageCatalogue(source),
			{ signatures: decl.signatures, of: (name) => resolved.get(name) },
			other,
			totals
		);
		return ok(setup === undefined ? described : `${described}\n\n${setup}`);
	});
}

/** `skill`: a skill's SKILL.md and the files it holds, or one of those files by its exact path. */
export function bindSkillTool(skillsMap: ToolContext['skills'], add: AddTool): void {
	const names = Object.keys(skillsMap);
	if (names.length === 0) return;
	add(skillTool, function* (i) {
		const skill = Object.hasOwn(skillsMap, i.name) ? skillsMap[i.name] : undefined;
		if (skill === undefined) return err(`No skill '${i.name}'. Skills: ${names.join(', ')}`);
		const files = skill.files.filter((f) => f !== SKILL_FILE && !f.split('/').includes('node_modules'));
		if (i.file === undefined)
			return ok(
				files.length === 0
					? skillOf(skill.text).body
					: `${skillOf(skill.text).body}\n\nFiles: ${files.join(', ')}`
			);
		if (!files.includes(i.file))
			return err(`No file '${i.file}' in ${i.name}. Files: ${files.join(', ') || 'none'}`);
		return ok(new TextDecoder().decode(yield* skill.read(i.file)));
	});
}
