// An approval flow: who decides a held write, step by step. A step is a gate, or a list of gates (`all`) that must each
// be met. A verdict's flow may leave a gate's teams to a policy (`ApprovalRoute`); its request keeps every gate resolved
// (`ApprovalSnapshot`). The one schema of both, for the guest that declares a flow, the engine and the pages that show it.
import { Effect, Schema } from 'effect';

const Ids = Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));
const Required = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(1))
);
const Named = Schema.String.check(
	Schema.makeFilter((name) => name.trim() !== '' || 'Expected a name.')
);

/** `required` distinct members of these teams, or among these users. */
const Deciders = { teams: Ids, users: Ids, required: Required };
const decidable = Schema.makeFilter(
	(gate: {
		readonly teams: readonly string[];
		readonly users: readonly string[];
		readonly required: number;
	}) =>
		gate.teams.length > 0 ||
		gate.required <= new Set(gate.users).size ||
		'A gate needs a team, or as many users as it requires.'
);
/** The teams holding a policy when the request opens or resubmits. */
const Holders = {
	policy: Named,
	no_approver: Schema.optionalKey(Schema.String),
	required: Required
};

/** Who signs: `required` distinct members of its teams or users. */
export const ApprovalGate = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	...Deciders
}).check(decidable);
export type ApprovalGate = typeof ApprovalGate.Type;
/** One step of a request's flow: a gate, or `all` of a list of them. */
export const ApprovalStep = Schema.Union([
	Schema.Struct({
		name: Schema.String,
		all: Schema.Array(ApprovalGate).check(Schema.isMinLength(1))
	}),
	Schema.Struct({ name: Schema.String, ...Deciders }).check(decidable)
]);
export type ApprovalStep = typeof ApprovalStep.Type;
/** The flow a request keeps from when it opened or was resubmitted. */
export const ApprovalSnapshot = Schema.Struct({
	steps: Schema.Array(ApprovalStep).check(Schema.isMinLength(1)),
	superseded_by: Ids,
	distinct_approvers: Schema.optionalKey(Schema.Boolean)
});
export type ApprovalSnapshot = typeof ApprovalSnapshot.Type;

const RouteGate = Schema.Union([
	Schema.Struct({ name: Schema.optionalKey(Schema.String), ...Holders }),
	ApprovalGate
]);
export type RouteGate = typeof RouteGate.Type;
const RouteStep = Schema.Union([
	Schema.Struct({ name: Named, all: Schema.Array(RouteGate).check(Schema.isMinLength(1)) }),
	Schema.Struct({ name: Named, ...Holders }),
	Schema.Struct({ name: Named, ...Deciders }).check(decidable)
]);
export type RouteStep = typeof RouteStep.Type;
/** The flow a verdict answers with: as a request keeps it, but a gate may still name a policy. */
export const ApprovalRoute = Schema.Struct({
	...ApprovalSnapshot.fields,
	steps: Schema.Array(RouteStep).check(Schema.isMinLength(1))
});
export type ApprovalRoute = typeof ApprovalRoute.Type;
