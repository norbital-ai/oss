// `run_js`: inline TypeScript over the step's tools, a private module of the person's, or a file of a skill or reference.
import { Effect } from 'effect';
import { FacilityFailure, Port, tree_digest } from '@norbital-ai/host-api';
import type { ToolAnswer } from '../ai.ts';
import { SCRIPT_GLOBALS } from '../code-mode-scope.ts';
import { isObj } from '../json.ts';
import { RUN_JS, runFile, runJs } from '../run-js.ts';
import { MODULE_NAMES, MODULE_SOURCES } from '../skills.generated.ts';
import { type Consent, internal } from './consent.ts';
import { runJsTool } from './definitions.ts';
import type { Declarations } from './describe.ts';
import { conversationFiles, fileId, storeFile } from './files.ts';
import { err, ok, readsOnly, scriptHttp } from './helpers.ts';
import { referenceHandle, referenceTree } from './references.ts';
import type { ToolTable } from './table.ts';
import type { AddTool, ToolContext } from './types.ts';

const MODULE_BUFFER = `declare class Buffer extends Uint8Array {
	static from(value: string, encoding?: string): Buffer;
	static from(value: ArrayBuffer | ArrayBufferView | readonly number[]): Buffer;
	static alloc(size: number, fill?: number | string, encoding?: string): Buffer;
	static allocUnsafe(size: number): Buffer;
	static concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
	static isBuffer(value: object | string | number | boolean | null | undefined): value is Buffer;
	toString(encoding?: string, start?: number, end?: number): string;
}`;
/** What a private module is type-checked against. */
const MODULE_GLOBALS = [
	SCRIPT_GLOBALS,
	MODULE_BUFFER,
	...MODULE_NAMES.split(', ').map((name) => `declare module ${JSON.stringify(name)};`)
].join('\n');
const MODULES = MODULE_SOURCES.map(
	([path, text]) => [path, new TextEncoder().encode(text)] as const
);

/** What the step's inline scripts are type-checked against, resolved once every tool is bound. */
type ScriptTypes = {
	readonly declared: () => Omit<Declarations, 'signatures'>;
	/** The card of a model or automation a refused script names. */
	readonly cardOf: (name: string) => string | undefined;
};

/** What a call runs. */
type Program =
	| { readonly _tag: 'Inline'; readonly code: string }
	/** A stored `.ts` file of the person's, by its id, with the `.ts` files given beside it. */
	| { readonly _tag: 'Module'; readonly id: string }
	/** `entry` in the tree of a skill or a repository reference. */
	| { readonly _tag: 'Tree'; readonly name: string; readonly entry: string };

/** The files a host runs: none, a skill's or reference's, or a person's own modules too. */
type Runs = 'off' | 'tree' | 'module';

const programOf = (
	{ file, code }: { readonly file?: string | undefined; readonly code?: string | undefined },
	runs: Runs
): Program | string => {
	if (file === undefined) {
		if (code === undefined)
			return runs === 'off' ? 'Give inline TypeScript in code.' : 'Give code, or a file to run.';
		return code.length > RUN_JS.sourceBytes ||
			new TextEncoder().encode(code).length > RUN_JS.sourceBytes
			? `Use at most ${RUN_JS.sourceBytes / 1024} KiB of source. Pass data as separate input files.`
			: { _tag: 'Inline', code };
	}
	if (code !== undefined) return 'Omit code to run a file. Omit file to run inline code.';
	if (runs === 'off') return 'This workspace runs no files: give code.';
	if (fileId(file))
		return runs === 'module'
			? { _tag: 'Module', id: file }
			: 'Private scripts run only for staff in the app.';
	const slash = file.indexOf('/');
	return { _tag: 'Tree', name: file.slice(0, Math.max(slash, 0)), entry: file.slice(slash + 1) };
};

/** What a run may send: nothing, GET and HEAD, each other request on its own card (`ask`), or anything (`send`). */
type Grant = 'none' | 'read' | 'ask' | 'send';

/** A skill's or a reference's whole tree, which its file `entry` runs from. */
const treeOf = Effect.fnUntraced(function* (x: ToolContext, name: string, entry: string) {
	if (referenceHandle(name)) return yield* referenceTree(x, name, entry);
	const skill = Object.hasOwn(x.skills, name) ? x.skills[name] : undefined;
	if (skill === undefined)
		return yield* FacilityFailure.invalid(
			`No skill '${name}' is available: file is '<skill>/<path>'.`
		);
	if (!skill.files.includes(entry))
		return yield* FacilityFailure.invalid(`The skill ${name} has no file '${entry}'.`);
	const tree = yield* Effect.forEach(
		skill.files,
		(path) => Effect.map(skill.read(path), (bytes) => [path, bytes] as const),
		{ concurrency: 8 }
	);
	return { digest: skill.digest, tree };
});

/** Refuses a private module that does not type-check, where the host has a type checker. */
const checkModule = Effect.fnUntraced(function* (
	{ typeService }: ToolContext,
	sources: readonly { readonly name: string; readonly bytes: Uint8Array }[]
) {
	if (typeService === undefined) return;
	const decoder = new TextDecoder(),
		moduleFiles = sources.map(({ name, bytes }) => [name, decoder.decode(bytes)] as const);
	const checked = yield* Port.attempt('typing', (signal) =>
		typeService.check_script(
			{ code: '', scopeDts: MODULE_GLOBALS, http: false, moduleFiles },
			signal
		)
	);
	if (!checked.ok)
		yield* FacilityFailure.invalid(
			checked.diagnostics.map(({ message, code }) => `${message} (${code})`).join('\n')
		);
});

export function bindScript(
	x: ToolContext,
	add: AddTool,
	table: Pick<ToolTable, 'get' | 'run'>,
	consent: Consent,
	types: ScriptTypes
): void {
	const { guest, bundler, files: store } = x.engine;
	if (guest === undefined) return;
	const agent = x.mode === 'agent',
		http = scriptHttp(x),
		modules = store !== undefined && x.inApp && internal(x.authority),
		runs = bundler === undefined ? 'off' : modules ? 'module' : 'tree';
	const definition = runJsTool({
		bundler: runs,
		http: http === undefined ? 'off' : agent && !x.child ? 'send' : 'read',
		files: agent && store !== undefined
	});
	const keep =
		!agent || store === undefined
			? undefined
			: (file: { name: string; mime: string; bytes: Uint8Array }) =>
					Effect.andThen(x.beforeCall ?? Effect.void, () => storeFile(x, store, file));
	const isDirect = (name: string) => table.get(name)?.caller === 'direct';
	/** A script's calls of the step's other tools, each under an id of its own. */
	const caller = (call: string) => {
		let used = 0;
		return (name: string, input: unknown): Effect.Effect<ToolAnswer> => {
			if (table.get(name) === undefined)
				return Effect.succeed(
					err(`A script cannot call '${name}': it calls your other tools by name.`)
				);
			if (isDirect(name))
				return Effect.succeed(
					err(`A script cannot call '${name}': call it directly as its own tool call.`)
				);
			return table.run(name, input, `${call}:${++used}`);
		};
	};

	add(definition, function* (i, invocation) {
		const program = programOf(i, runs);
		if (typeof program === 'string') return err(program);
		if (i.http) {
			if (program._tag === 'Module') return err('Private scripts run without HTTP.');
			if (http === undefined)
				return err('Your policies do not grant scripts HTTP: run it without http.');
		}
		let grant: Grant = i.http ? 'read' : 'none';
		if (i.http === 'send') {
			if (!agent) return err('Plan mode is read-only: run without http: "send".');
			if (x.child)
				return err(
					'Subagents cannot run approval-gated HTTP sends; return what you found to the main agent.'
				);
			if (program._tag === 'Inline') {
				// Intercept non-read HTTP sends per-request at the host bridge so the
				// confirmation card displays the concrete resolved URL, method, headers, and body.
				grant = x.approved('http', {}) ? 'send' : 'ask';
			} else {
				const held = consent.hold(definition.name, i, 'run a script that sends HTTP');
				if (held !== undefined) return held;
				grant = 'send';
			}
		}
		const granted =
			http === undefined || grant === 'none'
				? undefined
				: grant === 'read'
					? readsOnly(http)
					: http;

		const named = yield* conversationFiles(
			x,
			i.files ?? [],
			program._tag === 'Inline'
				? 'inline'
				: program._tag === 'Module'
					? { entry: program.id }
					: undefined
		);
		const { inputs = [], sources = [] } = Object.groupBy(named, ({ name }) =>
			program._tag === 'Module' && name.endsWith('.ts') ? 'sources' : 'inputs'
		);
		const given = i.input ?? null;
		if (inputs.length > 0 && given !== null && !isObj(given))
			return err('With files, input is an object: the files join it as input.files.');
		const input = inputs.length > 0 ? (given ?? {}) : given;

		if (program._tag === 'Inline') {
			const outcome = yield* runJs({
				code: program.code,
				input,
				guest,
				http: granted,
				tool: caller(invocation),
				files: inputs,
				invocation,
				keep,
				...types.declared(),
				cardOf: types.cardOf,
				direct: isDirect,
				typeService: x.typeService,
				canSaveModule: runs === 'module' && agent,
				httpSendNeedsConfirm: grant === 'ask'
			});
			const traced = outcome.trace.length === 0 ? {} : { trace: outcome.trace };
			if (outcome.kind === 'done') return { result: outcome.value, ...traced };
			const { name, input: asked, scope, revision } = outcome.inner;
			return {
				confirm: true,
				inner: { name, input: asked },
				scope,
				...(revision === undefined ? {} : { revision }),
				...traced
			};
		}
		if (bundler === undefined) return err('This workspace runs no files: give code.');
		const common = { guest, bundler, inputs, args: i.args ?? [], invocation, keep };
		if (program._tag === 'Module') {
			const [entry] = sources;
			if (entry === undefined) return err('Give a TypeScript file id.');
			yield* checkModule(x, sources);
			const tree = [...sources.map(({ name, bytes }) => [name, bytes] as const), ...MODULES];
			return ok(
				yield* runFile({
					...common,
					entry: entry.name,
					tree,
					digest: tree_digest(tree),
					module: input,
					http: undefined
				})
			);
		}
		if (granted !== undefined && referenceHandle(program.name))
			return err("A repository reference's file runs without fetch: run it without http.");
		const source = yield* treeOf(x, program.name, program.entry);
		return ok(yield* runFile({ ...common, ...source, entry: program.entry, http: granted }));
	});
}
