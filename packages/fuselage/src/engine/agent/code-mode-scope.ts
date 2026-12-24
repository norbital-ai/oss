// The types a Code Mode script is checked against: `tools` as `CodeModeTools<Scope>` of `decl/code-mode.ts`, narrowed to
// what this actor may read, write and start. The workspace's own shapes are never spelled here; the checker derives them.
import type { Kind } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import { automation_fields } from '../../decl/runtime/automation-input.ts';
import { layered, type EngineManifest } from '../manifest.ts';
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

/** Script methods that write: record writes, automation starts, decisions, settings and syncs. */
export const MUTATING_SDK_METHODS: ReadonlySet<string> = new Set([
	'act',
	'run',
	'decide',
	'settings',
	'sync'
]);

/** The actor's reach over the workspace, as literal names (`workspaceScope`). */
export type WorkspaceScope = {
	readonly outputs: (model: string) => readonly string[];
	/** The columns and nested relations a write may set at `path`; every one the model declares for an administrator. */
	readonly writable: (
		model: string,
		verb: 'create' | 'update',
		path: string
	) => ReadonlySet<string>;
	readonly acts: ReadonlySet<string>;
	readonly automations: ReadonlySet<string>;
	/** File syncs (`<model>.<sync>`) and the modes each runs in. */
	readonly syncs: ReadonlyMap<string, readonly ('import' | 'template' | 'export')[]>;
	readonly admin: boolean;
	readonly settings: 'none' | 'own' | 'workspace';
};

/** The tools `NativeCodeModeTools` types; any other is typed by its JSON Schemas. */
const NATIVE_SCRIPT_TOOLS = new Set([
	'read',
	'act',
	'run',
	'sync',
	'decide',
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

const union = (items: Iterable<string>): string => literals([...new Set(items)].sort());
const members = (entries: readonly string[]): string =>
	entries.length === 0 ? '{}' : `{\n${entries.join('\n')}\n}`;

/** The columns granted for one callable (`CodeModeWriteGrant`): `'all'`, `true` for a delete, or each layer's columns. */
function writeGrant(
	m: EngineManifest,
	scope: WorkspaceScope,
	callable: string
): string | undefined {
	const dot = callable.lastIndexOf('.'),
		model = callable.slice(0, dot),
		verb = callable.slice(dot + 1);
	const all = layered(m);
	if (all.models[model] === undefined) return undefined;
	if (verb === 'delete') return 'true';
	if (scope.admin) return "'all'";
	const as = verb === 'update' ? 'update' : 'create';
	const paths = Object.entries(all.exposures[model]?.[as]?.columns ?? {}).map(([path, columns]) => {
		const granted = scope.writable(model, as, path);
		return [path, columns, columns.filter((column) => granted.has(column))] as const;
	});
	return paths.every(
		([, columns, granted]) => granted.length > 0 && granted.length === columns.length
	)
		? "'all'"
		: `{ ${paths.flatMap(([path, , granted]) => (granted.length === 0 ? [] : [`readonly ${JSON.stringify(path)}: ${union(granted)}`])).join('; ')} }`;
}

/** The literal names of `CodeModeScope`: what this actor reads, writes, starts and calls. */
function scopeType(
	m: EngineManifest,
	scope: WorkspaceScope,
	tools: readonly string[],
	ledgers: readonly string[]
): string {
	const reads = Object.keys(layered(m).models)
		.sort()
		.flatMap((model) => {
			const outputs = scope.outputs(model);
			return outputs.length === 0 ? [] : [`readonly ${safeKeyOf(model)}: ${union(outputs)};`];
		});
	const acts = [...scope.acts].sort().flatMap((callable) => {
		const grant = writeGrant(m, scope, callable);
		return grant === undefined ? [] : [`readonly ${JSON.stringify(callable)}: ${grant};`];
	});
	const syncs = Object.entries(
		Object.groupBy(scope.syncs, ([full]) => full.slice(0, full.indexOf('.')))
	).map(
		([model, of = []]) =>
			`readonly ${safeKeyOf(model)}: { ${of.map(([full, modes]) => `readonly ${safeKeyOf(full.slice(model.length + 1))}: ${union(modes)}`).join('; ')} };`
	);
	const automations = [...scope.automations].filter((name) => {
		const spec = m.automations[name];
		return spec !== undefined && spec.agent !== 'never';
	});
	return `{
readonly reads: ${members(reads)};
readonly acts: ${members(acts)};
readonly automations: ${union(automations)};
readonly syncs: ${members(syncs)};
readonly ledgers: ${union(ledgers)};
readonly settings: ${JSON.stringify(scope.settings)};
readonly tools: ${union(tools)};
}`;
}

const SDK = "import('@norbital-ai/fuselage')";
/** A call's full path (`tools.act.<model>.<verb>`), from the short name the catalogue lists it by. */
const callPath = (named: string, scope: WorkspaceScope, tools: readonly DeclaredTool[]): string => {
	if (scope.acts.has(named)) return `tools.act.${named}`;
	if (scope.syncs.has(named)) return `tools.sync.${named}`;
	return tools.some((tool) => tool.name === named) ? `tools.${named}` : named;
};
/** What one call takes as types: the `exact` one its input is checked by, and the one `shown` to whoever writes it. */
export type InputType = { readonly exact: string; readonly shown: string };
const same = (type: string): InputType => ({ exact: type, shown: type });

/**
 * The type of what one call takes, for the checker to spell out: `tools.read.<model>[.<relation>]`, `tools.act.<model>.<verb>`,
 * `tools.run.<automation>`, `tools.sync.<model>.<sync>` or any other `tools.<name>`, or a write, sync or tool as the
 * catalogue lists it; undefined for what this actor does not hold.
 */
export function inputType(
	named: string,
	scope: WorkspaceScope,
	tools: readonly DeclaredTool[]
): InputType | undefined {
	const [, name = '', of = ''] =
		/^tools\.([^.]+)(?:\.(.+))?$/.exec(callPath(named, scope, tools)) ?? [];
	if (!tools.some((tool) => tool.name === name)) return undefined;
	const held = new Map([
		['read', of !== ''],
		['act', scope.acts.has(of)],
		['run', scope.automations.has(of)],
		['sync', scope.syncs.has(of)]
	]);
	if (!(held.get(name) ?? of === '')) return undefined;
	const quoted = JSON.stringify(of),
		dot = of.lastIndexOf('.');
	switch (name) {
		case 'read':
			return {
				exact: `${SDK}.CodeModeReadNode<CodeModeScope, ${quoted}>`,
				shown: `${SDK}.CodeModeReadShown<CodeModeScope, ${quoted}>`
			};
		case 'act':
			return same(`NonNullable<${SDK}.CodeModeActs<CodeModeScope>[${quoted}]>`);
		case 'run':
			return same(
				`${SDK}.CodeModeInputFor<${SDK}.CodeModeRunInput<CodeModeScope>, { readonly automation: ${quoted} }>`
			);
		case 'sync':
			return same(
				`${SDK}.CodeModeInputFor<${SDK}.CodeModeSyncInput<CodeModeScope>, { readonly model: ${JSON.stringify(of.slice(0, dot))}; readonly sync: ${JSON.stringify(of.slice(dot + 1))} }>`
			);
		default:
			return same(`Parameters<typeof tools[${JSON.stringify(name)}]>[0]`);
	}
}

/**
 * The declarations a script is checked under: `tools`, `input` and the isolate's globals. Without a workspace (an
 * automation's `infer`, lent a few read-only tools) every tool is typed by its JSON Schemas.
 */
export function buildCodeModeScopeDts(
	workspace: { readonly manifest: EngineManifest; readonly scope: WorkspaceScope } | undefined,
	tools: readonly DeclaredTool[],
	options: { readonly http: boolean; readonly files: boolean; readonly ledgers: readonly string[] }
): string {
	const sorted = byName(tools);
	const native =
			workspace === undefined ? [] : sorted.filter((t) => NATIVE_SCRIPT_TOOLS.has(t.name)),
		extra = sorted.filter((t) => !native.includes(t));
	return [
		"import type { CodeModeHttpRequest, CodeModeHttpResponse, CodeModeScriptInput, CodeModeTools as SdkTools, Json } from '@norbital-ai/fuselage';",
		'export {};',
		'declare global {',
		`type CodeModeExtraTools = ${members(extra.map(declared))};`,
		workspace === undefined
			? 'type CodeModeTools = CodeModeExtraTools;'
			: `type CodeModeScope = ${scopeType(
					workspace.manifest,
					workspace.scope,
					native.map((t) => t.name),
					options.ledgers
				)};
type CodeModeTools = SdkTools<CodeModeScope, CodeModeExtraTools>;`,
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
