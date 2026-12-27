// The names index. The compiler evaluates the declarations and prints each part's data as literal type text (functions
// dropped), augmenting `Names`; every cross-file type below is read from it. No part reads its own file, so a body typed
// from it is never circular. A check makes it anew and holds it in memory; a built release carries its text.
import type { InitialStampFields } from '@norbital-ai/store/kind';
import type { SystemNames } from '../system/names.ts';
import type { BuiltinFields } from './builtin-fields.ts';
import type { KeyFor, Simplify, ValueOf } from './fields.ts';
import type { ExposureSpec, ModelSpec, NullableOfExpr } from './model.ts';
import type { RelationshipData } from './model-data.ts';
import type { ConnectionStatus } from './runtime/connection.ts';
import type { StoredConfigurationOf } from './runtime/integration.ts';
import type { CurrencyCode, Id, RecordRef, Zone } from './values.ts';

/** Augmented by the index's text: `declare module '@norbital-ai/fuselage' { interface Names { … } }`. */
export interface Names {}

/** What the compiler writes into `Names`. Every part is optional: an absent part means "none declared". */
type NamesShape = {
	workspace: {
		currency?: CurrencyCode;
		languages?: readonly string[];
	};
	/** `src/+secrets.ts`: the workspace's secret names. */
	secrets: { readonly [name: string]: unknown };
	/** Each model's storage (`split_model(name, literal).model`). */
	models: { [model: string]: ModelSpec };
	/** Each ref field, keyed `'<model>.<field>'` (`split_model(name, literal).relationships`). */
	relationships: { [key: `${string}.${string}`]: RelationshipSpec };
	/** Each exposed model's exposure (`split_model(name, literal).exposure`); a model without `queries.default` has none. */
	exposures: { [model: string]: ExposureSpec };
	/** Each exposed model's declared layer paths below its root → the model behind each (`layer_models`). */
	layers: { [model: string]: { [path: string]: string } };
	/** Each `src/integration/<name>/+integration.ts`: the workspace's definitions (fuselage's own are `SystemNames`). */
	integrations: { [integration: string]: unknown };
	custom_fields: { [field: string]: { spec: { shape: unknown } } };
	/** The base catalogue `src/i18n/+messages.ts`: its keys are the message keys. */
	messages: { [key: string]: string };
	/** Each `src/i18n/+<locale>.messages.ts`: the base's keys, plus native model captions it may translate alone (`Verify`). */
	locales: { [locale: string]: { [key: string]: string } };
	policies: { [policy: string]: unknown };
	apps: { [app: string]: unknown };
	automations: { [automation: string]: unknown };
	skills: { [skill: string]: unknown };
	/** Each app (its folder path) → the union of its `+<page>.page.svelte` names. */
	pages: { [app: string]: string };
	/** Each group (its folder path) → the union of its child app and group folder names. */
	groups: { [group: string]: string };
	/** The tools the host advertises, written by the build from the host it compiles for. */
	host_tools: { [tool: string]: unknown };
};
// Indexed access touches only the one part, so a part may depend on another (models ← relationships ← models).
export type NamesPart<K extends keyof NamesShape> = K extends keyof Names ? Names[K] : {};

/**
 * One ref field as the relationships part holds it (`'<model>.<field>'`): its target (`to`), the `inverse` many-relation
 * name, `optional`, a default from the actor, `on_delete`, `owned` children and a `where` on the target.
 */
export type RelationshipSpec = typeof RelationshipData.Type;

// The built-in layer (`src/system/**`): its models are declared as a workspace's are and its index holds the same
// three parts. Its models are the exposed system models; its private models (sys_session, sys_challenge,
// sys_config) declare no `read`, so no author position names them.
type SystemModels = Omit<SystemNames['models'], 'sys_integration'> & {
	readonly sys_integration: ConnectionModel<SystemNames['models']['sys_integration']>;
};
// a connection is of one of the integrations there are, so naming another is a mistake wherever one is named; what its
// `status` holds is the engine's own
type ConnectionModel<M extends { fields: object }> = Omit<M, 'fields'> & {
	readonly fields: Omit<M['fields'], 'integration' | 'status'> & {
		readonly integration: { readonly kind: 'enum'; readonly values: readonly IntegrationName[] };
		readonly status: { readonly kind: 'json'; readonly optional: true; readonly holds: ConnectionStatus };
	};
};
/**
 * A connection's row as its integration makes it, one arm for each of `D`: its `id` is what `ctx.request` and `ctx.send`
 * take, and its `configuration` the one that integration declares. Another model's row is as it is.
 */
export type Connected<C, T, D = IntegrationName> = C extends 'sys_integration'
	? D extends IntegrationName
		? Simplify<{ readonly [P in keyof T]: P extends keyof Connection<D> ? Connection<D>[P] : T[P] }>
		: never
	: T;
type Connection<D extends IntegrationName> = {
	readonly id: InstanceId<D>;
	readonly integration: D;
	readonly configuration: StoredConfigurationOf<D>;
};
/** A built-in layer model: a system model's, or one of the engine's private models. */
export type SystemModelName = keyof SystemModels & string;
/** The built-in models whose ids are any text (a team a seed names, a stored file), where every other model's is a uuid. */
export type TextKeyed = {
	[M in SystemModelName]: SystemModels[M] extends { table: { primary: 'text' } } ? M : never;
}[SystemModelName];
/** The system models. */
export type SystemName = keyof SystemNames['exposures'] & string;

type Models = NamesPart<'models'>;
type Exposed = NamesPart<'exposures'>;

/** An authored model (`src/data/model/<m>/+model.ts`). */
export type AuthoredModelName = keyof Models & string;
/** Anything a ref field or an `Id<>` may name: authored models and system models. */
export type TargetName = AuthoredModelName | SystemName;
/** Every surface addresses models: authored ones, plus the system models. */
export type ModelName = (keyof Exposed & string) | SystemName;
/** Ledgers: an `Id<>` target, never granted, read by server code, written or triggered on. */
export type Ledger = 'sys_run';
/** A model a trigger or a read may name: every model but the ledgers. */
export type ReadableName = Exclude<ModelName, Ledger>;
/** Every custom field: the built-ins (`money`, `file`, `point`, `phone`) and the workspace's (`src/data/custom_field/<f>/`), one namespace. */
type CustomFields = BuiltinFields & NamesPart<'custom_fields'>;
/** A custom field name a model may store as `{ kind: 'custom', of }`: a built-in's or the workspace's own. */
export type CustomFieldName = keyof CustomFields & string;
/** The policy names (`src/access_control/policy/+<name>.policy.ts`). */
export type PolicyName = keyof NamesPart<'policies'> & string;
/** The app names (`src/app/<a>/+app.ts`). */
export type AppName = keyof NamesPart<'apps'> & string;
/** The automation names (`src/automation/+<a>.automation.ts`). */
export type AutomationName = keyof NamesPart<'automations'> & string;
type Definitions = NamesPart<'integrations'> & SystemNames['integrations'];
/** The integration definitions: the workspace's (`src/integration/<name>/`) and fuselage's built-in definitions (conversation channels and MCP servers). */
export type IntegrationName = keyof Definitions & string;
/** The literal of definition `D`. */
export type IntegrationSpecOf<D> = D extends keyof Definitions
	? Definitions[D] extends { spec: infer S }
		? S
		: never
	: never;
/** The declared scope of integration definition `D` (`'workspace'` when omitted). */
type IntegrationScopeOf<D> =
	IntegrationSpecOf<D> extends { scope: infer S extends string } ? S : 'workspace';
/** Integration definitions a member connects as their own account (`scope: 'personal'`). */
export type PersonalIntegrationName = {
	[D in IntegrationName]: IntegrationScopeOf<D> extends 'personal' ? D : never;
}[IntegrationName];
/** Integration definitions an administrator connects for the workspace (`scope: 'workspace'`, the default). */
export type WorkspaceIntegrationName = {
	[D in IntegrationName]: IntegrationScopeOf<D> extends 'workspace' ? D : never;
}[IntegrationName];
declare const definition: unique symbol;
/** A `sys_integration` id known to be an instance of definition `D`: what an FK pinned to `D` holds. */
export type InstanceId<D extends string = IntegrationName> = Id<'sys_integration'> & {
	readonly [definition]: D;
};
/** The host tools a policy's `capabilities.tools` may name (the host's Foundry and browser tools). */
export type HostToolName = keyof NamesPart<'host_tools'> & string;
export type CustomShape<F> = F extends keyof CustomFields
	? CustomFields[F] extends { spec: { shape: infer S } }
		? S
		: never
	: never;

type ModelOf<M> = M extends AuthoredModelName
	? Models[M]
	: M extends SystemModelName
		? SystemModels[M]
		: never;
// Index the field union directly: inferring it reduces subtypes pairwise and can discard nullable variants.
// Preserve inference's empty/broad-model fallback without reducing the concrete model union.
type FieldsOf<M, T = ModelOf<M>> = [T] extends [never]
	? unknown
	: unknown extends T
		? ModelOf<M> extends { fields: infer F }
			? F
			: {}
		: [T] extends [{ fields: unknown }]
			? T['fields']
			: {};
type ComputedOf<M> =
	ModelOf<M> extends { computed: infer C }
		? { [P in keyof C]: ComputedEntry<C, P, FieldsOf<M>> }
		: {};
type ComputedEntry<C, P extends keyof C, F> = C[P] extends { kind: infer K; expr: infer X }
	? { kind: K } & (C[P] extends { values: infer V } ? { values: V } : {}) &
			(true extends NullableOfExpr<X, F, C> ? { optional: true } : {})
	: never;

/** A name parameter's check. Name parameters are constrained to `string` and checked through `Is<N, Names>`: while a
 * call is inferred, its literal arguments are typed against the uninstantiated `Where<C>`, `Select<C>`, `WriteInput<N>`
 * or model spec, and a constraint over the whole names index made TS expand every model for each literal
 * (G1 scale fixture: ~40 ms per nested literal). */
export type Is<N, Names> = N extends Names ? N : Names;

// ── relationships ──
export type TargetsOf<R> = R extends { to: infer T }
	? T extends readonly (infer A)[]
		? A
		: T
	: never;
// The relationship views are built once per workspace and read by indexed access (G1 scale fixture: built per reference they are ~10M of
// 16M instantiations). Two global scans group the relationship keys by source and by target; each model's view is a
// property of `RelIndex`, instantiated once and kept (an alias re-instantiates its defaults on every reference). A view
// is a mapped type over a key union, so `keyof` it is that union: `keyof` a mapped type with an `as` clause re-scans its
// source on every read. Each view is conditional on `M`, so a generic `M` defers it.
type AllRels = NamesPart<'relationships'> & SystemNames['relationships'];
type BySource = { [K in keyof AllRels as K extends `${infer S}.${string}` ? S : never]: K };
type ByTarget = {
	[
		K in keyof AllRels as AllRels[K] extends { inverse: string }
			? TargetsOf<AllRels[K]> & string
			: never
	]: K;
};
type Sources = keyof BySource;
type Targets = keyof ByTarget;
type RelView<
	M,
	Own = M extends Sources ? BySource[M] : never,
	One extends string = Own extends `${string}.${infer F}` ? F : never,
	// inverse name → the relationship key it runs back through (a union when declared twice)
	Back = M extends Targets
		? {
				[
					K in ByTarget[M] & keyof AllRels as AllRels[K] extends { inverse: infer I extends string }
						? I
						: never
				]: K;
			}
		: {},
	BackKeys extends keyof Back = keyof Back,
	Many extends string = BackKeys & string
> = {
	one: { [F in One]: AllRels[`${M & string}.${F}` & keyof AllRels] };
	// `& TargetName` here, once: a literal intersected with the names union is a union built per use
	target: { [F in One]: TargetsOf<AllRels[`${M & string}.${F}` & keyof AllRels]> & TargetName };
	keys: { [I in Many]: Back[I & BackKeys] };
	many: { [I in Many]: Back[I & BackKeys] extends `${infer S}.${string}` ? S & TargetName : never };
};
// a mapped type's property is instantiated once and kept
type RelIndex = { [M in TargetName]: RelView<M> };
type View<M> = M extends TargetName ? RelIndex[M] : { one: {}; target: {}; keys: {}; many: {} };
type ManyRelKeys<M> = View<M>['keys'];
/** One-relations of `M`: the FK field name → its spec. */
export type OneRels<M> = View<M>['one'];
/** Many-relations of `M` (inverses): the inverse name → the source model. */
export type ManyRels<M> = View<M>['many'];
export type OneTarget<M, R> = OneTargetOf<M, R>;
type OneTargetOf<M, R, Targets = View<M>['target']> = R extends keyof Targets
	? Targets[R] & string
	: never;
export type RelTarget<M, R> = R extends keyof OneRels<M>
	? OneTarget<M, R>
	: R extends keyof ManyRels<M>
		? ManyRels<M>[R]
		: never;
/** Inverse names declared by more than one ref field onto `M` (checked by `Verify`). */
export type DuplicateInverse<M> = DuplicateInverseOf<M>;
// Capture keys separately to preserve union and never results.
type DuplicateInverseOf<M, R = ManyRelKeys<M>, Keys extends keyof R = keyof R> = {
	[I in Keys]: IsUnion<R[I]> extends true ? I : never;
}[Keys] &
	string;
/** FKs of `M` to an owning parent: set on create, never updated. */
export type OwnedFk<M> = [M] extends [never]
	? {
			[F in keyof OneRels<M>]: OneRels<M>[F] extends { owned: true } ? F : never;
		}[keyof OneRels<M>] &
			string
	: KeyFor<OneRels<M>, { owned: true }>;
/** Inverse names on `M` of owned children (composition). */
export type OwnedInverse<M> = OwnedInverseOf<M>;
type OwnedInverseOf<M, R = ManyRelKeys<M>, Keys extends keyof R = keyof R> = {
	[I in Keys]: AllRels[R[I] & keyof AllRels] extends { owned: true } ? I : never;
}[Keys] &
	string;
type FkValue<R, Targets = TargetsOf<R>> =
	| ([Targets] extends [infer T extends string]
			? [T] extends [TargetName]
				? IsUnion<T> extends true
					? RecordRef<T>
					: [T] extends ['sys_integration']
						? InstanceRef<R>
						: Id<T>
				: never
			: never)
	| (R extends { optional: true } ? null : never);
// an instance FK pinned to a definition (`where: { integration: { eq: D } }`) holds that definition's instances
type InstanceRef<R> = R extends { where: { integration: { eq: infer D extends string } } }
	? InstanceId<D>
	: Id<'sys_integration'>;
/** The id of the row `M`'s link `R` joins: a connection's is of the integration the link is held to. */
export type LinkedId<M, R extends keyof OneRels<M>> = OneTarget<M, R> extends 'sys_integration'
	? InstanceRef<OneRels<M>[R]>
	: Id<OneTarget<M, R>>;
export type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

// ── columns ──
/** Read-only system columns on every workspace row; a built-in layer row has its key alone (`table`). */
export type SystemColumns<M> = M extends SystemModelName
	? { id: { kind: 'ref'; to: M & string } }
	: {
			id: { kind: 'ref'; to: M & string };
			revision: { kind: 'int' };
			created_at: { kind: 'instant' };
			updated_at: { kind: 'instant' };
			created_by: { kind: 'ref'; to: 'sys_user'; optional: true };
			updated_by: { kind: 'ref'; to: 'sys_user'; optional: true };
		};
type ColumnsOf<M> = FieldsOf<M> & ComputedOf<M> & SystemColumns<M>;
// Cache concrete columns; keep the original intersection semantics for union names.
type ColumnIndex = { [M in AuthoredModelName | SystemModelName]: ColumnsOf<M> };
/** Every scalar column of `M` by kind: fields, computed values, system columns (FKs are separate: `OneRels`). */
export type Columns<M> =
	IsUnion<M> extends false
		? M extends keyof ColumnIndex
			? ColumnIndex[M]
			: ColumnsOf<M>
		: ColumnsOf<M>;
export type ColumnName<M> = keyof Columns<M> & string;
// Cache the shared own-field map; broad, union and never names retain their original intersection.
type OwnColumnsOf<M> = FieldsOf<M> & ComputedOf<M>;
type OwnColumnIndex = { [M in AuthoredModelName | SystemModelName]: OwnColumnsOf<M> };
type OwnColumns<M> = [M] extends [never]
	? OwnColumnsOf<M>
	: unknown extends M
		? OwnColumnsOf<M>
		: IsUnion<M> extends false
			? M extends keyof OwnColumnIndex
				? OwnColumnIndex[M]
				: OwnColumnsOf<M>
			: OwnColumnsOf<M>;
/** A field name of `M` as author positions use it: own fields, computed values and FKs. */
export type FieldName<M> = (keyof OwnColumns<M> | keyof OneRels<M>) & string;
/** Own and computed fields of `M` of kind `K`. */
type OfKind<M, K> = KeyFor<OwnColumns<M>, K>;
/** The `text` fields of model `M`. */
export type TextField<M> = OfKind<M, { kind: 'text' }>;
/** The `file` fields of model `M`: what `ctx.upload` names as `'<c>.<field>'`. */
export type FileField<M> = OfKind<M, { kind: 'file' }>;
/** Date fields and date-period bounds (`due_on`, `effective_range.from`, `effective_range.to`) of model `M`. */
export type DateField<M> = {
	[K in keyof Columns<M> & string]: Columns<M>[K] extends { kind: 'date' }
		? K
		: Columns<M>[K] extends { kind: 'period'; of: 'date' }
			? `${K}.from` | `${K}.to`
			: never;
}[keyof Columns<M> & string];
/** Instant fields and instant-period bounds (`last_ping_at`, `updated_at`, `slot.start`, `slot.end`) of model `M`. */
export type InstantField<M> = {
	[K in keyof Columns<M> & string]: Columns<M>[K] extends { kind: 'instant' }
		? K
		: Columns<M>[K] extends { kind: 'period'; of: 'instant' }
			? `${K}.start` | `${K}.end`
			: never;
}[keyof Columns<M> & string];
/** Own `zone` fields (`{ kind: 'text', format: 'zone' }`) of model `M`. */
export type ZoneField<M> = {
	[K in keyof OwnColumns<M> & string]: OwnColumns<M>[K] extends { kind: 'text'; format: 'zone' }
		? K
		: never;
}[keyof OwnColumns<M> & string];
type SingleTargetRef<M> = {
	[R in keyof OneRels<M> & string]: [OneTarget<M, R>] extends [TargetName]
		? IsUnion<OneTarget<M, R>> extends true
			? never
			: [R, OneTarget<M, R>]
		: never;
}[keyof OneRels<M> & string];
type ZonePath1<M> =
	| ZoneField<M>
	| (SingleTargetRef<M> extends infer Pair
			? Pair extends [infer R extends string, infer T extends TargetName]
				? `${R}.${ZoneField<T>}`
				: never
			: never);
type ZonePathOf<M> =
	| ZonePath1<M>
	| (SingleTargetRef<M> extends infer Pair
			? Pair extends [infer R extends string, infer T extends TargetName]
				? `${R}.${ZonePath1<T>}`
				: never
			: never);
type ZonePathIndex = { [M in TargetName]: ZonePathOf<M> };
/** A zone field on `M` or reached through up to two single-target refs (`time_zone`, `owner.time_zone`, `employment_id.entity_id.time_zone`). */
export type ZonePath<M> = M extends TargetName ? ZonePathIndex[M] : never;
/** Fields a read returns only when its `select` names them (a `get` returns them too): json, custom and file. */
export type HeavyField<M> = OfKind<M, { kind: 'json' | 'custom' | 'file' }>;
export type WritableField<M> = WritableFieldOf<M>;
type WritableFieldOf<M, F = FieldsOf<M>, Keys extends keyof F & string = keyof F & string> = (
	| { [P in Keys]: F[P] extends { kind: 'seq' | 'sum' | 'count' } ? never : P }[Keys]
	| keyof OneRels<M>
) &
	string;

// ── exposure: what a model's `read` admits ──
// a system model is typed by its declaration too (sys_integration's create and update allowlists)
type SpecOf<C> = C extends keyof Exposed
	? Exposed[C]
	: C extends SystemName
		? SystemNames['exposures'][C]
		: { queries: { default: { readonly [path: string]: { fields: 'all' } } } };
export type QueriesOf<C> = SpecOf<C> extends { queries: infer O } ? O : {};
/** The read queries model `C` declares, including `default`. */
export type QueryName<C> = keyof QueriesOf<C> & string;
/** The layer map of query `O` of `C`. */
type ReadSpec<C, O = 'default'> = QueriesOf<C>[O & keyof QueriesOf<C>];
type RootSpec<C, O> = ReadSpec<C, O> extends infer R ? (C extends keyof R ? R[C] : never) : never;
/** Fields of `C`'s root layer in query `O` (system columns always). */
export type ReadField<C, O = 'default'> =
	| (RootSpec<C, O> extends { fields: 'all' }
			? FieldName<C>
			: RootSpec<C, O> extends { fields: readonly (infer F)[] }
				? F & string
				: never)
	| keyof SystemColumns<C>;
/** The relations path `P` of its root's query `O` declares as layers (`'<P>.<rel>'`): the only ones a filter or sort crosses. */
export type LayerRelation<P, O = 'default'> =
	ReadPath<RootOf<P>, O> extends infer K
		? K extends `${P & string}.${infer R}`
			? R extends `${string}.${string}`
				? never
				: R
			: never
		: never;
/**
 * Relations of `C` a `Where` or a sort may cross: the layers its query `O` declares. A relation it does not declare is
 * a type error, never the target model's own access point.
 */
export type ReadRelation<C, O = 'default'> = LayerRelation<C, O>;
export type ExposureSpecOf<C> = SpecOf<C>;

// ── layer paths: generated literal unions, so a path's type is a lookup, never a recursive walk ──
type Layers = NamesPart<'layers'>;
/** The read paths query `O` of `C` declares: `'<C>'` and each `'<C>.<rel>…'` layer. */
export type ReadPath<C, O = 'default'> = keyof ReadSpec<C, O> & string;
type WriteLayers<C, V> = SpecOf<C> extends { [P in V & string]: { columns: infer L } } ? L : {};
/** The write paths `C`'s `create` or `update` declares: `'<C>'` and each child layer of its `columns`. */
export type WritePath<C, V extends 'create' | 'update'> = keyof WriteLayers<C, V> & string;
/** The root of a path: the model before its first dot. */
export type RootOf<P> = P extends `${infer C}.${string}` ? C : P;
/** The model behind path `P` of `C`'s declaration (`'orders.lines'` → `'order_lines'`). */
export type PathModel<C, P> = P extends C
	? C
	: C extends keyof Layers
		? P extends keyof Layers[C]
			? Layers[C][P] & TargetName
			: never
		: never;
type LayerSpec<C, P, O> = ReadSpec<C, O> extends infer R ? R[P & keyof R] : never;
/** The fields layer `P` of `C`'s query `O` exposes (system columns always): what its `where` and `fields` name. */
export type LayerField<C, P, O = 'default'> =
	| (LayerSpec<C, P, O> extends { fields: 'all' }
			? FieldName<PathModel<C, P>>
			: LayerSpec<C, P, O> extends { fields: readonly (infer F)[] }
				? F & string
				: never)
	| keyof SystemColumns<PathModel<C, P>>;
/** What a row of `C`'s query `O` carries at path `P`: the fields it declares (`'all'`: every one), always `id` and the `revision` a write names. */
export type QueryField<C, P, O = 'default'> =
	| (LayerSpec<C, P, O> extends { fields: 'all' }
			? FieldName<PathModel<C, P>> | keyof SystemColumns<PathModel<C, P>>
			: LayerSpec<C, P, O> extends { fields: readonly (infer F)[] }
				? F & string
				: never)
	| Extract<'id' | 'revision', keyof Columns<PathModel<C, P>>>;
/** The columns layer `P` of `C`'s `create` or `update` admits. */
export type LayerColumn<C, V extends 'create' | 'update', P> =
	WriteLayers<C, V> extends infer L
		? P extends keyof L
			? L[P] extends readonly (infer F)[]
				? F & string
				: never
			: never
		: never;
/** The columns layer `P` of `C`'s `create` fills when the writer omits them (`create.filled`). */
export type LayerFilled<C, P> =
	SpecOf<C> extends { create: { filled: infer L } }
		? P extends keyof L
			? L[P] extends readonly (infer F)[]
				? F & string
				: never
			: never
		: never;
/** The relation names one segment below `P` among `Paths`: `SubLayer<'o' | 'o.lines' | 'o.lines.product', 'o'>` = `'lines'`. */
export type SubLayer<Paths, P extends string> = Paths extends `${P}.${infer S}`
	? S extends `${string}.${string}`
		? never
		: S
	: never;
/** Every prefix of each path: naming a deep path implies its parents. */
export type Prefixes<P> = P extends `${infer H}.${infer T}` ? H | `${H}.${Prefixes<T>}` : P;
type SyncsOf<C> = SpecOf<C> extends { syncs: infer S } ? S : {};
/** File syncs offer import, template and export runs even when they use the built-in adapters. */
export type FileSyncName<C, S = SyncsOf<C>> = {
	[N in keyof S]: S[N] extends { with: 'file' } ? N : never;
}[keyof S] &
	string;
export type ReadSyncName<C, S = SyncsOf<C>> = {
	[N in keyof S]: S[N] extends { with: infer W; read: true }
		? W extends 'file'
			? never
			: N
		: never;
}[keyof S] &
	string;
/** A remote read the native manual sync control may refresh, granted by `capabilities.syncs`. */
export type SyncKey = {
	[C in ModelName]: `${C}.${ReadSyncName<C>}`;
}[ModelName];

// ── search indexes (`search.indexes` of the models part) ──
type IndexesOf<M> = ModelOf<M> extends { search: { indexes: infer X } } ? X : {};
/** The custom search indexes of model `M`. */
export type IndexName<M> = keyof IndexesOf<M> & string;
/** The fields index `I` of `M` takes as its probe input (`query(m, { search: { [I]: input } })`). */
export type IndexInput<M, I> = IndexesOf<M>[I & keyof IndexesOf<M>] extends { input: infer F }
	? F
	: {};
/** Whether `M` declares `search.semantic`. */
export type HasSemantic<M> = ModelOf<M> extends { search: { semantic: object } } ? true : false;

// ── rows ──
/** The value of one column or FK of `M` when written (accepts `IanaZone` literals for `format: 'zone'` fields). */
export type WriteColumnValue<M, P> = P extends keyof Columns<M>
	? Columns<M>[P] extends { kind: 'text'; format: 'zone' }
		? Columns<M>[P] extends { many: true }
			? Columns<M>[P] extends { optional: true }
				? readonly Zone[] | null
				: readonly Zone[]
			: Columns<M>[P] extends { optional: true }
				? Zone | null
				: Zone
		: ColumnValue<M, P>
	: ColumnValue<M, P>;
/** The value of one column or FK of `M`. */
export type ColumnValue<M, P> = P extends keyof OneRels<M>
	? FkValue<OneRels<M>[P]>
	: P extends keyof Columns<M>
		? ValueOf<Columns<M>[P]>
		: never;
/** A column an insert may omit: optional, defaulted, or an FK filled from the writer. */
export type OmittableOnInsert<M, P> =
	P extends InitialStampFields<FieldsOf<M>>
		? true
		: P extends keyof OneRels<M>
			? OneRels<M>[P] extends { optional: true } | { default: unknown }
				? true
				: false
			: P extends keyof Columns<M>
				? Columns<M>[P] extends
						| { optional: true }
						| { default: unknown }
						| { kind: 'seq' | 'sum' | 'count' | 'state' }
					? true
					: false
				: false;
type ColumnValues<M, P extends PropertyKey, Rels = OneRels<M>> = {
	readonly [K in P & keyof Columns<M>]: ValueOf<Columns<M>[K]>;
} & { readonly [K in P & keyof Rels]: FkValue<Rels[K]> };
/**
 * A model's root row for its query `O` (`default` when omitted): its declared fields, foreign-key ids and system
 * columns. This is a read shape, not an insert/update input and not the complete stored row. Relationship layers
 * and a query's selected fields are reflected by `ReadAnswer` instead. The type does not grant access: runtime
 * policies still filter the rows a caller can read. Names and queries come from the workspace's generated registry.
 * Keep it through helpers (with `ValueOf<Kind>` for custom values) rather than widening to JSON and re-guarding.
 * @example
 * type Order = Row<'orders'>;
 * type PublicOrder = Row<'orders', 'public'>;
 * @see ReadAnswer
 * @see WriteInput
 */
export type Row<C, O = 'default'> = Connected<C, RowOf<C, O>> & RowState<C>;
/** Each translated field's texts by language, and the language it was written in: `{ title: { of: 'zh', en: '…' } }`. */
export type RowTranslations = { readonly [field: string]: { readonly [language: string]: string } };
/** What a read, the caller's or the workspace's, attaches to each root row of model `C` beside its fields, whatever it selects. */
export type RowState<C = unknown> = {
	/** An authorized relation-dependent record_label or live reference's target label; derived at read time, never copied to a field. */
	readonly $label?: string | null;
	/**
	 * The kept translations of the `translate` fields it reads, on a page's rows alone; a field is absent until its own is made.
	 * `ctx.text` picks the reader's; read it directly only to show another language.
	 * @example job.$i18n?.['title']?.['zh']
	 */
	readonly $i18n?: RowTranslations;
	readonly $sync?: { readonly [sync: string]: SyncState };
	readonly $approval?: RowApproval;
} & (C extends 'approval_request'
	? {
			/**
			 * The ids of every row of the request's `model` it holds (`record` is one of them): what its decision is about,
			 * still named once the request closes and once an approved delete removed the rows.
			 */
			readonly $records: readonly string[];
		}
	: unknown);
/**
 * A record an open approval request holds: its request, `Pending` at `step` (from 0) of its named `steps` (each a gate
 * its teams or users sign, or `all` of several) or `ChangesRequested`, and the name of its `requester`. Absent once the
 * request closes.
 */
export type RowApproval = typeof import('../protocol/approval-view.ts').RowApprovalSchema.Type;
/**
 * Where a row's latest change stands with one write sync (`$sync.<name>`), absent before its first change: across the
 * sync's connections, refused (`failed`, with `message`) before waiting (`pending`) before acknowledged (`ok`). A read's
 * root filters on it: `{ where: { $sync: { <name>: { status: { eq: 'failed' } } } } }`.
 */
type SyncState = {
	readonly status: 'pending' | 'ok' | 'failed';
	readonly message?: string;
};
type RowOf<C, O> = Simplify<{
	readonly [P in ReadField<C, O> & (keyof Columns<C> | keyof OneRels<C>)]: ColumnValue<C, P>;
}>;
/** A stored row as write callbacks see it (`before`, `ctx.query`): never masked, every stored field,
 * no seq, roll-up or computed. */
export type StoredRow<M> = Simplify<ColumnValues<M, WritableField<M> | keyof SystemColumns<M>>>;
