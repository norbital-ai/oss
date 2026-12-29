// Authoritative Effect Schemas for `fuselage verify --json`, shared by `@norbital-ai/fuselage-cli` and hosts
// (Colony Foundry `studio-verify.ts`). Discriminated `SpecOutcome` makes illegal states (e.g. `ok: true` with an error)
// unrepresentable at both compile time and wire decoding time.
import { Schema } from 'effect';
import { Diagnostic } from './diagnostic.ts';

/** One state transition step in a TLC / model-checker counterexample trace. */
export const TraceStepSchema = Schema.Struct({
	stateNumber: Schema.Number,
	action: Schema.String,
	assignments: Schema.Record(Schema.String, Schema.String)
});
/** Runtime type of `TraceStepSchema`. */
export type TraceStep = typeof TraceStepSchema.Type;

/** Structured invariant or deadlock violation with shortest counterexample trace. */
export const VerificationViolationSchema = Schema.Struct({
	invariant: Schema.String,
	summary: Schema.String,
	trace: Schema.Array(TraceStepSchema)
});
/** Runtime type of `VerificationViolationSchema`. */
export type VerificationViolation = typeof VerificationViolationSchema.Type;

const specBaseFields = {
	spec: Schema.String,
	statesGenerated: Schema.Number,
	distinctStates: Schema.Number,
	depth: Schema.Number,
	durationMs: Schema.Number
};

/** Matches workspace verification specs in the colocated `verify` compiler role under `src/service/`. */
const VERIFY_SPEC_PATH =
	/^src\/service\/(?:(?:[a-z][a-z0-9_]*\/)+\+(?:[a-z][a-z0-9_]*\.)?|\+[a-z][a-z0-9_]*\.)verify\.tla\.ts$/;

/** Matches workspace pure isomorphic service modules (`+service.ts` under `src/service/`). */
const SERVICE_PATH = /^src\/service\/(?:[a-z][a-z0-9_]*\/)+\+service\.ts$/;

/** Whether a workspace-relative path belongs to the `verify` compiler role. */
export const isVerifySpecPath = (path: string): boolean => VERIFY_SPEC_PATH.test(path);

/** Whether a workspace-relative path belongs to the `service` compiler role. */
export const isServicePath = (path: string): boolean => SERVICE_PATH.test(path);

/** Discriminated result of formally verifying one colocated `verify`-role specification. */
export const SpecOutcomeSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal('passed'),
		ok: Schema.Literal(true),
		...specBaseFields
	}),
	Schema.Struct({
		kind: Schema.Literal('violated'),
		ok: Schema.Literal(false),
		...specBaseFields,
		violation: VerificationViolationSchema
	}),
	Schema.Struct({
		kind: Schema.Literal('error'),
		ok: Schema.Literal(false),
		...specBaseFields,
		error: Schema.String
	})
]);
/** Runtime type of `SpecOutcomeSchema`. */
export type SpecOutcome = typeof SpecOutcomeSchema.Type;

/** Outcome of a single universal law verified against a compiled `EngineManifest`. */
export const ManifestLawCheckSchema = Schema.Struct({
	law: Schema.Literals(['state-reachability', 'policy-liveness', 'trigger-termination']),
	model: Schema.optionalKey(Schema.String),
	ok: Schema.Boolean,
	detail: Schema.String
});
/** Runtime type of `ManifestLawCheckSchema`. */
export type ManifestLawCheck = typeof ManifestLawCheckSchema.Type;

/** Aggregated result of auto-synthesized manifest verification and Mermaid diagrams. */
export const ManifestVerifyReportSchema = Schema.Struct({
	ok: Schema.Boolean,
	laws: Schema.Array(ManifestLawCheckSchema),
	errors: Schema.Array(Diagnostic),
	warnings: Schema.Array(Diagnostic),
	mermaid: Schema.Record(Schema.String, Schema.String)
});
/** Runtime type of `ManifestVerifyReportSchema`. */
export type ManifestVerifyReport = typeof ManifestVerifyReportSchema.Type;

/** Full structured JSON report emitted by `fuselage verify --json` and decoded by Foundry. */
export const VerifyReportSchema = Schema.Struct({
	ok: Schema.Boolean,
	backend: Schema.String,
	manifest: Schema.optionalKey(ManifestVerifyReportSchema),
	specs: Schema.Array(SpecOutcomeSchema),
	errors: Schema.Array(Diagnostic),
	warnings: Schema.Array(Diagnostic),
	durationMs: Schema.Number
});
/** Runtime type of `VerifyReportSchema`. */
export type VerifyReport = typeof VerifyReportSchema.Type;

/** JSON string decoder/encoder for `VerifyReportSchema`. */
export const VerifyReportJson = Schema.fromJsonString(VerifyReportSchema);
