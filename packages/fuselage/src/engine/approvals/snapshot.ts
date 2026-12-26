// What a request stores: its flow with the engine's signer and read-plan bookkeeping, and its held rows' checkpoints.
import { Schema } from 'effect';
import { canonical, type Catalog } from '@norbital-ai/store';
import {
	ApprovalSnapshot,
	type ApprovalGate,
	type ApprovalRoute,
	type ApprovalStep,
	type RouteGate,
	type RouteStep
} from '../../protocol/approval-flow.ts';
import type { Json } from '../../decl/values.ts';
import type { RowData } from '../contracts.ts';
import { storedField } from '../db/stored.ts';
import { StoredReadGuards } from './read-guards.ts';

const PriorStepSigners = Schema.Struct({
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	signers: Schema.Array(Schema.String)
});

/** Only the native database route decoder accepts stored read plans & signer tracking; an authored flow never carries them. */
export const StoredSnapshot = Schema.Struct({
	...ApprovalSnapshot.fields,
	__fuselageReadGuards: Schema.optionalKey(StoredReadGuards),
	__fuselageGateSigners: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
	__fuselagePriorSigners: Schema.optionalKey(Schema.Array(PriorStepSigners))
});
export type StoredSnapshot = typeof StoredSnapshot.Type;

/** A step's gates: `all` of them, or the one gate it is (sql.ts `gates_sql` reads the same off a stored step). */
export function stepGates(step: ApprovalStep): readonly ApprovalGate[];
export function stepGates(step: RouteStep): readonly RouteGate[];
export function stepGates(step: RouteStep): readonly RouteGate[] {
	if ('all' in step) return step.all;
	const { name: _, ...gate } = step;
	return [gate];
}

/** Total signatures required across all steps and gates of `flow`. */
export const totalSignatures = (flow: ApprovalRoute): number =>
	flow.steps.reduce(
		(sum, step) =>
			sum + stepGates(step).reduce((signatures, gate) => signatures + gate.required, 0),
		0
	);

/** Canonical collision-free serialization key for deterministic lattice tie-breaking (`compareFlows`). */
const flowKey = (flow: ApprovalRoute): string =>
	canonical({
		steps: flow.steps.map((step) => ({ name: step.name, gates: stepGates(step) })),
		superseded_by: flow.superseded_by,
		distinct_approvers: flow.distinct_approvers === true
	});

/** Strict total order on approval flows: fewest total signatures, fewest steps, then canonical lex order. */
export const compareFlows = (a: ApprovalRoute, b: ApprovalRoute): number => {
	const signatures = totalSignatures(a) - totalSignatures(b);
	if (signatures !== 0) return signatures;
	const steps = a.steps.length - b.steps.length;
	if (steps !== 0) return steps;
	const ka = flowKey(a),
		kb = flowKey(b);
	return ka < kb ? -1 : ka > kb ? 1 : 0;
};

// Stored records keep `collection` for the audit trigger; decoded checkpoints use the engine's `model`.
export const Checkpoint = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	op: Schema.Literals(['create', 'update', 'delete']),
	before: Schema.NullOr(Schema.Number),
	/** The act wrote it without naming it (a callback's `with`, a nested child): its verdict was not asked about it. */
	unnamed: Schema.optionalKey(Schema.Literal(true)),
	/** Set when an inbound remote sync advanced `o` while this request stayed open. */
	rebased: Schema.optionalKey(Schema.Literal(true)),
	o: Schema.optionalKey(Schema.NullOr(Schema.Json))
}).pipe(Schema.encodeKeys({ model: 'collection' }));
export type Checkpoint = typeof Checkpoint.Type;

/** Converts a rebased checkpoint's stored Postgres JSONB image (`o`) into logical wire fields. */
export const rebasedRow = (cat: Catalog, model: string, o: RowData): RowData => {
	const out: Record<string, Json> = {};
	for (const [name, field] of cat.models.get(model)?.fields ?? []) {
		if (field.computed || name.includes('.')) continue;
		const value = storedField(field, o);
		if (value !== undefined) out[name] = value;
	}
	return out;
};
