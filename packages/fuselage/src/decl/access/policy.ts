// `policy()`: per model, the read outputs holders may read and the rows of each (a model's policy guards the caller's
// requests at its access points and every layer under them; rows a write callback carries are the model's own code,
// admitted by the root write's grant), the fields each write grant admits, one typed `verdict` per write verb returning a
// `Verdict` (an approval flow among them), capabilities and manual starts. A read grant never changes an output's shape:
// a narrower audience gets a narrower named output. Rate limits are the workspace's (`workspace({ limits })`).
// Everything a grant says is typed from the model's own declaration; nothing else type-checks.
import { Effect, Schema } from 'effect';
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
	McpName,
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
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const GateData = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	teams: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
	users: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
	policy: Schema.optionalKey(Schema.String),
	no_approver: Schema.optionalKey(Schema.String),
	required: Schema.optionalKey(PositiveInt)
}).check(
	Schema.makeFilter((gate) => {
		if (gate.policy !== undefined) {
			if (gate.policy.trim() === '') return 'A policy gate needs a policy name.';
			if (gate.teams !== undefined || gate.users !== undefined)
				return 'A policy gate cannot also name teams or users.';
			return true;
		}
		if (gate.no_approver !== undefined) return 'no_approver is only valid on a policy gate.';
		if (gate.teams === undefined && gate.users === undefined)
			return 'A gate needs a team, a user, or a policy.';
		const req = gate.required ?? 1;
		if ((gate.teams === undefined || gate.teams.length === 0) && gate.users !== undefined) {
			const uniqueUsers = new Set(gate.users).size;
			if (req > uniqueUsers)
				return `required (${req}) exceeds unique users (${uniqueUsers}) when no teams are named.`;
		}
		return true;
	})
);
const FlowData = Schema.Struct({
	steps: Schema.NonEmptyArray(
		Schema.Struct({
			name: Schema.String.check(
				Schema.makeFilter((name) => name.trim() !== '' || 'A step needs a name.')
			),
			teams: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
			users: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
			policy: Schema.optionalKey(Schema.String),
			no_approver: Schema.optionalKey(Schema.String),
			required: Schema.optionalKey(PositiveInt),
			all: Schema.optionalKey(Schema.NonEmptyArray(GateData))
		}).check(
			Schema.makeFilter((step) => {
				if (step.all !== undefined) {
					if (
						step.teams !== undefined ||
						step.users !== undefined ||
						step.policy !== undefined ||
						step.no_approver !== undefined ||
						step.required !== undefined
					)
						return 'A parallel `all` step cannot also set top-level teams, users, policy, no_approver, or required.';
					return true;
				}
				if (step.policy !== undefined) {
					if (step.policy.trim() === '') return 'A policy step needs a policy name.';
					if (step.teams !== undefined || step.users !== undefined)
						return 'A policy step cannot also name teams or users.';
					return true;
				}
				if (step.no_approver !== undefined) return 'no_approver is only valid on a policy step.';
				if (step.teams === undefined && step.users === undefined)
					return 'A step needs a team, a user, a policy, or parallel `all` gates.';
				const req = step.required ?? 1;
				if ((step.teams === undefined || step.teams.length === 0) && step.users !== undefined) {
					const uniqueUsers = new Set(step.users).size;
					if (req > uniqueUsers)
						return `required (${req}) exceeds unique users (${uniqueUsers}) when no teams are named.`;
				}
				return true;
			})
		)
	),
	superseded_by: Schema.optionalKey(Schema.Array(Schema.String)),
	distinct_approvers: Schema.optionalKey(Schema.Boolean)
});
const decodeFlow = Schema.decodeUnknownSync(FlowData, { onExcessProperty: 'error' });

const sortedUnique = (xs?: readonly string[]): readonly string[] => [...new Set(xs ?? [])].sort();

/** One parallel sub-gate inside a stored step. */
export type ApprovalGateSnapshot = {
	readonly name?: string;
	readonly teams: readonly string[];
	readonly users: readonly string[];
	readonly required: number;
};
/** One step of a stored flow: its name, flattened approvers (`teams`/`users`), and either single-gate `required` or parallel `all` gates. */
export type ApprovalStep =
	| {
			readonly name: string;
			readonly teams: readonly string[];
			readonly users: readonly string[];
			readonly required?: number;
			readonly all?: never;
	  }
	| {
			readonly name: string;
			readonly teams: readonly string[];
			readonly users: readonly string[];
			readonly required?: never;
			readonly all: readonly ApprovalGateSnapshot[];
	  };
/** The immutable flow stored when a request opens or is resubmitted. */
export type ApprovalSnapshot = {
	readonly kind: 'steps';
	readonly steps: readonly ApprovalStep[];
	readonly superseded_by: readonly string[];
	readonly distinct_approvers?: boolean;
};

/** One parallel sub-gate crossing the guest verdict boundary before policy targets resolve to teams. */
export type RouteGateSnapshot = ApprovalGateSnapshot & {
	readonly policy?: string;
	readonly no_approver?: string;
};
/** One step crossing the guest verdict boundary before policy targets resolve to teams. */
export type RouteStepSnapshot =
	| {
			readonly name: string;
			readonly teams: readonly string[];
			readonly users: readonly string[];
			readonly required?: number;
			readonly policy?: string;
			readonly no_approver?: string;
			readonly all?: never;
	  }
	| {
			readonly name: string;
			readonly teams: readonly string[];
			readonly users: readonly string[];
			readonly required?: never;
			readonly policy?: never;
			readonly no_approver?: never;
			readonly all: readonly RouteGateSnapshot[];
	  };
/** An authored flow snapshot crossing the guest verdict boundary before policy gates resolve to teams. */
export type RouteApprovalSnapshot = {
	readonly kind: 'steps';
	readonly steps: readonly RouteStepSnapshot[];
	readonly superseded_by: readonly string[];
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
	| { readonly kind: 'approve'; readonly flow: RouteApprovalSnapshot };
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
		const decoded = decodeFlow(flow);
		return new Verdict({
			kind: 'approve',
			flow: {
				kind: 'steps',
				steps: decoded.steps.map((step) => {
					if (step.all !== undefined) {
						const gates: RouteGateSnapshot[] = step.all.map((g) => ({
							...(g.name === undefined ? {} : { name: g.name }),
							teams: sortedUnique(g.teams),
							users: sortedUnique(g.users),
							required: g.required ?? 1,
							...(g.policy === undefined ? {} : { policy: g.policy }),
							...(g.no_approver === undefined ? {} : { no_approver: g.no_approver })
						}));
						return {
							name: step.name,
							teams: sortedUnique(gates.flatMap((g) => g.teams)),
							users: sortedUnique(gates.flatMap((g) => g.users)),
							all: gates
						};
					}
					const req = step.required ?? 1;
					return {
						name: step.name,
						teams: sortedUnique(step.teams),
						users: sortedUnique(step.users),
						...(req > 1 ? { required: req } : {}),
						...(step.policy === undefined ? {} : { policy: step.policy }),
						...(step.no_approver === undefined ? {} : { no_approver: step.no_approver })
					};
				}),
				superseded_by: sortedUnique(decoded.superseded_by),
				...(decoded.distinct_approvers === true ? { distinct_approvers: true } : {})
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
	where?: ModelWhere<PathModel<C, P>> & object;
} & {
	[
		Child in ChildPath<P, ReadPath<C, O>> as Child extends `${P}.${infer Relation}`
			? Relation
			: never
	]?: Scope<C, O, Child>;
};
/** A grant of an output: `{}` for every row, or a scope on its root and any of its relations. History uses the root scope. */
export type ReadGrant<C extends ModelName, O = 'default'> = Scope<C, O, C> & { history?: true } & object;
/** A write grant narrows the model's declared fields at each nested child. */
type WriteColumns<C, O extends 'create' | 'update', P extends string = C & string> = {
	readonly fields: readonly LayerColumn<C, O, P>[];
} & {
	readonly [Child in ChildPath<P, WritePath<C, O>> as Child extends `${P}.${infer Relation}` ? Relation : never]?: WriteColumns<C, O, Child>;
};
/**
 * A create or update grant: the `fields` it admits and one nested tree per child relation, as the model's write tree
 * (every declared field when `fields` is omitted; checked before the `verdict` runs, without guest code), and the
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
		mcp?: readonly McpName[];
		/** Personal integration definitions holders may connect and manage as their own accounts. */
		personal_connections?: readonly PersonalIntegrationName[];
	};
}
type PolicyBase = {
	/** What holding the policy is for, for people and the agent. */
	description: string;
	/** Per model, the granted outputs and their scopes and history, and the admitted model verbs. */
	grants: { readonly [model: string]: object } & VerdictSlots;
	/** The apps, manual automation starts, remote `syncs`, host tools, MCP servers and `personal_connections` holders may use; every agent skill is open to all. */
	capabilities?: { readonly [k: string]: readonly string[] };
};

/**
 * `src/access_control/policy/+<name>.policy.ts`: what holders may do: per-model `grants` (the read outputs they read —
 * the default and named `outputs` and a row filter per layer of each, and `create`, `update` and `delete`
 * with the `fields` they admit per layer and a `verdict` returning `allow` or `approve`, or refusing), the
 * automations they may start, remote `syncs` they may refresh and capabilities (`apps`, `tools`, `mcp`, `personal_connections`).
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
 * or close the request. A page needs no separate approval control. The model's verb effects receive the write and
 * approval events.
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
