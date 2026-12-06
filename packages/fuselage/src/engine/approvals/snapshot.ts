import { Schema } from 'effect';
import { canonical } from '@norbital-ai/store';
import { StoredReadGuards } from './read-guards.ts';

import {
	ApprovalSnapshot as Snapshot,
	type GateSnapshot,
	type StepSnapshot
} from '../../protocol/shell-schemas.ts';
export { Snapshot, type GateSnapshot, type StepSnapshot };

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
	before: Schema.NullOr(Schema.Number),
	o: Schema.optionalKey(Schema.NullOr(Schema.Json))
}).pipe(Schema.encodeKeys({ model: 'collection' }));
export type Checkpoint = typeof Checkpoint.Type;
