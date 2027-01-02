// Pure zero-runtime-dep policy authorization & verdict join-semilattice kernel
// (`authority.ts`, `write/admit.ts`, and `policy.verify.tla.ts`).
import type { Pred } from '@norbital-ai/store';
import type { Arm, Authority } from '../contracts.ts';

const DEFAULT_QUERY_NAME = 'default';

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
 * Of a model's root read arms, those whose rows the grants of `writers` may change; `fuselage check` asks it of the
 * declared scopes. A policy holds what it `extends` beside its own: its writes reach the rows `default` shows it, its
 * own or inherited. Where it has no `default` of its own they reach its own other queries' rows too, and inherited ones
 * only where nothing else shows it any: a public card query beside `default` widens no write. An arm only lent
 * (`Arm.lent`), or of a policy no writer is or extends, counts for nothing.
 */
export function writeReach<
	A extends { readonly query: string; readonly policy: string; readonly lent?: true }
>(
	reads: readonly A[],
	writers: readonly { readonly policy: string; readonly inherits?: readonly string[] }[]
): readonly A[] {
	const reached = writers.flatMap(({ policy, inherits = [] }) => {
		const own = reads.filter((arm) => arm.lent !== true && arm.policy === policy),
			inherited = reads.filter((arm) => arm.lent !== true && inherits.includes(arm.policy)),
			ownDefault = own.filter(({ query }) => query === DEFAULT_QUERY_NAME);
		const shown = [
			...(ownDefault.length > 0 ? ownDefault : own),
			...inherited.filter(({ query }) => query === DEFAULT_QUERY_NAME)
		];
		return shown.length > 0 ? shown : inherited;
	});
	return [...new Set(reached)];
}

/** The rows an `update`, `delete` or `erase` may target (`writeReach`), by the policies that grant it. */
export function writePredicates(
	authority: Authority,
	model: string,
	verb: 'update' | 'delete' | 'erase'
): readonly Pred[] | undefined {
	if (authority.admin) return undefined;
	const grants = authority.models[model];
	const reads = Object.entries(grants?.read ?? {}).flatMap(([query, paths]) =>
		(paths[model] ?? []).map((arm) => ({ ...arm, query }))
	);
	return writeReach(reads, grants?.[verb] ?? []).map((arm) => arm.where);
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
