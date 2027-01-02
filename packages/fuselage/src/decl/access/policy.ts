// `policy()`: per model, the read queries holders may read and the rows of each (a model's policy guards the caller's
// requests at its access points and every layer under them; rows a write callback carries are the model's own code,
// admitted by the root write's grant), the fields each write grant admits, one typed `verdict` per write verb returning a
// `Verdict` (an approval flow among them), `erase` on a model that opts into it, capabilities and manual starts. A read grant never changes a query's shape:
// a narrower audience gets a narrower named query. Rate limits are the workspace's (`workspace({ limits })`).
// Everything a grant says is typed from the model's own declaration; nothing else type-checks.
import { Effect, Schema } from 'effect';
import { ApprovalRoute, type RouteGate } from '../../protocol/approval-flow.ts';
import type {
	CreateVerdict,
	DeleteVerdict,
	MessageKey,
	SnapshotQuery,
	UpdateVerdict
} from '../ctx.ts';
import type { ReadFailed } from '../errors.ts';
import type { Checked, Exact } from '../fields.ts';
import type {
	ModelName,
	ExposureSpecOf,
	Columns,
	HostToolName,
	LayerColumn,
	QueryName,
	PathModel,
	PolicyName,
	ReadPath,
	ReadableName,
	WritePath
} from '../names.ts';
import type {
	MemberPolicyName,
	MissingCreateRefReads,
	PoliciesOfAudience,
	PolicyAudience,
	ValidateModelGrant
} from '../policy-types.ts';
import type { Id, NonEmpty } from '../values.ts';
import type { ModelWhere } from '../where.ts';

export type { PolicyAudience } from '../policy-types.ts';

// ── names a grant uses ──
/** The names of `C`'s `state` fields: what a policy's `moves` grant is keyed by. */
type StateField<C> = StateFieldOf<C>;
type StateFieldOf<C, Cols = Columns<C>, Keys extends keyof Cols & string = keyof Cols & string> = {
	[P in Keys]: Cols[P] extends { kind: 'state' } ? P : never;
}[Keys];
/** The states of state field `F` of `C`. */
export type State<C, F = StateField<C>> = Columns<C>[F & keyof Columns<C>] extends {
	states: infer S;
}
	? keyof S & string
	: never;
/** A declared edge of state field `F`, written `'<from>-><to>'`. */
export type Edge<C, F> = Columns<C>[F & keyof Columns<C>] extends { states: infer S }
	? EdgeStates<S>
	: never;
type EdgeStates<S, Keys extends keyof S & string = keyof S & string> = {
	[X in Keys]: S[X] extends { to: readonly (infer T extends string)[] } ? `${X}->${T}` : never;
}[Keys];

// ── approval flows ──
/**
 * A single approval gate: `required` (default 1) distinct eligible members of `teams ∪ users`, or `{ policy }`
 * to resolve every `sys_team` holding that policy internally when the request opens or resubmits.
 */
export type ApprovalGate = {
	/** Optional label for this sub-gate inside a parallel `all` step. */
	readonly name?: string;
	/** Minimum distinct eligible approvers required for this gate (default 1). */
	readonly required?: number;
} & (
	| {
			readonly teams: NonEmpty<Id<'sys_team'>>;
			readonly users?: NonEmpty<Id<'sys_user'>>;
			readonly policy?: never;
			readonly no_approver?: never;
	  }
	| {
			readonly teams?: NonEmpty<Id<'sys_team'>>;
			readonly users: NonEmpty<Id<'sys_user'>>;
			readonly policy?: never;
			readonly no_approver?: never;
	  }
	| {
			/** Member policy handle whose holding teams are resolved internally when the request opens or resubmits. */
			readonly policy: [MemberPolicyName] extends [never] ? PolicyName : MemberPolicyName;
			readonly teams?: never;
			readonly users?: never;
			/** Optional message key refused with when no team holds `policy`. */
			readonly no_approver?: MessageKey;
	  }
);
/** One sequential step: a single gate (optionally M-of-N via `required`), or parallel-AND `all` gates. */
export type ApprovalStepInput =
	| ({ readonly name: string } & ApprovalGate)
	| { readonly name: string; readonly all: NonEmpty<ApprovalGate> };
/**
 * Who decides a write, in step order: each step names teams, members (`sys_team` and `sys_user` ids the verdict reads
 * at runtime), a `{ policy }` shorthand resolved internally from `sys_team`, an optional `required` M-of-N quorum,
 * or parallel-AND `all` sub-gates. The requester never decides their own request. When `distinct_approvers: true`,
 * no user may sign more than one gate or step. Superseders may decide any step with a reason. While a request is
 * pending nobody changes what it holds: an approver requests changes, and the requester's save starts the flow again at
 * its first step, its signatures cleared.
 */
export type ApprovalFlow = {
	readonly steps: NonEmpty<ApprovalStepInput>;
	readonly superseded_by?: readonly Id<'sys_team'>[];
	readonly distinct_approvers?: boolean;
};
const teamsHoldingImpl = Effect.fnUntraced(function* (
	ctx: SnapshotQuery,
	policy: PolicyName
): Effect.fn.Return<readonly Id<'sys_team'>[], ReadFailed> {
	const teams = yield* ctx.query.sys_team({
		name: 'default',
		where: { policies: { has: policy } }
	});
	return teams.rows.map((team) => team.id).sort();
});

/**
 * Returns the sorted `sys_team` ids holding `policy` via `ctx.query`. Use in verdicts that want policy
 * holders and then filter down to a subset before passing `teams: [...]`.
 */
export function teams_holding(
	ctx: SnapshotQuery,
	policy: PolicyName
): Effect.Effect<readonly Id<'sys_team'>[], ReadFailed> {
	return teamsHoldingImpl(ctx, policy);
}

// ── verdicts: what a write `verdict` returns ──
const decodeRoute = Schema.decodeUnknownSync(ApprovalRoute, { onExcessProperty: 'error' });
const sortedUnique = (ids: readonly string[]): readonly string[] => [...new Set(ids)].sort();
/** A gate with its teams and users in one order, so equal flows read alike. */
const ordered = <G extends RouteGate>(gate: G): G =>
	'policy' in gate
		? gate
		: { ...gate, teams: sortedUnique(gate.teams), users: sortedUnique(gate.users) };
/**
 * A verdict as it crosses the guest edge (JSON): execute, refuse the batch (`at`: its row and root column), or hold it
 * for the approval flow snapshot.
 */
export type VerdictData =
	| { readonly kind: 'allow' }
	| {
			readonly kind: 'refuse';
			readonly message: string;
			readonly values?: { readonly [name: string]: string | number };
			readonly at?: { readonly row?: number; readonly field?: string };
	  }
	| { readonly kind: 'approve'; readonly flow: ApprovalRoute };
/** A verdict's answer: only `ctx.allow()` and `ctx.approve(…)` make one; a plain object is never one. */
export class Verdict {
	readonly #verdict = true;
	/** @internal */
	readonly data: VerdictData;
	private constructor(data: VerdictData) {
		this.data = data;
	}
	/** The verdict members of a verdict's ctx (the guest edge installs them on `PolicyCtx`). */
	static readonly allow = (): Verdict => new Verdict({ kind: 'allow' });
	static readonly approve = (flow: ApprovalFlow): Verdict => {
		const route = decodeRoute(flow);
		return new Verdict({
			kind: 'approve',
			flow: {
				...route,
				steps: route.steps.map((step) =>
					'all' in step ? { ...step, all: step.all.map(ordered) } : ordered(step)
				),
				superseded_by: sortedUnique(route.superseded_by)
			}
		});
	};
	/** The data of what a verdict returned; anything no verdict member made is an authoring error. */
	static dataOf(v: unknown): VerdictData {
		if (!(v instanceof Verdict) || !v.#verdict)
			throw new Error(
				'policy verdict: return ctx.allow() or ctx.approve(…), or yield* ctx.refuse(…)'
			);
		return v.data;
	}
}

// ── grants ──
// `& object` on every all-optional arm: the parameter is `P & Exact<P, …>`, and a string intersected with such an arm
// is not refused.
// A grant's `where` is the policy's authority over the model's rows, not a caller's read: it may name any field and cross
// any relation, and the related model's own policies never apply to it.
type ChildPath<Parent extends string, Path> = Path extends `${Parent}.${infer Relation}`
	? Relation extends `${string}.${string}`
		? never
		: Path
	: never;
type Scope<C extends ModelName, O, P extends string, Sys extends boolean = false> = {
	/** A date period may use `contains: { var: 'today' }` to follow the workspace day on each read. */
	where?: ModelWhere<PathModel<C, P>, Sys extends true ? 'system_read_grant' : 'read_grant'> &
		object;
} & {
	[
		Child in ChildPath<P, ReadPath<C, O>> as Child extends `${P}.${infer Relation}`
			? Relation
			: never
	]?: Scope<C, O, Child, Sys>;
};
/** A grant of a query: `{}` for every row, or a scope on its root and any of its relations. History uses the root scope. */
export type ReadGrant<C extends ModelName, O = 'default', Sys extends boolean = false> = Scope<
	C,
	O,
	C,
	Sys
> & {
	history?: true;
} & object;
/** A write grant narrows the model's declared fields at each nested child; its root may name those it leaves out instead (`{ exclude }`). */
type WriteColumns<C, O extends 'create' | 'update', P extends string = C & string> = {
	readonly fields:
		| readonly LayerColumn<C, O, P>[]
		| (P extends C ? { readonly exclude: readonly LayerColumn<C, O, P>[] } : never);
} & {
	readonly [
		Child in ChildPath<P, WritePath<C, O>> as Child extends `${P}.${infer Relation}`
			? Relation
			: never
	]?: WriteColumns<C, O, Child>;
};
/**
 * A create or update grant: the `fields` it admits and one nested tree per child relation, as the model's write tree
 * (every declared field when `fields` is omitted, every declared root field but those named by `fields: { exclude: [...] }`,
 * so a field the model adds later is admitted; checked before the `verdict` runs, without guest code), and the
 * `verdict` that judges the whole batch (allow when omitted), so `{}` admits every declared field. A relation cannot be
 * named `verdict` or `moves`. Verdicts across the holder's admitting policies combine commutatively: any `allow`
 * executes; otherwise the least restrictive `approve` flow some team can approve (`compareFlows`: fewest total signatures, then fewest
 * steps, then canonical order) holds the write; otherwise it is refused.
 */
export type WriteGrant<
	C extends ModelName,
	O extends 'create' | 'update',
	Sys extends boolean = false
> = (WriteColumns<C, O> | { fields?: never }) & {
	/** Declarative predicate evaluated natively (`after` on create, `before` on update), without booting a guest isolate when no `verdict` is declared. */
	where?: ModelWhere<C, Sys extends true ? 'system_grant' : 'default'> & object;
	/** Catalogue message key refused with when `where` does not match (default `'forbidden'`). */
	refuse?: MessageKey;
	verdict?: O extends 'create' ? CreateVerdict<C> : UpdateVerdict<C>;
} & (O extends 'update'
		? { moves?: 'all' | { [F in StateField<C>]?: readonly Edge<C, F>[] } }
		: object);
/** A delete grant: `{}`, `{ where, refuse? }`, or `{ verdict }`. */
type DeleteGrant<C extends ModelName, Sys extends boolean = false> = {
	/** Declarative predicate evaluated natively on `before` rows, without booting a guest isolate when no `verdict` is declared. */
	where?: ModelWhere<C, Sys extends true ? 'system_grant' : 'default'> & object;
	/** Catalogue message key refused with when `where` does not match (default `'forbidden'`). */
	refuse?: MessageKey;
	verdict?: DeleteVerdict<C>;
} & object;
/** An erase grant: `{}`, on the rows the granting policy reads; erase has no verdict and is never routed to approval. */
type EraseGrant = { readonly [key: string]: never };
type Declares<C, V> = ExposureSpecOf<C> extends { [P in V & string]: unknown } ? true : false;
/**
 * A model grant names the `queries` its holders may read (or `read` / `crud` shorthands) and the model verbs they may call.
 * State `moves` are part of `update`.
 */
export type Grant<C extends ModelName, Sys extends boolean = false> = {
	queries?: { [O in QueryName<C>]?: ReadGrant<C, O, Sys> };
	/** Shorthand for `queries: { default: {} }` (`true`) or `queries: { default: grant }`. */
	read?: true | ReadGrant<C, 'default', Sys>;
	/** Shorthand for `{ queries: { default: {} }, create: {}, update: {}, delete: {} }`; explicit keys override. */
	crud?: Declares<C, 'create'> extends true
		? Declares<C, 'update'> extends true
			? Declares<C, 'delete'> extends true
				? true
				: never
			: never
		: never;
	create?: Declares<C, 'create'> extends true ? WriteGrant<C, 'create', Sys> : never;
	update?: Declares<C, 'update'> extends true ? WriteGrant<C, 'update', Sys> : never;
	delete?: Declares<C, 'delete'> extends true ? DeleteGrant<C, Sys> : never;
	/** Remove or anonymise records: only on a model that declares `erase` (not part of `crud`). */
	erase?: Declares<C, 'erase'> extends true ? EraseGrant : never;
};
/** Identity models are read-only to every policy: their `default` query or a named one (`directory`), rows by scope. */
type IdentityGrant<C extends ModelName, Sys extends boolean = false> = {
	queries?: { [O in QueryName<C>]?: ReadGrant<C, O, Sys> };
	/** Shorthand for `queries: { default: {} }` (`true`) or `queries: { default: grant }`. */
	read?: true | ReadGrant<C, 'default', Sys>;
};
type Identity = 'sys_user' | 'sys_invitation';
// Ledgers and API keys take no grant. Invitations are readable for provisioning automations.
type Grantable = Exclude<ReadableName, 'sys_api_key'>;
/** Contextual typing for each write grant's verdict callback. */
type VerdictSlots = {
	readonly [C in Grantable]?: {
		readonly create?: { readonly verdict?: CreateVerdict<C>; readonly [key: string]: unknown };
		readonly update?: { readonly verdict?: UpdateVerdict<C>; readonly [key: string]: unknown };
		readonly delete?: { readonly verdict?: DeleteVerdict<C>; readonly [key: string]: unknown };
	} & { readonly [key: string]: unknown };
};

// ── the policy ──
type Grants<P> = P extends { readonly grants: infer G } ? G : {};
type AudienceOf<P> = P extends { readonly audience: infer A extends PolicyAudience } ? A : 'member';
type ExtendsOf<P> = P extends { readonly extends: readonly (infer E extends PolicyName)[] }
	? readonly E[]
	: readonly [];
type Parents<A extends PolicyAudience> = [PolicyName] extends [never]
	? readonly PolicyName[]
	: readonly PoliciesOfAudience<A extends 'system' ? 'system' | 'member' : A>[];

interface PolicyFor<
	C extends Grantable,
	A extends PolicyAudience,
	Ext extends readonly PolicyName[],
	G
> {
	/** Principal audience this policy belongs to (`member`, `external`, `visitor`, `kiosk`, or `system`). */
	audience: A;
	/**
	 * Acyclic parent policies whose grants this policy inherits: of the same audience, and for a
	 * `system` policy also `member` ones, so an automation holds what the members who start it hold.
	 * Its own writes reach the rows it reads through them: narrow a write that should not with `where`.
	 */
	extends?: Parents<A>;
	description: string;
	grants: {
		[K in C]?: K extends Identity
			? IdentityGrant<K, A extends 'system' ? true : false>
			: Grant<K, A extends 'system' ? true : false> &
					(K extends keyof G ? ValidateModelGrant<K, G[K], Ext> : unknown);
	} & ([MissingCreateRefReads<Ext, G>] extends [never]
		? unknown
		: {
				readonly error: `error: create requires read grant on referenced model '${MissingCreateRefReads<Ext, G>}'`;
			});
	/** Host-provided tools (`member` and `system` audiences only). */
	tools?: A extends 'member' | 'system' ? readonly HostToolName[] : never;
}
type PolicyBase = {
	/** Principal audience this policy belongs to (`member`, `external`, `visitor`, `kiosk`, or `system`). */
	audience: PolicyAudience;
	/** Optional parent policies whose grants this policy inherits (acyclic; same audience, or `member` under `system`). */
	extends?: readonly string[];
	/** What holding the policy is for, for people and the agent. */
	description: string;
	/** Per model, the granted queries and their scopes and history, and the admitted model verbs. */
	grants: { readonly [model: string]: object } & VerdictSlots;
	/** Host-provided tools (`member` and `system` audiences only). */
	tools?: readonly string[];
};

/**
 * `src/access_control/policy/+<name>.policy.ts`: declares who a policy is for (`audience`), optional parent policies
 * (`extends`), per-model `grants`, and optional host-provided `tools`. Surface admission (apps, pages, kiosks,
 * automation/sync starters, personal integrations) is declared on each owning surface rather than on the policy.
 */
export function policy<const P extends PolicyBase>(
	spec: P &
		NoInfer<
			Checked<
				PolicyBase,
				P,
				Exact<P, PolicyFor<keyof Grants<P> & Grantable, AudienceOf<P>, ExtendsOf<P>, Grants<P>>>
			>
		>
): P {
	return spec;
}
