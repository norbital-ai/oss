// The types a Code Mode script is checked against: `ctx`, the pages' own client, over the names this actor may read, write
// and start (`scriptNames`), and `tools`, those of `CodeModeTools` the step holds. The workspace's shapes are never
// spelled here; the checker derives them.
import type { Kind } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import { automation_fields } from '../../decl/runtime/automation-input.ts';
import type { Authority } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { scriptNames } from './code-mode-names.ts';
import { isList, isObj } from './json.ts';
import type { AgentTool } from './tools/types.ts';

export type DeclaredTool = Pick<AgentTool, 'name' | 'description' | 'input' | 'output'>;

export const safeKeyOf = (name: string): string =>
	/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

export const byName = <T extends { readonly name: string }>(items: readonly T[]): T[] =>
	items.toSorted((a, b) => Number(a.name > b.name) - Number(a.name < b.name));

const literals = (values: readonly Json[]): string =>
	values.map((v) => JSON.stringify(v)).join(' | ') || 'never';
/** The JSON Schema types one TypeScript word says. */
const SCALARS: ReadonlyMap<Json | undefined, string> = new Map([
	['string', 'string'],
	['boolean', 'boolean'],
	['null', 'null'],
	['number', 'number'],
	['integer', 'number']
]);
/** An object schema's fields; `inner` spells a nested schema. */
const objectToTs = (
	schema: { readonly [key: string]: Json },
	inner: (one: Json | undefined) => string
): string => {
	const { properties, required = [], additionalProperties: open } = schema;
	const entries = Object.entries(isObj(properties) ? properties : {}).map(([key, value]) => {
		const mark = isList(required) && required.includes(key) ? '' : '?';
		return `readonly ${safeKeyOf(key)}${mark}: ${inner(value)}`;
	});
	if (open === true || isObj(open))
		entries.push(`readonly [key: string]: ${inner(open)} | undefined`);
	return entries.length === 0 ? '{ readonly [key: string]: Json }' : `{ ${entries.join('; ')} }`;
};
/** A JSON Schema (a host or MCP tool's) as TypeScript; what it leaves open is `Json`. */
export function jsonSchemaToTs(schema: Json | undefined, depth = 0): string {
	if (!isObj(schema) || depth > 5) return 'Json';
	const inner = (one: Json | undefined) => jsonSchemaToTs(one, depth + 1);
	const { type, enum: values, prefixItems, items } = schema,
		arms = schema['anyOf'] ?? schema['oneOf'];
	if (isList(values)) return literals(values);
	if ('const' in schema) return JSON.stringify(schema['const']);
	if (isList(arms)) return [...new Set(arms.map(inner))].join(' | ') || 'Json';
	if (isList(type)) return type.map((one) => inner({ ...schema, type: one })).join(' | ');
	if (type === 'object') return objectToTs(schema, inner);
	if (type !== 'array') return SCALARS.get(type) ?? 'Json';
	return isList(prefixItems)
		? `[${prefixItems.map(inner).join(', ')}]`
		: `readonly (${inner(items)})[]`;
}

/** Whether a tool may be called without an input. */
export const optionalInput = (schema: Json): boolean =>
	!isObj(schema) || !Array.isArray(schema['required']) || schema['required'].length === 0;

const declared = (t: DeclaredTool): string =>
	`  readonly ${safeKeyOf(t.name)}: (input${optionalInput(t.input) ? '?' : ''}: ${jsonSchemaToTs(t.input)}) => Promise<${jsonSchemaToTs(t.output)}>;`;

/** A field's key, marked when a call may leave it out. */
const fieldKey = (name: string, { optional, default: preset }: Kind): string =>
	`${safeKeyOf(name)}${optional === true || preset !== undefined ? '?' : ''}`;
const fieldSignature = ([name, kind]: readonly [string, Kind]): string =>
	`${fieldKey(name, kind)}: ${kindSignature(kind)}`;
const oneOf = (kind: Kind): string => {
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
			return literals(kind.values);
		case 'state':
			return literals(Object.keys(kind.states));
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
			return `{ ${Object.entries(kind.fields).map(fieldSignature).join('; ')} }`;
		case 'record':
			return `Record<string, ${kindSignature(kind.of)}>`;
		case 'union':
			if (!('arms' in kind)) return 'Json';
			return Object.entries(kind.arms)
				.map(([arm, fields]) => {
					const tag = `${safeKeyOf(kind.by)}: ${JSON.stringify(arm)}`;
					return `{ ${[tag, ...Object.entries(fields).map(fieldSignature)].join('; ')} }`;
				})
				.join(' | ');
		case 'json':
		case 'custom':
			return 'Json';
	}
};
const kindSignature = (kind: Kind): string => {
	const one = oneOf(kind);
	if (kind.many !== true) return one;
	return one.includes('|') ? `(${one})[]` : `${one}[]`;
};

/** An automation's input field: one it may leave out takes null too. */
const inputSignature = ([name, kind]: readonly [string, Kind]): string => {
	const type = kindSignature(kind),
		absent = kind.optional === true && !type.includes('null') ? ' | null' : '';
	return `${fieldKey(name, kind)}: ${type}${absent}`;
};
/** Compact one-line automation signatures for the catalogue index (pure manifest metadata, zero `any`). */
export function automationSignatures(
	manifest: EngineManifest,
	scope: Pick<WorkspaceScope, 'automations'>
): ReadonlyMap<string, string> {
	const offered = Object.entries(manifest.automations).filter(
		([name, spec]) => scope.automations.has(name) && spec.agent !== 'never'
	);
	return new Map(
		offered.map(([name, spec]) => {
			const fields = Object.entries(automation_fields(spec.input)).map(inputSignature);
			return [name, fields.length === 0 ? `${name}()` : `${name}({ ${fields.join(', ')} })`];
		})
	);
}

const SCRIPT_GLOBAL_MEMBERS = `const console: { log(...a: readonly (string | number | boolean | null | object | undefined)[]): void; warn(...a: readonly (string | number | boolean | null | object | undefined)[]): void; error(...a: readonly (string | number | boolean | null | object | undefined)[]): void; info(...a: readonly (string | number | boolean | null | object | undefined)[]): void };
const crypto: { randomUUID(): string };
class TextEncoder { encode(input?: string): Uint8Array; }
class TextDecoder { constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }); decode(input?: ArrayBufferView | ArrayBuffer, options?: { stream?: boolean }): string; }
class Buffer extends Uint8Array { static from(value: string, encoding?: string): Buffer; static from(value: ArrayBuffer | ArrayBufferView | readonly number[]): Buffer; static alloc(size: number, fill?: number | string, encoding?: string): Buffer; static allocUnsafe(size: number): Buffer; static concat(list: readonly Uint8Array[], totalLength?: number): Buffer; static isBuffer(value: object | string | number | boolean | null | undefined): value is Buffer; toString(encoding?: string, start?: number, end?: number): string; }
class URL { constructor(url: string, base?: string | URL); href: string; origin: string; protocol: string; host: string; hostname: string; port: string; pathname: string; search: string; hash: string; readonly searchParams: URLSearchParams; toString(): string; }
class URLSearchParams { constructor(init?: string | readonly (readonly [string, string])[] | Record<string, string>); get(name: string): string | null; getAll(name: string): string[]; has(name: string): boolean; set(name: string, value: string): void; append(name: string, value: string): void; delete(name: string): void; toString(): string; [Symbol.iterator](): IterableIterator<[string, string]>; }
function atob(data: string): string;
function btoa(data: string): string;
function structuredClone<T>(value: T): T;`;

export const SCRIPT_GLOBALS = SCRIPT_GLOBAL_MEMBERS.split('\n')
	.map((line) => `declare ${line}`)
	.join('\n');

/** The actor's reach over the workspace, as literal names (`workspaceScope`). */
export type WorkspaceScope = {
	/** The columns and nested relations a write may set at `path`; every one the model declares for an administrator. */
	readonly writable: (
		model: string,
		verb: 'create' | 'update',
		path: string
	) => ReadonlySet<string>;
	readonly acts: ReadonlySet<string>;
	readonly automations: ReadonlySet<string>;
	/** The syncs (`<model>.<sync>`) they may start. */
	readonly syncs: ReadonlySet<string>;
	readonly settings: 'none' | 'own' | 'workspace';
};

/** The tools `NativeCodeModeTools` types; any other is typed by its JSON Schemas. */
const NATIVE_SCRIPT_TOOLS = new Set([
	'runs',
	'logs',
	'audit',
	'settings',
	'read_file',
	'read_output',
	'convert',
	'ffmpeg',
	'download',
	'history',
	'memory',
	'read_messages',
	'geocode'
]);

const members = (entries: readonly string[]): string =>
	entries.length === 0 ? '{}' : `{\n${entries.join('\n')}\n}`;

const SDK = "import('@norbital-ai/fuselage')";
/** The writes of `ctx`, by verb. */
export const WRITE_VERBS = ['create', 'update', 'delete', 'import', 'erase'] as const;
const WRITE_PATH = new RegExp(`^ctx\\.(${WRITE_VERBS.join('|')})\\.([^.]+)$`);
/** A call's full path (`ctx.update.<model>`), from the short name the catalogue lists it by. */
const callPath = (named: string, scope: WorkspaceScope, tools: readonly DeclaredTool[]): string => {
	const [model, verb] = named.split('.');
	if (scope.acts.has(named)) return `ctx.${verb}.${model}`;
	if (scope.syncs.has(named)) return `ctx.sync_control.${named}`;
	return tools.some((tool) => tool.name === named) ? `tools.${named}` : named;
};
/** One call: the type of what it takes, for the checker to spell out, and the call as a script writes it around that. */
export type CallInput = { readonly type: string; readonly call: (input: string) => string };
/**
 * What one call takes: `ctx.query.<model>[.<query>]`, `ctx.update.<model>` (or another write), `ctx.run.<automation>`,
 * `ctx.sync_control.<model>.<sync>` or `tools.<name>`, or a write, sync or tool as the catalogue lists it; undefined for
 * what this actor does not hold.
 */
export function callInput(
	named: string,
	scope: WorkspaceScope,
	tools: readonly DeclaredTool[]
): CallInput | undefined {
	const path = callPath(named, scope, tools),
		[, tool] = /^tools\.([^.]+)$/.exec(path) ?? [];
	if (tool !== undefined)
		return tools.some(({ name }) => name === tool)
			? { type: `Parameters<typeof tools[${JSON.stringify(tool)}]>[0]`, call: (input) => `tools.${tool}(${input})` }
			: undefined;
	const [, verb, written] = WRITE_PATH.exec(path) ?? [];
	if (verb !== undefined)
		return scope.acts.has(`${written}.${verb}`)
			? { type: `${SDK}.WriteInput<${JSON.stringify(`${written}.${verb}`)}>`, call: (input) => `${path}(${input})` }
			: undefined;
	const [, member, of = ''] = /^ctx\.(query|run|sync_control)\.(.+)$/.exec(path) ?? [],
		quoted = JSON.stringify(of);
	switch (member) {
		case 'query': {
			const [model = '', query] = of.split('.');
			return {
				type: `${SDK}.CodeModeQueryShown<${[model, ...(query === undefined ? [] : [query])].map((name) => JSON.stringify(name)).join(', ')}>`,
				call: (input) => `ctx.query.${model}(${input})`
			};
		}
		case 'run':
			return scope.automations.has(of)
				? { type: `${SDK}.StartInput<${quoted}>`, call: (input) => `ctx.run(${quoted}, ${input})` }
				: undefined;
		case 'sync_control': {
			const names = of.split('.').map((name) => JSON.stringify(name)).join(', ');
			return scope.syncs.has(of)
				? { type: `${SDK}.SyncControlInput<${names}>`, call: (input) => `ctx.sync_control(${names}, ${input})` }
				: undefined;
		}
		default:
			return undefined;
	}
}

/** The type of a row of `query`, for the checker to spell out, less what every row may carry of its approval and syncs. */
export const rowType = (model: string, query: string): string =>
	`Omit<${SDK}.QueryRow<${JSON.stringify(model)}, ${JSON.stringify(query)}>, \`$\${string}\`>`;

/** The workspace a script has a client of, as one actor reaches it. */
export type ScriptWorkspace = {
	readonly manifest: EngineManifest;
	readonly authority: Authority;
	readonly scope: WorkspaceScope;
};
/**
 * The declarations a script is checked under: `ctx`, `tools`, `input` and the isolate's globals. Without a workspace (an
 * automation's `infer`, lent a few read-only tools) there is no `ctx`, and every tool is typed by its JSON Schemas.
 */
export function buildCodeModeScopeDts(
	workspace: ScriptWorkspace | undefined,
	tools: readonly DeclaredTool[],
	options: { readonly http: boolean; readonly files: boolean }
): string {
	const sorted = byName(tools);
	const native =
			workspace === undefined ? [] : sorted.filter((t) => NATIVE_SCRIPT_TOOLS.has(t.name)),
		extra = sorted.filter((t) => !native.includes(t));
	return [
		"import type { CodeModeHttpRequest, CodeModeHttpResponse, CodeModeScriptInput, CodeModeTools as SdkTools, Json, ScriptCtx } from '@norbital-ai/fuselage';",
		'export {};',
		...(workspace === undefined
			? []
			: [scriptNames(workspace.manifest, workspace.authority, workspace.scope)]),
		'declare global {',
		`type CodeModeExtraTools = ${members(extra.map(declared))};`,
		...(workspace === undefined
			? ['type CodeModeTools = CodeModeExtraTools;']
			: [
					`type CodeModeTools = SdkTools<${JSON.stringify(workspace.scope.settings)}, ${literals(native.map((t) => t.name))}, CodeModeExtraTools>;`,
					`const ctx: ScriptCtx<${JSON.stringify(workspace.authority.actor.kind)}>;`
				]),
		'const tools: CodeModeTools;',
		'function tool<K extends keyof CodeModeTools>(name: K, input?: Json): Promise<Json>;',
		...(options.http
			? ['function http(request: CodeModeHttpRequest): Promise<CodeModeHttpResponse>;']
			: []),
		`type CodeModeInput = CodeModeScriptInput<${options.files}>;`,
		SCRIPT_GLOBAL_MEMBERS,
		'}'
	].join('\n');
}
