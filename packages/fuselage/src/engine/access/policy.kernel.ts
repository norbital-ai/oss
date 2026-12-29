// Pure zero-runtime-dep policy authorization & verdict join-semilattice kernel
// (`authority.ts`, `write/admit.ts`, and `policy.verify.tla.ts`).
import type { Pred } from '@norbital-ai/store';
import type { Arm, Authority } from '../contracts.ts';

const DEFAULT_QUERY_NAME = 'default';

/** A generated write moves a state only along an edge its grant lists (`'all'`: every declared edge). */
export function admitMove(
	auth: Authority,
	model: string,
	field: string,
	from: string,
	to: string
): boolean {
	if (auth.admin || from === to) return true;
	const moves = auth.models[model]?.moves[field];
	return moves === 'all' || (moves ?? []).includes(`${from}->${to}`);
}

/** A caller's arms of `model`'s query `query` at `path` (default: the root); `undefined` = that query is not granted. */
export function grantedArms(
	auth: Authority,
	model: string,
	query: string = DEFAULT_QUERY_NAME,
	path: string = model
): readonly Arm[] | undefined {
	const arms = auth.models[model]?.read[query]?.[path];
	return arms === undefined || arms.length === 0 ? undefined : arms;
}

/** Read predicates at a root's layer: one named query, or every granted query when omitted. Admins are unscoped. */
export function readPredicates(
	authority: Authority,
	path: string,
	query?: string
): readonly Pred[] | undefined {
	if (authority.admin) return undefined;
	const dot = path.indexOf('.');
	const grants = authority.models[dot < 0 ? path : path.slice(0, dot)]?.read ?? {};
	const arms =
		query === undefined
			? Object.values(grants).flatMap((paths) => paths[path] ?? [])
			: (grants[query]?.[path] ?? []);
	return arms.map((arm) => arm.where);
}

/**
 * The rows an `update`, `delete` or `erase` may target: the `default` query root scope of each policy granting that
 * verb, never another query's (a public card query does not widen what its holder's write grant reaches). A granting
 * policy that reads no `default` query reaches its own non-lent queries' root scopes, never another policy's.
 */
export function writePredicates(
	authority: Authority,
	model: string,
	verb: 'update' | 'delete' | 'erase'
): readonly Pred[] | undefined {
	if (authority.admin) return undefined;
	const grants = authority.models[model];
	const policies = new Set((grants?.[verb] ?? []).map((arm) => arm.policy));
	const own = (query: string) =>
		(grants?.read[query]?.[model] ?? []).filter(
			(arm) => arm.lent !== true && policies.has(arm.policy)
		);
	const scoped = new Set(own(DEFAULT_QUERY_NAME).map((arm) => arm.policy));
	return Object.keys(grants?.read ?? {})
		.flatMap((query) =>
			own(query).filter((arm) => query === DEFAULT_QUERY_NAME || !scoped.has(arm.policy))
		)
		.map((arm) => arm.where);
}

export const writable_columns = (
	authority: Authority,
	model: string,
	verb: 'create' | 'update'
): ReadonlySet<string> | 'all' => {
	if (authority.admin) return 'all';
	return new Set(
		(authority.models[model]?.[verb] ?? []).flatMap((arm) => arm.columns[model] ?? [])
	);
};

/** One arm's outcome in the policy verdict join-semilattice (`fault > allow > approve > refuse`). */
export type ArmOutcome<Flow, Refusal> =
	| { readonly kind: 'fault'; readonly refusal: Refusal }
	| { readonly kind: 'allow' }
	| { readonly kind: 'approve'; readonly flow: Flow }
	| { readonly kind: 'refuse'; readonly refusal: Refusal };

/**
 * Order-independent join of policy arm verdicts for one write batch:
 * 1. Any `fault` absorbs the batch (fail-closed regardless of arm order).
 * 2. Else any `allow` admits the write directly.
 * 3. Else the least restrictive `approve` flow (preferring flows whose `{ policy }` gates are held by a team).
 * 4. Else the first `refuse` (or fallback `ungranted`).
 */
export function resolveVerdictJoin<Flow, Refusal>(
	outcomes: readonly ArmOutcome<Flow, Refusal>[],
	options: {
		readonly compareFlows: (a: Flow, b: Flow) => number;
		readonly isHeld?: ((flow: Flow) => boolean) | undefined;
		readonly ungranted: () => Refusal;
	}
):
	| { readonly kind: 'allow' }
	| { readonly kind: 'approve'; readonly flow: Flow }
	| { readonly kind: 'refuse'; readonly refusal: Refusal } {
	let fault: Refusal | undefined;
	let allowed = false;
	const flows: Flow[] = [];
	let firstRefusal: Refusal | undefined;
	for (const outcome of outcomes) {
		if (outcome.kind === 'fault') {
			fault ??= outcome.refusal;
		} else if (outcome.kind === 'allow') {
			allowed = true;
		} else if (outcome.kind === 'approve') {
			flows.push(outcome.flow);
		} else {
			firstRefusal ??= outcome.refusal;
		}
	}
	if (fault !== undefined) return { kind: 'refuse', refusal: fault };
	if (allowed) return { kind: 'allow' };
	if (flows.length > 0) {
		const ordered = flows.toSorted(options.compareFlows);
		const chosen =
			options.isHeld === undefined ? ordered[0] : (ordered.find(options.isHeld) ?? ordered[0]);
		if (chosen !== undefined) return { kind: 'approve', flow: chosen };
	}
	return { kind: 'refuse', refusal: firstRefusal ?? options.ungranted() };
}
