// The typing port: the host's type service checks Norbius's scripts and private modules before they run, and says what a
// type of the workspace's is.
import { Schema } from 'effect';

/**
 * How TypeScript checks a workspace: the `.norbital/tsconfig.json` its source extends, and every script of Norbius's. One
 * set, so that a call is right in a script exactly where it is right on a page or in an automation.
 */
export const COMPILER_OPTIONS = {
	target: 'ES2024',
	module: 'ESNext',
	moduleResolution: 'bundler',
	strict: true,
	exactOptionalPropertyTypes: true,
	noUncheckedIndexedAccess: true,
	skipLibCheck: true,
	noEmit: true
} as const;

/** The index of a workspace's names: a built release has it, and whoever asks about types; no working folder does. */
export const NAMES_INDEX = '.norbital/names.ts';

/** One static diagnostic produced by checking a Code Mode script or private module graph. */
export const ScriptDiagnostic = Schema.Struct({
	code: Schema.String,
	severity: Schema.Literals(['error', 'warning']),
	line: Schema.Number,
	column: Schema.Number,
	message: Schema.String
});
export type ScriptDiagnostic = typeof ScriptDiagnostic.Type;

/** Input to `TypingPort.check_script`: either an inline Code Mode script or a private `.ts` module graph. */
export const ScriptCheckInput = Schema.Struct({
	/** Inline TypeScript body (empty when checking `moduleFiles`). */
	code: Schema.String,
	/** Virtual `.d.ts` declarations for this actor's `CodeModeTools<Scope>`, `inputs` or private module globals. */
	scopeDts: Schema.String,
	/** Named `@input:` heredoc blocks declared on the `inputs` global. */
	inputNames: Schema.optionalKey(Schema.Array(Schema.String)),
	/** The type of the value an inline script was given as `input`, beside the scope's `CodeModeInput`. */
	inputType: Schema.optionalKey(Schema.String),
	/** Private `.ts` module files (`[name, source]`) to check as a module graph instead of wrapping an inline script. */
	moduleFiles: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String])))
});
export type ScriptCheckInput = typeof ScriptCheckInput.Type;

/** Outcome of `TypingPort.check_script`: stripped ES2024 JavaScript + warnings, or static diagnostics. */
export const ScriptCheckResult = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		js: Schema.String,
		warnings: Schema.Array(ScriptDiagnostic)
	}),
	Schema.Struct({ ok: Schema.Literal(false), diagnostics: Schema.Array(ScriptDiagnostic) })
]);
export type ScriptCheckResult = typeof ScriptCheckResult.Type;

/** Input to `TypingPort.describe_types`: resolve one or more TypeScript type expressions under `preamble`. */
export const TypeDescribeInput = Schema.Struct({
	/** Virtual `.d.ts` / import preamble (actor-scoped `CodeModeTools<Scope>` and `@norbital-ai/fuselage` imports). */
	preamble: Schema.String,
	/** TypeScript type expressions to evaluate (e.g. `"Row<'orders'>"`, `"CodeModeActInput<'orders.create'>"`). */
	expressions: Schema.Array(Schema.String)
});
export type TypeDescribeInput = typeof TypeDescribeInput.Type;

/** One resolved type expression from `TypingPort.describe_types`. */
export const DescribedType = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), type: Schema.String, docs: Schema.String }),
	Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })
]);
export type DescribedType = typeof DescribedType.Type;

/**
 * The typing port handed to a Fuselage release (`HostPorts.typing`). Every host (Colony, `fuselage-server`, the test kit)
 * backs it with its type service (`typesClient` of `@norbital-ai/host-api/node`).
 */
export type TypingPort = {
	readonly check_script: (
		input: ScriptCheckInput,
		signal?: AbortSignal
	) => Promise<ScriptCheckResult>;
	readonly describe_types: (
		input: TypeDescribeInput,
		signal?: AbortSignal
	) => Promise<readonly DescribedType[]>;
};
