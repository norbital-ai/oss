// Pure page context & policy-indexed record view types (free of `@norbital-ai/ui` module augmentation
// so `src/index.ts` and `src/decl/verify.ts` can reference them without pulling `declare module '@norbital-ai/ui'`).
import type { CreateInput } from '../decl/ctx.ts';
import type {
	AppName,
	ManyRels,
	ModelName,
	NamesPart,
	PolicyName,
	ReadPath,
	SubLayer
} from '../decl/names.ts';
import type {
	AdminToken,
	AppAdmittedPolicies,
	ApprovalToken,
	OpenAppsFor,
	OpenPagesFor,
	PolicyBound,
	PolicyViewQuery,
	ReadableModels,
	ReadersOf,
	ScopedWhereGuard,
	SharedRow,
	SharedVerbModels,
	StartableAutomationsFor
} from '../decl/policy-types.ts';
import type { Where } from '../decl/where.ts';
import type { PageName } from '../decl/runtime/names.ts';
import type { Settings, WorkspaceClient } from '../decl/workspace-client.ts';
import type { PageFuselage } from './page-fuselage.ts';
import type {
	CapabilityReq,
	MatchToken,
	PoliciesSatisfying,
	ValidateMatchBuckets,
	ValidatePanelsCover
} from './policy-narrowing.ts';
import type { ShellFuselage } from '../shell/runtime.ts';
import type { PublicContext } from '../shell/public/context.ts';
import type { Value as KindValue } from '@norbital-ai/store/kind';
import type { RecordCapabilities, UiContext } from '@norbital-ai/ui';

/** Admin-only workspace APIs (`audit`, `logs`, admin `settings.*`) unlock strictly on `AdminPageContext` (`PageContext<never>`). */
type WorkspaceClientFor<P extends PolicyBound> = [PolicyName] extends [never]
	? WorkspaceClient
	: [P] extends [never]
		? WorkspaceClient
		: {
				readonly runs: WorkspaceClient['runs'];
				readonly settings: Pick<Settings, 'notifications'>;
			};

/** Typed `ctx.href(app, page?, record?)` checked against apps/pages open to every policy in `P`. */
type TypedHref<P extends PolicyBound> = [PolicyName] extends [never]
	? ShellFuselage['href']
	: <const A extends OpenAppsFor<P>>(
			app: A,
			page?: OpenPagesFor<P, A>,
			record?: { readonly model: ReadableModels<P>; readonly id: string }
		) => string;

/** Typed `ctx.open(model, id, carry?)` checked against models readable by every policy in `P`. */
type TypedOpen<P extends PolicyBound> = <const M extends ReadableModels<P>>(
	model: M,
	id: string,
	carry?: {
		readonly values?: Readonly<Record<string, KindValue | undefined>>;
		readonly draft?: string;
		readonly on_created?: (id: string) => void;
		readonly contexts?: ReadonlyMap<unknown, unknown>;
	}
) => void;

type DefaultPagePolicy = [PolicyName] extends [never] ? never : PolicyBound;

type NarrowedContext<P extends PolicyBound, Kind extends 'page' | 'public'> = Kind extends 'public'
	? PublicPageContext<P>
	: PageContext<P>;

/** Policy-narrowing helpers (`match`, `for`, `with`, `panels`, `open`) shared by `PageContext` and `PublicPageContext`. */
type PolicyNarrowing<P extends PolicyBound, Kind extends 'page' | 'public' = 'page'> = {
	readonly match: <const B extends Record<string, readonly [MatchToken<P>, ...MatchToken<P>[]]>>(
		buckets: B & NoInfer<ValidateMatchBuckets<MatchToken<P>, B>>
	) => {
		[K in keyof B & string]: {
			readonly kind: K;
			readonly ctx: NarrowedContext<Exclude<B[K][number], AdminToken> & PolicyBound, Kind>;
		};
	}[keyof B & string];
	readonly for: <const Q extends Exclude<P, '$none'> | AdminToken>(
		...roles: readonly [Q, ...Q[]]
	) => NarrowedContext<Exclude<Q, AdminToken> & PolicyBound, Kind> | null;
	readonly with: <const Req extends CapabilityReq>(
		req: Req
	) => NarrowedContext<PoliciesSatisfying<Req, Exclude<P, '$none'>> & PolicyBound, Kind> | null;
	readonly panels: <
		const D extends Record<string, readonly [Exclude<P, '$none'>, ...Exclude<P, '$none'>[]]>
	>(
		defs: D & NoInfer<ValidatePanelsCover<Exclude<P, '$none'>, D>>
	) => readonly {
		[K in keyof D & string]: {
			readonly id: K;
			readonly ctx: NarrowedContext<D[K][number] & PolicyBound, Kind>;
		};
	}[keyof D & string][];
	readonly open: TypedOpen<P>;
};

/** Covariant page `ctx` bound to admitting policies `P` (`never` = admin; bare `PageContext` has zero data grants). */
export type PageContext<P extends PolicyBound = DefaultPagePolicy> = [P] extends [PolicyBound]
	? PageFuselage<P> &
			UiContext &
			WorkspaceClientFor<P> &
			Pick<
				ShellFuselage,
				| 'locale'
				| 'tz'
				| 'catalog'
				| 'device'
				| 'org'
				| 'agent'
				| 'integration'
				| 'integration_offers'
				| 'integration_ui'
				| 'integration_sync_health'
				| 'personal_connections'
			> & {
				readonly href: TypedHref<P>;
				readonly __policy: () => P;
			} & PolicyNarrowing<P>
	: never;

/** Admin-only page context (`PageContext<never>`): full grants plus `audit`, `logs`, and admin `settings`. */
export type AdminPageContext = PageContext<never>;

type IsPublicApp<A extends AppName> =
	NamesPart<'apps'> extends {
		readonly [K in A]: { readonly audience: { readonly public: readonly string[] } };
	}
		? true
		: false;

/** Page context for authored app `A` and page `Pg`. */
export type AppPageContext<A extends AppName, Pg extends PageName<A>> =
	IsPublicApp<A> extends true
		? PublicPageContext<AppAdmittedPolicies<A, Pg> & PolicyBound>
		: PageContext<AppAdmittedPolicies<A, Pg> & PolicyBound>;

/** `PageContext` for a model's `+representation.svelte` (all non-system readers plus `$approval`). */
export type ModelPageContext<M extends ModelName> = PageContext<
	(ReadersOf<M> | ApprovalToken) & PolicyBound
>;

/** Policy-agnostic `PageContext` for reusable `src/lib/` widgets declaring structural capability requirements. */
export type PageContextFor<Req extends CapabilityReq> = PageContext<
	PoliciesSatisfying<Req> & PolicyBound
>;

/** Policy-indexed record view (`view.record: SharedRow<M, P>`, monotonically narrowed via `view.for(ctx)`). */
export type RecordView<M extends ModelName = ModelName, P extends PolicyBound = DefaultPagePolicy> =
	| {
			readonly model: M;
			readonly mode: 'view' | 'edit';
			readonly record: SharedRow<M, P>;
			readonly capabilities?: RecordCapabilities;
			readonly for: <Q extends P>(narrowed: PageContext<Q>) => RecordView<M, Q>;
	  }
	| {
			readonly model: M;
			readonly mode: 'create';
			readonly values: Partial<CreateInput<M>>;
			readonly for: <Q extends P>(narrowed: PageContext<Q>) => RecordView<M, Q>;
	  };

/** Exact `RecordView` for a model's `+representation.svelte`. */
export type ModelRecordView<M extends ModelName> = RecordView<
	M,
	(ReadersOf<M> | ApprovalToken) & PolicyBound
>;

/** Public/mixed-portal page `ctx` bound to admitting policies `P`. */
export type PublicPageContext<P extends PolicyBound = DefaultPagePolicy> = [P] extends [PolicyBound]
	? PageFuselage<P> &
			UiContext &
			Pick<ShellFuselage, 'locale'> &
			Pick<PublicContext, 'tz' | 'device' | 'href' | 'org' | 'location'> & {
				readonly __policy: () => P;
			} & PolicyNarrowing<P, 'public'>
	: never;

type PolicyModelView<C extends ModelName, P extends PolicyBound> = {
	readonly row: SharedRow<C, P>;
	readonly columns: SharedRow<C, P> & {
		readonly [
			K in keyof ManyRels<C> & SubLayer<ReadPath<C, PolicyViewQuery<P, C>>, C & string>
		]: readonly {
			readonly id: string;
			readonly [field: string]: KindValue;
		}[];
	};
	readonly where: Where<C, PolicyViewQuery<P, C>> &
		ScopedWhereGuard<P, C, PolicyViewQuery<P, C>, unknown>;
};

type PolicyViewEntry<P extends PolicyBound> = {
	readonly readable: { readonly [C in ReadableModels<P>]: true };
	readonly creatable: { readonly [C in SharedVerbModels<P, 'create'>]: true };
	readonly automations: { readonly [A in StartableAutomationsFor<P>]: true };
	readonly models: { readonly [C in ModelName]: PolicyModelView<C, P> };
};

/** Per-policy view projection supplied to `@norbital-ai/ui`'s `Workspace` augmentation. */
export type PolicyViewNames = [PolicyName] extends [never]
	? never
	: {
			readonly [P in PolicyName | ApprovalToken | '$none']: PolicyViewEntry<P>;
		};
