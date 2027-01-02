// `run_js`: inline TypeScript over the workspace SDK (`ctx`), a private module of the person's, or a file of a skill or reference.
import { isJsonList, isJsonObject } from '@norbital-ai/store';
import { Effect, Struct } from 'effect';
import { FacilityFailure, Port, tree_digest } from '@norbital-ai/host-api';
import type { ClientFacts } from '../client-calls.ts';
import { SCRIPT_GLOBALS } from '../code-mode-scope.ts';
import { RUN_JS, runFile, runJs } from '../run-js.ts';
import { MODULE_NAMES, MODULE_SOURCES } from '../skills.generated.ts';
import { type Consent, internal } from './consent.ts';
import { runJsTool } from './definitions.ts';
import { conversationFiles, fileId, namedFiles, storeFile } from './files.ts';
import { err, ok, readsOnly, scriptHttp } from './helpers.ts';
import { referenceHandle, referenceTree } from './references.ts';
import type { ToolTable } from './table.ts';
import type { AddTool, ToolContext } from './types.ts';

/** What a private module is type-checked against. */
const MODULE_GLOBALS = [
	SCRIPT_GLOBALS,
	...MODULE_NAMES.split(', ').map((name) => `declare module ${JSON.stringify(name)};`)
].join('\n');
const MODULES = MODULE_SOURCES.map(
	([path, text]) => [path, new TextEncoder().encode(text)] as const
);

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
	{
		stored_script: file,
		code
	}: { readonly stored_script?: string | undefined; readonly code?: string | undefined },
	runs: Runs
): Program | string => {
	if (file === undefined) {
		if (code === undefined)
			return runs === 'off' ? 'Give inline TypeScript in code.' : 'Give code, or a stored_script.';
		return code.length > RUN_JS.sourceBytes ||
			new TextEncoder().encode(code).length > RUN_JS.sourceBytes
			? `Use at most ${RUN_JS.sourceBytes / 1024} KiB of source. Pass data as separate input files.`
			: { _tag: 'Inline', code };
	}
	if (code !== undefined) return 'Give code or stored_script, not both.';
	if (runs === 'off') return 'This workspace runs no files: give code.';
	if (fileId(file))
		return runs === 'module'
			? { _tag: 'Module', id: file }
			: 'Private scripts run only for staff in the app.';
	const slash = file.indexOf('/');
	return { _tag: 'Tree', name: file.slice(0, Math.max(slash, 0)), entry: file.slice(slash + 1) };
};

/** A skill's or a reference's whole tree, which its file `entry` runs from. */
const treeOf = Effect.fnUntraced(function* (x: ToolContext, name: string, entry: string) {
	if (referenceHandle(name)) return yield* referenceTree(x, name, entry);
	const skill = Object.hasOwn(x.skills, name) ? x.skills[name] : undefined;
	if (skill === undefined)
		return yield* FacilityFailure.invalid(
			`No skill '${name}': stored_script is '<skill>/<path>'. Skills: ${Object.keys(x.skills).join(', ') || 'none'}.`
		);
	if (!skill.files.includes(entry))
		return yield* FacilityFailure.invalid(
			`The skill ${name} has no file '${entry}'. Its files: ${skill.files.slice(0, 40).join(', ')}.`
		);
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
		typeService.check_script({ code: '', scopeDts: MODULE_GLOBALS, moduleFiles }, signal)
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
	/** What the step's inline scripts are type-checked against, resolved once every tool is bound. */
	scopeDts: () => string
): void {
	const { guest, bundler, files: store } = x.engine;
	if (guest === undefined) return;
	const agent = x.mode === 'agent',
		http = scriptHttp(x),
		modules = store !== undefined && x.inApp && internal(x.authority),
		runs = bundler === undefined ? 'off' : modules ? 'module' : 'tree';
	const definition = runJsTool({
		bundler: runs,
		http: http === undefined ? 'off' : x.child ? 'read' : 'send',
		files: store !== undefined
	});
	const keep =
		!agent || store === undefined
			? undefined
			: (file: { name: string; mime: string; bytes: Uint8Array }) =>
					Effect.andThen(x.beforeCall ?? Effect.void, () => storeFile(x, store, file));
	/** What a script's calls of `ctx` run, each under an id of its own. */
	const caller = (call: string) => {
		let used = 0;
		return (name: string, input: unknown) =>
			table.get(name) === undefined
				? Effect.succeed(err('it is not yours to call here.'))
				: table.run(name, input, `${call}:${++used}`);
	};
	const { actor, policies } = x.authority,
		{ now, today } = x.bindings,
		facts: ClientFacts = { clock: { now, today }, actor, policies };

	add(definition, function* (i, invocation) {
		const program = programOf(i, runs);
		if (typeof program === 'string') return err(program);
		if (i.files !== undefined)
			return err('files goes inside input: run_js { code, input: { files: [{ id }] } }.');
		const asks = i.http;
		if (program._tag === 'Inline' && (asks !== undefined || i.args !== undefined))
			return err('args and http go with stored_script: inline code reads input, and has no fetch.');
		if (asks) {
			if (program._tag === 'Module')
				return err('A private script has no fetch: run it without http.');
			if (http === undefined)
				return err('Your policies do not grant scripts HTTP: run it without http.');
		}
		if (asks === 'send') {
			if (!agent) return err('Plan mode is read-only: run without http: "send".');
			if (x.child)
				return err(
					'Subagents cannot run approval-gated HTTP sends; return what you found to the main agent.'
				);
			const held = consent.hold(definition.name, i, 'run a script that sends HTTP');
			if (held !== undefined) return held;
		}
		const granted =
			http === undefined || !asks ? undefined : asks === 'send' ? http : readsOnly(http);

		const given = i.input ?? null,
			refs = namedFiles(given),
			listed = isJsonObject(given) ? given['files'] : undefined;
		if (refs.length === 0 && listed !== undefined && !(isJsonList(listed) && listed.length === 0))
			return err('input.files names stored files: [{ id }]. Give other data another key.');
		const input = refs.length > 0 && isJsonObject(given) ? Struct.omit(given, ['files']) : given;
		const named = yield* conversationFiles(
			x,
			refs,
			program._tag === 'Inline'
				? 'inline'
				: program._tag === 'Module'
					? { entry: program.id }
					: undefined
		);
		const { inputs = [], sources = [] } = Object.groupBy(named, ({ name }) =>
			program._tag === 'Module' && name.endsWith('.ts') ? 'sources' : 'inputs'
		);

		if (program._tag === 'Inline') {
			const outcome = yield* runJs({
				code: program.code,
				input,
				guest,
				client: { ...facts, call: caller(invocation) },
				files: inputs,
				invocation,
				keep,
				scopeDts: scopeDts(),
				typeService: x.typeService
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
			if (entry === undefined) return err('Give the id of a TypeScript (.ts) file.');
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
