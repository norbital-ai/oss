// Runtime + type helpers for policy narrowing (`ctx.match`, `ctx.for`, `ctx.with`, `ctx.panels`,
// `ctx.open`, and `view.for`). Uses `evalPolicyMatch` from `authority.kernel.ts` so every browser
// and SSR surface shares the exact proven order-independent semantics and fail-closed revocation path.
import { open_record, type ModelExposure } from '@norbital-ai/ui';
import { evalPolicyMatch } from '../engine/access/authority.kernel.ts';
import type {
	AdminToken,
	EffectiveQueriesOf,
	PolicyBound,
	SharedVerbModels,
	SharedWriteColumns,
	StartableAutomationsFor,
	StartableSyncsFor
} from '../decl/policy-types.ts';
import type {
	AutomationName,
	ModelName,
	PolicyName,
	QueryName,
	ReadableName
} from '../decl/names.ts';

/**
 * Thrown by `ctx.match` if an actor's session was revoked mid-session so the current page no longer
 * matches any admitted bucket; caught by `Shell.svelte`'s `PolicyRevokedError` boundary for fail-closed recovery.
 */
export class PolicyRevokedError extends Error {
	readonly _tag = 'PolicyRevokedError';
	constructor(message = 'Session policy no longer admits this page.') {
		super(message);
		this.name = 'PolicyRevokedError';
	}
}

/** Structural capability requirement passed to `ctx.with(req)` or `PageContextFor<Req>`. */
export type CapabilityReq = {
	readonly query?: { readonly [M in ReadableName]?: QueryName<M> | readonly QueryName<M>[] };
	readonly create?: readonly ModelName[] | { readonly [M in ModelName]?: readonly string[] };
	readonly update?: readonly ModelName[] | { readonly [M in ModelName]?: readonly string[] };
	readonly delete?: readonly ModelName[];
	readonly erase?: readonly ModelName[];
	readonly run?: readonly AutomationName[];
	readonly sync?: readonly `${ModelName}.${string}`[];
};

type SinglePolicySatisfies<P extends PolicyName, Req extends CapabilityReq> = (Req extends {
	readonly query: infer QMap;
}
	? {
			[M in keyof QMap & ReadableName]: QMap[M] extends readonly (infer Q)[]
				? [Exclude<Q, EffectiveQueriesOf<P, M>>] extends [never]
					? true
					: false
				: QMap[M] extends EffectiveQueriesOf<P, M>
					? true
					: false;
		}[keyof QMap & ReadableName] extends true
		? true
		: false
	: true) &
	(Req extends { readonly create: readonly (infer M extends ModelName)[] }
		? [Exclude<M, SharedVerbModels<P, 'create'>>] extends [never]
			? true
			: false
		: Req extends { readonly create: infer CMap extends object }
			? {
					[M in keyof CMap & ModelName]: CMap[M] extends readonly (infer F extends string)[]
						? [Exclude<F, SharedWriteColumns<P, M, 'create'>>] extends [never]
							? true
							: false
						: true;
				}[keyof CMap & ModelName] extends true
				? true
				: false
			: true) &
	(Req extends { readonly update: readonly (infer M extends ModelName)[] }
		? [Exclude<M, SharedVerbModels<P, 'update'>>] extends [never]
			? true
			: false
		: Req extends { readonly update: infer UMap extends object }
			? {
					[M in keyof UMap & ModelName]: UMap[M] extends readonly (infer F extends string)[]
						? [Exclude<F, SharedWriteColumns<P, M, 'update'>>] extends [never]
							? true
							: false
						: true;
				}[keyof UMap & ModelName] extends true
				? true
				: false
			: true) &
	(Req extends { readonly delete: readonly (infer M extends ModelName)[] }
		? [Exclude<M, SharedVerbModels<P, 'delete'>>] extends [never]
			? true
			: false
		: true) &
	(Req extends { readonly erase: readonly (infer M extends ModelName)[] }
		? [Exclude<M, SharedVerbModels<P, 'erase'>>] extends [never]
			? true
			: false
		: true) &
	(Req extends { readonly run: readonly (infer A extends AutomationName)[] }
		? [Exclude<A, StartableAutomationsFor<P>>] extends [never]
			? true
			: false
		: true) &
	(Req extends { readonly sync: readonly (infer SK extends string)[] }
		? {
				[K in SK]: K extends `${infer M extends ModelName}.${infer S}`
					? S extends StartableSyncsFor<P, M>
						? true
						: false
					: false;
			}[SK] extends true
			? true
			: false
		: true);

/** All policies in `Universe` that satisfy structural requirement `Req`. */
export type PoliciesSatisfying<Req extends CapabilityReq, Universe = PolicyName> = [
	PolicyName
] extends [never]
	? never
	: {
			[P in Universe & PolicyName]: true extends SinglePolicySatisfies<P, Req>
				? false extends SinglePolicySatisfies<P, Req>
					? never
					: P
				: never;
		}[Universe & PolicyName];

/** Validates `ctx.match(buckets)`: exhaustive over `Required` (= P | 'admin') and pairwise disjoint. */
export type ValidateMatchBuckets<
	Required extends string,
	B extends Record<string, readonly string[]>
> = [PolicyName] extends [never]
	? unknown
	: ([Exclude<Required, B[keyof B][number]>] extends [never]
			? unknown
			: { readonly __missing_roles_in_match: Exclude<Required, B[keyof B][number]> }) &
			({
				[K in keyof B]: {
					[K2 in Exclude<keyof B, K>]: Extract<B[K][number], B[K2][number]>;
				}[Exclude<keyof B, K>];
			}[keyof B] extends infer Dup
				? [Dup] extends [never]
					? unknown
					: { readonly __duplicate_role_in_match: Dup }
				: never);

/** Validates `ctx.panels(defs)`: exhaustive additive cover over `P` (every admitted policy sees ≥1 panel). */
export type ValidatePanelsCover<P extends string, D extends Record<string, readonly string[]>> = [
	PolicyName
] extends [never]
	? unknown
	: [Exclude<P, D[keyof D][number]>] extends [never]
		? unknown
		: { readonly __uncovered_roles_in_panels: Exclude<P, D[keyof D][number]> };

export type MatchToken<P extends PolicyBound> = Exclude<P, '$none'> | AdminToken;

export type RuntimeNarrowingConfig = {
	readonly policies: readonly string[];
	readonly effectiveAdmin: boolean;
	readonly catalog?: Readonly<Record<string, ModelExposure>>;
	readonly readCatalog?: {
		readonly queries: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	};
	readonly automations?: Readonly<Record<string, unknown>>;
	readonly onRevoked?: () => void;
};

const satisfiesRequirement = (
	cfg: RuntimeNarrowingConfig,
	req: Record<string, unknown>
): boolean => {
	if (cfg.effectiveAdmin) return true;
	const catalog = cfg.catalog ?? {};
	const readQueries = cfg.readCatalog?.queries ?? {};
	const autos = cfg.automations ?? {};
	const queryReq = req['query'];
	if (queryReq !== undefined && typeof queryReq === 'object' && queryReq !== null) {
		for (const [model, needed] of Object.entries(queryReq)) {
			const list = Array.isArray(needed) ? needed : [needed];
			for (const q of list) {
				if (typeof q === 'string' && !Object.hasOwn(readQueries[model] ?? {}, q)) return false;
			}
		}
	}
	for (const verb of ['create', 'update'] as const) {
		const verbReq = req[verb];
		if (Array.isArray(verbReq)) {
			for (const model of verbReq) {
				if (typeof model === 'string' && catalog[model]?.[verb] === undefined) return false;
			}
		} else if (verbReq !== undefined && typeof verbReq === 'object' && verbReq !== null) {
			for (const [model, cols] of Object.entries(verbReq)) {
				const exp = catalog[model]?.[verb];
				if (exp === undefined) return false;
				if (Array.isArray(cols)) {
					const allowed = new Set(exp.columns);
					for (const col of cols) {
						if (typeof col === 'string' && !allowed.has(col)) return false;
					}
				}
			}
		}
	}
	if (Array.isArray(req['delete'])) {
		for (const model of req['delete']) {
			if (typeof model === 'string' && catalog[model]?.delete !== true) return false;
		}
	}
	if (Array.isArray(req['erase'])) {
		for (const model of req['erase']) {
			if (typeof model === 'string' && catalog[model]?.erase !== true) return false;
		}
	}
	if (Array.isArray(req['run'])) {
		for (const auto of req['run']) {
			if (typeof auto === 'string' && !Object.hasOwn(autos, auto)) return false;
		}
	}
	if (Array.isArray(req['sync'])) {
		for (const key of req['sync']) {
			if (typeof key !== 'string') continue;
			const dot = key.indexOf('.');
			if (dot < 1) return false;
			const model = key.slice(0, dot),
				sync = key.slice(dot + 1);
			const syncs = catalog[model]?.syncs;
			if (syncs === undefined || !Object.hasOwn(syncs, sync)) return false;
		}
	}
	return true;
};

const narrowingConfigs = new WeakMap<object, RuntimeNarrowingConfig>();

/** Runtime policy-narrowing methods whose return type follows the calling context (`this`). */
export type PolicyNarrowingMethods = {
	readonly match: <R extends object>(
		this: R,
		buckets: Readonly<Record<string, readonly string[]>>
	) => { readonly kind: string; readonly ctx: R };
	readonly for: <R extends object>(this: R, ...roles: readonly string[]) => R | null;
	readonly with: <R extends object>(this: R, req: Record<string, unknown>) => R | null;
	readonly panels: <R extends object>(
		this: R,
		defs: Readonly<Record<string, readonly string[]>>
	) => readonly { readonly id: string; readonly ctx: R }[];
	readonly open: (model: string, id: string, carry?: Parameters<typeof open_record>[2]) => void;
};

/** Attaches runtime `match`, `for`, `with`, `panels`, and `open` onto a page context object. */
export function attachPolicyNarrowing<T extends object>(
	self: T,
	cfg: RuntimeNarrowingConfig
): T & PolicyNarrowingMethods {
	const methods: PolicyNarrowingMethods & { readonly __policy: () => never } = {
		match<R extends object>(this: R, buckets: Readonly<Record<string, readonly string[]>>) {
			const kind = evalPolicyMatch(cfg.policies, cfg.effectiveAdmin, buckets);
			if (kind === 'revoked') {
				cfg.onRevoked?.();
				throw new PolicyRevokedError();
			}
			return { kind, ctx: this };
		},
		for<R extends object>(this: R, ...roles: readonly string[]) {
			if (roles.length === 1 && roles[0] === 'admin') {
				return cfg.effectiveAdmin ? this : null;
			}
			if (cfg.effectiveAdmin) return this;
			return roles.some((r) => r !== 'admin' && cfg.policies.includes(r)) ? this : null;
		},
		with<R extends object>(this: R, req: Record<string, unknown>) {
			return satisfiesRequirement(cfg, req) ? this : null;
		},
		panels<R extends object>(this: R, defs: Readonly<Record<string, readonly string[]>>) {
			const out: { readonly id: string; readonly ctx: R }[] = [];
			for (const [id, roles] of Object.entries(defs)) {
				if (cfg.effectiveAdmin || roles.some((r) => r !== 'admin' && cfg.policies.includes(r))) {
					out.push({ id, ctx: this });
				}
			}
			return out;
		},
		open(model: string, id: string, carry?: Parameters<typeof open_record>[2]) {
			open_record(model, id, carry);
		},
		__policy(): never {
			throw new Error('__policy is a compile-time phantom marker and must not be called.');
		}
	};
	const attached = Object.assign(self, methods);
	narrowingConfigs.set(attached, cfg);
	return attached;
}

/** Rebinds narrowing metadata when a context is shallow-copied (e.g. `page_context` adding `ui`). */
export function rebindPolicyNarrowing<T extends object>(source: object, target: T): T {
	const cfg = narrowingConfigs.get(source);
	if (cfg !== undefined) attachPolicyNarrowing(target, cfg);
	return target;
}
