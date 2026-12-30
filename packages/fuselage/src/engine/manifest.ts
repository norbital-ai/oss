// The manifest the engine consumes: the declaration literals by path-derived name, bodies stripped (an attached
// body is marked `true`), decoded once at each boundary that reads one (`fuselage check`, `read_artifact`). Its parts are the
// runtime codecs. Authored literals additionally have the compiler's narrower name/type checks. Every part and the
// manifest's own shape (the workspace, policies and agent text) decodes exactly: an unknown part or a workspace
// without its zone is `ManifestInvalid`. The accessors derive, once per manifest, what interiors recomputed and cast.
// Runtime codecs stay with their owners; `contracts.ts` imports their derived types.
import { Predicate, Result, Schema } from 'effect';
import { SkillSchema } from '@norbital-ai/host-api';
import { FieldData, OutputData } from '../decl/field-data.ts';
import type { Kind } from '@norbital-ai/store/kind';
import { layer_models, column_layers, type ExposureSpec } from '../decl/model.ts';
import { ModelData, RelationshipData, SyncData, split_model } from '../decl/model-data.ts';
import type { Role } from '../decl/layout.ts';
import type { RelationshipSpec } from '../decl/names.ts';
import { AppData, GroupSpec } from '../decl/runtime/app.ts';
import { DeclaredDuration, TriggerSpec } from '../decl/runtime/automation.ts';
import { AutomationInputSchema } from '../decl/runtime/automation-input.ts';
import { IntegrationSpec } from '../decl/runtime/integration.ts';
import { SYSTEM } from '../system/index.ts';
import { ManifestInvalid } from './errors.ts';
import { NEEDS, needs_of } from '../facilities/needs.ts';

// ── parts without a decl type of their own: the literal as the manifest holds it ──
/** A query grant: its row scopes by read path (none: every row) and whether its holders read history. */
const ReadGrantData = Schema.Struct({
	scopes: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
	history: Schema.optionalKey(Schema.Literal(true))
});
export type ReadGrantData = typeof ReadGrantData.Type;
/** Shared declarative predicate, refusal key and guest verdict marker for write and delete grants. */
const grantGuard = {
	where: Schema.optionalKey(Schema.JsonObject),
	refuse: Schema.optionalKey(Schema.String),
	verdict: Schema.optionalKey(Schema.Literal(true))
};
/** A create or update grant: the admitted `columns` (none: every declared one), optional declarative `where`/`refuse` and the guest verdict marker. */
const writeGrantFields = {
	columns: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
	...grantGuard
};
const WriteGrantData = Schema.Struct(writeGrantFields);
type WriteGrantData = typeof WriteGrantData.Type;
const UpdateGrantData = Schema.Struct({
	...writeGrantFields,
	moves: Schema.optionalKey(
		Schema.Union([Schema.Literal('all'), Schema.Record(Schema.String, Schema.Array(Schema.String))])
	)
});
const DeleteGrantData = Schema.Struct(grantGuard);
type DeleteGrantData = typeof DeleteGrantData.Type;
/** A policy's grant on one model, with each query's scopes keyed by the compiled read paths. */
const GrantData = Schema.Struct({
	queries: Schema.optionalKey(Schema.Record(Schema.String, ReadGrantData)),
	create: Schema.optionalKey(WriteGrantData),
	update: Schema.optionalKey(UpdateGrantData),
	delete: Schema.optionalKey(DeleteGrantData),
	/** `{}`: erase the rows this policy reads, on a model that declares `erase`. */
	erase: Schema.optionalKey(Schema.Struct({}))
});
/** A policy's decoded grant on one model: per-query read scopes and its create, update, delete and erase grants. */
export type GrantData = typeof GrantData.Type;
/** One `limits` entry: a bare rate counts per actor (an envoy key: per sender); a list applies every rule. */
const LimitData = Schema.Union([
	Schema.String,
	Schema.Struct({ rate: Schema.String, per: Schema.Literals(['actor', 'ip', 'sender', 'subject']) })
]);
export type LimitData = typeof LimitData.Type;
/** A policy's rate limits (`workspace({ limits })`), by limit key. */
const PolicyLimits = Schema.Record(
	Schema.String,
	Schema.Union([LimitData, Schema.Array(LimitData)])
);
/** A `+*.policy.ts` literal; its grants decode here once, and the access compiler reads them (`access/authority.ts`). */
const PolicyData = Schema.Struct({
	audience: Schema.Literals(['member', 'external', 'visitor', 'kiosk', 'system']),
	extends: Schema.optionalKey(Schema.Array(Schema.String)),
	description: Schema.String,
	grants: Schema.Record(Schema.String, GrantData),
	tools: Schema.optionalKey(Schema.Array(Schema.String))
});
const Marker = Schema.optionalKey(Schema.Literal(true));
const IntegrationData = Schema.Struct({ ...IntegrationSpec.fields, test: Marker, check: Marker });
const CustomFieldData = Schema.Struct({
	description: Schema.String,
	shape: FieldData,
	label: Schema.optionalKey(Schema.String),
	search: Marker,
	check: Marker
});
const QueryLayers = Schema.Record(
	Schema.String,
	Schema.Struct({ fields: Schema.Union([Schema.Literal('all'), Schema.Array(Schema.String)]) })
);
const Columns = Schema.Record(Schema.String, Schema.Array(Schema.String));
const ExposureData = Schema.Struct({
	queries: Schema.StructWithRest(Schema.Struct({ default: QueryLayers }), [
		Schema.Record(Schema.String, QueryLayers)
	]),
	create: Schema.optionalKey(
		Schema.Struct({
			columns: Columns,
			filled: Schema.optionalKey(Columns),
			transform: Marker,
			effect: Marker
		})
	),
	update: Schema.optionalKey(
		Schema.Struct({ columns: Columns, transform: Marker, effect: Marker })
	),
	delete: Schema.optionalKey(Schema.Struct({ transform: Marker, effect: Marker })),
	erase: Schema.optionalKey(Schema.Struct({ fields: Schema.Array(Schema.String) })),
	syncs: Schema.optionalKey(Schema.Record(Schema.String, SyncData))
});

// ── the parts decoded exactly ──
const SecretDecl = Schema.Struct({
	label: Schema.String,
	description: Schema.optionalKey(Schema.String)
});
const Ai = Schema.Struct({
	embeddings: Schema.optionalKey(Schema.Array(Schema.String))
});
const Signup = Schema.Struct({
	via: Schema.Array(Schema.Literals(['email', 'phone'])),
	policies: Schema.Array(Schema.String),
	party: Schema.optionalKey(
		Schema.Struct({
			model: Schema.String,
			match: Schema.Struct({
				email: Schema.optionalKey(Schema.String),
				phone: Schema.optionalKey(Schema.String)
			})
		})
	),
	challenge: Schema.optionalKey(Schema.Literal(true))
});
/** Workspace capabilities with the separately declared secrets joined into the workspace. */
const Workspace = Schema.Struct({
	tz: Schema.String,
	locale: Schema.String,
	languages: Schema.optionalKey(Schema.Array(Schema.String)),
	currency: Schema.optionalKey(Schema.String),
	apps: Schema.optionalKey(Schema.Array(Schema.String)),
	landing: Schema.optionalKey(
		Schema.Struct({ app: Schema.String, single_app: Schema.optionalKey(Schema.Literal(true)) })
	),
	navigation_visibility: Schema.optionalKey(
		Schema.Struct({
			model: Schema.String,
			query: Schema.String,
			field: Schema.String,
			apps: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
			pages: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String)))
		})
	),
	secrets: Schema.optionalKey(Schema.Record(Schema.String, SecretDecl)),
	ai: Schema.optionalKey(Ai),
	convert: Schema.optionalKey(
		Schema.Struct({
			to: Schema.Array(Schema.Literals(['pdf', 'docx', 'pptx', 'odt', 'epub', 'html']))
		})
	),
	csp: Schema.optionalKey(
		Schema.Struct({ connect: Schema.optionalKey(Schema.Array(Schema.String)) })
	),
	agent: Schema.optionalKey(Schema.Struct({ triage: Schema.optionalKey(Schema.Literal(false)) })),
	signup: Schema.optionalKey(Signup),
	memberships: Schema.optionalKey(
		Schema.Struct({
			model: Schema.String,
			bundles: Schema.optionalKey(
				Schema.Struct({ assignments: Schema.String, levels: Schema.String })
			)
		})
	),
	/** Built-in workspace integrations declared for Settings → Connections → Channels with explicit title and description. */
	connections: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				type: Schema.NonEmptyString,
				title: Schema.NonEmptyString,
				description: Schema.NonEmptyString
			})
		)
	),
	/** Built-in personal integrations (`personal_whatsapp`, `personal_email`) opted into for named member policies. */
	personal_connections: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				type: Schema.NonEmptyString,
				policies: Schema.NonEmptyArray(Schema.String)
			})
		)
	),
	/** Rate limits by policy: what a caller holding that policy may send. */
	limits: Schema.optionalKey(Schema.Record(Schema.String, PolicyLimits))
});
export type SkillSpec = typeof SkillSchema.Type;
/** `+agent.md`, `+agent.external.md` (text) and the skills. */
const Agent = Schema.Struct({
	internal: Schema.optionalKey(Schema.String),
	external: Schema.optionalKey(Schema.String),
	skills: Schema.Record(Schema.String, SkillSchema)
});

const AutomationBase = {
	description: Schema.String,
	input: Schema.optionalKey(AutomationInputSchema),
	output: Schema.optionalKey(OutputData),
	policies: Schema.NonEmptyArray(Schema.String),
	starters: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
	agent: Schema.optionalKey(Schema.Literals(['confirm', 'never']))
};
const Absent = Schema.optionalKey(Schema.Never);
/** A job may trigger, retry and queue; a call (the page RPC) does none of those. */
const AutomationData = Schema.Union([
	Schema.Struct({
		...AutomationBase,
		mode: Schema.optionalKey(Schema.Literal('job')),
		on: Schema.optionalKey(Schema.Array(TriggerSpec)),
		batch: Schema.optionalKey(DeclaredDuration),
		retry: Schema.optionalKey(
			Schema.Struct({
				attempts: Schema.Literals([2, 3, 4, 5, 6, 7, 8]),
				backoff: Schema.optionalKey(DeclaredDuration)
			})
		),
		concurrency: Schema.optionalKey(
			Schema.Struct({
				max: Schema.Literals([
					1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
					26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
					48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64
				])
			})
		)
	}),
	Schema.Struct({
		...AutomationBase,
		mode: Schema.Literal('call'),
		on: Absent,
		batch: Absent,
		retry: Absent,
		concurrency: Absent
	})
]);
const MessageCatalogue = Schema.Record(Schema.String, Schema.String);
const manifestFields = {
	workspace: Workspace,
	/** Authored catalogue resolved for the workspace locale; file captions use the same text as its client. */
	messages: Schema.optionalKey(MessageCatalogue),
	/** Per-locale translation overlays (`src/i18n/+<locale>.messages.ts`), for per-recipient server-side notice rendering. */
	locales: Schema.optionalKey(Schema.Record(Schema.String, MessageCatalogue)),
	models: Schema.Record(Schema.String, ModelData),
	relationships: Schema.Record(Schema.String, RelationshipData),
	exposures: Schema.Record(Schema.String, ExposureData),
	/** The workspace's integration definitions by name (fuselage's conversation definitions are `SYSTEM.integrations`). */
	integrations: Schema.Record(Schema.String, IntegrationData),
	policies: Schema.Record(Schema.String, PolicyData),
	automations: Schema.Record(Schema.String, AutomationData),
	apps: Schema.Record(Schema.String, AppData),
	/** `+group.ts` literals: nav groups of apps. */
	groups: Schema.optionalKey(Schema.Record(Schema.String, GroupSpec)),
	custom_fields: Schema.Record(Schema.String, CustomFieldData),
	agent: Agent
};
export const EngineManifest = Schema.Struct({
	...manifestFields,
	/** What the bundle needs from its host (`Facilities`, `@norbital-ai/host-api`), recorded at build. */
	needs: Schema.Array(Schema.Literals(NEEDS))
});
/** Pure data: declaration literals by path-derived name, bodies stripped (they run in the guest). */
export type EngineManifest = typeof EngineManifest.Type;

const options = { errors: 'all', onExcessProperty: 'error' } as const;
const decode = Schema.decodeUnknownResult(EngineManifest, options),
	decodeProjected = Schema.decodeUnknownResult(Schema.Struct(manifestFields), options);
const invalid = (e: Schema.SchemaError) => new ManifestInvalid({ issues: e.message.split('\n') });
/** The one manifest decoder: every artifact read. */
export const decode_manifest = (u: unknown): Result.Result<EngineManifest, ManifestInvalid> =>
	Result.mapError(decode(u), invalid);
/** `fuselage check`'s evaluated manifest (`project_manifest`), decoded, with its needs recorded. */
export const decode_projected_manifest = (
	u: unknown
): Result.Result<EngineManifest, ManifestInvalid> =>
	Result.mapBoth(decodeProjected(u), {
		onFailure: invalid,
		onSuccess: (m) => ({ ...m, needs: needs_of(m) })
	});

const object = (v: unknown): { readonly [key: string]: unknown } =>
	Predicate.isObject(v) ? v : {};
/** A `{ name, spec }` (or `{ spec, bodies }`) wrapper gives its literal; a bare literal is itself. */
const literal = (v: unknown): unknown => (Predicate.isObject(v) && 'spec' in v ? v.spec : v);
const specs = (role: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(role).map(([k, v]) => [k, literal(v)]));
const defined = (o: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/**
 * A role whose literal carries a body (`integration`'s `test`, `custom_field`'s `validate`, `automation`'s `run`): the data
 * without it, and `<as>: true` where the engine needs to know it exists. A body is a function, or the check serializer's `true`.
 */
const marked = (role: Record<string, unknown>, body: string, as?: string) =>
	Object.fromEntries(
		Object.entries(role).map(([name, v]) => {
			const { [body]: fn, ...data } = object(literal(v));
			return [name, as === undefined || fn === undefined ? data : { ...data, [as]: true }];
		})
	);
/** A definition's webhook handler is a guest body; the manifest marks it (`webhook.handle: true`). */
const handled = (d: { readonly [key: string]: unknown }) => {
	const webhook = d['webhook'];
	return Predicate.isObject(webhook) && webhook['handle'] !== undefined
		? { ...d, webhook: { ...webhook, handle: true } }
		: d;
};
type Relationships = { readonly [key: string]: RelationshipSpec };
/** The layers a model's query grant may nest, each with the model it lands in: its refs (no arcs) and inverses. */
const layersOf = (relationships: Relationships, model: string): ReadonlyMap<string, string> => {
	const layers = new Map<string, string>();
	for (const [key, r] of Object.entries(relationships)) {
		const from = key.slice(0, key.indexOf('.'));
		if (from === model && typeof r.to === 'string') layers.set(key.slice(from.length + 1), r.to);
		if (
			r.inverse !== undefined &&
			(typeof r.to === 'string' ? r.to === model : r.to.includes(model))
		)
			layers.set(r.inverse, from);
	}
	return layers;
};
/** Lower a query's nested scopes to the same paths as the model's query. */
function queryGrant(model: string, query: unknown, relationships: Relationships): unknown {
	if (!Predicate.isObject(query)) return query;
	const scopes: Record<string, unknown> = {};
	const visit = (path: string, at: string, value: Readonly<Record<string, unknown>>) => {
		const { where, history, ...children } = value;
		if (history !== undefined && path !== model)
			throw new Error(`'${path}': history belongs on the root query grant`);
		if (where !== undefined || path !== model) scopes[path] = where === undefined ? {} : where;
		const layers = layersOf(relationships, at);
		for (const [relation, child] of Object.entries(children)) {
			const target = layers.get(relation);
			if (target === undefined)
				throw new Error(
					`'${path}.${relation}': a query grant's keys are 'where'${path === model ? ", 'history'" : ''} and the relations of ${at} (${[...layers.keys()].map((r) => `'${r}'`).join(', ') || 'none'}); row filters go under 'where', e.g. { where: { created_by: { eq: { var: 'actor.id' } } } }`
				);
			if (!Predicate.isObject(child))
				throw new Error(
					`'${path}.${relation}': expected a nested query grant ({ where?, <relation>? })`
				);
			visit(`${path}.${relation}`, target, child);
		}
	};
	visit(model, model, query);
	return defined({
		scopes: Object.keys(scopes).length === 0 ? undefined : scopes,
		history: query['history']
	});
}
/** `declared`: the root fields the model's verb declares, which a grant's `fields: { exclude }` is resolved against. */
const writeGrant = (
	model: string,
	op: string,
	arm: unknown,
	declared?: readonly string[]
): unknown => {
	if (!Predicate.isObject(arm)) return arm;
	const { verdict, moves, where, refuse, ...tree } = arm;
	const out: Record<string, unknown> = {};
	if (Object.keys(tree).length > 0)
		out['columns'] = column_layers(model, tree, [], `${op} grant`, declared);
	if (where !== undefined) out['where'] = where;
	if (refuse !== undefined) out['refuse'] = refuse;
	if (moves !== undefined) out['moves'] = moves;
	if (typeof verdict === 'function' || verdict === true) out['verdict'] = true;
	return out;
};
const lowerGrant = (
	model: string,
	grant: unknown,
	rels: Relationships,
	declared?: ExposureSpec
): unknown => {
	if (!Predicate.isObject(grant)) return grant;
	const { read, crud, queries, create, update, delete: del, ...rest } = grant;
	const okCrud = crud === true,
		okRead = read === true || Predicate.isObject(read);
	const out: Record<string, unknown> = { ...rest };
	if (crud !== undefined && !okCrud) out['crud'] = crud;
	if (read !== undefined && !okRead) out['read'] = read;
	const rawOut =
		queries !== undefined && !Predicate.isObject(queries)
			? queries
			: okRead || okCrud || queries !== undefined
				? {
						...(okRead ? { default: read === true ? {} : read } : okCrud ? { default: {} } : {}),
						...(Predicate.isObject(queries) ? queries : {})
					}
				: undefined;
	if (rawOut !== undefined)
		out['queries'] = Predicate.isObject(rawOut)
			? Object.fromEntries(Object.entries(rawOut).map(([n, o]) => [n, queryGrant(model, o, rels)]))
			: rawOut;
	if (create !== undefined || okCrud)
		out['create'] = writeGrant(model, 'create', create ?? {}, declared?.create?.columns[model]);
	if (update !== undefined || okCrud)
		out['update'] = writeGrant(model, 'update', update ?? {}, declared?.update?.columns[model]);
	if (del !== undefined || okCrud) out['delete'] = writeGrant(model, 'delete', del ?? {});
	return out;
};
/** Lower the read scopes and mark each write grant's guest verdict callback as present. */
const policyData = (
	p: unknown,
	relationships: Relationships,
	exposures: { readonly [model: string]: ExposureSpec }
): unknown =>
	Predicate.isObject(p) && 'grants' in p && Predicate.isObject(p.grants)
		? {
				...p,
				grants: Object.fromEntries(
					Object.entries(object(p.grants)).map(([model, grant]) => [
						model,
						lowerGrant(model, grant, relationships, exposures[model])
					])
				)
			}
		: p;
/** Split each model into its storage, its refs and the exposure defined by its queries. */
function modelParts(role: Record<string, unknown>) {
	const models: { [name: string]: unknown } = {},
		relationships: { [key: string]: RelationshipSpec } = {},
		exposures: { [name: string]: ExposureSpec } = {};
	for (const [name, v] of Object.entries(role)) {
		const parts = split_model(name, literal(v));
		models[name] = parts.model;
		Object.assign(relationships, parts.relationships);
		if (parts.exposure !== undefined) exposures[name] = parts.exposure;
	}
	return { models, relationships, exposures };
}
/**
 * `manifest[role][name]`: a `.ts` role's default export (declarations are data), a `.md` role's text, a `.svelte`
 * role's path (the bundler compiles it).
 */
export type LoadedManifest = { [R in Role]: Record<string, unknown> };

const catalogue = (value: unknown, source: string): typeof MessageCatalogue.Type => {
	const decoded = Schema.decodeUnknownResult(MessageCatalogue)(value);
	if (Result.isFailure(decoded))
		throw new ManifestInvalid({ issues: [`${source}: ${decoded.failure.message}`] });
	return decoded.success;
};
/** The client's base catalogue and exact/language locale precedence, without a browser or inline field text. */
function resolvedMessages(m: LoadedManifest, workspace: Readonly<Record<string, unknown>>) {
	const hasBase = Object.hasOwn(m.messages, '');
	if (!hasBase && Object.keys(m.locale).length === 0) return undefined;
	const locales = new Map(
		Object.entries(m.locale).map(
			([name, value]) => [name.toLowerCase(), catalogue(value, `locale ${name}`)] as const
		)
	);
	const locale = typeof workspace['locale'] === 'string' ? workspace['locale'].toLowerCase() : '';
	const language = locale.split('-')[0] ?? locale;
	return {
		...(hasBase ? catalogue(m.messages[''], 'messages') : {}),
		...(locales.get(locale) ?? locales.get(language) ?? {})
	};
}

/** The loaded manifest as the engine's, before `decode_manifest`: `+secrets.ts` joins the workspace as `secrets`. */
export function project_manifest(m: LoadedManifest): unknown {
	const workspace = object(m.workspace['']);
	const secrets = m.secrets[''];
	const languages = workspace['languages'] === undefined ? ['en'] : workspace['languages'];
	const projectedWorkspace = {
		...workspace,
		languages,
		...(secrets === undefined ? {} : { secrets })
	};
	const messages = resolvedMessages(m, workspace);
	const localeEntries = Object.entries(m.locale).map(
		([name, value]) => [name.toLowerCase(), catalogue(value, `locale ${name}`)] as const
	);
	const locales = localeEntries.length === 0 ? undefined : Object.fromEntries(localeEntries);
	const models = modelParts(m.model);
	const relationships = { ...SYSTEM.relationships, ...models.relationships };
	const exposures = { ...SYSTEM.exposures, ...models.exposures };
	return {
		workspace: projectedWorkspace,
		...(messages === undefined ? {} : { messages }),
		...(locales === undefined ? {} : { locales }),
		...models,
		integrations: Object.fromEntries(
			Object.entries(
				marked(marked(m.integration_definition, 'test', 'test'), 'check', 'check')
			).map(([name, d]) => [name, handled(d)])
		),
		policies: Object.fromEntries(
			Object.entries(m.policy).map(([name, v]) => [
				name,
				policyData(literal(v), relationships, exposures)
			])
		),
		automations: marked(m.automation, 'run'),
		apps: m.app,
		groups: m.group,
		custom_fields: marked(m.custom_field, 'validate', 'check'),
		agent: {
			...defined({ internal: m.agent[''], external: m.agent_external[''] }),
			skills: specs(m.skill)
		}
	};
}
/** A loaded manifest the caller has already checked, decoded; a refusal throws `ManifestInvalid` (tests, fixtures). */
export const engine_manifest = (m: LoadedManifest): EngineManifest =>
	Result.getOrThrow(decode_projected_manifest(project_manifest(m)));

// ── accessors: each derived once per decoded manifest ──
const memo = <A>(derive: (m: EngineManifest) => A) => {
	const cache = new WeakMap<EngineManifest, { readonly value: A }>();
	return (m: EngineManifest): A => {
		const hit = cache.get(m);
		if (hit !== undefined) return hit.value;
		const value = derive(m);
		cache.set(m, { value });
		return value;
	};
};

/** The secret names `+secrets.ts` declares, their values sealed in the tenant store. */
export const declared_secrets = memo((m): readonly string[] =>
	Object.keys(m.workspace.secrets ?? {})
);
const withSystem = new WeakSet<EngineManifest>();
/** The manifest with the built-in layer beside the workspace's models, relationships, models and integrations; itself once it has it. */
export const layered = memo((m): EngineManifest => {
	if (withSystem.has(m)) return m;
	const all: EngineManifest = {
		...m,
		models: { ...SYSTEM.models, ...m.models },
		relationships: { ...SYSTEM.relationships, ...m.relationships },
		exposures: { ...SYSTEM.exposures, ...m.exposures },
		integrations: { ...SYSTEM.integrations, ...m.integrations }
	};
	withSystem.add(all);
	return all;
});

/**
 * Per exposed model (the built-in layer's included), each declared layer path → the model behind it (`layer_models`):
 * what the store scope, the authority and the lowering key every path by. `fuselage check` refuses a path that resolves to
 * nothing (`model/layer`), so a decoded artifact's paths all resolve.
 */
export const layers = memo(
	(m): { readonly [model: string]: { readonly [path: string]: string } } => {
		const all = layered(m);
		return Object.fromEntries(
			Object.entries(all.exposures).map(([model, c]) => [
				model,
				layer_models(model, c, all.relationships).models
			])
		);
	}
);

export type StateKind = Extract<Kind, { kind: 'state' }>;
/** `model`'s state field (`fuselage check` admits at most one): its name and its states. */
export function stateField(
	m: EngineManifest,
	model: string
): { readonly name: string; readonly spec: StateKind } | undefined {
	for (const [name, spec] of Object.entries(m.models[model]?.fields ?? {}))
		if (spec.kind === 'state') return { name, spec };
	return undefined;
}

/** One relationship, `<from>.<fk>`: its target models (an arc names several) and its inverse many-relation. */
export type Relation = {
	readonly key: string;
	readonly from: string;
	readonly fk: string;
	readonly targets: readonly string[];
	readonly inverse: string | undefined;
	readonly spec: EngineManifest['relationships'][string];
};
/** The relationships indexed once: by the model that declares the FK, and by `<target>.<inverse>`. */
export type RelationIndex = {
	readonly all: readonly Relation[];
	readonly from: ReadonlyMap<string, readonly Relation[]>;
	readonly inverse: ReadonlyMap<string, Relation>;
};
/** The workspace's relationships; `relations(layered(m))` adds the built-in layer's. */
export const relations = memo((m): RelationIndex => {
	const all = Object.entries(m.relationships).map(([key, spec]): Relation => {
		const dot = key.indexOf('.');
		return {
			key,
			from: key.slice(0, dot),
			fk: key.slice(dot + 1),
			targets: typeof spec.to === 'string' ? [spec.to] : spec.to,
			inverse: spec.inverse,
			spec
		};
	});
	return {
		all,
		from: Map.groupBy(all, (r) => r.from),
		inverse: new Map(
			all.flatMap((r) =>
				r.inverse === undefined ? [] : r.targets.map((t) => [`${t}.${r.inverse}`, r] as const)
			)
		)
	};
});
