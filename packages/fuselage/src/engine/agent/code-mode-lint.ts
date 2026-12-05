// Code Mode pure-JS core (cell-safe, zero Node/TypeScript imports):
// direct tool filter, permission-scope derivation, typed SDK `.d.ts` generator, and result static linter.
import type { Json } from '../../decl/values.ts';
import { layered, layers, type EngineManifest } from '../manifest.ts';
import { isObj } from './draft.ts';
import type { AgentTool } from './tools/types.ts';

/**
 * Direct tools exposed to the model in Code Mode v1:
 * - `run_js` (the V8 Code Mode sandbox)
 * - `describe_workspace` (schema map)
 * - Inter/intra-agent communication, turn control & private credential pairing:
 *   `task` (subagents/envoys), `ask` (question to person or delegating parent agent),
 *   `wait` (async job wait), `update_plan` (live step plan), `connect` (credential card)
 * - Workspace source navigation & modification (`workspace_*`).
 * Every other capability is exposed on the typed `tools` namespace inside `run_js`.
 */
export const CODE_MODE_DIRECT_TOOLS: ReadonlySet<string> = new Set([
	'run_js',
	'describe_workspace',
	'task',
	'ask',
	'wait',
	'update_plan',
	'connect',
	'workspace_read',
	'workspace_grep',
	'workspace_glob',
	'workspace_list_dir',
	'workspace_lang',
	'workspace_write',
	'workspace_edit',
	'workspace_patch',
	'workspace_move'
]);

/** Direct turn-control tools that must NEVER run inside `run_js` (they manage turns, subagents, or interactive cards). */
export const CODE_MODE_SCRIPT_EXCLUDED: ReadonlySet<string> = new Set([
	'run_js',
	'run_tool',
	'task',
	'ask',
	'wait',
	'update_plan',
	'connect'
]);

/** SDK methods that mutate external or workspace state (subject to no-mutation-in-loop lint rule). */
export const MUTATING_SDK_METHODS: ReadonlySet<string> = new Set([
	'act',
	'run',
	'decide',
	'invite',
	'sync',
	'workspace_write',
	'workspace_edit',
	'workspace_patch',
	'workspace_move',
	'workspace_commit',
	'workspace_migrate',
	'workspace_revert',
	'workspace_install'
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

export type CodeModeDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly line: number;
	readonly column: number;
	readonly message: string;
};

export type ResultLintDiagnostic = {
	readonly code: string;
	readonly severity: 'error' | 'warning';
	readonly path?: string;
	readonly message: string;
};

export type CodeModeScriptLintResult =
	| { readonly ok: true; readonly js: string; readonly warnings: readonly CodeModeDiagnostic[] }
	| { readonly ok: false; readonly diagnostics: readonly CodeModeDiagnostic[] };

/** Host-provided static analyzer & TS→JS transpiler for Code Mode scripts (sync or async across cell boundaries). */
export type CodeModeScriptLinter = (
	code: string,
	options: {
		readonly sdkDts: string;
		readonly http: boolean;
		readonly allowMultiMutation?: boolean;
		readonly inputNames?: readonly string[];
	}
) => CodeModeScriptLintResult | Promise<CodeModeScriptLintResult>;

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
	if (name === 'invite') return [name];
	if (name.startsWith('mcp__')) {
		const parts = name.split('__');
		if (parts.length >= 2 && parts[1]) return [`mcp:${parts[1]}`];
	}
	return [`tool:${name}`];
}

/**
 * Derives a compact display/storage scope key for a confirmable call.
 */
export function permissionScopeOf(name: string, input: Json): string {
	const scopes = permissionScopesOf(name, input);
	if (scopes.length > 1 && scopes.every((s) => s.startsWith('act:'))) {
		return `act:${scopes.map((s) => s.slice(4)).join(',')}`;
	}
	return scopes[0] ?? `tool:${name}`;
}

/** Expands a stored scope string (including compound `act:a.create,b.update`) into atomic scope keys. */
export function expandPermissionScope(scope: string): readonly string[] {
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

/** Converts a JSON Schema object (as emitted by `model_schema`) into a compact TypeScript type string. */
function jsonSchemaToTs(schema: Json | undefined, depth = 0): string {
	if (!isObj(schema) || depth > 5) return 'unknown';
	if (Array.isArray(schema['enum'])) {
		return schema['enum'].map((v) => JSON.stringify(v)).join(' | ') || 'never';
	}
	if ('const' in schema) return JSON.stringify(schema['const']);
	if (Array.isArray(schema['anyOf'])) {
		const parts = schema['anyOf'].map((s) => jsonSchemaToTs(s, depth + 1));
		return [...new Set(parts)].join(' | ') || 'unknown';
	}
	if (Array.isArray(schema['oneOf'])) {
		const parts = schema['oneOf'].map((s) => jsonSchemaToTs(s, depth + 1));
		return [...new Set(parts)].join(' | ') || 'unknown';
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
			return `Array<${item}>`;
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
					const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
					const opt = required.has(k) ? '' : '?';
					entries.push(`${safeKey}${opt}: ${jsonSchemaToTs(v, depth + 1)}`);
				}
			}
			const additional = schema['additionalProperties'];
			if (additional === true) {
				entries.push('[key: string]: unknown');
			} else if (isObj(additional)) {
				entries.push(`[key: string]: ${jsonSchemaToTs(additional, depth + 1)}`);
			}
			return entries.length === 0 ? 'Record<string, unknown>' : `{ ${entries.join('; ')} }`;
		}
		default:
			return 'unknown';
	}
}

const KNOWN_RETURNS: Readonly<Record<string, string>> = {
	read: 'Promise<Record<string, { rows: Array<Record<string, any>>; next?: string | null; total?: number; aggregate?: unknown }>>',
	act: 'Promise<{ kind: string; records?: Array<{ model: string; id: string; revision?: number; [k: string]: any }>; request_id?: string; [k: string]: any }>',
	describe_workspace: 'Promise<string>',
	workspace_read: 'Promise<{ path: string; content: string; lines: number } | string>',
	workspace_write: 'Promise<string>',
	workspace_edit: 'Promise<string>',
	workspace_patch: 'Promise<string>',
	workspace_grep: 'Promise<string | { matchingLines: number; matchingFiles: number }>',
	workspace_glob: 'Promise<string>',
	workspace_list_dir: 'Promise<string>',
	skill: 'Promise<string | { body?: string; text?: string; sections?: string[]; files?: string[]; [k: string]: any }>',
	read_file: 'Promise<Record<string, any> | string>',
	workspace_diagnose: 'Promise<{ failing?: number; listed?: Array<Record<string, any>>; [k: string]: any }>',
	workspace_test: 'Promise<{ state?: string; failing?: number; summary?: string; [k: string]: any }>',
	workspace_lang: 'Promise<Record<string, any>>',
	workspace_history: 'Promise<Record<string, any>>',
	history: 'Promise<{ hits: Array<Record<string, any>> }>',
	read_messages: 'Promise<{ messages: Array<Record<string, any>> }>',
	download: 'Promise<{ saved: string; mime: string; bytes: number; file: string }>',
	browser: 'Promise<Record<string, any>>',
	web_search: 'Promise<Record<string, any>>'
};

const COMPACT_PARAM_OVERRIDES: Readonly<Record<string, string>> = {
	read: 'input: { request: Record<string, { where?: Record<string, any>; fields?: string[]; order_by?: any; limit?: number; after?: string; search?: any; aggregate?: { count?: boolean; sum?: string[]; avg?: string[]; min?: string[]; max?: string[]; by?: any }; as_of?: string; output?: string; history?: boolean; approvals?: boolean; [relation: string]: any }> }',
	act: 'input: { acts: Record<string, any>; key?: string; input_file?: string }',
	describe_workspace: 'input?: { names?: string[] }',
	read_file:
		'input: { id: string; path?: string; offset?: number; limit?: number; text?: string; image?: number; page?: number; crops?: Array<[number, number, number, number]>; password?: string }',
	skill:
		'input: { name?: string; section?: string; sections?: string[]; file?: string; files?: string[]; requests?: Array<{ name: string; section?: string; sections?: string[]; file?: string; files?: string[] }> }',
	run: 'input: { automation: string; input?: any; key?: string; input_file?: string }',
	sync: 'input: { model: string; sync: string; input?: any; key?: string }',
	decide: 'input: { request_id: string; decision: "approve" | "reject" | "request_changes" | "withdraw"; reason?: string }',
	invite: 'input: { members: Array<{ email?: string; phone?: string; team?: string }> }',
	document: 'input: { to: string; name: string; markdown: string; page?: string; landscape?: boolean }',
	workspace_diagnose: 'input?: { path?: string }',
	workspace_test: 'input?: Record<string, never>',
	workspace_list_dir: 'input?: { path?: string }'
};

const OPTIONAL_ONLY_INPUT = (schema: Json | undefined): boolean =>
	!isObj(schema) || !Array.isArray(schema['required']) || schema['required'].length === 0;

const SYSTEM_READ_MODELS = [
	'sys_user',
	'sys_team',
	'sys_approval_request',
	'sys_approval_step',
	'sys_run',
	'sys_envoy',
	'sys_envoy_channel',
	'sys_integration',
	'sys_notification',
	'sys_conversation',
	'sys_message',
	'sys_file'
] as const;

const SYSTEM_WRITE_CALLABLES = [
	'sys_team.create',
	'sys_team.update',
	'sys_team.delete',
	'sys_envoy.create',
	'sys_envoy.update',
	'sys_envoy.delete',
	'sys_envoy_channel.create',
	'sys_envoy_channel.update',
	'sys_envoy_channel.delete',
	'sys_integration.create',
	'sys_integration.update',
	'sys_integration.delete',
	'sys_user.update'
] as const;

const SYSTEM_BASE_FIELDS = ['id', 'revision', 'created_at', 'updated_at', 'created_by', 'updated_by'] as const;

function fieldKindToTs(
	field: EngineManifest['models'][string]['fields'][string] | undefined
): string {
	if (field === undefined) return 'any';
	switch (field.kind) {
		case 'text':
		case 'date':
		case 'instant':
		case 'currency':
		case 'seq':
			return 'string | null';
		case 'ref':
		case 'file': {
			const many = 'many' in field && field.many === true;
			return many ? 'Array<string> | string | null' : 'string | null';
		}
		case 'number':
		case 'int':
		case 'decimal':
		case 'money':
		case 'sum':
		case 'count':
			return 'number | null';
		case 'bool':
			return 'boolean | null';
		case 'enum':
		case 'state': {
			const values = 'values' in field ? field.values : undefined;
			if (Array.isArray(values) && values.length > 0) {
				return `${values.map((v) => JSON.stringify(v)).join(' | ')} | null`;
			}
			return 'string | null';
		}
		case 'json':
		case 'object':
		case 'record':
		case 'union':
		case 'custom':
		default:
			return 'any';
	}
}

function buildManifestTypes(manifest: EngineManifest): {
	readonly decls: string;
	readonly readParam: string;
	readonly readReturn: string;
	readonly actParam: string;
	readonly actCallables: readonly string[];
	readonly runParam?: string;
} {
	const full = layered(manifest);
	const layerTargets = layers(manifest);
	const modelNames = Object.keys(full.models).sort();
	const rowEntries: string[] = [];
	const fieldUnionEntries: string[] = [];
	const readRequestEntries: string[] = [];
	const actEntries: string[] = [];
	const actCallables: string[] = [];

	const allModelFields = (modelName: string): string[] => {
		const m = full.models[modelName];
		if (m === undefined) return [...SYSTEM_BASE_FIELDS];
		const fieldNames = Object.keys(m.fields).sort();
		const computedNames = Object.keys(m.computed ?? {}).sort();
		return [...new Set([...SYSTEM_BASE_FIELDS, ...fieldNames, ...computedNames])];
	};

	const formatUnion = (items: Iterable<string>): string => {
		const list = [...new Set(items)].sort();
		return list.length > 0 ? list.map((f) => JSON.stringify(f)).join(' | ') : 'string';
	};

	const safeKey = (name: string): string =>
		/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

	type LayerNode = {
		readonly fields: Set<string>;
		readonly children: Map<string, LayerNode>;
	};
	const makeNode = (): LayerNode => ({ fields: new Set<string>(), children: new Map() });

	const renderLayerNode = (node: LayerNode, fallbackFields: string, depth: number): string => {
		const fieldUnion = node.fields.size > 0 ? formatUnion(node.fields) : fallbackFields;
		const base = `CodeModeReadBase<${fieldUnion}>`;
		if (node.children.size === 0 || depth > 5) return base;
		const childProps = [...node.children.entries()]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([rel, child]) => `${safeKey(rel)}?: ${renderLayerNode(child, 'string', depth + 1)}`);
		return `(${base} & { ${childProps.join('; ')} })`;
	};

	// Relations per model so nested child keys are allowed on act payloads
	const relsByModel = new Map<string, Set<string>>();
	for (const [key, rel] of Object.entries(full.relationships ?? {})) {
		const dot = key.indexOf('.');
		if (dot > 0) {
			const from = key.slice(0, dot);
			const name = key.slice(dot + 1);
			const set = relsByModel.get(from) ?? new Set<string>();
			set.add(name);
			relsByModel.set(from, set);
		}
		if (rel.inverse !== undefined) {
			const targets = typeof rel.to === 'string' ? [rel.to] : rel.to;
			for (const to of targets) {
				const set = relsByModel.get(to) ?? new Set<string>();
				set.add(rel.inverse);
				relsByModel.set(to, set);
			}
		}
	}

	for (const name of modelNames) {
		const model = full.models[name];
		if (model === undefined) continue;
		const fieldNames = Object.keys(model.fields).sort();
		const computedNames = Object.keys(model.computed ?? {}).sort();
		const allFieldNames = allModelFields(name);
		const safeModel = safeKey(name);

		const rowProps = [
			'id: string',
			'revision?: number',
			'created_at?: string',
			'updated_at?: string',
			...fieldNames.map((f) => `${safeKey(f)}?: ${fieldKindToTs(model.fields[f])}`),
			...computedNames.map((f) => `${safeKey(f)}?: any`),
			'[relation: string]: any'
		];
		rowEntries.push(`  readonly ${safeModel}: { ${rowProps.join('; ')} };`);
		fieldUnionEntries.push(`  readonly ${safeModel}: ${formatUnion(allFieldNames)};`);

		const exp = full.exposures[name];
		if (exp !== undefined) {
			const rootNode = makeNode();
			const targets = layerTargets[name] ?? {};
			for (const outputLayers of Object.values(exp.outputs)) {
				for (const [layerPath, spec] of Object.entries(outputLayers)) {
					const parts = layerPath.split('.');
					if (parts[0] !== name) continue;
					let cur = rootNode;
					for (const seg of parts.slice(1)) {
						let next = cur.children.get(seg);
						if (next === undefined) {
							next = makeNode();
							cur.children.set(seg, next);
						}
						cur = next;
					}
					const targetModel = targets[layerPath] ?? name;
					const allowed =
						spec.fields === 'all'
							? allModelFields(targetModel)
							: [...SYSTEM_BASE_FIELDS, ...spec.fields];
					for (const f of allowed) cur.fields.add(f);
				}
			}
			readRequestEntries.push(
				`  readonly ${safeModel}?: ${renderLayerNode(rootNode, `CodeModeModelFields[${JSON.stringify(name)}]`, 0)};`
			);
		} else {
			readRequestEntries.push(
				`  readonly ${safeModel}?: CodeModeReadBase<CodeModeModelFields[${JSON.stringify(name)}]>;`
			);
		}

		// Only advertise workspace-declared callables in promptSummary; system models keep their explicit list below.
		const workspaceExp = manifest.exposures[name];
		const rels = [...(relsByModel.get(name) ?? [])];
		const writeProps = [
			'$id?: string',
			'id?: string',
			'revision?: number',
			...fieldNames.map((f) => `${safeKey(f)}?: ${fieldKindToTs(model.fields[f])}`),
			...rels.map((r) => `${safeKey(r)}?: any`)
		];
		const targetType = '{ id: string; revision?: number; [k: string]: any }';
		const writeRowType = `{ ${writeProps.join('; ')} }`;
		if (workspaceExp?.create !== undefined) {
			actCallables.push(`${name}.create`, `${name}.import`);
			actEntries.push(`  readonly ${JSON.stringify(`${name}.create`)}?: Array<${writeRowType}>;`);
			actEntries.push(
				`  readonly ${JSON.stringify(`${name}.import`)}?: Array<${writeRowType}> | { rows: Array<${writeRowType}>; on_conflict?: any };`
			);
		}
		if (workspaceExp?.update !== undefined) {
			actCallables.push(`${name}.update`);
			actEntries.push(
				`  readonly ${JSON.stringify(`${name}.update`)}?: Array<{ target: ${targetType}; set: ${writeRowType} }>;`
			);
		}
		if (workspaceExp?.delete !== undefined) {
			actCallables.push(`${name}.delete`);
			actEntries.push(
				`  readonly ${JSON.stringify(`${name}.delete`)}?: Array<{ target: ${targetType} } | ${targetType}>;`
			);
			actEntries.push(
				`  readonly ${JSON.stringify(`${name}.erase`)}?: { target: Array<${targetType}> };`
			);
		}
	}

	for (const sys of SYSTEM_READ_MODELS) {
		if (full.models[sys] !== undefined) continue;
		rowEntries.push(`  readonly ${sys}: Record<string, any>;`);
		fieldUnionEntries.push(`  readonly ${sys}: string;`);
		readRequestEntries.push(`  readonly ${sys}?: CodeModeReadBase<string>;`);
	}
	for (const callable of SYSTEM_WRITE_CALLABLES) {
		actEntries.push(`  readonly ${JSON.stringify(callable)}?: Array<Record<string, any>>;`);
	}

	const automationNames = Object.keys(manifest.automations ?? {}).sort();
	const runParam =
		automationNames.length > 0
			? `input: { automation: ${automationNames.map((a) => JSON.stringify(a)).join(' | ')}; input?: any; key?: string; input_file?: string }`
			: undefined;

	const decls = [
		'interface CodeModeModelRows {',
		...rowEntries,
		'}',
		'interface CodeModeLedgerRows {',
		'  readonly "$logs": { at: string; level: string; event: string; attributes?: Record<string, any>; run?: string | null; conversation?: string | null; [k: string]: any };',
		'  readonly "$runs": { id: string; automation: string; status?: string; state?: string; cause?: string; started_at?: string; finished_at?: string | null; error?: any; [k: string]: any };',
		'  readonly "$approvals": { id: string; model: string; state: string; created_at?: string; [k: string]: any };',
		'  readonly "$audit": { id: string; at: string; category: string; action: string; status: string; model?: string | null; record?: string | null; summary?: string; [k: string]: any };',
		'}',
		'type CodeModeAllRows = CodeModeModelRows & CodeModeLedgerRows;',
		'interface CodeModeModelFields {',
		...fieldUnionEntries,
		'}',
		'type CodeModeReadBase<F extends string = string> = { where?: Record<string, any>; order_by?: any; limit?: number; after?: string; search?: any; as_of?: string; output?: string; history?: boolean; approvals?: boolean } & ({ fields?: Array<F>; aggregate?: never } | { aggregate: { count?: boolean; sum?: Array<F>; avg?: Array<F>; min?: Array<F>; max?: Array<F>; by?: any }; fields?: never });',
		'type CodeModeLedgerLogs = { level?: string; text?: string; run?: string; automation?: string; conversation?: string; since?: string; until?: string; limit?: number; after?: string; fields?: never; where?: never; order_by?: never };',
		'type CodeModeLedgerRuns = { id?: string; automation?: string; status?: string; cause?: string; since?: string; until?: string; limit?: number; after?: string; state?: never; fields?: never; where?: never; order_by?: never };',
		'type CodeModeLedgerApprovals = { model?: string; ids?: Array<string>; all?: boolean; fields?: never; where?: never; limit?: never; after?: never };',
		'type CodeModeLedgerAudit = { id?: string; text?: string; actor_id?: string; category?: string; action?: string; status?: string; model?: string; record?: string; run?: string; since?: string; until?: string; limit?: number; after?: string; fields?: never; where?: never; order_by?: never };',
		'interface CodeModeReadRequest {',
		...readRequestEntries,
		'  readonly "$logs"?: CodeModeLedgerLogs;',
		'  readonly "$runs"?: CodeModeLedgerRuns;',
		'  readonly "$approvals"?: CodeModeLedgerApprovals;',
		'  readonly "$audit"?: CodeModeLedgerAudit;',
		'}',
		'interface CodeModeActs {',
		...actEntries,
		'}'
	].join('\n');

	return {
		decls,
		readParam: 'input: { request: Pick<CodeModeReadRequest, K> }',
		readReturn:
			'Promise<{ [P in K]: { rows: Array<CodeModeAllRows[P]>; next?: string | null; total?: number; aggregate?: any } }>',
		actParam: 'input: { acts: CodeModeActs; key?: string; input_file?: string }',
		actCallables,
		...(runParam === undefined ? {} : { runParam })
	};
}

/** OpenCode pinned Code Mode descriptions for source-editing tools. */
const PINNED_CODEMODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
	workspace_write:
		'Create a new file or overwrite an existing file, creating missing parent directories automatically. Prefer `workspace_edit` for partial changes to existing files.',
	workspace_edit:
		'Edit a file by replacing `oldString` with `newString` (must differ). Preserve exact indentation without line-number prefixes. Use `\\n` for line breaks; existing LF/CRLF endings are preserved unless `oldString` and `newString` differ only in `\\r`. `oldString` must match once unless `replaceAll` is true; add context to disambiguate.',
	workspace_patch:
		'Apply multi-file edits inside `*** Begin Patch` ... `*** End Patch`. Start each operation with `*** Add File: <path>` (every content line prefixed with `+`), `*** Delete File: <path>`, or `*** Update File: <path>` (optional `*** Move to: <path>`, then `@@ [context]` hunks with space/`-`/`+` line prefixes).'
};

/**
 * Generates both the TypeScript `.d.ts` ambient declaration used by the static type-checker
 * and a concise OpenCode-aligned prompt-facing `tools` reference for the `[Catalogue]` note.
 */
export function buildSdkDeclarations(
	tools: readonly AgentTool[],
	options: {
		readonly manifest?: EngineManifest;
		readonly http?: boolean;
		readonly hasFiles?: boolean;
	} = {}
): { readonly checkerDts: string; readonly promptSummary: string } {
	const methods: string[] = [];
	const promptLines: string[] = [];
	const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const manifestTypes =
		options.manifest !== undefined && Object.keys(options.manifest.models).length > 0
			? buildManifestTypes(options.manifest)
			: undefined;

	for (const t of sorted) {
		if (CODE_MODE_SCRIPT_EXCLUDED.has(t.name)) continue;
		const safeName = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t.name) ? t.name : JSON.stringify(t.name);
		let checkerMethod: string;
		if (t.name === 'read' && manifestTypes !== undefined) {
			checkerMethod = `  readonly read: <K extends keyof CodeModeReadRequest>(${manifestTypes.readParam}) => ${manifestTypes.readReturn};`;
		} else if (t.name === 'act' && manifestTypes !== undefined) {
			checkerMethod = `  readonly act: (${manifestTypes.actParam}) => ${KNOWN_RETURNS['act']};`;
		} else if (t.name === 'run' && manifestTypes?.runParam !== undefined) {
			checkerMethod = `  readonly run: (${manifestTypes.runParam}) => Promise<any>;`;
		} else {
			const paramSig =
				COMPACT_PARAM_OVERRIDES[t.name] ??
				`input${OPTIONAL_ONLY_INPUT(t.input) ? '?' : ''}: ${jsonSchemaToTs(t.input)}`;
			const retSig = KNOWN_RETURNS[t.name] ?? 'Promise<any>';
			checkerMethod = `  readonly ${safeName}: (${paramSig}) => ${retSig};`;
		}
		methods.push(checkerMethod);
		const promptParam =
			COMPACT_PARAM_OVERRIDES[t.name] ??
			`input${OPTIONAL_ONLY_INPUT(t.input) ? '?' : ''}: ${jsonSchemaToTs(t.input)}`;
		const promptRet = KNOWN_RETURNS[t.name] ?? 'Promise<any>';
		const pinned = PINNED_CODEMODE_DESCRIPTIONS[t.name];
		const firstLine = pinned ?? (t.description.split('\n')[0]?.trim().slice(0, 120) ?? '');
		const expr = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t.name)
			? `tools.${t.name}`
			: `tools[${JSON.stringify(t.name)}]`;
		promptLines.push(
			`  - ${expr}(${promptParam}): ${promptRet}${firstLine ? ` // ${firstLine}` : ''}`
		);
	}

	const httpDecl = options.http
		? 'declare function http(request: { method?: string; url: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; text: string }>;'
		: '';
	const filesProp = options.hasFiles
		? '  readonly files: ReadonlyArray<{ readonly id: string; readonly name: string; readonly type: string; readonly size: number; readonly bytes: Uint8Array }>;'
		: '';

	const checkerDts = [
		manifestTypes?.decls ?? '',
		'interface CodeModeTools {',
		...methods,
		'}',
		'declare const tools: CodeModeTools;',
		'declare function tool(name: keyof CodeModeTools, input?: unknown): Promise<any>;',
		httpDecl,
		'interface CodeModeInput {',
		filesProp,
		'  [key: string]: any;',
		'}',
		'declare const console: { log(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };',
		'declare class TextEncoder { encode(input?: string): Uint8Array; }',
		'declare class TextDecoder { constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }); decode(input?: Uint8Array | ArrayBuffer): string; }',
		'declare function atob(data: string): string;',
		'declare function btoa(data: string): string;',
		'declare const crypto: { randomUUID(): string };',
		'declare class URL { constructor(url: string, base?: string); href: string; origin: string; protocol: string; host: string; hostname: string; port: string; pathname: string; search: string; hash: string; searchParams: URLSearchParams; }',
		'declare class URLSearchParams { constructor(init?: string | Record<string, string> | Array<[string, string]>); get(name: string): string | null; getAll(name: string): string[]; has(name: string): boolean; set(name: string, value: string): void; append(name: string, value: string): void; delete(name: string): void; toString(): string; entries(): IterableIterator<[string, string]>; }'
	]
		.filter(Boolean)
		.join('\n');

	const actKeysLine =
		manifestTypes !== undefined && manifestTypes.actCallables.length > 0
			? `Exact \`tools.act\` callable keys (FLAT \`"<model>.<verb>"\` keys inside \`acts\`, NEVER nested objects): ${manifestTypes.actCallables.join(', ')}.`
			: '';
	const promptSummary = [
		'## Code Mode tools (call via `tools` inside `run_js`; all methods are async and throw on error; TypeScript syntax allowed and statically checked against the workspace schema before execution):',
		...promptLines,
		'Exact tool call shapes (return values are unwrapped directly — NO `.result` wrapper):',
		'- Read models or ledger roots (`"$logs"`, `"$runs"`, `"$approvals"`, `"$audit"`): `const { companies, "$logs": logs } = await tools.read({ request: { companies: { fields: ["name"], owner: { fields: ["name"] }, limit: 100 }, "$logs": { level: "error", limit: 20 } } });` → each root is `{ rows, next, total? }`.',
		'- Relations vs scalar `fields`: `fields: [...]` accepts ONLY scalar/computed columns — NEVER relation/ref names (`owner`, `company`, `company_id`, `team`), and NEVER combine `fields` with `aggregate` on the same layer (`aggregate` answers measures, not rows; a normal read already returns `total`). Request linked records as nested sibling keys declared in the model output (e.g. `projects: { fields: ["name", "status"], company: { fields: ["name"] } }`).',
		'- Ledger query filters & row shapes (ledgers NEVER accept `fields`): `$logs` filters `{ level?, text?, run?, automation?, conversation?, since?, until?, limit?, after? }` → `{ at, level, event, attributes, run, conversation }`; `$runs` filters `{ id?, automation?, status?, cause?, since?, until?, limit?, after? }` (use `status`, NOT `state`) → `{ id, automation, status, cause, started_at, finished_at, error }`; `$audit` filters `{ id?, text?, actor_id?, category?, action?, status?, model?, record?, run?, since?, until?, limit?, after? }`; `$approvals` filters `{ model?, ids?, all? }`.',
		'- Batch writes via `tools.act`: `await tools.act({ acts: { "<model>.create": [{ field: value }], "<model>.update": [{ target: { id, revision }, set: { field: value } }], "<model>.delete": [{ target: { id, revision } }] } });` — for file fields, always pass the stored file UUID `id` (never a filename).',
		...(actKeysLine ? [`- ${actKeysLine}`] : []),
		'- Files, OCR, skills & documents: `tools.read_file({ id })` reads/attaches uploaded PDFs, images, spreadsheets, and docs; image bytes are side-channeled directly into your next step\'s vision input (with automatic 2×2 high-res quadrant tiles, never inside JS variables). For dense fine print (vendor addresses, tax/GST registration numbers, small tables), zoom with `tools.read_file({ id, crops: [[left, top, right, bottom]] })` (0..1 coords) before reporting. `tools.document({ to: "pdf"|"docx"|"pptx", name, markdown })` generates polished documents; `const dl = await tools.download({ url })` saves public URLs (`dl.file` is the file id); load skills via `tools.skill({ requests: [{ name: "research" }] })` WITHOUT guessing section names (omit `sections` to read the whole skill); returning `{ files: [{ name, text | base64 }] }` from `run_js` also stores files.',
		'- Multi-line input blocks: put raw multi-line text or patches in `// @input: <name> <<\'END\'` ... `END` and read it as `inputs.<name>` with no escaping needed.',
		'Composition & efficiency: call `describe_workspace` first before querying unfamiliar models or summarizing workspace models/policies/automations; when scanning >3 source files to audit/summarize them, batch `tools.workspace_read` with `Promise.all` inside ONE `run_js` script and return compact summaries instead of emitting dozens of individual direct `workspace_read` calls; parallelize independent reads/fetches inside ONE `run_js` script with `Promise.all` or `Promise.allSettled`; when delegating parallel work, spawn multiple root `task` calls in the same step and never poll them in a loop.',
		'Static lint rules enforced before running: await/return every `tools.*` call; never call mutating writes inside loops (batch into one `tools.act({ acts: { "<model>.create": [...] } })`); no empty catch; prefer an explicit `return` (or final top-level expression) with a compact filtered/aggregated JSON result (≤24 KiB).',
		'Permission pause: whenever a script encounters an unapproved confirmation-gated call (`tools.act`, `tools.run`, `tools.decide`, `tools.invite`, `http` send, `tools.mcp__*`), `run_js` pauses at the host bridge with the exact concrete payload and asks the user to Approve once or Allow similar for this session; already-allowed scopes run through automatically without pausing.'
	].join('\n');

	return { checkerDts, promptSummary };
}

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
	// A program that only logs returns undefined (sent as null); a "null" line before its logs says nothing.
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
			const args = call.args ?? '{}';
			const clipped = args.length > 300 ? `${args.slice(0, 300)}…` : args;
			const completed = trace.filter((entry) => entry.ok).length;
			failedLines.push('', `Failed call: ${call.tool}(${clipped})`);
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

// ── Post-Execution Result Static Analysis & Linting ──

const utf8 = new TextEncoder();
const jsonBytes = (v: unknown): number => utf8.encode(JSON.stringify(v) ?? '').byteLength;

export const RESULT_LINT_DEFAULTS = {
	maxBytes: 24 * 1024,
	maxRows: 100,
	maxRawRowKeys: 10,
	maxCellBytes: 8 * 1024
} as const;

/** Builds a tiny structural preview when a result overflows the budget so the model knows how to tighten its projection. */
function previewOf(value: Json): Json {
	if (Array.isArray(value)) {
		const sample = value.slice(0, 3);
		const first = value[0];
		const keys = isObj(first) ? Object.keys(first) : undefined;
		return {
			kind: 'array',
			length: value.length,
			...(keys === undefined ? {} : { itemKeys: keys.slice(0, 20) }),
			sample: sample.map((item) => {
				const text = JSON.stringify(item);
				return text.length > 400 ? `${text.slice(0, 400)}…` : item;
			})
		};
	}
	if (isObj(value)) {
		const summary: Record<string, Json> = {};
		const entries = Object.entries(value)
			.map(([k, v]) => [k, v, jsonBytes(v)] as const)
			.sort((a, b) => b[2] - a[2]);
		for (const [k, v, bytes] of entries.slice(0, 10)) {
			if (Array.isArray(v)) {
				const first = v[0];
				summary[k] = {
					type: 'array',
					length: v.length,
					bytes,
					...(isObj(first) ? { itemKeys: Object.keys(first).slice(0, 15) } : {})
				};
			} else if (typeof v === 'string' && bytes > 500) {
				summary[k] = { type: 'string', bytes, start: `${v.slice(0, 200)}…` };
			} else if (bytes > 1000) {
				summary[k] = { type: typeof v, bytes };
			} else {
				summary[k] = v;
			}
		}
		return summary;
	}
	const text = JSON.stringify(value);
	return text.length > 500 ? `${text.slice(0, 500)}…` : value;
}

/**
 * Statically analyzes and lints the JSON result returned by a Code Mode script:
 * enforces compact projections, flags bloated cells/unfiltered dumps, and detects swallowed errors.
 */
export function lintCodeModeResult(
	value: Json,
	options: {
		readonly hasConsole?: boolean;
		readonly hasFiles?: boolean;
		readonly hasCalls?: boolean;
		readonly maxBytes?: number;
		readonly maxRows?: number;
		readonly maxCellBytes?: number;
	} = {}
):
	| { readonly ok: true; readonly value: Json; readonly warnings: readonly ResultLintDiagnostic[] }
	| {
			readonly ok: false;
			readonly error: string;
			readonly diagnostics: readonly ResultLintDiagnostic[];
			readonly preview: Json;
	  } {
	const maxBytes = options.maxBytes ?? RESULT_LINT_DEFAULTS.maxBytes;
	const maxRows = options.maxRows ?? RESULT_LINT_DEFAULTS.maxRows;
	const maxCellBytes = options.maxCellBytes ?? RESULT_LINT_DEFAULTS.maxCellBytes;
	const diagnostics: ResultLintDiagnostic[] = [];

	if (value === null && !options.hasConsole && !options.hasFiles && !options.hasCalls) {
		diagnostics.push({
			code: 'result/empty-return',
			severity: 'error',
			message: 'Script returned null/undefined with no output files or console output.'
		});
		return {
			ok: false,
			error: 'Result lint failed: script returned empty value.',
			diagnostics,
			preview: null
		};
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
			const bytes = utf8.encode(node).byteLength;
			if (bytes > maxCellBytes) {
				diagnostics.push({
					code: 'result/bloated-cell',
					severity: 'warning',
					path,
					message: `String at '${path || 'root'}' is ${bytes} bytes (> ${maxCellBytes}); extract only the needed fields inside run_js.`
				});
				return `${node.slice(0, Math.floor(maxCellBytes * 0.75))}… [clipped by result lint: ${bytes} bytes]`;
			}
			return node;
		}
		if (Array.isArray(node)) {
			if (node.length > maxRows) {
				const first = node[0];
				const keyCount = isObj(first) ? Object.keys(first).length : 0;
				if (keyCount > RESULT_LINT_DEFAULTS.maxRawRowKeys) {
					diagnostics.push({
						code: 'result/unfiltered-rows',
						severity: 'warning',
						path,
						message: `Array at '${path || 'root'}' has ${node.length} objects with ${keyCount} keys each; project only needed columns or aggregate inside run_js.`
					});
				}
			}
			return node.map((item, idx) => walk(item, `${path}[${idx}]`, depth + 1));
		}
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
					message: `Nested error at '${path}': ${node['error'].slice(0, 120)}`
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
	const totalBytes = jsonBytes(sanitized);

	if (totalBytes > maxBytes) {
		diagnostics.push({
			code: 'result/oversized-payload',
			severity: 'error',
			message: `Returned JSON is ${totalBytes} bytes (limit ${maxBytes} bytes). Filter, aggregate, or project fewer fields inside run_js instead of returning raw records.`
		});
		return {
			ok: false,
			error: `Result lint failed: output is ${totalBytes} bytes (limit ${maxBytes}). Inspect \`preview\` and re-run with tighter filtering/projection.`,
			diagnostics,
			preview: previewOf(sanitized)
		};
	}

	return {
		ok: true,
		value: sanitized,
		warnings: diagnostics.filter((d) => d.severity === 'warning').slice(0, 10)
	};
}
