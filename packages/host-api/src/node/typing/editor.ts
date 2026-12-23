/// <reference types="node" />
// The editor: one workspace in one compiler, opened and closed by its owner, answering what `workspace_lang` and a
// check's types ask. Requests are answered one at a time, over the files as last given. A compiler that is stopped or
// ends is replaced at the next request.
import { Cause, Duration, Effect, Option, Semaphore } from 'effect';
import { startCompiler, TypingError, type Compiler } from './process.ts';
import {
	aliases,
	language,
	type LangCompletion,
	type LangHover,
	type LangOutline,
	type LangTypeText,
	type Language
} from './view.ts';
import {
	config_of,
	diagnosis,
	filesystem,
	holder,
	offset_in,
	PROBE,
	refresh,
	type DiagnosisState,
	type LangDiagnostic,
	type LangPosition
} from './workspace.ts';

/** A type expression's answer, or the errors of asking it. */
export type LangType =
	| {
			readonly diagnostics: readonly LangDiagnostic[];
			/** The names nearest the one a module was asked for and lacks, a value as `typeof <name>`. */
			readonly near?: readonly string[];
			readonly type?: never;
			readonly docs?: never;
			readonly members?: never;
	  }
	| (LangTypeText & { readonly diagnostics?: never });

/** What an editor opens on: one workspace's files and packages, and what its compiler may use. */
export type EditorOptions = {
	/**
	 * Every text file the compiler reads, by workspace-relative path: `src/`, `seed/`, `tests/`, `tsconfig.json`,
	 * `package.json` and the generated `.norbital/` type setup.
	 */
	readonly files: ReadonlyMap<string, string>;
	/** The workspace's locked `node_modules`; other packages are another editor. */
	readonly modules?: string;
	/** A request past this ends with its compiler. Default 60 s. */
	readonly limitMs?: number;
	/** Near this the compiler's collector works harder. Default 2048. */
	readonly memoryMiB?: number;
};

/** One export of one module, alone or as `typeof`: what a component is asked for as. */
const EXPORTED = /^\s*(?:typeof\s+)?(import\((?:'[^']+'|"[^"]+")\)\.\w+)\s*$/;

type Asked<A> = Effect.Effect<A, TypingError>;
/** One open workspace's language server: hovers, definitions, completions and errors, asked one at a time. */
export type Editor = {
	/** The workspace's files from the next request on, unsaved buffers applied; only what differs is read again. */
	readonly change: (files: ReadonlyMap<string, string>) => void;
	readonly hover: (at: LangPosition) => Asked<LangHover | null>;
	readonly definition: (at: LangPosition) => Asked<LangPosition | null>;
	readonly references: (at: LangPosition) => Asked<readonly LangPosition[]>;
	readonly completions: (at: LangPosition) => Asked<readonly LangCompletion[]>;
	/** The complete callable type, retaining constraints, optional/rest parameters and overloads. */
	readonly signature: (at: LangPosition) => Asked<readonly string[]>;
	readonly outline: (path: string) => Asked<readonly LangOutline[]>;
	/** A type expression over the workspace's program, after `imports`. */
	readonly type: (probe: {
		readonly imports: string;
		readonly type: string;
	}) => Asked<LangType | null>;
	/** One file's errors. */
	readonly diagnose: (path: string) => Asked<readonly LangDiagnostic[]>;
	/**
	 * The whole program's TypeScript and Svelte errors: after the first, only files changed since the last and the files
	 * importing them are checked again; the answer is a cold check's.
	 */
	readonly diagnoseAll: Asked<readonly LangDiagnostic[]>;
};

/** The editor of one workspace, its compiler ended with the scope. */
export const makeEditor = Effect.fn('hostApi.editor')(function* ({
	files: given,
	modules,
	limitMs = 60_000,
	memoryMiB = 2048
}: EditorOptions) {
	const held = holder('workspace', modules),
		config = config_of(held),
		reads = filesystem(new Map([[held.root, held]]));
	let files = given;
	let compiler: Compiler | undefined;
	/** The last whole-program diagnosis: it outlives its compiler, so the next checks only what changed. */
	let diagnosed: DiagnosisState | undefined;
	const line = yield* Semaphore.make(1);
	const stop = Effect.gen(function* () {
		if (compiler !== undefined) yield* compiler.stop;
		compiler = undefined;
	});
	yield* Effect.addFinalizer(() => stop);

	/** `reopen` builds the program afresh, its predecessor's types released; none when it was just opened. */
	type Work<A> = (s: Language, reopen: (() => Promise<Language>) | undefined) => Promise<A>;
	const answer = <A>(work: Work<A>, probe?: string): Asked<A> =>
		Effect.gen(function* () {
			const fresh = compiler === undefined;
			const on = (compiler ??= yield* startCompiler(reads, memoryMiB));
			return yield* on.ask(async () => {
				const fileChanges = refresh(held, files, probe);
				await on.update(fresh ? { openProjects: [config] } : { fileChanges });
				const now = () => language(on.project(config), held);
				const reopen = async () => {
					await on.update({ closeProjects: [config] });
					await on.update({ openProjects: [config] });
					return now();
				};
				return work(now(), fresh ? undefined : reopen);
			});
		}).pipe(
			Effect.timeoutOrElse({
				duration: Duration.millis(limitMs),
				orElse: () =>
					Effect.fail(
						new TypingError({
							reason: 'timeout',
							message: `the editor took over ${limitMs / 1000} s`
						})
					)
			}),
			// a refusal is an answer; after anything else, an interruption included, a request may still be under way
			Effect.onError((cause) =>
				Option.exists(Cause.findErrorOption(cause), ({ reason }) => reason === 'refused')
					? Effect.void
					: stop
			)
		);
	const ask = <A>(work: Work<A>, probe?: string) => line.withPermit(answer(work, probe));
	const unknown = (path: string) =>
		new TypingError({ reason: 'refused', message: `${path} is not a file of this workspace` });
	const at =
		<A>(empty: A, work: (s: Language, file: string, offset: number) => Promise<A>) =>
		(position: LangPosition) =>
			ask(async (s) => {
				const place = offset_in(held, position);
				if (place === undefined) throw unknown(position.path);
				return place === null ? empty : work(s, place.file, place.offset);
			});
	/** A file as the compiler has it: a component as its shadow. */
	const served = (path: string) => {
		if (!held.files.has(path)) throw unknown(path);
		return held.shadows.get(path)?.path ?? `${held.root}/${path}`;
	};
	const editor: Editor = {
		change: (next) => {
			files = next;
		},
		hover: at<LangHover | null>(null, (s, file, offset) => s.hover(file, offset)),
		definition: at<LangPosition | null>(
			null,
			async (s, file, offset) => (await s.hover(file, offset))?.at ?? null
		),
		references: at<readonly LangPosition[]>([], (s, file, offset) => s.references(file, offset)),
		completions: at<readonly LangCompletion[]>([], (s, file, offset) =>
			s.completions(file, offset)
		),
		signature: at<readonly string[]>([], (s, file, offset) => s.signature(file, offset)),
		outline: (path) => ask(async (s) => s.outline(served(path))),
		type: ({ imports, type }) => {
			// a component is read by what it takes, never by its class: asked beside it, and unheard for any other export
			const component = EXPORTED.exec(type)?.[1],
				props =
					component === undefined ? [] : [`import('svelte').ComponentProps<typeof ${component}>`];
			return ask(
				async (s) => {
					const file = `${held.root}/${PROBE}`;
					const found = (await s.diagnostics([file])).filter((d) => d.category === 'error'),
						beside = await s.aliased(file, 1),
						diagnostics = found.filter(({ line }) => beside === undefined || line < beside.from);
					if (diagnostics.length > 0) {
						const lacks = diagnostics.find(({ code }) => code === 2694),
							near = lacks === undefined ? [] : await s.namesNear(file, lacks.message);
						return { diagnostics, ...(near.length === 0 ? {} : { near }) };
					}
					const answer = await (await s.aliased(file, 0))?.resolve(),
						takes = found.length === 0 ? await beside?.resolve() : undefined;
					return answer === undefined || takes === undefined
						? (answer ?? null)
						: { ...takes, type: `Component<${takes.type}>`, docs: answer.docs };
				},
				aliases(imports, [type, ...props])
			);
		},
		diagnose: (path) => ask(async (s) => s.diagnostics([served(path)])),
		diagnoseAll: line.withPermit(
			answer((s, reopen) => diagnosis(s, modules ?? '', diagnosed, reopen)).pipe(
				Effect.tap(({ state, full }) => {
					diagnosed = state;
					// a full diagnosis's types are the most a compiler holds, and it gives no memory back while it runs: the
					// next request opens the project in a new one, diagnosing from the kept state (HRMS: 1.5 GiB → 0.5 GiB)
					return full ? stop : Effect.void;
				}),
				Effect.map(({ found }) => found)
			)
		)
	};
	return editor;
});
