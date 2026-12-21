// Code Mode's pure core: permission-scope derivation, compact actor-scoped `CodeModeTools<Scope>` `.d.ts`
// emission (referencing `@norbital-ai/fuselage`'s real editor types — zero shadow `.d.ts`, zero `any`, zero `unknown`),
// `codeModeApi`, pre-code type expression helpers, and post-execution result lint.
import type { ScriptCheckResult, ScriptDiagnostic } from '@norbital-ai/host-api';
import type { Kind } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import { automation_fields } from '../../decl/runtime/automation-input.ts';
import { sessionScoped } from '../../protocol/schema.ts';
import { layered, type EngineManifest } from '../manifest.ts';
import { isObj } from './json.ts';
import type { AgentTool } from './tools/types.ts';

/** Script methods that write (the no-mutation-in-loop lint rule): record writes, automation starts, decisions, settings, syncs. */
export const MUTATING_SDK_METHODS: ReadonlySet<string> = new Set([
	'act',
	'run',
	'decide',
	'settings',
	'sync'
]);

export const FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set([
	'require',
	'process',
	'fetch',
	'setTimeout',
	'setInterval',
	'setImmediate',
	'eval',
	'Function',
	'Buffer',
	'__dirname',
	'__filename'
]);

export type CodeModeDiagnostic = ScriptDiagnostic;
export type CodeModeScriptLintResult = ScriptCheckResult;

export type ResultLintDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly path?: string;
	readonly message: string;
};

// ── Permission scopes ──

/**
 * Derives the atomic permission-nature scopes required by a confirmable call.
 * Multi-callable `act` calls split into one atomic scope per callable (`act:a.create`, `act:b.update`)
 * so granting a compound batch also authorizes its individual callables later without leaking unrelated ones.
 */
export function permissionScopesOf(name: string, input: Json): readonly string[] {
	if (name === 'act' && isObj(input) && isObj(input['acts'])) {
		const callables = [...new Set(Object.keys(input['acts']))].sort();
		if (callables.length > 0) return callables.map((c) => `act:${c}`);
	}
	if (name === 'run' && isObj(input) && typeof input['automation'] === 'string') {
		return [`run:${input['automation']}`];
	}
	if (name === 'decide' && isObj(input) && typeof input['decision'] === 'string') {
		return [`decide:${input['decision']}`];
	}
	if (name === 'http' || (name === 'run_js' && isObj(input) && input['http'] === 'send')) {
		return ['http:send'];
	}
	if (name === 'settings' && isObj(input) && typeof input['op'] === 'string') return [`settings:${input['op']}`];
	if (name.startsWith('mcp__')) {
		const parts = name.split('__');
		if (parts.length >= 2 && parts[1]) return [`mcp:${parts[1]}`];
	}
	return [`tool:${name}`];
}

/** Derives a compact display/storage scope key for a confirmable call. */
export function permissionScopeOf(name: string, input: Json): string {
	const scopes = permissionScopesOf(name, input);
	if (scopes.length > 1 && scopes.every((s) => s.startsWith('act:'))) {
		return `act:${scopes.map((s) => s.slice(4)).join(',')}`;
	}
	return scopes[0] ?? `tool:${name}`;
}

/**
 * The atomic scope keys a session grant ("allow similar") of a stored scope string covers, a compound
 * `act:a.create,b.update` split. A scope `sessionScoped` refuses covers none: the person confirms each such call.
 */
export function expandPermissionScope(scope: string): readonly string[] {
	if (!sessionScoped(scope)) return [];
	if (scope.startsWith('act:')) {
		const parts = scope
			.slice(4)
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s !== '');
		if (parts.length > 0) return parts.map((c) => `act:${c}`);
	}
	return [scope];
}

/** True iff every atomic scope required by `(name, input)` is present in `granted`. */
export function scopeMatches(granted: ReadonlySet<string>, name: string, input: Json): boolean {
	if (granted.size === 0) return false;
	return permissionScopesOf(name, input).every((s) => granted.has(s));
}

// ── Ledgers ──

const LEDGERS: readonly {
	readonly name: '$runs' | '$approvals' | '$logs' | '$audit';
	readonly description: string;
}[] = [
	{ name: '$runs', description: '{ id?, automation?, status?, cause?, since?, until?, limit?, after? }' },
	{ name: '$approvals', description: '{ model, ids, all } (no limit or after)' },
	{ name: '$logs', description: '{ level?, text?, by?, person?, automation?, envoy?, connection?, run?, conversation?, since?, until?, limit?, after? } (person, envoy and connection by row id; `level` and worse)' },
	{ name: '$audit', description: '{ id?, text?, actor_id?, category?, action?, status?, model?, record?, run?, since?, until?, limit?, after? }' }
];

/** The ledger specs granted to this turn (in fixed order); `names` undefined means all four (fixed tool catalogue). */
export const boundLedgers = (names?: readonly string[]) =>
	names === undefined ? LEDGERS : LEDGERS.filter((ledger) => names.includes(ledger.name));

// ── JSON Schema → strict TS (for host/MCP tools only; uses Json, NEVER any/unknown) ──

function safeKeyOf(name: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/** Converts a JSON Schema object into a strict TypeScript type string using `Json` (never `any` or `unknown`). */
export function jsonSchemaToTs(schema: Json | undefined, depth = 0): string {
	if (!isObj(schema) || depth > 5) return '__Json';
	if (Array.isArray(schema['enum'])) {
		return schema['enum'].map((v) => JSON.stringify(v)).join(' | ') || 'never';
	}
	if ('const' in schema) return JSON.stringify(schema['const']);
	if (Array.isArray(schema['anyOf'])) {
		const parts = schema['anyOf'].map((s) => jsonSchemaToTs(s, depth + 1));
		return [...new Set(parts)].join(' | ') || '__Json';
	}
	if (Array.isArray(schema['oneOf'])) {
		const parts = schema['oneOf'].map((s) => jsonSchemaToTs(s, depth + 1));
		return [...new Set(parts)].join(' | ') || '__Json';
	}
	const t = schema['type'];
	if (Array.isArray(t)) {
		return t.map((one) => jsonSchemaToTs({ ...schema, type: one }, depth + 1)).join(' | ');
	}
	switch (t) {
		case 'string':
			return 'string';
		case 'number':
		case 'integer':
			return 'number';
		case 'boolean':
			return 'boolean';
		case 'null':
			return 'null';
		case 'array': {
			if (Array.isArray(schema['prefixItems'])) {
				const tuple = schema['prefixItems'].map((item) => jsonSchemaToTs(item, depth + 1));
				return `[${tuple.join(', ')}]`;
			}
			const item = jsonSchemaToTs(schema['items'], depth + 1);
			return `readonly (${item})[]`;
		}
		case 'object': {
			const props = isObj(schema['properties']) ? schema['properties'] : undefined;
			const required = new Set(
				Array.isArray(schema['required'])
					? schema['required'].filter((x): x is string => typeof x === 'string')
					: []
			);
			const entries: string[] = [];
			if (props !== undefined) {
				for (const [k, v] of Object.entries(props)) {
					const opt = required.has(k) ? '' : '?';
					entries.push(`readonly ${safeKeyOf(k)}${opt}: ${jsonSchemaToTs(v, depth + 1)}`);
				}
			}
			const additional = schema['additionalProperties'];
			if (additional === true) {
				entries.push('readonly [key: string]: __Json | undefined');
			} else if (isObj(additional)) {
				entries.push(`readonly [key: string]: ${jsonSchemaToTs(additional, depth + 1)} | undefined`);
			}
			return entries.length === 0 ? '{ readonly [key: string]: __Json }' : `{ ${entries.join('; ')} }`;
		}
		default:
			return '__Json';
	}
}

const OPTIONAL_ONLY_INPUT = (schema: Json | undefined): boolean =>
	!isObj(schema) || !Array.isArray(schema['required']) || schema['required'].length === 0;

/** The actor's access to the workspace, used to build the minimal literal `CodeModeScope` type. */
export type WorkspaceScope = {
	readonly outputs: (model: string) => readonly string[];
	readonly writable: (model: string, verb: 'create' | 'update') => ReadonlySet<string>;
	readonly writableAt?: (model: string, verb: 'create' | 'update', path: string) => ReadonlySet<string>;
	readonly acts: ReadonlySet<string>;
	readonly automations: ReadonlySet<string>;
	readonly syncs: ReadonlySet<string>;
	readonly syncModes?: ReadonlyMap<string, readonly ('import' | 'template' | 'export')[]>;
	readonly admin?: boolean;
	readonly settings?: 'none' | 'own' | 'workspace';
};

type DeclaredTool = Pick<AgentTool, 'name' | 'description' | 'input' | 'output'>;

const NATIVE_SCRIPT_TOOLS = new Set([
	'read',
	'act',
	'run',
	'sync',
	'decide',
	'settings',
	'read_file',
	'read_output',
	'document',
	'download',
	'history',
	'memory',
	'read_messages',
	'geocode'
]);

const unionLiterals = (items: readonly string[]): string =>
	items.length === 0 ? 'never' : [...new Set(items)].sort().map((s) => JSON.stringify(s)).join(' | ');

const byName = <T extends { readonly name: string }>(items: readonly T[]): T[] =>
	[...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/**
 * Emits the minimal actor-scoped `CodeModeScope` literal type + `CodeModeTools` + `tools` declaration,
 * referencing `@norbital-ai/fuselage`'s real editor types directly. Zero shadow field/where/act types,
 * zero `any`, zero `unknown`.
 *
 * - `target: 'global'` (default, for `.norbital/code-mode-scope.d.ts` in `check_script`): wraps in
 *   `declare global { ... }` so top-level `import type` keeps it a valid module while exposing `tools`,
 *   `http`, `CodeModeInput` and isolate globals to `.norbital/code-mode-script.ts`.
 * - `target: 'module'` (for `.norbital/lang-probe.ts` in `describe_types` / `workspace_lang`): keeps
 *   declarations module-local without redeclaring DOM/Node globals.
 */
export function buildCodeModeScopeDts(
	manifest: EngineManifest | undefined,
	scope: WorkspaceScope | undefined,
	tools: readonly DeclaredTool[],
	options: {
		readonly http: boolean;
		readonly files?: boolean;
		readonly ledgers?: readonly string[];
		readonly includeGlobals?: boolean;
		readonly target?: 'global' | 'module';
	}
): string {
	const sorted = byName(tools);
	const toolNames = sorted.map((t) => t.name);
	const nativeNames = toolNames.filter((n) => NATIVE_SCRIPT_TOOLS.has(n));
	const extraTools = sorted.filter((t) => !NATIVE_SCRIPT_TOOLS.has(t.name));
	const ledgers = boundLedgers(options.ledgers).map((l) => l.name);
	const isGlobal = (options.target ?? 'global') === 'global';
	const kw = isGlobal ? '' : 'declare ';

	const extraDecls = extraTools.map((t) => {
		const paramType = jsonSchemaToTs(t.input);
		const opt = OPTIONAL_ONLY_INPUT(t.input) ? '?' : '';
		const retType = t.output === undefined ? '__Json' : jsonSchemaToTs(t.output);
		return `  readonly ${safeKeyOf(t.name)}: (input${opt}: ${paramType}) => Promise<${retType}>;`;
	});

	const globalsBlock = isGlobal && options.includeGlobals !== false ? SCRIPT_GLOBAL_MEMBERS : '';
	const httpBlock = options.http
		? `${kw}function http(request: __CodeModeHttpRequest): Promise<__CodeModeHttpResponse>;`
		: '';
	const inputBlock = `type CodeModeInput = __CodeModeScriptInput<${options.files === true ? 'true' : 'false'}>;`;

	const wrap = (importLine: string, members: readonly string[]): string => {
		const body = members.filter(Boolean).join('\n');
		return isGlobal
			? `${importLine}\nexport {};\ndeclare global {\n${body}\n}`
			: `${importLine}\n${body}`;
	};

	// When no manifest/scope is supplied (e.g. `ai.infer` custom read-only tools), type every offered tool directly from its JSON schema.
	if (manifest === undefined || scope === undefined) {
		const allDecls = sorted.map((t) => {
			const paramType = jsonSchemaToTs(t.input);
			const opt = OPTIONAL_ONLY_INPUT(t.input) ? '?' : '';
			const retType = t.output === undefined ? '__Json' : jsonSchemaToTs(t.output);
			return `  readonly ${safeKeyOf(t.name)}: (input${opt}: ${paramType}) => Promise<${retType}>;`;
		});
		return wrap(
			"import type { CodeModeHttpRequest as __CodeModeHttpRequest, CodeModeHttpResponse as __CodeModeHttpResponse, CodeModeScriptInput as __CodeModeScriptInput, Json as __Json } from '@norbital-ai/fuselage';",
			[
				'interface CodeModeTools {',
				...allDecls,
				'}',
				`${kw}const tools: CodeModeTools;`,
				`${kw}function tool<K extends keyof CodeModeTools>(name: K, input?: __Json): Promise<__Json>;`,
				httpBlock,
				inputBlock,
				globalsBlock
			]
		);
	}

	const all = layered(manifest);
	const modelNames = Object.keys(all.models).sort();

	// 1. Readable models -> allowed output literal union
	const readEntries: string[] = [];
	for (const model of modelNames) {
		const outs = scope.outputs(model);
		if (outs.length === 0) continue;
		readEntries.push(`    readonly ${safeKeyOf(model)}: ${unionLiterals(outs)};`);
	}

	// 2. Writable callables -> 'all' | true | { [path]: column union }
	const actEntries: string[] = [];
	for (const callable of [...scope.acts].sort()) {
		const dot = callable.lastIndexOf('.');
		if (dot <= 0) continue;
		const model = callable.slice(0, dot);
		const verb = callable.slice(dot + 1);
		if (all.models[model] === undefined) continue;
		if (verb === 'delete') {
			actEntries.push(`    readonly ${JSON.stringify(callable)}: true;`);
			continue;
		}
		if (verb !== 'create' && verb !== 'update' && verb !== 'import') continue;
		const effectiveVerb = verb === 'import' ? 'create' : verb;
		const declaredCols = all.exposures[model]?.[effectiveVerb]?.columns ?? {};
		if (scope.admin === true) {
			actEntries.push(`    readonly ${JSON.stringify(callable)}: 'all';`);
			continue;
		}
		const pathEntries: string[] = [];
		let matchesAll = true;
		for (const [path, cols] of Object.entries(declaredCols)) {
			const allowedSet =
				scope.writableAt !== undefined
					? scope.writableAt(model, effectiveVerb, path)
					: path === model
						? scope.writable(model, effectiveVerb)
						: new Set(cols);
			const allowed = cols.filter((c) => allowedSet.has(c));
			if (allowed.length !== cols.length) matchesAll = false;
			if (allowed.length > 0) {
				pathEntries.push(`readonly ${JSON.stringify(path)}: ${unionLiterals(allowed)}`);
			}
		}
		if (matchesAll && pathEntries.length === Object.keys(declaredCols).length) {
			actEntries.push(`    readonly ${JSON.stringify(callable)}: 'all';`);
		} else {
			actEntries.push(`    readonly ${JSON.stringify(callable)}: { ${pathEntries.join('; ')} };`);
		}
	}

	// 3. Permitted automations (excluding agent: 'never')
	const allowedAutomations = [...scope.automations]
		.filter((name) => manifest.automations[name] !== undefined && manifest.automations[name]?.agent !== 'never')
		.sort();

	// 4. Permitted file syncs -> model -> sync -> allowed mode union
	const syncsByModel = new Map<string, [string, readonly ('import' | 'template' | 'export')[]][]>();
	for (const full of [...scope.syncs].sort()) {
		const dot = full.indexOf('.');
		if (dot <= 0) continue;
		const model = full.slice(0, dot),
			sync = full.slice(dot + 1);
		if (all.exposures[model]?.syncs?.[sync]?.with !== 'file') continue;
		const modes = scope.syncModes?.get(full) ?? (['import', 'template', 'export'] as const);
		if (modes.length === 0) continue;
		const list = syncsByModel.get(model) ?? [];
		list.push([sync, modes]);
		syncsByModel.set(model, list);
	}
	const syncEntries = [...syncsByModel.entries()]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(
			([model, list]) =>
				`    readonly ${safeKeyOf(model)}: { ${list
					.map(([sync, modes]) => `readonly ${safeKeyOf(sync)}: ${unionLiterals(modes)}`)
					.join('; ')} };`
		);

	const settingsLevel = scope.settings ?? (nativeNames.includes('settings') ? 'workspace' : 'none');

	return wrap(
		"import type { CodeModeHttpRequest as __CodeModeHttpRequest, CodeModeHttpResponse as __CodeModeHttpResponse, CodeModeScriptInput as __CodeModeScriptInput, CodeModeTools as __CodeModeTools, Json as __Json } from '@norbital-ai/fuselage';",
		[
			'type __CodeModeScope = {',
			`  readonly reads: ${readEntries.length === 0 ? '{}' : `{\n${readEntries.join('\n')}\n  }`};`,
			`  readonly acts: ${actEntries.length === 0 ? '{}' : `{\n${actEntries.join('\n')}\n  }`};`,
			`  readonly automations: ${unionLiterals(allowedAutomations)};`,
			`  readonly syncs: ${syncEntries.length === 0 ? '{}' : `{\n${syncEntries.join('\n')}\n  }`};`,
			`  readonly ledgers: ${unionLiterals(ledgers)};`,
			`  readonly settings: ${JSON.stringify(settingsLevel)};`,
			`  readonly tools: ${unionLiterals(nativeNames)};`,
			'};',
			`type __CodeModeExtraTools = ${extraDecls.length === 0 ? '{}' : `{\n${extraDecls.join('\n')}\n}`};`,
			'type CodeModeTools = __CodeModeTools<__CodeModeScope, __CodeModeExtraTools>;',
			`${kw}const tools: CodeModeTools;`,
			`${kw}function tool<K extends keyof CodeModeTools>(name: K, input?: __Json): Promise<__Json>;`,
			httpBlock,
			inputBlock,
			globalsBlock
		]
	);
}

/**
 * Builds the TS preamble for pre-code type queries (`describe_workspace({ names })` and `workspace_lang`):
 * exposes `@norbital-ai/fuselage`'s real editor types AND the module-local actor-scoped `tools: CodeModeTools`.
 */
export function buildTypeQueryPreamble(moduleScopeDts: string): string {
	return [
		"import type { ActInput, ActOutput, CodeModeActInput, CodeModeActs, CodeModeReadAnswer, CodeModeReadRequest, CodeModeRunInput, CodeModeSyncInput, CreateInput, ImportInput, InputOf, Names, OrderBy, QueryLayerWhere, QueryWhere, ReadAnswer, ReadRequest, Row, StartInput, StartOutput, StoredRow, UpdateInput, ValueOf, Where, WireStartInput } from '@norbital-ai/fuselage';",
		moduleScopeDts
	].join('\n');
}

const kindSignature = (kind: Kind): string => {
	const base = (() => {
		switch (kind.kind) {
			case 'text':
			case 'date':
			case 'instant':
			case 'time':
			case 'currency':
			case 'ref':
				return 'string';
			case 'int':
			case 'number':
			case 'count':
				return 'number';
			case 'bool':
				return 'boolean';
			case 'decimal':
			case 'money':
			case 'sum':
				return 'string | number';
			case 'enum':
				return kind.values.map((v) => JSON.stringify(v)).join(' | ') || 'never';
			case 'state':
				return Object.keys(kind.states).map((v) => JSON.stringify(v)).join(' | ') || 'never';
			case 'seq':
				return kind.pattern === undefined ? 'number' : 'string';
			case 'file':
				return 'FileRef';
			case 'period':
				return '{ from: string | null; to: string | null }';
			case 'point':
				return '{ lat: number; lng: number }';
			case 'vector':
				return 'number[]';
			case 'object':
				return `{ ${Object.entries(kind.fields)
					.map(([f, v]) => `${safeKeyOf(f)}${v.optional === true || v.default !== undefined ? '?' : ''}: ${kindSignature(v)}`)
					.join('; ')} }`;
			case 'record':
				return `Record<string, ${kindSignature(kind.of)}>`;
			case 'union':
				return 'arms' in kind
					? Object.entries(kind.arms)
							.map(
								([arm, fields]) =>
									`{ ${safeKeyOf(kind.by)}: ${JSON.stringify(arm)}${Object.entries(fields)
										.map(([f, v]) => `; ${safeKeyOf(f)}${v.optional === true || v.default !== undefined ? '?' : ''}: ${kindSignature(v)}`)
										.join('')} }`
							)
							.join(' | ')
					: 'Json';
			case 'json':
			case 'custom':
				return 'Json';
		}
	})();
	return kind.many === true ? `${base.includes('|') ? `(${base})` : base}[]` : base;
};

/** Compact one-line automation signatures for the catalogue index (pure manifest metadata, zero `any`). */
export function automationSignatures(
	manifest: EngineManifest,
	scope: Pick<WorkspaceScope, 'automations'>
): ReadonlyMap<string, string> {
	const out = new Map<string, string>();
	for (const [name, spec] of Object.entries(manifest.automations)) {
		if (!scope.automations.has(name) || spec.agent === 'never') continue;
		const fields = automation_fields(spec.input);
		const parts = Object.entries(fields).map(([field, kind]) => {
			const opt = kind.optional === true || kind.default !== undefined ? '?' : '';
			const sig = kindSignature(kind);
			const nullable = kind.optional === true && !sig.includes('null') ? `${sig} | null` : sig;
			return `${safeKeyOf(field)}${opt}: ${nullable}`;
		});
		out.set(name, parts.length === 0 ? `${name}()` : `${name}({ ${parts.join(', ')} })`);
	}
	return out;
}

/**
 * Resolves a workspace/tool name into the exact TypeScript expressions to evaluate in TS 7 for `describe_workspace`
 * or `run_js` error recovery (using `@norbital-ai/fuselage`'s real types + actor-scoped `CodeModeTools`).
 */
export function typeExpressionsForName(
	manifest: EngineManifest,
	scope: WorkspaceScope,
	tools: readonly DeclaredTool[],
	name: string
): readonly { readonly label: string; readonly expr: string }[] {
	const all = layered(manifest);

	// 1. Direct `tools` or `tools.<name>` query
	if (name === 'tools' || name === 'CodeModeTools') {
		return [{ label: 'tools', expr: 'typeof tools' }];
	}
	if (name.startsWith('tools.')) {
		const member = name.slice('tools.'.length);
		if (tools.some((t) => t.name === member)) {
			return [{ label: `tools.${member}`, expr: `CodeModeTools[${JSON.stringify(member)}]` }];
		}
		return [];
	}

	// 2. Explicit callable (`<model>.create` | `.update` | `.delete` | `.import`)
	const dot = name.lastIndexOf('.');
	if (dot > 0) {
		const model = name.slice(0, dot),
			suffix = name.slice(dot + 1);
		if (
			(suffix === 'create' || suffix === 'update' || suffix === 'delete' || suffix === 'import') &&
			scope.acts.has(name) &&
			all.models[model] !== undefined
		) {
			return [
				{
					label: `act.${name}`,
					expr: `NonNullable<CodeModeActs<__CodeModeScope>[${JSON.stringify(name)}]>`
				}
			];
		}
		if (
			(suffix === 'where' || suffix === 'read') &&
			all.models[model] !== undefined
		) {
			const outs = scope.outputs(model);
			if (outs.length > 0) {
				const primary = outs[0] ?? 'default';
				return [
					{
						label: `QueryWhere<${JSON.stringify(model)}${primary === 'default' ? '' : `, ${JSON.stringify(primary)}`}>`,
						expr: `QueryWhere<${JSON.stringify(model)}, ${JSON.stringify(primary)}>`
					}
				];
			}
		}
		// File sync (`<model>.<sync>`)
		if (scope.syncs.has(name) && all.exposures[model]?.syncs?.[suffix]?.with === 'file') {
			return [
				{
					label: `sync.${name}`,
					expr: `Extract<CodeModeSyncInput<__CodeModeScope>, { readonly model: ${JSON.stringify(model)}; readonly sync: ${JSON.stringify(suffix)} }>`
				}
			];
		}
	}

	// 3. Model name -> exact Row + permitted write inputs (create/update/import) + QueryWhere
	if (all.models[name] !== undefined) {
		const outs = scope.outputs(name);
		const exprs: { readonly label: string; readonly expr: string }[] = [];
		if (outs.length > 0) {
			const primary = outs[0] ?? 'default';
			exprs.push({ label: `Row<${JSON.stringify(name)}${primary === 'default' ? '' : `, ${JSON.stringify(primary)}`}>`, expr: `Row<${JSON.stringify(name)}, ${JSON.stringify(primary)}>` });
		}
		for (const verb of ['create', 'update', 'import', 'delete'] as const) {
			const callable = `${name}.${verb}`;
			if (scope.acts.has(callable)) {
				exprs.push({
					label: `act[${JSON.stringify(callable)}]`,
					expr: `NonNullable<CodeModeActs<__CodeModeScope>[${JSON.stringify(callable)}]>`
				});
			}
		}
		return exprs;
	}

	// 4. Automation name
	if (scope.automations.has(name) && manifest.automations[name] !== undefined && manifest.automations[name]?.agent !== 'never') {
		return [
			{
				label: `run.${name}`,
				expr: `Extract<CodeModeRunInput<__CodeModeScope>, { readonly automation: ${JSON.stringify(name)} }>`
			}
		];
	}

	// 5. Any offered script tool by bare name (e.g. `mcp__*`, `read_file`, `act`, `settings`)
	if (tools.some((t) => t.name === name)) {
		return [{ label: `tools.${name}`, expr: `CodeModeTools[${JSON.stringify(name)}]` }];
	}

	return [];
}

// ── System prompt API reference (zero `any`, zero `unknown`) ──

const PROMPT_SIGNATURES: Readonly<Record<string, string>> = {
	read: 'readonly read: <R>(input: { readonly request: CodeModeReadRequest<R> }) => Promise<CodeModeReadAnswer<R>>',
	act: 'readonly act: (input: { readonly acts: CodeModeActs; readonly key?: string } | { readonly input_file: string; readonly key?: string }) => Promise<CodeModeActResult>',
	run: 'readonly run: (input: CodeModeRunInput) => Promise<CodeModeRunResult>',
	sync: 'readonly sync: (input: CodeModeSyncInput) => Promise<CodeModeStarted>',
	decide: 'readonly decide: (input: { readonly request_id: string; readonly revision: number; readonly decision: "approve" | "reject" | "request_changes" | "withdraw"; readonly reason?: string }) => Promise<CodeModeDecideResult>',
	settings: 'readonly settings: (input: CodeModeSettingsInput) => Promise<CodeModeSettingsResult>',
	read_file: 'readonly read_file: (input: { readonly id: string; readonly path?: string; readonly offset?: number; readonly limit?: number; readonly text?: string; readonly image?: number; readonly page?: number; readonly crops?: readonly [number, number, number, number][]; readonly password?: string } | { readonly name: string }) => Promise<CodeModeReadFileAnswer>',
	read_output: 'readonly read_output: (input: { readonly call: string }) => Promise<string>',
	document: 'readonly document: (input: { readonly to: ConvertTarget; readonly name: string; readonly markdown: string; readonly page?: PaperSize; readonly landscape?: boolean }) => Promise<{ readonly files: readonly CodeModeFileRef[] }>',
	download: 'readonly download: (input: { readonly url: string }) => Promise<{ readonly saved: string; readonly mime: string; readonly bytes: number; readonly file: CodeModeFileRef }>',
	history: 'readonly history: (input: { readonly query: string; readonly scope?: "this" | "mine"; readonly limit?: number }) => Promise<CodeModeHistoryResult>',
	memory: 'readonly memory: (input: { readonly search?: string; readonly created?: { readonly from?: string; readonly to?: string }; readonly updated?: { readonly from?: string; readonly to?: string } } | { readonly save: readonly { readonly scope: "personal" | "workspace"; readonly title: string; readonly text: string }[] } | { readonly forget: readonly { readonly scope: "personal" | "workspace"; readonly title: string }[] }) => Promise<CodeModeMemoryHits | { readonly saved: number } | { readonly forgotten: number }>',
	read_messages: 'readonly read_messages: (input?: { readonly conversation?: string; readonly integration?: string; readonly sender?: string; readonly query?: string; readonly before?: number; readonly limit?: number }) => Promise<CodeModeMessagesResult>',
	geocode: 'readonly geocode: (input: { readonly query: string } | { readonly reverse: { readonly lat: number; readonly lng: number } }) => Promise<readonly CodeModeGeocodeHit[]>'
};

const HTTP_API = `/** Outbound HTTP when run_js grants http: true (GET/HEAD) or http: "send" (other methods, each asks the person). */
declare function http(request: { url: string; method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; text: string }>;`;

const SCRIPT_GLOBAL_MEMBERS = `const console: { log(...a: readonly (string | number | boolean | null | object | undefined)[]): void; warn(...a: readonly (string | number | boolean | null | object | undefined)[]): void; error(...a: readonly (string | number | boolean | null | object | undefined)[]): void; info(...a: readonly (string | number | boolean | null | object | undefined)[]): void };
const crypto: { randomUUID(): string };
class TextEncoder { encode(input?: string): Uint8Array; }
class TextDecoder { constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }); decode(input?: ArrayBufferView | ArrayBuffer, options?: { stream?: boolean }): string; }
class URL { constructor(url: string, base?: string | URL); href: string; origin: string; protocol: string; host: string; hostname: string; port: string; pathname: string; search: string; hash: string; readonly searchParams: URLSearchParams; toString(): string; }
class URLSearchParams { constructor(init?: string | readonly (readonly [string, string])[] | Record<string, string>); get(name: string): string | null; getAll(name: string): string[]; has(name: string): boolean; set(name: string, value: string): void; append(name: string, value: string): void; delete(name: string): void; toString(): string; [Symbol.iterator](): IterableIterator<[string, string]>; }
function atob(data: string): string;
function btoa(data: string): string;
function structuredClone<T>(value: T): T;`;

export const SCRIPT_GLOBALS = SCRIPT_GLOBAL_MEMBERS.split('\n')
	.map((line) => `declare ${line}`)
	.join('\n');

const comment = (text: string): string => {
	const lines = text
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '');
	if (lines.length === 0) return '';
	if (lines.length === 1) return `  /** ${lines[0]} */\n`;
	return `  /**\n${lines.map((l) => `   * ${l}`).join('\n')}\n   */\n`;
};

const promptSignature = (t: DeclaredTool): string => {
	const preset = PROMPT_SIGNATURES[t.name];
	if (preset !== undefined) return `  ${preset};`;
	const paramType = jsonSchemaToTs(t.input).replaceAll('__Json', 'Json');
	const opt = OPTIONAL_ONLY_INPUT(t.input) ? '?' : '';
	const retType = t.output === undefined ? 'Json' : jsonSchemaToTs(t.output).replaceAll('__Json', 'Json');
	return `  readonly ${safeKeyOf(t.name)}: (input${opt}: ${paramType}) => Promise<${retType}>;`;
};

/**
 * The Code Mode API shown in the system prompt: each script tool's strongly-typed signature under its description.
 * Zero `any`, zero `unknown`. Exact workspace shapes are queried pre-code via `describe_workspace` or `workspace_lang`.
 */
export function codeModeApi(
	tools: readonly DeclaredTool[],
	options: { readonly http: boolean; readonly ledgers?: readonly string[] }
): string {
	const methods = byName(tools).map((t) => `${comment(t.description)}${promptSignature(t)}`);
	return [
		'declare const tools: {',
		...methods,
		'};',
		options.http ? HTTP_API : ''
	]
		.filter(Boolean)
		.join('\n');
}

/** One script tool's fallback declaration when no TS 7 service is attached (e.g. `typing: off`). */
export const toolDeclaration = (t: DeclaredTool): string => promptSignature(t).trim();

// ── Result formatting & post-execution result lint ──

/** Formats a Code Mode success result 1-1 with OpenCode `CodeModeTool.formatResult`. */
export function formatCodeModeSuccess(input: {
	readonly value: Json;
	readonly warnings?: readonly { readonly code: string; readonly message: string }[];
	readonly logs?: readonly string[];
	readonly dropped?: number;
	readonly refused?: readonly Json[];
}): string {
	const valueText =
		typeof input.value === 'string'
			? input.value
			: (JSON.stringify(input.value) ?? String(input.value));
	const warningItems = [
		...(input.warnings ?? []).map((item) => `- [${item.code}] ${item.message}`),
		...(input.refused ?? []).map((item) => `- [RefusedFile] ${JSON.stringify(item)}`)
	];
	const warnings =
		warningItems.length > 0 ? `Warnings:\n${warningItems.join('\n')}` : undefined;
	const logLines = [...(input.logs ?? [])];
	if (input.dropped !== undefined && input.dropped > 0) {
		logLines.push(`[+${input.dropped} more log lines dropped]`);
	}
	const logs = logLines.length > 0 ? `Logs:\n${logLines.join('\n')}` : undefined;
	const value =
		input.value === null && (warnings !== undefined || logs !== undefined) ? undefined : valueText;
	return [value, warnings, logs].filter((part) => part !== undefined && part !== '').join('\n\n');
}

/** Formats a Code Mode failure message 1-1 with OpenCode `CodeModeTool.formatResult` + `failedCall`. */
export function formatCodeModeFailure(input: {
	readonly error: string;
	readonly trace?: readonly {
		readonly tool: string;
		readonly args?: string;
		readonly ok: boolean;
	}[];
	readonly logs?: readonly string[];
	readonly dropped?: number;
}): string {
	const trace = input.trace ?? [];
	const failed = trace.filter((call) => !call.ok);
	const failedLines: string[] = [];
	if (failed.length === 1 && trace.length >= 2) {
		const [call] = failed;
		if (call !== undefined) {
			const completed = trace.filter((entry) => entry.ok).length;
			failedLines.push('', `Failed call: ${call.tool}(${call.args ?? '{}'})`);
			if (completed > 0) {
				failedLines.push(
					`Other calls completed: ${completed}. A failed script doesn't undo them.`
				);
			}
		}
	}
	const message = [input.error, ...failedLines].join('\n').trim();
	const logLines = [...(input.logs ?? [])];
	if (input.dropped !== undefined && input.dropped > 0) {
		logLines.push(`[+${input.dropped} more log lines dropped]`);
	}
	const logs = logLines.length > 0 ? `Logs:\n${logLines.join('\n')}` : undefined;
	return [message, logs].filter((part) => part !== undefined && part !== '').join('\n\n');
}

/**
 * Lints the JSON value a Code Mode script returned: an empty answer with nothing else to show is an error; a
 * non-finite number (sent as `null`) and an error caught and returned inside the value are warnings. Its size is the
 * transcript's `bound`, never this lint's.
 */
export function lintCodeModeResult(
	value: Json,
	options: {
		readonly hasConsole?: boolean;
		readonly hasFiles?: boolean;
		readonly hasCalls?: boolean;
	} = {}
):
	| { readonly ok: true; readonly value: Json; readonly warnings: readonly ResultLintDiagnostic[] }
	| { readonly ok: false; readonly error: string; readonly diagnostics: readonly ResultLintDiagnostic[] } {
	const diagnostics: ResultLintDiagnostic[] = [];

	if (value === null && !options.hasConsole && !options.hasFiles && !options.hasCalls) {
		diagnostics.push({
			code: 'result/empty-return',
			severity: 'error',
			message: 'Script returned null/undefined with no output files or console output.'
		});
		return { ok: false, error: 'Result lint failed: script returned empty value.', diagnostics };
	}

	const walk = (node: Json, path: string, depth: number): Json => {
		if (depth > 8) return node;
		if (typeof node === 'number' && !Number.isFinite(node)) {
			diagnostics.push({
				code: 'result/non-finite-number',
				severity: 'warning',
				path,
				message: `Non-finite numeric value '${String(node)}' at ${path || 'root'}.`
			});
			return null;
		}
		if (typeof node === 'string') {
			if (node === 'NaN' || node === 'Infinity' || node === '-Infinity') {
				diagnostics.push({
					code: 'result/non-finite-number',
					severity: 'warning',
					path,
					message: `Non-finite numeric value '${node}' at ${path || 'root'}.`
				});
			}
			return node;
		}
		if (Array.isArray(node)) return node.map((item, idx) => walk(item, `${path}[${idx}]`, depth + 1));
		if (isObj(node)) {
			if (
				depth > 0 &&
				typeof node['error'] === 'string' &&
				!path.endsWith('errors') &&
				!path.includes('.errors[')
			) {
				diagnostics.push({
					code: 'result/nested-error',
					severity: 'warning',
					path,
					message: `Nested error at '${path}': ${node['error']}`
				});
			}
			const out: Record<string, Json> = {};
			for (const [k, v] of Object.entries(node)) {
				out[k] = walk(v, path ? `${path}.${k}` : k, depth + 1);
			}
			return out;
		}
		return node;
	};

	const sanitized = walk(value, '', 0);
	return { ok: true, value: sanitized, warnings: diagnostics.filter((d) => d.severity === 'warning') };
}
