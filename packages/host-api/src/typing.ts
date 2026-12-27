// The typing port: the host's TypeScript 7 checks Norbius's scripts and private modules before they run, and says what a
// type of the workspace's is.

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
export type ScriptDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly line: number;
	readonly column: number;
	readonly message: string;
};

/** Input to `TypingPort.check_script`: either an inline Code Mode script or a private `.ts` module graph. */
export type ScriptCheckInput = {
	/** Inline TypeScript body (empty when checking `moduleFiles`). */
	readonly code: string;
	/** Virtual `.d.ts` declarations for this actor's `CodeModeTools<Scope>`, `inputs` or private module globals. */
	readonly scopeDts: string;
	/** Named `@input:` heredoc blocks declared on the `inputs` global. */
	readonly inputNames?: readonly string[];
	/** The type of the value an inline script was given as `input`, beside the scope's `CodeModeInput`. */
	readonly inputType?: string;
	/** Private `.ts` module files (`[name, source]`) to check as a module graph instead of wrapping an inline script. */
	readonly moduleFiles?: readonly (readonly [string, string])[];
	/** The names index written from the manifest, for a workspace whose release carries none. */
	readonly fallbackNames?: string;
};

/** Outcome of `TypingPort.check_script`: stripped ES2024 JavaScript + warnings, or static diagnostics. */
export type ScriptCheckResult =
	| { readonly ok: true; readonly js: string; readonly warnings: readonly ScriptDiagnostic[] }
	| { readonly ok: false; readonly diagnostics: readonly ScriptDiagnostic[] };

/** Input to `TypingPort.describe_types`: resolve one or more TypeScript type expressions under `preamble`. */
export type TypeDescribeInput = {
	/** Virtual `.d.ts` / import preamble (actor-scoped `CodeModeTools<Scope>` and `@norbital-ai/fuselage` imports). */
	readonly preamble: string;
	/** TypeScript type expressions to evaluate (e.g. `"Row<'orders'>"`, `"CodeModeActInput<'orders.create'>"`). */
	readonly expressions: readonly string[];
	/** The names index written from the manifest, for a workspace whose release carries none. */
	readonly fallbackNames?: string;
};

/** One resolved type expression from `TypingPort.describe_types`. */
export type DescribedType =
	| { readonly ok: true; readonly type: string; readonly docs: string }
	| { readonly ok: false; readonly error: string };

/**
 * The typing port handed to a Fuselage release (`HostPorts.typing`). Every host (Colony, `fuselage-server`, the test kit)
 * backs it with its type service (`typesClient` of `@norbital-ai/host-api/node`).
 */
export type TypingPort = {
	readonly check_script: (input: ScriptCheckInput, signal?: AbortSignal) => Promise<ScriptCheckResult>;
	readonly describe_types: (
		input: TypeDescribeInput,
		signal?: AbortSignal
	) => Promise<readonly DescribedType[]>;
};
