import { Schema } from 'effect';
import { canonical } from '@norbital-ai/store';
import { StoredReadGuards } from './read-guards.ts';

import {
	ApprovalSnapshot as Snapshot,
	type GateSnapshot,
	type StepSnapshot
} from '../../protocol/shell-schemas.ts';
export { Snapshot, type GateSnapshot, type StepSnapshot };

const RouteGate = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	policy: Schema.optionalKey(Schema.String),
	no_approver: Schema.optionalKey(Schema.String)
}).check(
	Schema.makeFilter((g) => {
		if (g.policy !== undefined) {
			if (g.policy.trim() === '') return 'A policy gate needs a policy name.';
			if (g.teams.length > 0 || g.users.length > 0)
				return 'A policy gate cannot also name teams or users.';
			return true;
		}
		if (g.no_approver !== undefined) return 'no_approver is only valid on a policy gate.';
		return (
			g.teams.length > 0 ||
			g.required <= new Set(g.users).size ||
			`required (${g.required}) exceeds unique users (${new Set(g.users).size}) when teams is empty.`
		);
	})
);
export type RouteGateSnapshot = typeof RouteGate.Type;

const RouteSingleGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	policy: Schema.optionalKey(Schema.String),
	no_approver: Schema.optionalKey(Schema.String),
	all: Schema.optionalKey(Schema.Never)
}).check(
	Schema.makeFilter((s) => {
		if (s.policy !== undefined) {
			if (s.policy.trim() === '') return 'A policy step needs a policy name.';
			if (s.teams.length > 0 || s.users.length > 0)
				return 'A policy step cannot also name teams or users.';
			return true;
		}
		if (s.no_approver !== undefined) return 'no_approver is only valid on a policy step.';
		const req = s.required ?? 1;
		return (
			s.teams.length > 0 ||
			req <= new Set(s.users).size ||
			`required (${req}) exceeds unique users (${new Set(s.users).size}) when teams is empty.`
		);
	})
);
const RouteParallelGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Never),
	policy: Schema.optionalKey(Schema.Never),
	no_approver: Schema.optionalKey(Schema.Never),
	all: Schema.Array(RouteGate).check(Schema.isMinLength(1))
}).check(
	Schema.makeFilter((s) => {
		const gateTeams = new Set(s.all.flatMap((g) => g.teams));
		const gateUsers = new Set(s.all.flatMap((g) => g.users));
		return (
			(s.teams.every((t) => gateTeams.has(t)) && s.users.every((u) => gateUsers.has(u))) ||
			'parallel step outer teams/users must be a subset of its sub-gates.'
		);
	})
);
const RouteStep = Schema.Union([RouteParallelGateStep, RouteSingleGateStep]);
export type RouteStepSnapshot = typeof RouteStep.Type;

/** Guest verdict flow schema: accepts both explicit `teams`/`users` gates and unresolved `{ policy }` gates. */
export const RouteSnapshot = Schema.Struct({
	kind: Schema.Literal('steps'),
	steps: Schema.Array(RouteStep).check(Schema.isMinLength(1)),
	superseded_by: Schema.Array(Schema.String),
	distinct_approvers: Schema.optionalKey(Schema.Boolean)
});
export type RouteSnapshot = typeof RouteSnapshot.Type;

export const PriorStepSigners = Schema.Struct({
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	signers: Schema.Array(Schema.String)
});

/** Only the native database route decoder accepts stored read plans & signer tracking; authored flow decoding uses Snapshot above. */
export const StoredSnapshot = Schema.Struct({
	...Snapshot.fields,
	__fuselageReadGuards: Schema.optionalKey(StoredReadGuards),
	__fuselageGateSigners: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
	__fuselagePriorSigners: Schema.optionalKey(Schema.Array(PriorStepSigners))
});
export type StoredSnapshot = typeof StoredSnapshot.Type;

/** Normalizes any stored step into its non-empty list of parallel gates (singleton for standard/quorum steps). */
export const stepGates = (step: StepSnapshot): readonly GateSnapshot[] =>
	step.all ?? [{ teams: step.teams, users: step.users, required: step.required ?? 1 }];

const routeStepGates = (step: RouteStepSnapshot): readonly RouteGateSnapshot[] =>
	step.all ?? [
		{
			teams: step.teams,
			users: step.users,
			required: step.required ?? 1,
			...(step.policy === undefined ? {} : { policy: step.policy }),
			...(step.no_approver === undefined ? {} : { no_approver: step.no_approver })
		}
	];

/** Total signatures required across all steps and parallel sub-gates of `s`. */
export const totalSignatures = (s: RouteSnapshot): number =>
	s.steps.reduce(
		(sum, step) => sum + routeStepGates(step).reduce((gs, g) => gs + g.required, 0),
		0
	);

/** Canonical collision-free serialization key for deterministic lattice tie-breaking (`flowLe`). */
const canonFlowKey = (s: RouteSnapshot): string =>
	canonical({
		steps: s.steps.map((step) => ({
			name: step.name,
			gates: routeStepGates(step).map((g) => ({
				...(g.name === undefined ? {} : { name: g.name }),
				...(g.policy === undefined ? {} : { policy: g.policy }),
				teams: [...new Set(g.teams)].sort(),
				users: [...new Set(g.users)].sort(),
				required: g.required
			}))
		})),
		superseded_by: [...new Set(s.superseded_by)].sort(),
		distinct_approvers: s.distinct_approvers === true
	});

/** Strict total order on approval flows: fewest total signatures, fewest steps, then canonical lex order. */
export const compareFlows = (a: RouteSnapshot, b: RouteSnapshot): number => {
	const sigDiff = totalSignatures(a) - totalSignatures(b);
	if (sigDiff !== 0) return sigDiff;
	const stepDiff = a.steps.length - b.steps.length;
	if (stepDiff !== 0) return stepDiff;
	const ka = canonFlowKey(a),
		kb = canonFlowKey(b);
	return ka < kb ? -1 : ka > kb ? 1 : 0;
};

// Stored records keep `collection` for the audit trigger; decoded checkpoints use the engine's `model`.
export const Checkpoint = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	op: Schema.Literals(['create', 'update', 'delete']),
	before: Schema.NullOr(Schema.Number),
	o: Schema.optionalKey(Schema.NullOr(Schema.Json))
}).pipe(Schema.encodeKeys({ model: 'collection' }));
export type Checkpoint = typeof Checkpoint.Type;
