// `policy()`: per model, the read outputs holders may read and the rows of each (a model's policy guards the caller's
// requests at its access points and every layer under them; rows a write callback carries are the model's own code,
// admitted by the root write's grant), the fields each write grant admits, one typed `verdict` per write verb returning a
// `Verdict` (an approval flow among them), `erase` on a model that opts into it, capabilities and manual starts. A read grant never changes an output's shape:
// a narrower audience gets a narrower named output. Rate limits are the workspace's (`workspace({ limits })`).
// Everything a grant says is typed from the model's own declaration; nothing else type-checks.
import { Effect, Schema } from 'effect';
import { ApprovalRoute, type RouteGate } from '../../protocol/approval-flow.ts';
import type { CreateVerdict, DeleteVerdict, MessageKey, SnapshotQuery, UpdateVerdict } from '../ctx.ts';
import type { ReadFailed } from '../errors.ts';
import type { Checked, Exact } from '../fields.ts';
import type {
	AppName,
	AutomationName,
	ModelName,
	ExposureSpecOf,
	Columns,
	HostToolName,
	LayerColumn,
	OutputName,
	PathModel,
	PersonalIntegrationName,
	PolicyName,
	ReadPath,
	ReadableName,
	SyncKey,
	WritePath
} from '../names.ts';
import type { Id, NonEmpty } from '../values.ts';
import type { GroupName } from '../runtime/names.ts';
import type { ModelWhere } from '../where.ts';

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
/** The fields a write grant's layer `P` may admit: those the model's `create` or `update` declares there. */
export type WriteField<C, O extends 'create' | 'update', P = C> = LayerColumn<C, O, P>;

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
			/** Policy handle whose holding teams are resolved internally when the request opens or resubmits. */
			readonly policy: PolicyName;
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
 * no user may sign more than one gate or step. Superseders may decide any step with a reason.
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
	const { sys_team } = yield* ctx.query({
		sys_team: { where: { policies: { has: policy } }, fields: ['id'] }
	});
	return [...sys_team.rows.map((team) => team.id)].sort();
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
type Scope<C extends ModelName, O, P extends string> = {
	/** A date period may use `contains: { var: 'today' }` to follow the workspace day on each read. */
	where?: ModelWhere<PathModel<C, P>, 'read_grant'> & object;
} & {
	[
		Child in ChildPath<P, ReadPath<C, O>> as Child extends `${P}.${infer Relation}`
			? Relation
			: never
	]?: Scope<C, O, Child>;
};
/** A grant of an output: `{}` for every row, or a scope on its root and any of its relations. History uses the root scope. */
export type ReadGrant<C extends ModelName, O = 'default'> = Scope<C, O, C> & { history?: true } & object;
/** A write grant narrows the model's declared fields at each nested child; its root may name those it leaves out instead (`{ exclude }`). */
type WriteColumns<C, O extends 'create' | 'update', P extends string = C & string> = {
	readonly fields: readonly LayerColumn<C, O, P>[] | (P extends C ? { readonly exclude: readonly LayerColumn<C, O, P>[] } : never);
} & {
	readonly [Child in ChildPath<P, WritePath<C, O>> as Child extends `${P}.${infer Relation}` ? Relation : never]?: WriteColumns<C, O, Child>;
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
export type WriteGrant<C extends ModelName, O extends 'create' | 'update'> = (WriteColumns<C, O> | { fields?: never }) & {
	/** Declarative predicate evaluated natively (`after` on create, `before` on update), without booting a guest isolate when no `verdict` is declared. */
	where?: ModelWhere<C> & object;
	/** Catalogue message key refused with when `where` does not match (default `'forbidden'`). */
	refuse?: MessageKey;
	verdict?: O extends 'create' ? CreateVerdict<C> : UpdateVerdict<C>;
} & (O extends 'update'
	? { moves?: 'all' | { [F in StateField<C>]?: readonly Edge<C, F>[] } }
	: object);
/** A delete grant: `{}`, `{ where, refuse? }`, or `{ verdict }`. */
type DeleteGrant<C extends ModelName> = {
	/** Declarative predicate evaluated natively on `before` rows, without booting a guest isolate when no `verdict` is declared. */
	where?: ModelWhere<C> & object;
	/** Catalogue message key refused with when `where` does not match (default `'forbidden'`). */
	refuse?: MessageKey;
	verdict?: DeleteVerdict<C>;
} & object;
/** An erase grant: `{}`, on the rows the granting policy reads; erase has no verdict and is never routed to approval. */
type EraseGrant = { readonly [key: string]: never };
type Declares<C, V> = ExposureSpecOf<C> extends { [P in V & string]: unknown } ? true : false;
/**
 * A model grant names the `outputs` its holders may read (or `read` / `crud` shorthands) and the model verbs they may call.
 * State `moves` are part of `update`.
 */
export type Grant<C extends ModelName> = {
	outputs?: { [O in OutputName<C>]?: ReadGrant<C, O> };
	/** Shorthand for `outputs: { default: {} }` (`true`) or `outputs: { default: grant }`. */
	read?: true | ReadGrant<C, 'default'>;
	/** Shorthand for `{ outputs: { default: {} }, create: {}, update: {}, delete: {} }`; explicit keys override. */
	crud?: Declares<C, 'create'> extends true
		? Declares<C, 'update'> extends true
			? Declares<C, 'delete'> extends true
				? true
				: never
			: never
		: never;
	create?: Declares<C, 'create'> extends true ? WriteGrant<C, 'create'> : never;
	update?: Declares<C, 'update'> extends true ? WriteGrant<C, 'update'> : never;
	delete?: Declares<C, 'delete'> extends true ? DeleteGrant<C> : never;
	/** Remove or anonymise records: only on a model that declares `erase` (not part of `crud`). */
	erase?: Declares<C, 'erase'> extends true ? EraseGrant : never;
};
/** Identity models are read-only to every policy: their `default` output or a named one (`directory`), rows by scope. */
type IdentityGrant<C extends ModelName> = {
	outputs?: { [O in OutputName<C>]?: ReadGrant<C, O> };
	/** Shorthand for `outputs: { default: {} }` (`true`) or `outputs: { default: grant }`. */
	read?: true | ReadGrant<C, 'default'>;
};
type Identity = 'sys_user' | 'sys_invitation';
// Ledgers and API keys take no grant. Invitations are readable for provisioning automations.
type Grantable = Exclude<ReadableName, 'sys_api_key'>;
/** Contextual typing for each write grant's verdict callback. */
type VerdictSlots = {
	readonly [C in Grantable]?: {
		readonly create?: object & { readonly verdict?: CreateVerdict<C> };
		readonly update?: object & { readonly verdict?: UpdateVerdict<C> };
		readonly delete?: object & { readonly verdict?: DeleteVerdict<C> };
	} & { readonly [key: string]: unknown };
};

// ── the policy ──
type Grants<P> = P extends { grants: infer G } ? G : {};
interface PolicyFor<C extends Grantable> {
	description: string;
	grants: { [K in C]?: K extends Identity ? IdentityGrant<K> : Grant<K> };
	capabilities?: {
		/**
		 * Automations holders start by hand (a page's `run`, the command center, the agent). A policy a public app or
		 * kiosk names holds only `mode: 'call'` automations, its pages' RPC, each answering an output without a whole `row`.
		 */
		automations?: readonly AutomationName[];
		/** Remote reads the holder may refresh through the native sync controls (`model.sync_name`). */
		syncs?: readonly SyncKey[];
		apps?: readonly (AppName | GroupName)[];
		tools?: readonly HostToolName[];
		/** Personal integration definitions holders may connect and manage as their own accounts. */
		personal_connections?: readonly PersonalIntegrationName[];
	};
}
type PolicyBase = {
	/** What holding the policy is for, for people and the agent. */
	description: string;
	/** Per model, the granted outputs and their scopes and history, and the admitted model verbs. */
	grants: { readonly [model: string]: object } & VerdictSlots;
	/** The apps, manual automation starts, remote `syncs`, host tools and `personal_connections` holders may use; every agent skill is open to all. */
	capabilities?: { readonly [k: string]: readonly string[] };
};

/**
 * `src/access_control/policy/+<name>.policy.ts`: what holders may do: per-model `grants` (the read outputs they read —
 * the default and named `outputs` and a row filter per layer of each, `create`, `update` and `delete`
 * with the `fields` they admit per layer and a `verdict` returning `allow` or `approve`, or refusing, and `erase: {}` on a
 * model that declares `erase`), the
 * automations they may start, remote `syncs` they may refresh and capabilities (`apps`, `tools`, `personal_connections`).
 * A public audience's policy grants only narrow outputs, creates and `mode: 'call'` automations, each of which answers
 * its visitors its declared output and grants them no read.
 * A model's policy guards every caller request at its access points and every layer under them; rows a write callback
 * carries (`with`, `on_approved`, owned children) are admitted by the root write's grant, while native constraints,
 * locks and state rules still apply. Teams, envoys and automations hold policies; rate limits per policy are declared in
 * `+workspace.ts` (`limits`).
 * `approve(flow)` is the whole approval mechanism: the write is held as a native approval request, and the named step
 * approvers decide it in the record's approval panel (`approve`, `reject`, `request_changes` so the requester can edit
 * and resubmit on Save, or `withdraw` by the requester; `reject` and `withdraw` restore the checkpoint). A pending step
 * with no active eligible approver besides the requester surfaces as `stalled` so an administrator can add an approver
 * or close the request. A page needs no separate approval control. A held write's effect runs once the decision
 * stands; a write trigger on `approval_request` hears each move of a request, whose row names every row it holds
 * (`$records`).
 * Returns the literal.
 * @example
 * export default policy({
 * 	description: 'Contractors raise variations on their own jobs.',
 * 	grants: {
 * 		variation_requests: {
 * 			outputs: { default: { where: { raised_by: { eq: { var: 'actor.id' } } } } },
 * 			create: {
 * 				fields: ['job_assignment_id', 'title', 'amount'],
 * 				verdict: function* (rows, ctx) {
 * 					const { job_assignments } = yield* ctx.query({
 * 						job_assignments: {
 * 							where: { id: { in: rows.map((r) => r.after.job_assignment_id) } },
 * 							fields: ['assignee_user_id', 'controller_team']
 * 						}
 * 					});
 * 					const [job] = job_assignments.rows;
 * 					const mine = job_assignments.rows.every((j) => j.assignee_user_id === ctx.actor.id);
 * 					return mine && job !== undefined
 * 						? ctx.approve({ steps: [{ name: 'Controller review', teams: [job.controller_team] }] })
 * 						: yield* ctx.refuse('errors.own_jobs_only', { field: 'job_assignment_id' });
 * 				}
 * 			}
 * 		}
 * 	},
 * 	capabilities: { apps: ['field_ops'] }
 * });
 */
export function policy<const P extends PolicyBase>(
	spec: P & NoInfer<Checked<PolicyBase, P, Exact<P, PolicyFor<keyof Grants<P> & Grantable>>>>
): P {
	return spec;
}
