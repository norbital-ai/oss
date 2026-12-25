/// <reference types="node" />
// The script checker: one compiler for every workspace's scripts. Norbius's scripts are checked before they run and are
// never run here. What one Fuselage version's scripts share, its declarations, stays loaded; a workspace's own types are
// loaded for a check and dropped after it, so what the checker holds does not grow with the workspaces it answers.
// Workspaces take turns, one check at a time. A check past its limit can only be stopped by ending the compiler: its
// caller is told to write a simpler script, and those still waiting are asked of the next compiler.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Deferred, Duration, Effect, Exit, Option, Queue } from 'effect';
import { transformSync } from 'rolldown/experimental';
import type {
	DescribedType,
	ScriptCheckInput,
	ScriptCheckResult,
	ScriptDiagnostic,
	TypeDescribeInput
} from '../../typing.ts';
import { startCompiler, TypingError, type Compiler } from './process.ts';
import { aliases, language, type Language } from './view.ts';
import {
	CONFIG,
	config_of,
	filesystem,
	holder,
	mount,
	NAMES,
	PROBE,
	type Held
} from './workspace.ts';

/** A workspace as its scripts see it, as data. */
export type ScriptWorkspace = {
	/** Whose turn a check waits for. */
	readonly id: string;
	/** The Fuselage version its release is built on. */
	readonly fuselage: string;
	/** The `node_modules` that version is installed in, one place for every workspace on it. */
	readonly modules: string;
	/** Its generated type files by workspace-relative path: `.norbital/names.ts` and what stands beside it. */
	readonly types: ReadonlyMap<string, string>;
};

/** An answer and the CPU the compiler spent on it, a start after an overrun included. */
export type Metered<A> = { readonly answer: A; readonly cpuMs: number };

/** What one checker may take: time for a check, and how long its compiler waits for the next. */
export type ScriptCheckerOptions = {
	/** What a check may take, its workspace's types included. Default 2 s. */
	readonly limitMs?: number;
	/** The compiler ends this long after its last check. Default 10 minutes. */
	readonly idleMs?: number;
	/** Near this its collector works harder; a server that caps the checker gives less than the cap. Default 2048. */
	readonly memoryMiB?: number;
	/** What the checker has spent, in microseconds, counted from outside (its Linux group's `usage_usec`). */
	readonly cpu?: () => Promise<bigint>;
};

/** The compiler that checks the scripts Norbius writes, one for every workspace of a host. */
export type ScriptChecker = {
	/** Checks an inline script (types and safety rules, answering its JavaScript) or a private `.ts` module graph. */
	readonly check: (
		workspace: ScriptWorkspace,
		input: ScriptCheckInput
	) => Effect.Effect<Metered<ScriptCheckResult>, TypingError>;
	/** Resolves type expressions under one preamble. */
	readonly describe: (
		workspace: ScriptWorkspace,
		input: TypeDescribeInput
	) => Effect.Effect<Metered<readonly DescribedType[]>, TypingError>;
	/** The compiler's process and the projects it holds between checks; none while it is stopped. */
	readonly compiler: () =>
		{ readonly pid: number; readonly projects: readonly string[] } | undefined;
};

/** Versions whose declarations stay loaded: a server moves its workspaces from one release to the next. */
const VERSIONS = 2;
/** The declarations scripts need, in a version that ships them (`fuselage/scripts/script-types.ts`). */
const SHIPPED = '@norbital-ai/fuselage/build/script-types.d.ts';
const LOAD = Duration.seconds(30);
const FILE_TYPES = '.norbital/fuselage.d.ts';
const SCOPE = '.norbital/code-mode-scope.d.ts';
const SCRIPT = '.norbital/code-mode-script.ts';
const PRIVATE = '.norbital/private/';

const COMMON = {
	target: 'ES2024',
	module: 'ESNext',
	moduleResolution: 'bundler',
	skipLibCheck: true,
	noEmit: true,
	lib: ['ES2024'],
	types: []
};
/** One check's project beside the workspace's types, and what is asked of it. */
type Question<A> = {
	readonly files: readonly (readonly [string, string])[];
	/** What the project opens from, where it exists; the rest is reached by imports. */
	readonly entries: readonly string[];
	readonly options: Readonly<Record<string, boolean>>;
	readonly answer: (s: Language, root: string) => Promise<A>;
	readonly tooMuch: A;
};

/** One Fuselage version as loaded: a project of its declarations alone, and a filesystem without any other version's. */
type Version = {
	readonly base: Held;
	readonly roots: Map<string, Held>;
	readonly files: ReturnType<typeof filesystem>;
	/** Where `@norbital-ai/fuselage` is one file; else its package answers. */
	readonly paths: { readonly paths?: Readonly<Record<string, readonly string[]>> };
};

/** The checker, its compiler ended with the scope. */
export const makeScriptChecker = Effect.fn('hostApi.scriptChecker')(function* (
	options: ScriptCheckerOptions = {}
) {
	const { limitMs = 2000, idleMs = 600_000, memoryMiB = 2048, cpu } = options;
	let compiler: Compiler | undefined;
	/** By version and place, least recently used first. */
	const versions = new Map<string, Version>();
	/** The version being read: a compiler's callbacks do not say for which project they ask. */
	let reading: Version['files'] = filesystem(new Map());
	/** Every root has a name of its own, so nothing the compiler remembers of one is another's. */
	let roots = 0;
	/** CPU of the compilers that ended. */
	let endedMs = 0;

	const spentMs =
		cpu === undefined
			? Effect.suspend(() => compiler?.cpuMs ?? Effect.succeed(0)).pipe(
					Effect.map((now) => endedMs + now)
				)
			: Effect.promise(cpu).pipe(Effect.map((microseconds) => Number(microseconds) / 1000));
	const stop = Effect.gen(function* () {
		if (compiler === undefined) return;
		endedMs += yield* compiler.cpuMs;
		yield* compiler.stop;
		compiler = undefined;
		versions.clear();
	});
	const running = Effect.gen(function* () {
		return (compiler ??= yield* startCompiler(
			{
				readFile: (path) => reading.readFile(path),
				fileExists: (path) => reading.fileExists(path),
				directoryExists: (path) => reading.directoryExists(path),
				getAccessibleEntries: (path) => reading.getAccessibleEntries(path),
				realpath: (path) => reading.realpath(path)
			},
			memoryMiB
		));
	});

	/** The workspace's version, its declarations loaded when they are not. */
	const load = async (on: Compiler, { fuselage, modules }: ScriptWorkspace) => {
		const key = `${fuselage}\0${modules}`,
			known = versions.get(key);
		if (known !== undefined) {
			versions.delete(key);
			versions.set(key, known);
			reading = known.files;
			return known;
		}
		for (const [old, { base }] of versions) {
			if (versions.size < VERSIONS) break;
			versions.delete(old);
			await on.update({ closeProjects: [config_of(base)] });
		}
		const base = holder(`fuselage-${roots++}`, modules),
			shipped = join(modules, SHIPPED),
			small = existsSync(shipped);
		const entry = small ? 'script-types.d.ts' : 'fuselage.ts',
			text = small ? readFileSync(shipped, 'utf8') : "import '@norbital-ai/fuselage';\n";
		const file = `${base.root}/${entry}`,
			config = JSON.stringify({ compilerOptions: COMMON, files: [file] });
		mount(
			base,
			new Map([
				[entry, text],
				[CONFIG, config]
			])
		);
		const held = new Map([[base.root, base]]);
		const version: Version = {
			base,
			roots: held,
			files: filesystem(held),
			paths: small ? { paths: { '@norbital-ai/fuselage': [file] } } : {}
		};
		reading = version.files;
		await on.update({ openProjects: [config_of(base)] });
		versions.set(key, version);
		return version;
	};

	/** Opens the workspace's types and the question's files as a project, asks it, and drops them. */
	const asked = async <A>(
		on: Compiler,
		version: Version,
		types: ReadonlyMap<string, string>,
		question: Question<A>
	) => {
		const held = holder(`check-${roots++}`, version.base.modules),
			files = new Map([...types, ...question.files]);
		const compilerOptions = { ...COMMON, ...version.paths, ...question.options },
			entries = question.entries
				.filter((rel) => files.has(rel))
				.map((rel) => `${held.root}/${rel}`);
		files.set(CONFIG, JSON.stringify({ compilerOptions, files: entries }));
		mount(held, files);
		version.roots.set(held.root, held);
		const config = config_of(held),
			paths = [...held.lower.values()];
		await on.update({ openProjects: [config], fileChanges: { created: paths } });
		const answer = await question.answer(language(on.project(config), held), held.root);
		version.roots.delete(held.root);
		await on.update({ closeProjects: [config], fileChanges: { deleted: paths } });
		return answer;
	};

	/** A compiler with the workspace's version loaded: no script's doing, so with a limit of its own. */
	const ready = (workspace: ScriptWorkspace) =>
		Effect.gen(function* () {
			const on = yield* running;
			const version = yield* on
				.ask(() => load(on, workspace))
				.pipe(
					Effect.timeoutOrElse({
						duration: LOAD,
						orElse: () =>
							Effect.fail(
								new TypingError({
									reason: 'timeout',
									message: `Fuselage ${workspace.fuselage} took over 30 s to load.`
								})
							)
					})
				);
			return { on, version };
		});
	/** `none` past the limit. */
	const attempt = <A>(
		workspace: ScriptWorkspace,
		types: ReadonlyMap<string, string>,
		question: Question<A>
	) =>
		ready(workspace).pipe(
			Effect.flatMap(({ on, version }) =>
				on
					.ask(() => asked(on, version, types, question))
					.pipe(Effect.timeoutOption(Duration.millis(limitMs)))
			)
		);
	const stopped = (error: TypingError) => error.reason === 'stopped';
	const turn = <A>(
		workspace: ScriptWorkspace,
		types: ReadonlyMap<string, string>,
		question: Question<A>
	) =>
		Effect.gen(function* () {
			const once = attempt(workspace, types, question);
			const answer = yield* once.pipe(
				// what ended the compiler need not be this check: it is asked once more
				Effect.catchIf(stopped, () => stop.pipe(Effect.andThen(once))),
				Effect.catchIf(stopped, () => Effect.succeedNone)
			);
			if (Option.isNone(answer)) {
				// what the next compiler loads again is this check's cost, not the next one's
				yield* stop;
				yield* ready(workspace).pipe(
					Effect.catch((error) =>
						Effect.logWarning('the next compiler is not ready', error).pipe(Effect.andThen(stop))
					)
				);
			}
			return Option.getOrElse(answer, () => question.tooMuch);
		}).pipe(Effect.onError(() => stop));

	/** What checks cost whose asker did not stay for the answer, by workspace: its next answer says so. */
	const owed = new Map<string, number>();
	/** Each workspace's checks in order, and the workspaces in the order of their turns, each in it once. */
	const waiting = new Map<string, Effect.Effect<unknown>[]>();
	const turns = yield* Queue.unbounded<string>();
	const closed = yield* Deferred.make<never, TypingError>();
	const ask = <A>(
		workspace: ScriptWorkspace,
		fallbackNames: string | undefined,
		names: Iterable<string>,
		question: Question<A>
	): Effect.Effect<Metered<A>, TypingError> =>
		Effect.gen(function* () {
			const { id, types } = workspace;
			for (const name of [...types.keys(), ...names])
				if (!name.split('/').every((part) => /^[^\\\0]+$/.test(part) && !/^\.\.?$/.test(part)))
					return yield* new TypingError({
						reason: 'refused',
						message: `${JSON.stringify(name)} is no file name.`
					});
			const own =
				fallbackNames === undefined || types.has(NAMES)
					? types
					: new Map([...types, [NAMES, fallbackNames] as const]);
			const answer = yield* Deferred.make<Metered<A>, TypingError>();
			let left = false;
			const job = Effect.gen(function* () {
				const before = yield* spentMs;
				const exit = yield* Effect.exit(turn(workspace, own, question));
				const cpuMs = (owed.get(id) ?? 0) + (yield* spentMs) - before;
				if (left || Exit.isFailure(exit)) owed.set(id, cpuMs);
				else owed.delete(id);
				yield* Deferred.done(
					answer,
					Exit.map(exit, (answer) => ({ answer, cpuMs }))
				);
			});
			const line = waiting.get(id);
			if (line === undefined) {
				waiting.set(id, [job]);
				yield* Queue.offer(turns, id);
			} else line.push(job);
			return yield* Effect.raceFirst(Deferred.await(answer), Deferred.await(closed)).pipe(
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						left = true;
						const line = waiting.get(id) ?? [];
						if (line.includes(job)) line.splice(line.indexOf(job), 1);
					})
				)
			);
		});
	const serve = Effect.gen(function* () {
		const next =
			compiler === undefined
				? Option.some(yield* Queue.take(turns))
				: yield* Queue.take(turns).pipe(Effect.timeoutOption(Duration.millis(idleMs)));
		if (Option.isNone(next)) return yield* stop;
		const line = waiting.get(next.value) ?? [],
			job = line.shift();
		if (line.length === 0) waiting.delete(next.value);
		else yield* Queue.offer(turns, next.value);
		if (job !== undefined) yield* job;
	});
	yield* Effect.addFinalizer(() =>
		Deferred.fail(
			closed,
			new TypingError({ reason: 'stopped', message: 'The checker closed.' })
		).pipe(Effect.andThen(stop))
	);
	yield* serve.pipe(Effect.forever, Effect.forkScoped);

	return {
		check: (workspace, input) =>
			input.moduleFiles === undefined
				? ask(workspace, input.fallbackNames, [], scriptQuestion(input))
				: ask(
						workspace,
						input.fallbackNames,
						input.moduleFiles.map(([name]) => name),
						modulesQuestion(input.scopeDts, input.moduleFiles)
					),
		describe: (workspace, input) =>
			input.expressions.length === 0
				? Effect.succeed({ answer: [], cpuMs: 0 })
				: ask(workspace, input.fallbackNames, [], typesQuestion(input)),
		compiler: () =>
			compiler === undefined ? undefined : { pid: compiler.pid, projects: compiler.projects() }
	} satisfies ScriptChecker;
});

export const refusal = (code: string, message: string): ScriptCheckResult => ({
	ok: false,
	diagnostics: [{ code, severity: 'error', line: 1, column: 1, message }]
});
const TOO_MUCH = refusal(
	'code-mode/check-stopped',
	'This script was too much for the type check, which stopped. Write a simpler script: fewer steps, and shorter expressions.'
);

/** Where a check's names stand: in the declarations it is given, narrowed to who asks, or in the workspace's own file. */
const namesIn = (declarations: string) => (/\binterface Names \{/.test(declarations) ? SCOPE : NAMES);

/** Text without where the host keeps things: the check's own root and the package store. */
const placeless = (text: string, root: string) =>
	text.replaceAll(`${root}/`, '').replace(/[^\s"'`(]*node_modules\//g, '');

const modulesQuestion = (
	scopeDts: string,
	modules: readonly (readonly [string, string])[]
): Question<ScriptCheckResult> => ({
	files: [
		[SCOPE, scopeDts],
		...modules.map(([name, text]) => [`${PRIVATE}${name}`, text] as const)
	],
	entries: [SCOPE, ...modules.map(([name]) => `${PRIVATE}${name}`)],
	options: { strict: false, allowImportingTsExtensions: true, noUncheckedSideEffectImports: true },
	tooMuch: TOO_MUCH,
	answer: async (s, root) => {
		for (const [name] of modules) {
			const found = (await s.diagnostics([`${root}/${PRIVATE}${name}`])).filter(
				(d) => d.category === 'error'
			);
			if (found.length > 0)
				return {
					ok: false,
					diagnostics: found.slice(0, 8).map((d): ScriptDiagnostic => ({
						code: `TS${d.code}`,
						severity: 'error',
						line: d.line,
						column: d.column,
						message: `${name}:${d.line}:${d.column} ${placeless(d.message, root).slice(0, 500)}`
					}))
				};
		}
		return { ok: true, js: '', warnings: [] };
	}
});

const typesQuestion = (input: TypeDescribeInput): Question<readonly DescribedType[]> => ({
	files: [[PROBE, aliases(input.preamble, input.expressions)]],
	entries: namesIn(input.preamble) === NAMES ? [NAMES, PROBE] : [PROBE],
	options: { strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true },
	tooMuch: input.expressions.map((): DescribedType => ({
		ok: false,
		error:
			'These types were too much for the type check, which stopped. Ask for fewer or simpler types.'
	})),
	answer: async (s, root) => {
		const file = `${root}/${PROBE}`;
		const errors = (await s.diagnostics([file])).filter((d) => d.category === 'error');
		const out: DescribedType[] = [];
		for (const [index, expression] of input.expressions.entries()) {
			const alias = await s.aliased(file, index);
			const own =
				alias === undefined
					? errors
					: errors.filter((d) => d.line >= alias.from && d.line <= alias.to);
			const found = own.length > 0 ? undefined : await alias?.takes();
			if (found === undefined) {
				const said = own.map((d) => placeless(d.message, root)).join('; ');
				out.push({ ok: false, error: said || `Could not resolve type '${expression}'.` });
			} else out.push({ ok: true, type: placeless(found.type, root), docs: found.docs });
		}
		return out;
	}
});

/** The function a script is checked as the body of. */
const SCRIPT_BODY = '__codeModeMain';
/**
 * The compiler's codes for a value whose type nobody wrote. `strict` without them would be `noImplicitAny: false`, under
 * which a list that starts empty holds nothing for good.
 */
const NO_TYPE_WRITTEN: ReadonlySet<number> = new Set([7005, 7006, 7019, 7022, 7023, 7024, 7031, 7034, 7053]);
/** Past this a message is the compiler spelling a type out. */
const MESSAGE_CHARS = 3000;

/** A script as one function's body: what the compiler says of it, by its own lines, or its JavaScript. */
const scriptQuestion = (input: ScriptCheckInput): Question<ScriptCheckResult> => {
	const names = (input.inputNames ?? []).map((name) => `readonly ${name}: string;`).join(' '),
		scope =
			names === ''
				? input.scopeDts
				: /(?:^|\n)\s*(?:import|export)\b/.test(input.scopeDts)
					? `${input.scopeDts}\ndeclare global { const inputs: { ${names} }; }\n`
					: `${input.scopeDts}\ndeclare const inputs: { ${names} };\n`,
		wrapped = `async function ${SCRIPT_BODY}(input: CodeModeInput${input.inputType === undefined ? '' : ` & ${input.inputType}`}) {\n${input.code}\n}\n`;
	return {
		files: [
			[SCOPE, scope],
			[SCRIPT, wrapped]
		],
		entries: [...(namesIn(input.scopeDts) === NAMES ? [NAMES] : []), FILE_TYPES, SCOPE, SCRIPT],
		options: { strict: true, exactOptionalPropertyTypes: true, useUnknownInCatchVariables: false, noErrorTruncation: true },
		tooMuch: TOO_MUCH,
		answer: async (s, root) => {
			const found = (await s.diagnostics([`${root}/${SCRIPT}`])).filter(
				({ category, code }) => category === 'error' && !NO_TYPE_WRITTEN.has(code)
			);
			if (found.length === 0) return { ok: true, js: bodyOf(wrapped), warnings: [] };
			const lines = input.code.split('\n').length;
			return {
				ok: false,
				diagnostics: found.map(({ code, line, column, message }) => ({
					code: `TS${code}`,
					severity: 'error',
					// (the wrapper's own first and last lines are none of the script's)
					line: Math.min(Math.max(line - 1, 1), lines),
					column,
					message: placeless(message, root).slice(0, MESSAGE_CHARS)
				}))
			};
		}
	};
};
/** The JavaScript of a script's body, its types taken out. */
const bodyOf = (wrapped: string): string => {
	const { code } = transformSync('script.ts', wrapped, { lang: 'ts', target: 'es2024' });
	return code.slice(code.indexOf('{') + 1, code.lastIndexOf('}')).trim();
};
