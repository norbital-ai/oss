// `@norbital-ai/fuselage-cli/verify`: formal verification primitives, AST spec linter, manifest law checks,
// and pluggable verification backends for Fuselage workspaces.
export {
	DEFAULT_BOUNDS,
	VerificationBounds,
	formatCounterexampleTrace,
	makeTlaTsBackend,
	parseTlcOutput,
	resolveTlaBin,
	type SpecOutcome,
	type TraceStep,
	type VerificationBackend,
	type VerificationViolation
} from './backend.ts';
export {
	verifyManifest,
	type ManifestLawCheck,
	type ManifestVerifyReport
} from './manifest-spec.ts';
export {
	ALLOWED_PURE_PACKAGES,
	lintPureKernel,
	lintServiceVerifyCoverage,
	lintVerifySpec,
	scanNondeterminism,
	type LintVerifySpecOptions
} from './spec-lint.ts';
export {
	collectVerifySpecs,
	describePlatformTlaSpecs,
	type PlatformTlaSpec,
	type PlatformTlaSpecsOptions,
	type PlatformTlaSuiteApi
} from './platform-runner.ts';
export {
	describePlatformSqlCases,
	type PlatformSqlCasesOptions,
	type SqlCase
} from './sql-runner.ts';
