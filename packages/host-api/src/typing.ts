// The typing port: the host's TypeScript 7 checks Norbius's scripts and private modules before they run, and says what a
// type of the workspace's is.

/** One static diagnostic produced by checking a Code Mode script or private module graph. */
export type ScriptDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly line: number;
	readonly column: number;
	readonly message: string;
	/** The workspace names the failing `tools.<method>(…)` call referenced (model, automation, sync, MCP tool). */
	readonly names?: readonly string[];
	/**
	 * Where in a tool's input a complaint left in the compiler's words stands, so the caller can say what goes there: the
	 * tool, then each key, `['read', 'request', 'orders', 'limit']`.
	 */
	readonly at?: readonly string[];
};

/** Input to `TypingPort.check_script`: either an inline Code Mode script or a private `.ts` module graph. */
export type ScriptCheckInput = {
	/** Inline TypeScript body (empty when checking `moduleFiles`). */
	readonly code: string;
	/** Virtual `.d.ts` declarations for this actor's `CodeModeTools<Scope>`, `inputs` or private module globals. */
	readonly scopeDts: string;
	/** Whether `http(...)` is granted in this inline script. */
	readonly http: boolean;
	/** When `false`, multiple mutating tool calls in one script fail lint so permission pauses stay atomic. */
	readonly allowMultiMutation?: boolean;
	/** Named `@input:` heredoc blocks declared on the `inputs` global. */
	readonly inputNames?: readonly string[];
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
 * backs it with the one script checker (`makeScriptChecker` of `@norbital-ai/host-api/node`).
 */
export type TypingPort = {
	readonly check_script: (input: ScriptCheckInput, signal?: AbortSignal) => Promise<ScriptCheckResult>;
	readonly describe_types: (
		input: TypeDescribeInput,
		signal?: AbortSignal
	) => Promise<readonly DescribedType[]>;
};
