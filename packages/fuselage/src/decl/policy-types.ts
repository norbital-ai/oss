// Zero-codegen pure-TS structural policy types over the in-memory `Names` index.
// Computes audience partitions, transitive `extends` & cycle detection, disjunctive (⋂) and
// conjunctive (⋃) query/field/write/move/link/upload authority, `SharedRow<M, P>` template
// field-subset safety, finite-domain predicate abstract interpretation (`EvalFieldDomain`),
// `policy()` self-checks, and workspace-wide orphan/cycle verification.
import type {
	AppName,
	AuthoredModelName,
	AutomationName,
	Columns,
	ExposureSpecOf,
	FileField,
	FileSyncName,
	LayerColumn,
	ModelName,
	NamesPart,
	OneRels,
	OneTarget,
	PolicyName,
	QueryName,
	ReadableName,
	ReadField,
	ReadSyncName,
	RelationshipSpec,
	Row
} from './names.ts';
import type { AutomationSpecOf, PageName } from './runtime/names.ts';

// ── 1. Principal Audiences & Reserved Names ──

export const POLICY_AUDIENCES = ['member', 'external', 'visitor', 'kiosk', 'system'] as const;
/** Principal audience a policy belongs to (`member`, `external`, `visitor`, `kiosk`, or `system`). */
export type PolicyAudience = (typeof POLICY_AUDIENCES)[number];

/** Built-in principal names reserved by the platform (never authored as `+*.policy.ts`). */
export const RESERVED_POLICY_NAMES = ['admin'] as const;
export const isReservedPolicyName = (name: string): boolean =>
	name === 'admin' || name.startsWith('$');

/** Reserved administrator token used in `ctx.match` and `ctx.for('admin')`. */
export type AdminToken = 'admin';
/** Built-in reviewer token representing an open approval participant reading a held record. */
export type ApprovalToken = '$approval';
/** Built-in sentinel token representing no data grants on bare `PageContext`. */
export type NoneToken = '$none';
/** Union of all policy names and built-in tokens accepted as `PageContext<P>` bounds. */
export type PolicyBound = PolicyName | ApprovalToken | NoneToken;

type PoliciesMap = NamesPart<'policies'>;
type AppsMap = NamesPart<'apps'>;
type ModelsMap = NamesPart<'models'>;
type RelationshipsMap = NamesPart<'relationships'>;

type PolicyLiteralOf<P> = P extends keyof PoliciesMap ? PoliciesMap[P] : never;

export type PolicyAudienceOf<P> =
	PolicyLiteralOf<P> extends { readonly audience: infer A extends PolicyAudience } ? A : 'member';

/** Policies declared for audience `A` (empty union when `Names` is unpopulated). */
export type PoliciesOfAudience<A extends PolicyAudience> = [PolicyName] extends [never]
	? never
	: {
			[P in PolicyName]: PolicyAudienceOf<P> extends A ? P : never;
		}[PolicyName];

/** Declared policies with `audience: 'member'`. */
export type MemberPolicyName = PoliciesOfAudience<'member'>;
/** Declared policies with `audience: 'external'`. */
export type ExternalPolicyName = PoliciesOfAudience<'external'>;
/** Declared policies with `audience: 'visitor'`. */
export type VisitorPolicyName = PoliciesOfAudience<'visitor'>;
/** Declared policies with `audience: 'kiosk'`. */
export type KioskPolicyName = PoliciesOfAudience<'kiosk'>;
/** Declared policies with `audience: 'system'`. */
export type SystemPolicyName = PoliciesOfAudience<'system'>;

/** Policies allowed in `automation.starters` for `mode: 'call'`. */
export type CallStarterPolicyName =
	MemberPolicyName | ExternalPolicyName | VisitorPolicyName | KioskPolicyName;
/** Policies allowed in `automation.starters` for `mode: 'job'` (visitors may only start `mode: 'call'`). */
export type JobStarterPolicyName = MemberPolicyName | ExternalPolicyName | KioskPolicyName;

// ── 2. Transitive `extends` & Guaranteed-Terminating Cycle Detection ──

export type DirectExtends<P> =
	PolicyLiteralOf<P> extends { readonly extends: readonly (infer E extends PolicyName)[] }
		? E
		: never;

export type TransitiveExtends<P extends PolicyName, Visited extends PolicyName = never> = [
	P
] extends [never]
	? never
	: P extends Visited
		? never
		: DirectExtends<P> | TransitiveExtends<DirectExtends<P>, Visited | P>;

/** Policy `P` plus every policy it transitively inherits from via `extends`. */
export type EffectivePolicySet<P> = P extends PolicyName ? P | TransitiveExtends<P> : P;

/** Every policy participating in a cycle in `extends` (`never` when acyclic). */
export type CyclicPolicies = [PolicyName] extends [never]
	? never
	: {
			[P in PolicyName]: P extends TransitiveExtends<P> ? P : never;
		}[PolicyName];

/** Policies using a reserved name (`admin` or `$*`). */
export type ReservedPolicyErrors = [PolicyName] extends [never]
	? never
	: {
			[P in PolicyName]: P extends 'admin' | `$${string}` ? P : never;
		}[PolicyName];

// ── 3. Policy Grant Extraction & Query Narrowing Preorder ──

type GrantsMapOf<P> = PolicyLiteralOf<P> extends { readonly grants: infer G } ? G : {};

type ModelGrantOfSingle<P, M> = M extends keyof GrantsMapOf<P> ? GrantsMapOf<P>[M] : never;

/** All grants a policy `P` holds on model `M` (direct + inherited via `extends`). */
type ModelGrantOf<P, M> = P extends ApprovalToken
	? { readonly read: true }
	: P extends PolicyName
		? EffectivePolicySet<P> extends infer Q
			? Q extends PolicyName
				? ModelGrantOfSingle<Q, M>
				: never
			: never
		: never;

/** Kernel-granted queries by audience (`sys_team.default` is `member`-only!). */
type KernelQueriesFor<P, M> = P extends PolicyName
	? PolicyAudienceOf<P> extends 'member'
		? M extends 'sys_team'
			? 'default'
			: M extends 'sys_user'
				? 'directory' | 'personal'
				: M extends 'sys_workspace'
					? 'default'
					: never
		: PolicyAudienceOf<P> extends 'external'
			? M extends 'sys_user'
				? 'directory' | 'personal'
				: M extends 'sys_workspace'
					? 'default'
					: never
			: never
	: never;

/** Direct query names granted to `P` on `M` (including `read`/`crud` shorthands and kernel grants). */
export type DirectQueriesOf<P, M> =
	| KernelQueriesFor<P, M>
	| (ModelGrantOf<P, M> extends infer G
			? G extends object
				? | (G extends { readonly read: true | object } ? 'default' : never)
					| (G extends { readonly crud: true } ? 'default' : never)
					| (G extends { readonly queries: infer Qs } ? keyof Qs & string : never)
				: never
			: never);

// Query narrowing preorder `Q1 <= Q2`: Q1's root fields and declared layer paths are a subset of Q2's.
type QueryLayersOf<M, Q> =
	ExposureSpecOf<M> extends { readonly queries: infer Qs }
		? Q extends keyof Qs
			? Qs[Q]
			: never
		: never;

type QueryRootFieldNames<M, Q> = ReadField<M, Q>;

/** Whether query `Q1` of `M` is narrower than or equal to `Q2` (every root field & path of `Q1` is exposed by `Q2`). */
export type NarrowerOrEqual<M, Q1, Q2> = Q1 extends Q2
	? true
	: [QueryRootFieldNames<M, Q1>] extends [QueryRootFieldNames<M, Q2>]
		? [keyof QueryLayersOf<M, Q1>] extends [keyof QueryLayersOf<M, Q2>]
			? true
			: false
		: false;

/** Every query `Q` of `M` that policy `P` can read (directly granted OR lent via `narrowerThan`). */
export type EffectiveQueriesOf<P, M> = P extends ApprovalToken
	? QueryName<M>
	: DirectQueriesOf<P, M> extends infer Direct
		? [Direct] extends [never]
			? never
			: {
					[Q in QueryName<M>]: (
						Direct extends unknown ? NarrowerOrEqual<M, Q, Direct> : never
					) extends false
						? never
						: Q;
				}[QueryName<M>]
		: never;

// ── 4. Disjunctive (⋂) and Conjunctive (⋃) Authority Projections ──

/** Disjunctive query intersection: queries readable by EVERY policy in `P` (`P = never` = Admin → ALL queries). */
export type SharedQueries<P, M> = [PolicyName] extends [never]
	? QueryName<M>
	: [P] extends [never]
		? QueryName<M>
		: NoneToken extends P
			? never
			: {
					[Q in QueryName<M>]: (
						P extends unknown ? (Q extends EffectiveQueriesOf<P, M> ? true : false) : never
					) extends true
						? Q
						: never;
				}[QueryName<M>];

/** Conjunctive query union: queries readable by ANY policy in `Ps` (for kiosks, public apps, automations, syncs). */
export type UnionQueries<Ps, M> = [PolicyName] extends [never]
	? QueryName<M>
	: Ps extends unknown
		? EffectiveQueriesOf<Ps, M>
		: never;

/** Models readable by every policy in `P` (via at least one shared query). */
export type ReadableModels<P> = [PolicyName] extends [never]
	? ReadableName
	: [P] extends [never]
		? ReadableName
		: NoneToken extends P
			? never
			: {
					[M in ReadableName]: [SharedQueries<P, M>] extends [never] ? never : M;
				}[ReadableName];

/** The view query of a single policy `P` on `M` (`default` if held directly or `$approval`, else its direct query). */
export type PolicyViewQuery<P, M> = P extends ApprovalToken
	? 'default'
	: 'default' extends DirectQueriesOf<P, M>
		? 'default'
		: DirectQueriesOf<P, M>;

/** Shared root fields across every policy in `P`'s view query on `M` (matching runtime flat `Row<M, Q>`). */
export type SharedViewRootFields<M, P> = [PolicyName] extends [never]
	? keyof Row<M, 'default'> & string
	: [P] extends [never]
		? keyof Row<M, 'default'> & string
		: NoneToken extends P
			? never
			: {
					[F in keyof Row<M, 'default'> & string]: (
						P extends unknown
							? F extends keyof Row<M, PolicyViewQuery<P, M>>
								? true
								: false
							: never
					) extends true
						? F
						: never;
				}[keyof Row<M, 'default'> & string];

/** Non-distributive intersection of nested object/array shapes across policies in `P`. */
type IntersectFieldValues<U> = [Exclude<U, null | undefined>] extends [never]
	? U
	: [Exclude<U, null | undefined>] extends [string | number | boolean]
		? U
		: [Exclude<U, null | undefined>] extends [readonly (infer E)[]]
			? | readonly ([E] extends [string | number | boolean]
						? E
						: [E] extends [object]
							? Pick<E, keyof E>
							: E)[]
				| Extract<U, null | undefined>
			: [Exclude<U, null | undefined>] extends [object]
				? | Pick<Exclude<U, null | undefined>, keyof Exclude<U, null | undefined>>
					| Extract<U, null | undefined>
				: U;

type IsUniformField<M, P, F extends keyof Row<M, 'default'>> = (
	P extends unknown
		? F extends keyof Row<M, PolicyViewQuery<P, M>>
			? [Row<M, PolicyViewQuery<P, M>>[F]] extends [Row<M, 'default'>[F]]
				? [Row<M, 'default'>[F]] extends [Row<M, PolicyViewQuery<P, M>>[F]]
					? true
					: false
				: false
			: false
		: never
) extends true
	? true
	: false;

/**
 * Exact shared root row across every policy in `P` for `RecordView<M, P>` and `<Table>` / `<Map>` snippets:
 * exposes ONLY root fields present in every `p ∈ P`'s view query on `M` with flat FK ids matching runtime `Row<M, Q>`.
 */
type IntersectValueAcross<M, P, F extends keyof Row<M, 'default'>> = [P] extends [never]
	? Row<M, 'default'>[F]
	: IsUniformField<M, P, F> extends true
		? Row<M, 'default'>[F]
		: IntersectFieldValues<
				P extends unknown
					? F extends keyof Row<M, PolicyViewQuery<P, M>>
						? Row<M, PolicyViewQuery<P, M>>[F]
						: never
					: never
			>;

type IsOptionalKey<T, K extends keyof T> = {} extends Pick<T, K> ? true : false;

/**
 * Intersection of model `M`'s root row fields readable by every policy in `P` (flat FK ids + optional row metadata).
 */
export type SharedRow<M, P> = [PolicyName] extends [never]
	? Row<M, 'default'>
	: [P] extends [never]
		? Row<M, 'default'>
		: NoneToken extends P
			? {}
			: {
					readonly [
						F in keyof Row<M, 'default'> as F extends SharedViewRootFields<M, P> ? F : never
					]: IsOptionalKey<Row<M, 'default'>, F> extends true
						? Exclude<IntersectValueAcross<M, P, F>, undefined>
						: IntersectValueAcross<M, P, F>;
				};

// ── 5. Write, Move, Delete, Erase & Upload Authority ──

type HasVerbDirect<P, M, V extends 'create' | 'update' | 'delete' | 'erase'> = true extends (
	ModelGrantOf<P, M> extends infer G
		? G extends object
			? V extends 'erase'
				? G extends { readonly erase: object }
					? true
					: false
				: G extends { readonly [K in V]: object } | { readonly crud: true }
					? true
					: false
			: false
		: false
)
	? true
	: false;

export type SharedVerbModels<P, V extends 'create' | 'update' | 'delete' | 'erase'> = [
	PolicyName
] extends [never]
	? ModelName
	: [P] extends [never]
		? ModelName
		: NoneToken extends P
			? never
			: {
					[M in ModelName]: (P extends unknown ? HasVerbDirect<P, M, V> : never) extends true
						? M
						: never;
				}[ModelName];

type WriteColumnsForSingle<P, M, V extends 'create' | 'update'> =
	ModelGrantOf<P, M> extends infer G
		? G extends { readonly crud: true }
			? LayerColumn<M, V, M>
			: G extends { readonly [K in V]: infer W }
				? W extends { readonly fields: readonly (infer Fs extends string)[] }
					? Fs
					: W extends {
								readonly fields: { readonly exclude: readonly (infer Ex extends string)[] };
						  }
						? Exclude<LayerColumn<M, V, M>, Ex>
						: LayerColumn<M, V, M>
				: never
		: never;

/** Root columns writable by EVERY policy in `P` for verb `V` on model `M`. */
export type SharedWriteColumns<P, M, V extends 'create' | 'update'> = [PolicyName] extends [never]
	? LayerColumn<M, V, M>
	: [P] extends [never]
		? LayerColumn<M, V, M>
		: NoneToken extends P
			? never
			: {
					[F in LayerColumn<M, V, M>]: (
						P extends unknown ? (F extends WriteColumnsForSingle<P, M, V> ? true : false) : never
					) extends true
						? F
						: never;
				}[LayerColumn<M, V, M>];

type StateTargetsFromEdge<EdgeStr> = EdgeStr extends `${string}->${infer To}` ? To : never;

type SinglePolicyMoveTargets<P, M, F extends string> =
	ModelGrantOf<P, M> extends infer G
		? G extends { readonly update: { readonly moves: 'all' } }
			? Columns<M>[F & keyof Columns<M>] extends { readonly states: infer S }
				? keyof S & string
				: never
			: G extends {
						readonly update: { readonly moves: { readonly [K in F]: readonly (infer E)[] } };
				  }
				? StateTargetsFromEdge<E>
				: never
		: never;

/** Target state values allowed by EVERY policy in `P` on state field `F` of model `M`. */
export type SharedStateTargets<P, M, F extends string> = [PolicyName] extends [never]
	? Columns<M>[F & keyof Columns<M>] extends { readonly states: infer S }
		? keyof S & string
		: never
	: [P] extends [never]
		? Columns<M>[F & keyof Columns<M>] extends { readonly states: infer S }
			? keyof S & string
			: never
		: NoneToken extends P
			? never
			: Columns<M>[F & keyof Columns<M>] extends { readonly states: infer S }
				? {
						[St in keyof S & string]: (
							P extends unknown
								? St extends SinglePolicyMoveTargets<P, M, F>
									? true
									: false
								: never
						) extends true
							? St
							: never;
					}[keyof S & string]
				: never;

// ── 6. Surface Admission Lookups (`apps`, `pages`, `automations`, `syncs`, `representations`) ──

type AppLiteralOf<A> = A extends keyof AppsMap ? AppsMap[A] : never;

type AppBasePolicies<A> =
	AppLiteralOf<A> extends { readonly policies: 'admin' }
		? never
		: AppLiteralOf<A> extends { readonly policies: readonly (infer Ps extends PolicyName)[] }
			? Ps
			: AppLiteralOf<A> extends {
						readonly audience: {
							readonly public: readonly (infer V extends PolicyName)[];
							readonly external: readonly (infer E extends PolicyName)[];
						};
				  }
				? V | E
				: AppLiteralOf<A> extends {
							readonly audience: { readonly public: readonly (infer V extends PolicyName)[] };
					  }
					? V
					: never;

type PageOverridePolicies<A, Pg> =
	AppLiteralOf<A> extends { readonly pages: infer Pages }
		? Pg extends keyof Pages
			? Pages[Pg] extends { readonly policies: 'admin' }
				? 'admin'
				: Pages[Pg] extends { readonly policies: readonly (infer Ps extends PolicyName)[] }
					? Ps
					: undefined
			: undefined
		: undefined;

/** The exact union of policy names admitted to app `A` (and optional page `Pg`). `never` = admin-only. */
export type AppAdmittedPolicies<A extends AppName, Pg extends PageName<A> = PageName<A>> = [
	PolicyName
] extends [never]
	? never
	: PageOverridePolicies<A, Pg> extends 'admin'
		? never
		: PageOverridePolicies<A, Pg> extends PolicyName
			? PageOverridePolicies<A, Pg>
			: AppBasePolicies<A>;

/** Whether single policy `P` (or any policy it extends? No: direct admission in `+app.ts`) opens app `A` / page `Pg`. */
type PolicyOpensAppPage<P, A extends AppName, Pg extends PageName<A>> =
	P extends AppAdmittedPolicies<A, Pg> ? true : false;

/** Apps open to EVERY policy in `P` (`P = never` = Admin → all apps). */
export type OpenAppsFor<P> = [PolicyName] extends [never]
	? AppName
	: [P] extends [never]
		? AppName
		: NoneToken extends P
			? never
			: {
					[A in AppName]: [OpenPagesFor<P, A>] extends [never] ? never : A;
				}[AppName];

/** Pages of app `A` open to EVERY policy in `P`. */
export type OpenPagesFor<P, A extends AppName> = [PolicyName] extends [never]
	? PageName<A>
	: [P] extends [never]
		? PageName<A>
		: NoneToken extends P
			? never
			: {
					[Pg in PageName<A>]: (
						P extends unknown ? PolicyOpensAppPage<P, A, Pg> : never
					) extends true
						? Pg
						: never;
				}[PageName<A>];

/** Starters declared on automation `Au`. */
export type StartersOf<Au extends AutomationName> =
	AutomationSpecOf<Au> extends { readonly starters: readonly (infer S extends PolicyName)[] }
		? S
		: never;

/** Automations startable by EVERY policy in `P` (`P = never` = Admin → all automations). */
export type StartableAutomationsFor<P> = [PolicyName] extends [never]
	? AutomationName
	: [P] extends [never]
		? AutomationName
		: NoneToken extends P
			? never
			: {
					[Au in AutomationName]: (
						P extends unknown ? (P extends StartersOf<Au> ? true : false) : never
					) extends true
						? Au
						: never;
				}[AutomationName];

/** Syncs on model `M` startable by EVERY policy in `P`. */
export type StartableSyncsFor<P, M extends ModelName> = [PolicyName] extends [never]
	? ReadSyncName<M>
	: [P] extends [never]
		? ReadSyncName<M>
		: NoneToken extends P
			? never
			: ExposureSpecOf<M> extends { readonly syncs: infer Ss }
				? {
						[S in keyof Ss & ReadSyncName<M>]: Ss[S] extends {
							readonly starters: readonly (infer St extends PolicyName)[];
						}
							? (P extends unknown ? (P extends St ? true : false) : never) extends true
								? S
								: never
							: never;
					}[keyof Ss & ReadSyncName<M>]
				: never;

/** Policies that can read model `M` (used for `ModelPageContext<M>` & `ModelRecordView<M>`). */
export type ReadersOf<M extends ModelName> = [PolicyName] extends [never]
	? never
	: {
			[P in PolicyName]: PolicyAudienceOf<P> extends 'system'
				? never
				: [EffectiveQueriesOf<P, M>] extends [never]
					? never
					: P;
		}[PolicyName];

/** Policies that can create model `M` (used for `RecordView` `mode: 'create'`). */
export type CreatorsOf<M extends ModelName> = [PolicyName] extends [never]
	? never
	: {
			[P in PolicyName]: PolicyAudienceOf<P> extends 'system'
				? never
				: HasVerbDirect<P, M, 'create'> extends true
					? P
					: never;
		}[PolicyName];

/** Policies that can invoke verb `V` on model `M` (used for `EffectCtx<M, V>`). */
export type WritersOf<M extends ModelName, V extends 'create' | 'update' | 'delete'> = [
	PolicyName
] extends [never]
	? never
	: {
			[P in PolicyName]: HasVerbDirect<P, M, V> extends true ? P : never;
		}[PolicyName];

/** Upload targets authorized for every policy in `P`. */
export type SharedUploadFields<P> = [PolicyName] extends [never]
	? | {
				[C in ModelName]: `${C}.${FileField<C>}` | `${C}.$import.${FileSyncName<C>}`;
		  }[ModelName]
		| {
				[A in AutomationName]: AutomationSpecOf<A> extends { readonly input: infer I }
					? `${A}.$input.${{ [K in keyof I]: I[K] extends { readonly kind: 'file' } ? K & string : never }[keyof I]}`
					: never;
		  }[AutomationName]
	: [P] extends [never]
		? | {
					[C in ModelName]: `${C}.${FileField<C>}` | `${C}.$import.${FileSyncName<C>}`;
			  }[ModelName]
			| {
					[A in AutomationName]: AutomationSpecOf<A> extends { readonly input: infer I }
						? `${A}.$input.${{ [K in keyof I]: I[K] extends { readonly kind: 'file' } ? K & string : never }[keyof I]}`
						: never;
			  }[AutomationName]
		: NoneToken extends P
			? never
			: | {
						[C in SharedVerbModels<P, 'create' | 'update'>]:
							| `${C}.${FileField<C> & (SharedWriteColumns<P, C, 'create'> | SharedWriteColumns<P, C, 'update'>)}`
							| `${C}.$import.${FileSyncName<C>}`;
				  }[SharedVerbModels<P, 'create' | 'update'>]
				| {
						[A in StartableAutomationsFor<P>]: AutomationSpecOf<A> extends {
							readonly input: infer I;
						}
							? `${A}.$input.${{ [K in keyof I]: I[K] extends { readonly kind: 'file' } ? K & string : never }[keyof I]}`
							: never;
				  }[StartableAutomationsFor<P>];

// ── 7. Unified Finite-Domain Predicate Algebra (`EvalFieldDomain`) ──

declare const NON_NULL_TAG: unique symbol;
type NonNullVal = typeof NON_NULL_TAG;
type IsVarExpr<X> = X extends { readonly var: string } ? true : false;

export type BaseFieldDomain<
	M,
	F extends keyof Columns<M> & string
> = Columns<M>[F] extends infer Spec
	? | (Spec extends { readonly kind: 'enum'; readonly values: readonly (infer V)[] }
				? V
				: Spec extends { readonly kind: 'state'; readonly states: infer S }
					? keyof S & string
					: Spec extends { readonly kind: 'bool' }
						? boolean
						: NonNullVal)
		| (Spec extends { readonly optional: true } ? null : never)
	: never;

type ApplyOp<D, Op> = Op extends object
	? (Op extends { readonly eq: infer V } ? (IsVarExpr<V> extends true ? D : Extract<D, V>) : D) &
			(Op extends { readonly in: readonly (infer V)[] } ? Extract<D, V> : D) &
			(Op extends { readonly ne: infer V } ? (IsVarExpr<V> extends true ? D : Exclude<D, V>) : D) &
			(Op extends { readonly is_null: true }
				? Extract<D, null>
				: Op extends { readonly is_null: false }
					? Exclude<D, null>
					: D)
	: D;

type IsSingleKey<Obj, K extends PropertyKey> = [Exclude<keyof Obj, K>] extends [never]
	? true
	: false;

type EvalAnd<M, F extends keyof Columns<M> & string, D, List> = List extends readonly [
	infer H,
	...infer T
]
	? EvalAnd<M, F, EvalFieldDomain<M, F, D, H>, T>
	: D;

type EvalOr<M, F extends keyof Columns<M> & string, D, List> = List extends readonly [
	infer H,
	...infer T
]
	? EvalFieldDomain<M, F, D, H> | EvalOr<M, F, D, T>
	: never;

/**
 * Sound finite-domain abstract interpretation of a Fuselage `where` predicate on field `F` of `M`:
 * every row satisfying `W` has `row[F] ∈ EvalFieldDomain<M, F, D, W>`.
 * Multi-key `not` and `{ var: 'actor.*' }` soundly over-approximate to full domain `D`.
 */
export type EvalFieldDomain<M, F extends keyof Columns<M> & string, D, W> = W extends undefined
	? D
	: W extends object
		? (F extends keyof W ? ApplyOp<D, W[F]> : D) &
				(W extends { readonly and: readonly [unknown, ...unknown[]] }
					? EvalAnd<M, F, D, W['and']>
					: D) &
				(W extends { readonly or: readonly [unknown, ...unknown[]] }
					? EvalOr<M, F, D, W['or']>
					: D) &
				(W extends { readonly not: infer Sub }
					? Sub extends object
						? IsSingleKey<Sub, F> extends true
							? Exclude<D, EvalFieldDomain<M, F, D, Sub>>
							: D
						: D
					: D)
		: D;

type RawPolicyReadWhere<P, M, Q = 'default'> =
	ModelGrantOf<P, M> extends infer G
		? G extends {
				readonly queries: {
					readonly [K in Q & string]: { readonly scopes: { readonly [R in M & string]: infer W } };
				};
			}
			? W
			: G extends { readonly queries: { readonly [K in Q & string]: { readonly where: infer W } } }
				? W
				: Q extends 'default'
					? G extends { readonly read: { readonly where: infer W } }
						? W
						: undefined
					: undefined
		: undefined;

/** Static root `read.where` of policy `P` on model `M` (query `Q`, or undefined if any inherited/direct grant is unscoped). */
export type PolicyReadWhere<P, M, Q = 'default'> =
	undefined extends RawPolicyReadWhere<P, M, Q> ? undefined : RawPolicyReadWhere<P, M, Q>;

type UnionToIntersection<U> = [U] extends [never]
	? unknown
	: (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void
		? I
		: never;

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

type NonVacuousOpForDomain<D, Raw> = {
	readonly eq?: [Exclude<D, null>] extends [never]
		? never
		: Exclude<D, null> extends NonNullVal
			? Raw
			: Exclude<D, null>;
	readonly ne?: [Exclude<D, null>] extends [never]
		? never
		: Exclude<D, null> extends NonNullVal
			? Raw
			: IsUnion<Exclude<D, null>> extends true
				? Raw
				: Exclude<Raw, Exclude<D, null>>;
	readonly is_null?:
		(null extends D ? true : never) | (Exclude<D, null> extends never ? never : false);
};

type CheckInOverlap<D, Input> = Input extends { readonly in: readonly (infer V)[] }
	? [D] extends [NonNullVal | null]
		? unknown
		: [Extract<Exclude<D, null>, V>] extends [never]
			? {
					readonly in: readonly Exclude<D, null>[] & {
						readonly __disjoint_with_policy_scope: Exclude<D, null>;
					};
				}
			: unknown
	: unknown;

type FieldRawType<M, F extends keyof Columns<M> & string> = Columns<M>[F] extends {
	readonly kind: 'enum';
	readonly values: readonly (infer V)[];
}
	? V
	: Columns<M>[F] extends { readonly kind: 'state'; readonly states: infer S }
		? keyof S & string
		: Columns<M>[F] extends { readonly kind: 'bool' }
			? boolean
			: unknown;

type RelIsWhere<W, Rel extends string> = W extends {
	readonly [K in Rel]: { readonly is: infer Sub };
}
	? Sub
	: undefined;

type ScopedFieldCheck<M, F extends keyof Columns<M> & string, PolicyWheres, InputOp> = [
	PolicyWheres
] extends [never]
	? unknown
	: Columns<M>[F] extends { readonly kind: 'enum' | 'state' | 'bool' } | { readonly optional: true }
		? UnionToIntersection<
				PolicyWheres extends unknown
					? NonVacuousOpForDomain<
							EvalFieldDomain<M, F, BaseFieldDomain<M, F>, PolicyWheres>,
							FieldRawType<M, F>
						> &
							CheckInOverlap<EvalFieldDomain<M, F, BaseFieldDomain<M, F>, PolicyWheres>, InputOp>
					: never
			>
		: unknown;

/**
 * Pure-TS disjoint-query guard intersected onto `Where<M, Q>`: rejects static `eq` / `in` / `ne` / `is_null`
 * (and nested relation `is`) predicates that contradict ANY admitting policy `p ∈ P`'s static `read.where`.
 */
export type ScopedWhereGuard<P, M, Q, InputWhere> = [PolicyName] extends [never]
	? unknown
	: [P] extends [never]
		? unknown
		: {
				readonly [F in keyof Columns<M> & string]?: ScopedFieldCheck<
					M,
					F,
					PolicyReadWhere<P, M, Q>,
					F extends keyof InputWhere ? InputWhere[F] : unknown
				>;
			} & {
				readonly [R in keyof OneRels<M> & string]?: {
					readonly is?: ScopedWhereGuard<never, OneTarget<M, R>, 'default', unknown> &
						([PolicyReadWhere<P, M, Q>] extends [never]
							? unknown
							: {
									readonly [SF in keyof Columns<OneTarget<M, R>> & string]?: ScopedFieldCheck<
										OneTarget<M, R>,
										SF,
										PolicyReadWhere<P, M, Q> extends unknown
											? RelIsWhere<PolicyReadWhere<P, M, Q>, R>
											: never,
										R extends keyof InputWhere
											? InputWhere[R] extends { readonly is: infer SubIn }
												? SF extends keyof SubIn
													? SubIn[SF]
													: unknown
												: unknown
											: unknown
									>;
								});
				};
			};

// ── 8. Pure-TS Self-Validation inside `policy()` ──

type ModelFieldsOf<M> = M extends keyof ModelsMap
	? ModelsMap[M] extends { readonly fields: infer F }
		? F
		: {}
	: {};
type ModelLocksOf<M> = M extends keyof ModelsMap
	? ModelsMap[M] extends { readonly locks: infer L }
		? L
		: {}
	: {};

type FilledCreateCols<M> =
	ExposureSpecOf<M> extends {
		readonly create: {
			readonly filled: { readonly [K in M & string]: readonly (infer F extends string)[] };
		};
	}
		? F
		: never;

type RelOf<M extends string, F extends string> = `${M}.${F}` extends keyof RelationshipsMap
	? RelationshipsMap[`${M}.${F}`]
	: never;

/** Required root fields on `create` of `M` (non-optional, non-defaulted, non-filled, non-state, non-seq). */
export type RequiredCreateFields<M extends ModelName> = {
	[F in LayerColumn<M, 'create', M>]: F extends FilledCreateCols<M>
		? never
		: RelOf<M, F> extends { readonly to: string }
			? RelOf<M, F> extends { readonly optional: true } | { readonly default: unknown }
				? never
				: F
			: F extends keyof ModelFieldsOf<M>
				? ModelFieldsOf<M>[F] extends
						| { readonly optional: true }
						| { readonly default: unknown }
						| { readonly kind: 'state' | 'seq' | 'sum' | 'count' }
					? never
					: F
				: never;
}[LayerColumn<M, 'create', M>];

/** Required target models for non-defaulted, non-filled ref fields in `M`'s `create`. */
export type RequiredCreateRefTargets<M extends ModelName> = {
	[F in RequiredCreateFields<M>]: RelOf<M, F> extends { readonly to: infer T extends ModelName }
		? T
		: never;
}[RequiredCreateFields<M>];

type ModelsReadInGrantObj<G> = [G] extends [never]
	? never
	: {
			[M in keyof G & ModelName]: G[M] extends
				{ readonly read: true | object } | { readonly queries: object } | { readonly crud: true }
				? M
				: never;
		}[keyof G & ModelName];

type InheritedModelsRead<Ext extends readonly PolicyName[]> = [Ext[number]] extends [never]
	? never
	: Ext[number] extends infer P extends PolicyName
		? P extends PolicyName
			? EffectivePolicySet<P> extends infer Q extends PolicyName
				? ModelsReadInGrantObj<GrantsMapOf<Q>>
				: never
			: never
		: never;

/** Missing read targets for required create refs across `G` and `Ext`. */
export type MissingCreateRefReads<Ext extends readonly PolicyName[], G> = [PolicyName] extends [
	never
]
	? never
	: {
			[M in keyof G & AuthoredModelName]: G[M] extends
				{ readonly create: object } | { readonly crud: true }
				? Exclude<
						RequiredCreateRefTargets<M>,
						ModelsReadInGrantObj<G> | InheritedModelsRead<Ext> | 'sys_user' | 'sys_team'
					>
				: never;
		}[keyof G & AuthoredModelName];

type StateFieldNameOf<M> = {
	[F in keyof Columns<M> & string]: Columns<M>[F] extends { readonly kind: 'state' } ? F : never;
}[keyof Columns<M> & string];

type InitialStateOf<M, F extends keyof Columns<M> & string> = Columns<M>[F] extends {
	readonly initial: infer I extends string;
}
	? I
	: never;

type UpdatePermittedStates<M, UpdateSpec> =
	StateFieldNameOf<M> extends infer SF extends keyof Columns<M> & string
		? UpdateSpec extends { readonly where: infer UW }
			? EvalFieldDomain<M, SF, BaseFieldDomain<M, SF>, UW> & string
			: BaseFieldDomain<M, SF> & string
		: never;

type LockAppliesToState<M, LockSpec, S extends string> =
	StateFieldNameOf<M> extends infer SF extends keyof Columns<M> & string
		? LockSpec extends { readonly where: infer LW }
			? S extends EvalFieldDomain<M, SF, BaseFieldDomain<M, SF>, LW>
				? true
				: false
			: false
		: false;

type AdmittedNonStateUpdateFields<M, UpdateSpec> = Exclude<
	UpdateSpec extends { readonly fields: readonly (infer Fs extends string)[] }
		? Fs
		: UpdateSpec extends {
					readonly fields: { readonly exclude: readonly (infer Ex extends string)[] };
			  }
			? Exclude<LayerColumn<M, 'update', M>, Ex>
			: LayerColumn<M, 'update', M>,
	StateFieldNameOf<M>
>;

type FieldUnlockedInState<
	M,
	F extends string,
	S extends string
> = keyof ModelLocksOf<M> extends never
	? true
	: {
				[L in keyof ModelLocksOf<M>]: LockAppliesToState<M, ModelLocksOf<M>[L], S> extends true
					? ModelLocksOf<M>[L] extends { readonly except: readonly (infer Ex extends string)[] }
						? F extends Ex
							? true
							: false
						: false
					: true;
		  }[keyof ModelLocksOf<M>] extends true
		? true
		: false;

type AnyUnlockedState<
	M,
	Fields extends string,
	States extends string
> = States extends infer S extends string
	? Fields extends infer F extends string
		? FieldUnlockedInState<M, F, S> extends true
			? S
			: never
		: never
	: never;

type RawReadWhere<RawGrant> = RawGrant extends { readonly read: { readonly where: infer RW } }
	? RW
	: RawGrant extends { readonly queries: { readonly default: { readonly where: infer RW } } }
		? RW
		: never;

/** Pure-TS structural checks on one model's grant inside `policy()`. */
export type ValidateModelGrant<M extends ModelName, RawGrant> =
	// 1. `create.fields` must include all required create fields; `create.where` cannot forbid initial state
	(RawGrant extends { readonly create: infer C }
		? {
				readonly create: (C extends { readonly fields: readonly (infer Fs extends string)[] }
					? [Exclude<RequiredCreateFields<M>, Fs>] extends [never]
						? unknown
						: {
								readonly error: `error: create.fields on '${M}' must include required field '${Exclude<RequiredCreateFields<M>, Fs>}'`;
							}
					: C extends {
								readonly fields: { readonly exclude: readonly (infer Ex extends string)[] };
						  }
						? [Extract<RequiredCreateFields<M>, Ex>] extends [never]
							? unknown
							: {
									readonly error: `error: create.fields.exclude on '${M}' cannot exclude required field '${Extract<RequiredCreateFields<M>, Ex>}'`;
								}
						: unknown) &
					(C extends { readonly where: infer CW }
						? StateFieldNameOf<M> extends infer SF extends keyof Columns<M> & string
							? [SF] extends [never]
								? unknown
								: InitialStateOf<M, SF> extends EvalFieldDomain<M, SF, BaseFieldDomain<M, SF>, CW>
									? unknown
									: {
											readonly error: `error: create.where on '${M}' forbids initial state '${InitialStateOf<M, SF>}'`;
										}
							: unknown
						: unknown);
			}
		: unknown) &
		// 2. `update.where` non-disjoint with `read.where`; `update.moves` reachable; non-state fields not locked in all states
		(RawGrant extends { readonly update: infer U }
			? {
					readonly update: (U extends { readonly where: infer UW }
						? [RawReadWhere<RawGrant>] extends [never]
							? unknown
							: {
									readonly where: {
										readonly [F in keyof Columns<M> & string]?: ScopedFieldCheck<
											M,
											F,
											RawReadWhere<RawGrant>,
											F extends keyof UW ? UW[F] : unknown
										>;
									};
								}
						: unknown) &
						(U extends { readonly moves: infer Mv }
							? Mv extends 'all'
								? unknown
								: StateFieldNameOf<M> extends infer SF extends keyof Columns<M> & string
									? SF extends keyof Mv
										? Mv[SF] extends readonly (infer EdgeStr extends string)[]
											? {
													[E in EdgeStr]: E extends `${infer From}->${string}`
														? From extends UpdatePermittedStates<M, U>
															? never
															: E
														: never;
												}[EdgeStr] extends infer BadEdge
												? [BadEdge] extends [never]
													? unknown
													: {
															readonly error: `error: update.moves on '${M}' includes unreachable edge '${BadEdge & string}'`;
														}
												: never
											: unknown
										: unknown
									: unknown
							: unknown) &
						([AdmittedNonStateUpdateFields<M, U>] extends [never]
							? unknown
							: [UpdatePermittedStates<M, U>] extends [never]
								? unknown
								: [
											AnyUnlockedState<
												M,
												AdmittedNonStateUpdateFields<M, U>,
												UpdatePermittedStates<M, U>
											>
									  ] extends [never]
									? {
											readonly error: `error: all admitted update fields on '${M}' are locked in every permitted state`;
										}
									: unknown);
				}
			: unknown);

// ── 9. Workspace-Wide Orphan Policy Detection (for `decl/verify.ts` / `names.fuselage`) ──

type AppAdmittedMembers = [AppName] extends [never]
	? never
	: {
			[A in AppName]:
				| (AppLiteralOf<A> extends { readonly shell: 'kiosk' }
						? AppLiteralOf<A> extends {
								readonly launchers: readonly (infer L extends PolicyName)[];
							}
							? L
							: never
						: AppAdmittedPolicies<A>)
				| (AppLiteralOf<A> extends { readonly pages: infer Pages }
						? {
								[Pg in keyof Pages]: Pages[Pg] extends {
									readonly policies: readonly (infer Ps extends PolicyName)[];
								}
									? Ps
									: never;
							}[keyof Pages]
						: never);
		}[AppName];

type UsedKioskPolicies = [AppName] extends [never]
	? never
	: {
			[A in AppName]: AppLiteralOf<A> extends {
				readonly shell: 'kiosk';
				readonly policies: readonly (infer K extends PolicyName)[];
			}
				? K
				: never;
		}[AppName];

type UsedVisitorPolicies =
	| ([AppName] extends [never]
			? never
			: {
					[A in AppName]: AppLiteralOf<A> extends {
						readonly audience: { readonly public: readonly (infer V extends PolicyName)[] };
					}
						? V
						: never;
				}[AppName])
	| ([AutomationName] extends [never]
			? never
			: {
					[Au in AutomationName]: StartersOf<Au>;
				}[AutomationName]);

/** Orphaned member, kiosk, or visitor policies that reach zero surfaces (`never` when clean). */
export type OrphanPolicies = [PolicyName] extends [never]
	? never
	: | {
				[P in MemberPolicyName]: P extends AppAdmittedMembers
					? never
					: {
								[Q in AppAdmittedMembers & PolicyName]: P extends TransitiveExtends<Q>
									? true
									: never;
						  }[AppAdmittedMembers & PolicyName] extends never
						? P
						: never;
		  }[MemberPolicyName]
		| Exclude<KioskPolicyName, UsedKioskPolicies>
		| Exclude<VisitorPolicyName, UsedVisitorPolicies>;
