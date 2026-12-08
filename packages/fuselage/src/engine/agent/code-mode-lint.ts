// Code Mode pure-JS core (cell-safe, zero Node/TypeScript imports): permission-scope derivation, the Code Mode API
// (`codeModeApi`), the checker's `.d.ts` and each name's declaration (`workspaceTypes`, `checkerDts`), and the result lint.
import { SORTABLE_SYSTEM, SYSTEM_COLUMN_SET, UNSORTABLE } from '@norbital-ai/store';
import type { Kind } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import { automation_fields } from '../../decl/runtime/automation-input.ts';
import { tables_of } from '../../protocol/catalog.ts';
import { sessionScoped } from '../../protocol/schema.ts';
import { exposed } from '../access/authority.ts';
import { layered, layers, type EngineManifest } from '../manifest.ts';
import { isObj } from './json.ts';
import type { AgentTool } from './tools/types.ts';

/** Script methods that write (the no-mutation-in-loop lint rule): record writes, automation starts, decisions, settings, syncs. */
export const MUTATING_SDK_METHODS: ReadonlySet<string> = new Set(['act', 'run', 'decide', 'settings', 'sync']);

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
	/** The names the failing `tools.<method>(…)` call used (its automation, act models, read roots, sync, MCP tool). */
	readonly names?: readonly string[];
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
	if (name === 'settings' && isObj(input) && typeof input['op'] === 'string') return [`settings:${input['op']}`];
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

function safeKeyOf(name: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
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
					const opt = required.has(k) ? '' : '?';
					entries.push(`${safeKeyOf(k)}${opt}: ${jsonSchemaToTs(v, depth + 1)}`);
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
	act: 'Promise<{ kind: "committed" | "pending_approval" | "refused" | string; records?: Array<{ model: string; id: string; revision?: number; [k: string]: any }>; request_id?: string; [k: string]: any }>',
	run: 'Promise<CodeModeStarted | { kind: string; [k: string]: any }>',
	sync: 'Promise<CodeModeStarted>',
	decide: 'Promise<{ id?: string; state?: string; [k: string]: any }>',
	document: 'Promise<{ files: Array<CodeModeFile> }>',
	read_file: 'Promise<Record<string, any> | string>',
	history: 'Promise<{ hits: Array<Record<string, any>> }>',
	read_messages: 'Promise<{ messages: Array<Record<string, any>> }>',
	download: 'Promise<{ saved: string; mime: string; bytes: number; file: CodeModeFile }>'
};

/**
 * `read` untyped by a workspace: each root answers by its request (`CodeModeAnswer`): an aggregate its measures, grouped
 * by `by` its buckets, else its page of rows.
 */
const GENERIC_READ =
	'<A = {}>(input: { request: { [P in keyof A]: CodeModeReadRoots[P & string] & { aggregate?: A[P] } } }) => Promise<{ [P in keyof A]: CodeModeAnswer<A[P], Record<string, any>> }>';

/** The generic inputs of the methods whose schemas are open (`checkerDts` types `read`, `act`, `run` and `sync` by the workspace; `settings` takes an op's own input). */
const GENERIC_PARAMS: Readonly<Record<string, string>> = {
	act: 'input: { acts: Record<string, any>; key?: string; input_file?: never } | { input_file: string; key?: string; acts?: never }',
	run: 'input: { automation: string; input?: Record<string, any>; input_file?: never; key?: string } | { automation: string; input_file: string; input?: never; key?: string }',
	sync: 'input: { model: string; sync: string; input: { mode: "import"; file: string; context?: Record<string, any> } | { mode: "template" | "export"; to?: string; where?: Record<string, any>; context?: Record<string, any> }; key?: string }',
	settings: 'input: { op: string; input: Record<string, any> }'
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
	field:
		| {
				readonly kind: string;
				readonly many?: boolean;
				readonly values?: readonly string[];
				readonly states?: Record<string, unknown>;
				readonly pattern?: string;
				readonly to?: string | readonly string[];
		  }
		| undefined,
	forRow = false
): string {
	if (field === undefined) return 'any';
	switch (field.kind) {
		case 'text':
		case 'date':
		case 'instant':
		case 'time':
		case 'currency':
			return field.many === true ? 'Array<string> | null' : 'string | null';
		case 'seq': {
			const base = field.pattern === undefined ? 'number' : 'string';
			return field.many === true ? `Array<${base}> | null` : `${base} | null`;
		}
		case 'ref': {
			const many = field.many === true;
			const base = Array.isArray(field.to)
				? `{ model: ${field.to.map((m) => JSON.stringify(m)).join(' | ')}; id: string }`
				: 'string';
			if (forRow) {
				return many
					? `Array<${base} | Record<string, any>> | ${base} | null`
					: `${base} | Record<string, any> | null`;
			}
			return many ? `Array<${base}> | ${base} | null` : `${base} | null`;
		}
		case 'file': {
			const many = field.many === true;
			return many ? 'Array<string> | string | null' : 'string | null';
		}
		case 'number':
		case 'int':
		case 'count':
			return field.many === true ? 'Array<number> | null' : 'number | null';
		case 'sum':
		case 'decimal':
		case 'money': {
			// a read answers exact decimal text; a write takes text or a number
			const value = forRow ? 'string' : 'string | number';
			return field.many === true ? `Array<${value}> | null` : `${value} | null`;
		}
		case 'bool':
			return field.many === true ? 'Array<boolean> | null' : 'boolean | null';
		case 'point':
			return '{ lat: number; lng: number } | null';
		case 'enum': {
			const values = field.values;
			if (Array.isArray(values) && values.length > 0) {
				const lit = values.map((v) => JSON.stringify(v)).join(' | ');
				return field.many === true ? `Array<${lit}> | null` : `${lit} | null`;
			}
			return field.many === true ? 'Array<string> | null' : 'string | null';
		}
		case 'state': {
			const keys = field.states === undefined ? [] : Object.keys(field.states);
			if (keys.length > 0) {
				const lit = keys.map((v) => JSON.stringify(v)).join(' | ');
				return field.many === true ? `Array<${lit}> | null` : `${lit} | null`;
			}
			return field.many === true ? 'Array<string> | null' : 'string | null';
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

function inputKindToTs(
	kind: Kind,
	customFields: EngineManifest['custom_fields'],
	depth = 0
): string {
	if (depth > 5) return 'any';
	let base: string;
	switch (kind.kind) {
		case 'text':
		case 'date':
		case 'instant':
		case 'time':
		case 'currency':
			base = 'string';
			break;
		case 'seq':
			base = kind.pattern === undefined ? 'number' : 'string';
			break;
		case 'int':
		case 'number':
		case 'count':
			base = 'number';
			break;
		case 'sum':
		case 'decimal':
		case 'money':
			base = 'string | number';
			break;
		case 'bool':
			base = 'boolean';
			break;
		case 'point':
			base = '{ lat: number; lng: number }';
			break;
		case 'period':
			base =
				kind.of === 'date'
					? '{ from: string; to?: string | null }'
					: '{ start: string; end?: string | null }';
			break;
		case 'enum':
			base =
				kind.values.length > 0 ? kind.values.map((v) => JSON.stringify(v)).join(' | ') : 'string';
			break;
		case 'state': {
			const keys = Object.keys(kind.states);
			base = keys.length > 0 ? keys.map((v) => JSON.stringify(v)).join(' | ') : 'string';
			break;
		}
		case 'ref':
			base = Array.isArray(kind.to)
				? `{ model: ${kind.to.map((m) => JSON.stringify(m)).join(' | ')}; id: string }`
				: 'string';
			break;
		case 'file':
			base = '{ id: string; name: string; mime: string; size?: number }';
			break;
		case 'vector':
			base = 'Array<number>';
			break;
		case 'object': {
			const entries = Object.entries(kind.fields)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, f]) => {
					const opt = f.optional === true || 'default' in f ? '?' : '';
					const t = inputKindToTs(f, customFields, depth + 1);
					return `${safeKeyOf(k)}${opt}: ${f.optional === true ? `${t} | null` : t}`;
				});
			if (kind.rest !== undefined) {
				entries.push(`[k: string]: ${inputKindToTs(kind.rest, customFields, depth + 1)}`);
			}
			base = entries.length === 0 ? 'Record<string, any>' : `{ ${entries.join('; ')} }`;
			break;
		}
		case 'record':
			base = `Record<string, ${inputKindToTs(kind.of, customFields, depth + 1)}>`;
			break;
		case 'union': {
			if ('of' in kind) {
				const parts = kind.of.map((arm) => inputKindToTs(arm, customFields, depth + 1));
				base = parts.length > 0 ? parts.join(' | ') : 'any';
			} else {
				const arms = Object.entries(kind.arms)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([tag, fields]) => {
						const props = [
							`${safeKeyOf(kind.by)}: ${JSON.stringify(tag)}`,
							...Object.entries(fields)
								.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
								.map(([k, f]) => {
									const opt = f.optional === true || 'default' in f ? '?' : '';
									const t = inputKindToTs(f, customFields, depth + 1);
									return `${safeKeyOf(k)}${opt}: ${f.optional === true ? `${t} | null` : t}`;
								})
						];
						return `{ ${props.join('; ')} }`;
					});
				base = arms.length > 0 ? arms.join(' | ') : 'any';
			}
			break;
		}
		case 'json':
			base = kind.shape !== undefined ? inputKindToTs(kind.shape, customFields, depth + 1) : 'any';
			break;
		case 'custom': {
			const def = customFields?.[kind.of];
			base = def !== undefined ? inputKindToTs(def.shape, customFields, depth + 1) : 'any';
			break;
		}
		default:
			base = 'any';
	}
	return 'many' in kind && kind.many === true ? `Array<${base}>` : base;
}

/**
 * The read types every Code Mode API shares: a layer's request and sort keys, the ledger roots' filters and rows, and the
 * started run and stored file other tools answer.
 */
const READ_TYPES = [
	'type CodeModeSortDir = "asc" | "desc";',
	'type CodeModeSortKey<F extends string> = F | { [K in F]?: CodeModeSortDir | { near: { lat: number; lng: number } } | { [field: string]: CodeModeSortDir | { [field: string]: CodeModeSortDir } } } | { [path: `${string}.${string}`]: CodeModeSortDir };',
	'type CodeModeReadBase<F extends string = string, S extends string = F, W = Record<string, any>, M = F | `${string}.${string}`> = { where?: W; order_by?: CodeModeSortKey<S> | Array<CodeModeSortKey<S>>; limit?: number; after?: string; search?: string | Record<string, any>; as_of?: string; output?: string; history?: boolean; approvals?: boolean } & ({ fields?: Array<F>; aggregate?: never } | { aggregate: { count?: boolean; sum?: Array<M>; avg?: Array<M>; min?: Array<M>; max?: Array<M>; by?: any }; fields?: never });',
	'type CodeModeLedgerLogs = { level?: string; text?: string; run?: string; automation?: string; conversation?: string; since?: string; until?: string; limit?: number; after?: string };',
	'type CodeModeLedgerRuns = { id?: string; automation?: string; status?: string; cause?: string; since?: string; until?: string; limit?: number; after?: string; state?: never };',
	'type CodeModeLedgerApprovals = { model?: string; ids?: Array<string>; all?: boolean };',
	'type CodeModeLedgerAudit = { id?: string; text?: string; actor_id?: string; category?: string; action?: string; status?: string; model?: string; record?: string; run?: string; since?: string; until?: string; limit?: number; after?: string };',
	'type CodeModeRead = CodeModeReadBase & { [relation: string]: unknown };',
	'type CodeModeReadRoots = { [model: string]: CodeModeRead } & { "$runs"?: CodeModeLedgerRuns; "$approvals"?: CodeModeLedgerApprovals; "$logs"?: CodeModeLedgerLogs; "$audit"?: CodeModeLedgerAudit };',
	'interface CodeModeLedgerRows {',
	'  "$logs": { at: string; level: string; event: string; attributes?: Record<string, any>; run?: string | null; conversation?: string | null; [k: string]: any };',
	'  "$runs": { id: string; automation: string; status: string; cause: string; due: string; alive_at: string | null; finished: string | null; attempt_count: number; error: { code: string; message?: string } | null; progress: any; input?: any; result?: any; attempts?: any[]; logs?: any };',
	'  "$approvals": { id: string; model: string; state: string; created_at?: string; [k: string]: any };',
	'  "$audit": { id: string; at: string; category: string; action: string; status: string; model?: string | null; record?: string | null; summary?: string; [k: string]: any };',
	'}',
	'type CodeModeStarted = { job?: string; run: string; outcome: { kind: "committed" | "pending_approval" | "refused"; [k: string]: any }; note?: string };',
	'type CodeModeFile = { id: string; name: string; mime: string; size: number };'
].join('\n');

/**
 * The read types only the checker declares: the `where` arms it types by kind (`CodeModeWhere`: a period's operators, a
 * link's `is`) and a root's answer by its request. The API states them in `read`'s description instead.
 */
const CHECKER_TYPES = [
	'type CodeModeOperand = { var: string } | { field: string };',
	'type CodeModeSpan<P extends "date" | "instant"> = P extends "date" ? { from: string | CodeModeOperand; to: string | CodeModeOperand | null } : { start: string | CodeModeOperand; end: string | CodeModeOperand | null };',
	'type CodeModePeriodWhere<P extends "date" | "instant"> = null | { contains?: string | CodeModeOperand; overlaps?: CodeModeSpan<P>; contained_by?: CodeModeSpan<P>; starts_within?: CodeModeSpan<P>; ends_within?: CodeModeSpan<P>; is_null?: boolean };',
	'type CodeModeLinkWhere<W> = string | null | Array<string> | { is: W } | { is?: never; [op: string]: any };',
	'type CodeModeMeasures = { count?: number; sum?: Record<string, string | null>; avg?: Record<string, string | null>; min?: Record<string, string | number | null>; max?: Record<string, string | number | null> };',
	'type CodeModeAnswer<A, Row> = [A] extends [{ by: unknown }] ? { rows: Array<CodeModeMeasures & { key: Record<string, string | number | boolean | null>; count: number }>; next?: string | null } : [A] extends [object] ? CodeModeMeasures : { rows: Array<Row>; next?: string | null; total?: number };'
].join('\n');

/** A workspace's Code Mode types: the checker's declarations, and each name's slice of them. */
export type WorkspaceTypes = {
	/** The workspace's declarations: rows, fields, read requests, acts, and automation and file sync inputs. */
	readonly decls: string;
	/** The slice of `decls` a model, an automation or a file sync (`<model>.<sync>`) declares, by that name. */
	readonly slices: ReadonlyMap<string, string>;
	/** Each automation's `run` input on one line, `<name>({ field: type, … })`, as the catalogue lists it. */
	readonly signatures: ReadonlyMap<string, string>;
	readonly automations: boolean;
	readonly syncs: boolean;
};

/**
 * What one actor reaches of the workspace: the outputs it reads per model, its write callables (`<model>.<verb>`), the
 * automations it may start and the file syncs (`<model>.<sync>`) it may run. A declaration shows no more than this.
 */
export type WorkspaceScope = {
	readonly outputs: (model: string) => readonly string[];
	/** The columns its create and update grants write, or `all`. */
	readonly writable: (model: string) => ReadonlySet<string> | 'all';
	readonly acts: ReadonlySet<string>;
	readonly automations: ReadonlySet<string>;
	readonly syncs: ReadonlySet<string>;
};

/**
 * The workspace's Code Mode types as one actor reaches them (`scope`): one generator for the checker, the catalogue's
 * automation lines and `declarationOf`.
 */
export function workspaceTypes(manifest: EngineManifest, scope: WorkspaceScope): WorkspaceTypes {
	const full = layered(manifest);
	const layerTargets = layers(manifest);
	// Single source of truth: `tables_of` + `exposed` match `catalog()` / `describe_workspace` / runtime queries.
	const tables = tables_of(manifest.models, manifest.relationships);
	const modelNames = Object.keys(full.models).sort();
	const rowEntries: string[] = [];
	const fieldUnionEntries: string[] = [];
	const readRequestEntries: string[] = [];
	const actEntries: string[] = [];
	const slices = new Map<string, string>();
	const slice = (name: string, text: string) => {
		const had = slices.get(name);
		slices.set(name, had === undefined ? text : `${had}\n${text}`);
	};
	const block = (head: string, lines: readonly string[]) => [head, ...lines, '}'].join('\n');

	// Relations per model (own + inverse) so nested child keys are allowed on act payloads.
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

	const formatUnion = (items: Iterable<string>): string => {
		const list = [...new Set(items)].sort();
		return list.length > 0 ? list.map((f) => JSON.stringify(f)).join(' | ') : 'string';
	};

	// a where's typed arms, per model the actor reads: its period fields' operators, and each link to another such model's
	// `is`; the rest of a where is the store's to check
	const readableOf = (model: string) =>
		new Set(scope.outputs(model).flatMap((output) => exposed(manifest, model, model, model, output)));
	const periodsOf = (model: string) => {
		const readable = readableOf(model);
		return Object.entries(tables[model]?.fields ?? {}).flatMap(([field, spec]) =>
			spec.kind === 'period' && spec.many !== true && readable.has(field) ? [[field, spec.of] as const] : []
		);
	};
	const linksOf = (model: string) =>
		Object.entries(tables[model]?.fields ?? {}).flatMap(([field, spec]) =>
			spec.kind === 'ref' && typeof spec.to === 'string' && spec.many !== true ? [[field, spec.to] as const] : []
		);
	const typedWhere = new Set(modelNames.filter((name) => periodsOf(name).length > 0));
	for (let grew = true; grew; ) {
		grew = false;
		for (const name of modelNames)
			if (
				!typedWhere.has(name) &&
				scope.outputs(name).length > 0 &&
				linksOf(name).some(([, to]) => typedWhere.has(to))
			) {
				typedWhere.add(name);
				grew = true;
			}
	}
	const whereOf = (model: string) =>
		typedWhere.has(model) ? `CodeModeWhere[${JSON.stringify(model)}]` : undefined;
	const whereEntry = (model: string, self: string) =>
		`  readonly ${safeKeyOf(model)}: { ${[
			...periodsOf(model).map(([field, of]) => `${safeKeyOf(field)}?: CodeModePeriodWhere<${JSON.stringify(of)}>`),
			...linksOf(model).flatMap(([field, to]) => {
				const target = whereOf(to);
				return target === undefined ? [] : [`${safeKeyOf(field)}?: CodeModeLinkWhere<${target}>`];
			}),
			`and?: Array<${self}>`,
			`or?: Array<${self}>`,
			`not?: ${self}`,
			'[field: string]: any'
		].join('; ')} };`;
	const whereEntries: string[] = [];

	type LayerNode = {
		/** The model this layer reads. */
		readonly model: string;
		readonly fields: Set<string>;
		/** The fields a read orders this layer by (`order_by`), as the store sorts. */
		readonly sortable: Set<string>;
		readonly children: Map<string, LayerNode>;
	};
	const makeNode = (model: string): LayerNode => ({
		model,
		fields: new Set<string>(),
		sortable: new Set<string>(),
		children: new Map()
	});
	// a field of unknown kind (a computed one) is left to the store's own answer
	const sortable = (model: string, field: string): boolean => {
		if (SYSTEM_COLUMN_SET.has(field)) return SORTABLE_SYSTEM.has(field);
		const spec = tables[model]?.fields[field];
		return spec === undefined || (spec.many !== true && !UNSORTABLE.has(spec.kind));
	};

	const renderLayerNode = (node: LayerNode, fallbackFields: string, depth: number): string => {
		const fieldUnion = node.fields.size > 0 ? formatUnion(node.fields) : fallbackFields,
			sortUnion =
				node.fields.size === 0
					? fallbackFields
					: node.sortable.size > 0
						? formatUnion(node.sortable)
						: 'never';
		const where = whereOf(node.model);
		const base = `CodeModeReadBase<${fieldUnion}, ${sortUnion}${where === undefined ? '' : `, ${where}`}>`;
		if (node.children.size === 0 || depth > 5) return base;
		const childProps = [...node.children.entries()]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([rel, child]) => `${safeKeyOf(rel)}?: ${renderLayerNode(child, 'string', depth + 1)}`);
		return `(${base} & { ${childProps.join('; ')} })`;
	};

	for (const name of modelNames) {
		const table = tables[name];
		const outputs = scope.outputs(name);
		const writes = (verb: string) => scope.acts.has(`${name}.${verb}`);
		if (table === undefined || (outputs.length === 0 && !['create', 'update', 'delete', 'import'].some(writes)))
			continue;
		// the fields this actor reads: what its outputs expose at the root
		const readable = new Set(outputs.flatMap((output) => exposed(manifest, name, name, name, output)));
		const fieldNames = Object.keys(table.fields).sort();
		const computedNames = Object.keys(table.computed ?? {})
			.filter((f) => readable.has(f))
			.sort();
		const safeModel = safeKeyOf(name);

		const rowProps = [
			'id: string',
			'revision?: number',
			'created_at?: string',
			'updated_at?: string',
			...fieldNames
				.filter((f) => readable.has(f))
				.map((f) => `${safeKeyOf(f)}?: ${fieldKindToTs(table.fields[f], true)}`),
			...computedNames.map((f) => `${safeKeyOf(f)}?: any`),
			'[relation: string]: any'
		];
		const row = `  readonly ${safeModel}: { ${rowProps.join('; ')} };`;
		const fields = `  readonly ${safeModel}: ${formatUnion([...SYSTEM_BASE_FIELDS, ...readable])};`;

		const exp = full.exposures[name],
			where = whereOf(name),
			whereLine = where === undefined ? undefined : whereEntry(name, where);
		if (whereLine !== undefined) whereEntries.push(whereLine);
		let request: string | undefined;
		if (exp !== undefined && outputs.length > 0) {
			const rootNode = makeNode(name);
			const targets = layerTargets[name] ?? {};
			for (const [outputName, outputLayers] of Object.entries(exp.outputs)) {
				if (!outputs.includes(outputName)) continue;
				for (const layerPath of Object.keys(outputLayers)) {
					const parts = layerPath.split('.');
					if (parts[0] !== name) continue;
					let cur = rootNode;
					for (const [at, seg] of parts.slice(1).entries()) {
						let next = cur.children.get(seg);
						if (next === undefined) {
							next = makeNode(targets[parts.slice(0, at + 2).join('.')] ?? name);
							cur.children.set(seg, next);
						}
						cur = next;
					}
					const targetModel = targets[layerPath] ?? name;
					for (const f of [
						...SYSTEM_BASE_FIELDS,
						...exposed(manifest, name, layerPath, targetModel, outputName)
					]) {
						cur.fields.add(f);
						if (sortable(targetModel, f)) cur.sortable.add(f);
					}
				}
			}
			request = `  readonly ${safeModel}?: ${renderLayerNode(rootNode, `CodeModeModelFields[${JSON.stringify(name)}]`, 0)};`;
		} else if (outputs.length > 0)
			request = `  readonly ${safeModel}?: CodeModeReadBase<CodeModeModelFields[${JSON.stringify(name)}]${where === undefined ? '' : `, CodeModeModelFields[${JSON.stringify(name)}], ${where}`}>;`;

		const writable = scope.writable(name),
			writesColumn = (column: string) => writable === 'all' || writable.has(column);
		const rels = [...(relsByModel.get(name) ?? [])].filter((r) => !(r in table.fields) && writesColumn(r));
		const writeProps = [
			'$id?: string',
			'id?: string',
			'revision?: number',
			...fieldNames.filter(writesColumn).map((f) => `${safeKeyOf(f)}?: ${fieldKindToTs(table.fields[f])}`),
			...rels.map((r) => `${safeKeyOf(r)}?: any`)
		];
		const targetType = '{ id: string; revision?: number; [k: string]: any }';
		const writeRowType = `{ ${writeProps.join('; ')} }`;
		const acts = [
			...(writes('create') ? [`  readonly ${JSON.stringify(`${name}.create`)}?: Array<${writeRowType}>;`] : []),
			...(writes('import')
				? [
						`  readonly ${JSON.stringify(`${name}.import`)}?: { rows: Array<${writeRowType}>; on_conflict: "update" | "keep" | "refuse"; on_missing?: "create" | "skip"; prune?: Record<string, any>; dry_run?: true };`
					]
				: []),
			...(writes('update')
				? [`  readonly ${JSON.stringify(`${name}.update`)}?: Array<{ target: ${targetType}; set: ${writeRowType} }>;`]
				: []),
			...(writes('delete')
				? [`  readonly ${JSON.stringify(`${name}.delete`)}?: Array<{ target: ${targetType} } | ${targetType}>;`]
				: [])
		];
		rowEntries.push(row);
		fieldUnionEntries.push(fields);
		if (request !== undefined) readRequestEntries.push(request);
		actEntries.push(...acts);
		slice(
			name,
			[
				block('interface CodeModeModelRows {', [row]),
				block('interface CodeModeModelFields {', [fields]),
				...(whereLine === undefined ? [] : [block('interface CodeModeWhere {', [whereLine])]),
				...(request === undefined ? [] : [block('interface CodeModeReadRequest {', [request])]),
				...(acts.length === 0 ? [] : [block('interface CodeModeActs {', acts)])
			].join('\n')
		);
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

	const runArms: string[] = [];
	const signatures = new Map<string, string>();
	for (const name of Object.keys(manifest.automations ?? {}).sort()) {
		const spec = manifest.automations[name];
		if (spec === undefined || spec.agent === 'never' || !scope.automations.has(name)) continue;
		const fieldEntries = Object.entries(automation_fields(spec.input)).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0
		);
		const props = fieldEntries.map(([k, f]) => {
			const optional = f.optional === true || 'default' in f;
			const tsType = inputKindToTs(f, manifest.custom_fields);
			return `${safeKeyOf(k)}${optional ? '?' : ''}: ${f.optional === true ? `${tsType} | null` : tsType}`;
		});
		const required = fieldEntries.some(([, f]) => f.optional !== true && !('default' in f));
		const input = props.length === 0 ? 'Record<string, never>' : `{ ${props.join('; ')} }`;
		const arm = `  | ({ automation: ${JSON.stringify(name)}; key?: string } & ({ input${required ? '' : '?'}: ${input}; input_file?: never } | { input_file: string; input?: never }))`;
		runArms.push(arm);
		signatures.set(name, `${name}(${props.length === 0 ? '{}' : input})`);
		slice(name, ['type CodeModeRunInput =', arm, ';'].join('\n'));
	}

	const syncArms: string[] = [];
	for (const modelName of Object.keys(manifest.exposures ?? {}).sort()) {
		const syncs = manifest.exposures[modelName]?.syncs ?? {};
		for (const syncName of Object.keys(syncs).sort()) {
			if (syncs[syncName]?.with !== 'file' || !scope.syncs.has(`${modelName}.${syncName}`)) continue;
			const arm = `  | { model: ${JSON.stringify(modelName)}; sync: ${JSON.stringify(syncName)}; input: { mode: "import"; file: string; context?: Record<string, any> } | { mode: "template" | "export"; to?: string; where?: Record<string, any>; context?: Record<string, any> }; key?: string }`;
			syncArms.push(arm);
			slice(`${modelName}.${syncName}`, ['type CodeModeSyncInput =', arm, ';'].join('\n'));
		}
	}

	const decls = [
		block('interface CodeModeModelRows {', rowEntries),
		'type CodeModeAllRows = CodeModeModelRows & CodeModeLedgerRows;',
		block('interface CodeModeModelFields {', fieldUnionEntries),
		block('interface CodeModeWhere {', whereEntries),
		block('interface CodeModeReadRequest {', [
			...readRequestEntries,
			'  readonly "$logs"?: CodeModeLedgerLogs;',
			'  readonly "$runs"?: CodeModeLedgerRuns;',
			'  readonly "$approvals"?: CodeModeLedgerApprovals;',
			'  readonly "$audit"?: CodeModeLedgerAudit;'
		]),
		block('interface CodeModeActs {', actEntries),
		...(runArms.length > 0 ? ['type CodeModeRunInput =', ...runArms, ';'] : []),
		...(syncArms.length > 0 ? ['type CodeModeSyncInput =', ...syncArms, ';'] : [])
	].join('\n');

	return { decls, slices, signatures, automations: runArms.length > 0, syncs: syncArms.length > 0 };
}

type Declared = Pick<AgentTool, 'name' | 'description' | 'input' | 'output'>;

const byName = (tools: readonly Declared[]) =>
	[...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** A method's declaration line: its input (`input` when the workspace types it, else its schema's) and its answer. */
const signature = (t: Declared, input?: string): string =>
	t.name === 'read' && input === undefined
		? `  readonly read: ${GENERIC_READ};`
		: `  readonly ${safeKeyOf(t.name)}: (${input ?? GENERIC_PARAMS[t.name] ?? `input${OPTIONAL_ONLY_INPUT(t.input) ? '?' : ''}: ${jsonSchemaToTs(t.input)}`}) => ${KNOWN_RETURNS[t.name] ?? (t.output === undefined ? 'Promise<any>' : `Promise<${jsonSchemaToTs(t.output)}>`)};`;

/** A method under its description as a doc comment. */
const documented = (t: Declared, declaration = signature(t)): string[] => {
	const lines = t.description.replaceAll('*/', '*\\/').split('\n');
	return [
		...(lines.length === 1
			? [`  /** ${lines[0]} */`]
			: ['  /**', ...lines.map((line) => `   * ${line}`), '   */']),
		declaration
	];
};

const HTTP_DECL = [
	'/** Present only in a run_js call that passes `http: true` (GET and HEAD) or `http: "send"` (any method; each send asks the person). */',
	'declare function http(request: { method?: string; url: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: Record<string, string>; text: string }>;'
].join('\n');

/**
 * The Code Mode API of an audience and host, as the system prompt carries it: the shared read types, then each script
 * tool's declaration under its description. The workspace's own types are the catalogue's lines and `declarationOf`'s.
 */
export function codeModeApi(tools: readonly Declared[], options: { readonly http: boolean }): string {
	return [
		READ_TYPES,
		'declare const tools: {',
		// `read`'s answer by its request is in its description: the checker alone types it (`CodeModeAnswer`)
		...byName(tools).flatMap((t) =>
			t.name === 'read'
				? documented(t, '  readonly read: (input: { request: CodeModeReadRoots }) => Promise<Record<string, any>>;')
				: documented(t)
		),
		'};',
		...(options.http ? [HTTP_DECL] : [])
	].join('\n');
}

/** One script tool's declaration as `declarationOf` answers it (an MCP tool's, whose schema the catalogue leaves out). */
export const toolDeclaration = (t: Declared): string =>
	['interface CodeModeTools {', ...documented(t), '}'].join('\n');

/**
 * The checker's `.d.ts`: the shared read types and its own (`CHECKER_TYPES`), the workspace's, every script tool (`read`,
 * `act`, `run` and `sync` typed by the workspace), and the script's globals.
 */
export function checkerDts(
	tools: readonly Declared[],
	workspace: WorkspaceTypes | undefined,
	options: { readonly http: boolean; readonly files: boolean }
): string {
	const typed: Readonly<Record<string, string>> =
		workspace === undefined
			? {}
			: {
					act: 'input: { acts: CodeModeActs; key?: string; input_file?: never } | { input_file: string; key?: string; acts?: never }',
					...(workspace.automations ? { run: 'input: CodeModeRunInput' } : {}),
					...(workspace.syncs ? { sync: 'input: CodeModeSyncInput' } : {})
				};
	const methods = byName(tools).map((t) =>
		t.name === 'read' && workspace !== undefined
			? '  readonly read: <K extends keyof CodeModeReadRequest, A = {}>(input: { request: Pick<CodeModeReadRequest, K> & { [P in keyof A]: P extends keyof CodeModeReadRequest ? { aggregate?: A[P] } : `${P & string} is not a model; each read root names a model` } }) => Promise<{ [P in K]: CodeModeAnswer<P extends keyof A ? A[P] : unknown, CodeModeAllRows[P]> }>;'
			: signature(t, typed[t.name])
	);
	return [
		READ_TYPES,
		CHECKER_TYPES,
		workspace?.decls ?? '',
		'interface CodeModeTools {',
		...methods,
		'}',
		'declare const tools: CodeModeTools;',
		'declare function tool(name: keyof CodeModeTools, input?: unknown): Promise<any>;',
		options.http ? HTTP_DECL : '',
		'interface CodeModeInput {',
		options.files
			? '  readonly files: ReadonlyArray<{ readonly id: string; readonly name: string; readonly type: string; readonly size: number; readonly bytes: Uint8Array }>;'
			: '',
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

// ── Post-Execution Result Lint ──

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
