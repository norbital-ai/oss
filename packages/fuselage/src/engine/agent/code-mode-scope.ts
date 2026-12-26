// The types a Code Mode script is checked against: `ctx`, the pages' own client, over the names this actor may read, write
// and start (`scriptNames`). The workspace's shapes are never spelled here; the checker derives them.
import type { Kind } from '@norbital-ai/store/kind';
import type { Json } from '../../decl/values.ts';
import { automation_fields } from '../../decl/runtime/automation-input.ts';
import type { Authority } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { scriptNames } from './code-mode-names.ts';

const safeKeyOf = (name: string): string =>
	/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

const literals = (values: readonly Json[]): string =>
	values.map((v) => JSON.stringify(v)).join(' | ') || 'never';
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
			return 'string';
		case 'ref':
			return 'Id';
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
			return kind.shape === undefined ? 'Json' : kindSignature(kind.shape);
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
/** Each automation's start on one line, as a page and a script write it, for the catalogue (pure manifest metadata, zero `any`). */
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
			return [name, `ctx.run(${JSON.stringify(name)}, ${fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`})`];
		})
	);
}

const SCRIPT_GLOBAL_MEMBERS = `const console: { log(...a: readonly (string | number | boolean | null | object | undefined)[]): void; warn(...a: readonly (string | number | boolean | null | object | undefined)[]): void; error(...a: readonly (string | number | boolean | null | object | undefined)[]): void; info(...a: readonly (string | number | boolean | null | object | undefined)[]): void };
const crypto: { randomUUID(): \`\${string}-\${string}-\${string}-\${string}-\${string}\` };
class TextEncoder { encode(input?: string): Uint8Array; }
class TextDecoder { constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }); decode(input?: ArrayBufferView | ArrayBuffer, options?: { stream?: boolean }): string; }
class Buffer extends Uint8Array { static from(value: string, encoding?: string): Buffer; static from(value: ArrayBuffer | ArrayBufferView | readonly number[]): Buffer; static alloc(size: number, fill?: number | string, encoding?: string): Buffer; static allocUnsafe(size: number): Buffer; static concat(list: readonly Uint8Array[], totalLength?: number): Buffer; static isBuffer(value: object | string | number | boolean | null | undefined): value is Buffer; toString(encoding?: string, start?: number, end?: number): string; }
class URL { constructor(url: string, base?: string | URL); href: string; origin: string; protocol: string; host: string; hostname: string; port: string; pathname: string; search: string; hash: string; readonly searchParams: URLSearchParams; toString(): string; }
class URLSearchParams { constructor(init?: string | readonly (readonly [string, string])[] | Record<string, string>); get(name: string): string | null; getAll(name: string): string[]; has(name: string): boolean; set(name: string, value: string): void; append(name: string, value: string): void; delete(name: string): void; toString(): string; [Symbol.iterator](): IterableIterator<[string, string]>; }
function atob(data: string): string;
function btoa(data: string): string;
function structuredClone<T>(value: T): T;`;

/** The SDK's own values a page imports, which a script finds declared. */
const SDK_VALUES = `const Instant: typeof Sdk.Instant;
const PlainDate: typeof Sdk.PlainDate;
const instance_id: typeof Sdk.instance_id;`;
/** The SDK's own types a workspace's source imports, which a script names as they are. */
const SDK_TYPES = `type Cursor = Sdk.Cursor;
type Decimal = Sdk.Decimal;
type FileRef = Sdk.FileRef;
type Id<C extends string> = Sdk.Id<C>;
type Instant = Sdk.Instant;
type PlainDate = Sdk.PlainDate;
type Point = Sdk.Point;
type ModelName = Sdk.ModelName;
type AutomationName = Sdk.AutomationName;
type QueryRow<C extends string, N = 'default', X = never> = Sdk.QueryRow<C, N, X>;
type Row<C, N = 'default'> = Sdk.Row<C, N>;
type Where<C, N = 'default'> = Sdk.Where<C, N>;
type CreateInput<C> = Sdk.CreateInput<C>;
type UpdateInput<C> = Sdk.UpdateInput<C>;
type WriteInput<N> = Sdk.WriteInput<N>;`;
/** Every value a script finds beside `ctx` and the language, by name: what the reference closes with. */
export const SCRIPT_VALUES: readonly string[] = [
	'input',
	...`${SDK_VALUES}\n${SCRIPT_GLOBAL_MEMBERS}`.split('\n').flatMap((line) => /^(?:const|class|function) (\w+)/.exec(line)?.[1] ?? [])
];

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

const SDK = "import('@norbital-ai/fuselage')";
/** The writes of `ctx`, by verb. */
export const WRITE_VERBS = ['create', 'update', 'delete', 'import', 'erase'] as const;
const WRITE_PATH = new RegExp(`^ctx\\.(${WRITE_VERBS.join('|')})\\.([^.]+)$`);
/** A call's full path (`ctx.update.<model>`), from the short name the catalogue lists it by. */
const callPath = (named: string, scope: WorkspaceScope): string => {
	const [model, verb] = named.split('.');
	return scope.acts.has(named) ? `ctx.${verb}.${model}` : named;
};
/** One call: the type of what it takes, for the checker to spell out, and the call as a script writes it around that. */
export type CallInput = { readonly type: string; readonly call: (input: string) => string };
/**
 * What one call takes: `ctx.query.<model>[.<query>]`, `ctx.update.<model>` (or another write), or a sync or write by its
 * own name; undefined for what this actor does not hold. An automation's line says all of its call.
 */
export function callInput(named: string, scope: WorkspaceScope): CallInput | undefined {
	if (scope.syncs.has(named)) {
		const names = named.split('.').map((name) => JSON.stringify(name)).join(', ');
		return { type: `${SDK}.SyncControlInput<${names}>`, call: (input) => `ctx.sync_control(${names}, ${input})` };
	}
	const path = callPath(named, scope),
		[, verb, written] = WRITE_PATH.exec(path) ?? [];
	if (verb !== undefined)
		return scope.acts.has(`${written}.${verb}`)
			? { type: `${SDK}.WriteInput<${JSON.stringify(`${written}.${verb}`)}>`, call: (input) => `${path}(${input})` }
			: undefined;
	const [, model, query] = /^ctx\.query\.([^.]+)(?:\.(.+))?$/.exec(path) ?? [];
	return model === undefined
		? undefined
		: {
				type: `${SDK}.CodeModeQueryShown<${[model, ...(query === undefined ? [] : [query])].map((name) => JSON.stringify(name)).join(', ')}>`,
				call: (input) => `ctx.query.${model}(${input})`
			};
}

/** The type of a row of `query`, for the checker to spell out, less what every row may carry of its approval and syncs. */
export const rowType = (model: string, query: string): string =>
	`Omit<${SDK}.QueryRow<${JSON.stringify(model)}, ${JSON.stringify(query)}>, \`$\${string}\`>`;

/** The types the reference names of what `ctx` answers, for a script to name too. */
const ANSWER_TYPES = Object.entries({
	Receipt: "ReturnType<typeof ctx.transaction>",
	Run: 'ReturnType<typeof ctx.runs.stop>',
	LogLine: "ReturnType<typeof ctx.logs.list>>['rows'][number]",
	AuditLine: "ReturnType<typeof ctx.audit.list>>['rows'][number]",
	Approval: 'ReturnType<typeof ctx.approvals.list>>[number]',
	Revision: 'ReturnType<typeof ctx.history>>[number]',
	BrowserSnapshot: 'ReturnType<typeof ctx.browser.navigate>'
})
	.map(([name, of]) => `type ${name} = Awaited<${of}${of.includes('>>') ? '' : '>'};`)
	.join(' ');

/** The workspace a script has a client of, as one actor reaches it. */
export type ScriptWorkspace = {
	readonly manifest: EngineManifest;
	readonly authority: Authority;
	readonly scope: WorkspaceScope;
};
/**
 * The declarations a script is checked under: `ctx`, `input` and the isolate's globals. Without a workspace (an
 * automation's `infer`, whose scripts work on its draft) there is no `ctx`.
 */
export function buildCodeModeScopeDts(
	workspace: ScriptWorkspace | undefined,
	options: { readonly files: boolean }
): string {
	return [
		"import type * as Sdk from '@norbital-ai/fuselage';",
		'export {};',
		...(workspace === undefined
			? []
			: [scriptNames(workspace.manifest, workspace.authority, workspace.scope)]),
		'declare global {',
		'type Json = Sdk.Json;',
		...(workspace === undefined
			? []
			: [
					`const ctx: Sdk.ScriptCtx<${JSON.stringify(workspace.authority.actor.kind)}>;`,
					SDK_TYPES,
					SDK_VALUES,
					// (and those the reference declares, as `ctx` answers them)
					ANSWER_TYPES
				]),
		`type CodeModeInput = Sdk.CodeModeScriptInput<${options.files}>;`,
		SCRIPT_GLOBAL_MEMBERS,
		'}'
	].join('\n');
}
