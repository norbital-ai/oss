import { Schema } from 'effect';
import { canonical } from '@norbital-ai/store';
import { StoredReadGuards } from './read-guards.ts';

const Gate = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
}).check(
	Schema.makeFilter(
		(g) =>
			g.teams.length > 0 ||
			g.required <= new Set(g.users).size ||
			`required (${g.required}) exceeds unique users (${new Set(g.users).size}) when teams is empty.`
	)
);
export type GateSnapshot = typeof Gate.Type;

const SingleGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	all: Schema.optionalKey(Schema.Never)
}).check(
	Schema.makeFilter((s) => {
		const req = s.required ?? 1;
		return (
			s.teams.length > 0 ||
			req <= new Set(s.users).size ||
			`required (${req}) exceeds unique users (${new Set(s.users).size}) when teams is empty.`
		);
	})
);
const ParallelGateStep = Schema.Struct({
	name: Schema.String,
	teams: Schema.Array(Schema.String),
	users: Schema.Array(Schema.String),
	required: Schema.optionalKey(Schema.Never),
	all: Schema.Array(Gate).check(Schema.isMinLength(1))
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
const Step = Schema.Union([ParallelGateStep, SingleGateStep]);
export type StepSnapshot = typeof Step.Type;

/**
 * The flow a request stores (`fus_approvals.route`): the `steps` arm of `ApprovalSnapshot`, with each step's name,
 * `sys_team` ids, `sys_user` ids, optional `required` quorum, optional parallel `all` sub-gates, and optional
 * `distinct_approvers` separation-of-duties flag.
 */
export const Snapshot = Schema.Struct({
	kind: Schema.Literal('steps'),
	steps: Schema.Array(Step).check(Schema.isMinLength(1)),
	superseded_by: Schema.Array(Schema.String),
	distinct_approvers: Schema.optionalKey(Schema.Boolean)
});
export type Snapshot = typeof Snapshot.Type;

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

/** Normalizes any step into its non-empty list of parallel gates (singleton for standard/quorum steps). */
export const stepGates = (step: StepSnapshot): readonly GateSnapshot[] =>
	step.all ?? [{ teams: step.teams, users: step.users, required: step.required ?? 1 }];

/** Total signatures required across all steps and parallel sub-gates of `s`. */
export const totalSignatures = (s: Snapshot): number =>
	s.steps.reduce(
		(sum, step) => sum + stepGates(step).reduce((gs, g) => gs + g.required, 0),
		0
	);

/** Canonical collision-free serialization key for deterministic lattice tie-breaking (`flowLe`). */
const canonFlowKey = (s: Snapshot): string =>
	canonical({
		steps: s.steps.map((step) => ({
			name: step.name,
			gates: stepGates(step).map((g) => ({
				...(g.name === undefined ? {} : { name: g.name }),
				teams: [...new Set(g.teams)].sort(),
				users: [...new Set(g.users)].sort(),
				required: g.required
			}))
		})),
		superseded_by: [...new Set(s.superseded_by)].sort(),
		distinct_approvers: s.distinct_approvers === true
	});

/** Strict total order on approval flows: fewest total signatures, fewest steps, then canonical lex order. */
export const compareFlows = (a: Snapshot, b: Snapshot): number => {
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
	before: Schema.NullOr(Schema.Number)
}).pipe(Schema.encodeKeys({ model: 'collection' }));
export type Checkpoint = typeof Checkpoint.Type;
