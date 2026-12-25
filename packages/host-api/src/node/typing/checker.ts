/// <reference types="node" />
// The script checker: one compiler for every workspace's scripts. Norbius's scripts are checked before they run and are
// never run here. What one Fuselage version's scripts share, its declarations, stays loaded; a workspace's own types are
// loaded for a check and dropped after it, so what the checker holds does not grow with the workspaces it answers.
// Workspaces take turns, one check at a time. A check past its limit can only be stopped by ending the compiler: its
// caller is told to write a simpler script, and those still waiting are asked of the next compiler.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isUnionType, TypeFlags, type Type } from '@typescript/native/unstable/async';
import type { Expression, Node, SourceFile } from '@typescript/native/unstable/ast';
import { Deferred, Duration, Effect, Exit, Option, Queue } from 'effect';
import type {
	DescribedType,
	ScriptCheckInput,
	ScriptCheckResult,
	ScriptDiagnostic,
	TypeDescribeInput
} from '../../typing.ts';
import { asksOnly, borneOf, type Standing } from './borne.ts';
import { startCompiler, TypingError, type Compiler } from './process.ts';
import { asNumber, filterValues, guardOf, linkedAnywhere, linkLacks, notTaken, listedByItself, listedByObject, mended, mendsOf, modelsRead, namesDeclared, neverNull, type Edit, type Mend } from './mend.ts';
import {
	ANSWER_BY_MODEL,
	arithmeticOperands,
	askedInTurn,
	castsGiven,
	constantsGiven,
	fixedNumber,
	givenTo,
	inSort,
	insideToolCall,
	isDynamicJsonTypeString,
	isUntypedValueDiagnostic,
	lintScriptAst,
	namesAtOffset,
	namesType,
	nodeAtSpan,
	numberAsWritten,
	namedOf,
	placesSet,
	recordAsId,
	REQUEST_BY_MODEL,
	REQUEST_KEPT,
	SCRIPT_BODY,
	scriptLineCol,
	scriptMessage,
	spreadTargetOffset,
	stripScriptToJs,
	sumsAndComparisons,
	triedBesideAnother,
	decidesNothing,
	givenLater,
	WIDENED
} from './script.ts';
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
				? scriptChecked(input, (question) => ask(workspace, input.fallbackNames, [], question))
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
	entries: [NAMES, PROBE],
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

/** The checker's codes for a name its value does not have, by dot or by key. */
const NO_SUCH_NAME: ReadonlySet<number> = new Set([2339, 2551, 7053]);
/** The checker's codes for an argument its function does not take. */
const WRONG_ARGUMENT: ReadonlySet<number> = new Set([2345, 2769]);
/** The checker's codes for a value that may be missing where it is read. */
const MAY_BE_MISSING: ReadonlySet<number> = new Set([2531, 2532, 2533, 18047, 18048, 18049]);
/** The checker's code for what is taken apart or gone through and is no list, and the words of one that may be missing. */
const NOT_LISTED = 2488,
	MAYBE_A_LIST = /(?:\[\]|Array(?:<.*>)?) \| (?:null|undefined)' must have a/;
/** The checker's codes for a value that does not fit where it goes. */
const MISFIT: ReadonlySet<number> = new Set([2322, 2345]);
type Chained = { readonly text: string; readonly messageChain?: readonly Chained[] | undefined };
/** A complaint and each reason the compiler gives for it, down to the last. */
const chainOf = ({ text, messageChain = [] }: Chained): readonly string[] => [text, ...messageChain.flatMap(chainOf)];
/** The words of a value that fits but for the null it may be. */
const NULL_ALONE = "Type 'null' is not assignable to type";
/** A text the script worked out, given where one of a few is taken: only the run can tell. */
const ONE_OF_TEXTS = /Type '(?:readonly )?string(?:\[\])?(?: \| (?:null|undefined))*' is not assignable to type '(?:readonly )?\(?"/;
/** What only the workspace's own names can tell the meaning of. */
const OF_NAMES = /says its model: |^The rows of this read do not have | is no field of |A link listed in fields is its id| has no '| is no relation of |to type 'never'|does not exist in type/;
/**
 * A read put together by the script as it goes, in one shape or another, for a model it is handed, or of ids or names it gathered:
 * the compiler knows no more of it than that, and the read itself says what does not fit.
 */
const MADE_AS_IT_GOES = /^(?:Type|Argument of type) '(?:\{ [^']*; \} \| \{ [^']*|\{ (?:readonly )?model: string; [^']*|\(string \| number\)\[\]|string\[\](?=' is not assignable to type '(?:string\[\] & )?readonly \w+<))' is not assignable /;
/** A request whose models the script works out, `{ [model]: … }` or `{ model, … }` of what a function is given: only the run can tell. */
const BY_COMPUTED_NAME = /^Type '\{ (?:\[\w+: (?:string|number)\]: .*CodeModeReadRequest<|(?:readonly )?model: any; )/s;
/** One read of a request that a function of the script makes, by a model's name it is given. */
const NAMED_AS_IT_RUNS = /^Type '\{ (?:readonly )?\[\w+: (?:string|number)\]: /;
/** The checker's codes for arithmetic on what is no number. */
const ARITHMETIC: ReadonlySet<number> = new Set([2362, 2363, 2365]);
/** The checker's code for a comparison no value makes true. */
const NEVER_TRUE = 2367;
/** The checker's codes for what stops a script as it runs, or can only answer wrongly, wherever it stands. */
const BREAKS: ReadonlySet<number> = new Set([
	// a name nothing declares, or not yet
	2304, 2448, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593, 18004,
	// a name declared twice, or a constant set again
	2300, 2451, 2588,
	// called, made or gone through, and nothing of the kind
	2348, 2349, 2351, 2461, NOT_LISTED, 2548,
	// compared with what it never holds; an answer never waited for
	NEVER_TRUE, 2801
]);
/** Codes below this are of the grammar, which no engine runs, but for a name written twice in an object: the last one stands. */
const GRAMMAR_ENDS = 2000,
	WRITTEN_TWICE = 1117;

/** What the compiler's complaint comes to when the script runs: it stands, or nothing, or something its answer must say. */
type Verdict = 'stands' | 'runs' | { readonly says: string };
const ONE_OF_MANY = 'Each member of the union type';

/**
 * Whether the compiler's complaint stands. A script is JavaScript that reads untyped data freely, and types are gone
 * when it runs: one stands where a tool is given what it does not take, where an answer is read for what it does not
 * hold, or where the script would break or answer wrongly (`BREAKS`). Any other is about types alone.
 */
const verdictOn = async (
	{ project: { checker } }: Language,
	file: string,
	source: SourceFile,
	{ code, pos, end }: { readonly code: number; readonly pos: number; readonly end: number },
	message: string,
	missing: readonly number[],
	places: ReturnType<typeof placesSet>
): Promise<Verdict> => {
	const when = (stands: boolean): Verdict => (stands ? 'stands' : 'runs');
	if (code < GRAMMAR_ENDS) return when(code !== WRITTEN_TWICE);
	// (an amount asked whether it is empty is no mistake)
	if (message.includes(AMOUNT) && message.includes(`'""'`)) return 'runs';
	if (code === NEVER_TRUE && askedInTurn(source, pos, end)) return 'runs';
	if (BREAKS.has(code)) return when(!namesType(source, pos, end) && !message.includes(ONE_OF_MANY));
	if (NO_SUCH_NAME.has(code))
		return when(
			!triedBesideAnother(source, pos, end, missing) && !givenLater(source, pos, end) && !decidesNothing(source, pos, end) && !(await setByScript(checker, namedOf(source, pos, end, places)))
		);
	if (recordAsId(message, source, pos) !== undefined) return 'stands';
	if (WRONG_ARGUMENT.has(code)) {
		const to = givenTo(source, pos, end);
		return to === 'date' && / \| null'|'null'/.test(message)
			? { says: 'new Date(null) is 1 January 1970: this value may be null, so leave out the rows where it is' }
			: when(to === 'tool');
	}
	if (ARITHMETIC.has(code)) {
		const { operands, adds } = arithmeticOperands(source, pos, end),
			types = await checker.getTypeAtLocation(operands);
		// (what a `reduce` starts empty, `(least, row) => !least || row.on < least ? …`, is nothing the check can follow)
		if (types.some((type) => type !== undefined && (type.flags & TypeFlags.Never) !== 0)) return 'runs';
		for (const [i, type] of types.entries())
			if (!(await counts(checker, type, adds)) && (adds || !fixedNumber(operands[i])))
				return inSort(source, pos, end)
					? { says: 'a - b sorts numbers, and this is text: the order was left as it came. Text sorts by a.localeCompare(b)' }
					: 'stands';
		return 'runs';
	}
	// what holds no names of its own (a number, a text) spreads to nothing
	if (code === 2698) {
		const offset = spreadTargetOffset(source, pos, end);
		const type = offset === undefined ? undefined : await checker.getTypeAtPosition(file, offset);
		return when(
			type === undefined ||
				((type.flags & TypeFlags.Unknown) === 0 &&
					((type.flags & TypeFlags.Object) === 0 || (await checker.getPropertiesOfType(type)).length > 0))
		);
	}
	return when(insideToolCall(source, pos, end));
};
/** Whether the script itself puts the name read on that value, or on another it made alike: `out.net = …`, read as `list[0].net`. */
const setByScript = async (
	checker: Language['project']['checker'],
	named: ReturnType<typeof namedOf>
): Promise<boolean> => {
	if (named === undefined || named.set.length === 0) return false;
	const { value, set } = named,
		text = value.getText();
	if (set.some((one) => one.getText() === text)) return true;
	const [read, ...written] = await Promise.all(
		(await checker.getTypeAtLocation([value, ...set])).map((type) => (type === undefined ? undefined : checker.typeToString(type)))
	);
	return read !== undefined && written.includes(read);
};
/** The type of an amount a script holds: exact decimal text. */
const AMOUNT = '`${number}`';
const AMOUNT_AS_TEXT = 'An amount is exact text, which + and < take as text: Number(x) first.';
/** What a value is to JavaScript's arithmetic: `untold` where the check cannot say. */
const arithmeticKind = async (
	checker: Language['project']['checker'],
	type: Type | undefined
): Promise<'number' | 'amount' | 'date' | 'untold' | 'other'> => {
	if (type === undefined) return 'other';
	const arms = (isUnionType(type) ? await type.getTypes() : [type]).filter(
		({ flags }) => (flags & (TypeFlags.Null | TypeFlags.Undefined)) === 0
	);
	if (arms.length === 0) return 'other';
	if (arms.some(({ flags }) => (flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0)) return 'untold';
	const rest = arms.filter(({ flags }) => (flags & (TypeFlags.NumberLike | TypeFlags.BigIntLike)) === 0),
		named = await Promise.all(rest.map((arm) => checker.typeToString(arm)));
	if (named.length === 0) return 'number';
	if (named.every((name) => name === AMOUNT)) return 'amount';
	return named.every((name) => name === 'Date') ? 'date' : 'other';
};
/** Whether a value is a number to JavaScript's arithmetic: one that may be, or a date or an amount, which `+` alone takes as text. */
const counts = async (checker: Language['project']['checker'], type: Type | undefined, adds: boolean): Promise<boolean> => {
	if (type === undefined) return false;
	const arms = isUnionType(type) ? await type.getTypes() : [type];
	if (arms.some((arm) => (arm.flags & (TypeFlags.NumberLike | TypeFlags.BigIntLike | TypeFlags.Any | TypeFlags.Unknown)) !== 0))
		return true;
	const kind = await arithmeticKind(checker, type);
	return !adds && (kind === 'date' || kind === 'amount');
};

/** Whether a value is `Json`, whose shape nobody declared (what the script was given as `input`): nothing is known to be missing of it. */
const isFree = async (checker: Language['project']['checker'], node: Node | undefined): Promise<boolean> => {
	const type = node === undefined ? undefined : await checker.getTypeAtLocation(node);
	return type !== undefined && isDynamicJsonTypeString(await checker.typeToString(type));
};

/** Each `Object.entries(map)` of a Map or a Set, which is always empty. */
const mapsListedByObject = async ({ project: { checker } }: Language, source: SourceFile) => {
	const listed = listedByObject(source),
		types = await checker.getTypeAtLocation(listed.map(({ of }) => of)),
		named = await Promise.all(types.map((type) => (type === undefined ? '' : checker.typeToString(type))));
	return listed.filter((_, i) => /^(?:Map|Set)</.test(named[i] ?? ''));
};

/** Those of `values` that may be null, and may be something else. */
const mayBeNull = async ({ project: { checker } }: Language, values: readonly Expression[]): Promise<readonly Expression[]> => {
	const types = await checker.getTypeAtLocation(values),
		found: Expression[] = [];
	for (const [i, value] of values.entries()) {
		const type = types[i],
			arms = type !== undefined && isUnionType(type) ? await type.getTypes() : [];
		if (arms.some(({ flags }) => (flags & TypeFlags.Null) !== 0)) found.push(value);
	}
	return found;
};

/** The amounts a script adds up or compares by size as they are, which JavaScript does as text: `told`, where all beside one are numbers. */
const amountsAsText = async (
	{ project: { checker } }: Language,
	source: SourceFile
): Promise<readonly { readonly node: Expression; readonly told: boolean }[]> => {
	const asked = sumsAndComparisons(source),
		types = await checker.getTypeAtLocation(asked.flatMap(({ of }) => of));
	const found: { readonly node: Expression; readonly told: boolean }[] = [];
	let at = 0;
	for (const { of, adds } of asked) {
		const kinds = await Promise.all(
			of.map(async (node, i) => {
				const kind = await arithmeticKind(checker, types[at + i]);
				return { node, kind: kind !== 'amount' && numberAsWritten(node) ? 'number' : kind };
			})
		);
		at += of.length;
		const amounts = kinds.filter(({ kind }) => kind === 'amount');
		// (one amount beside a number is compared as a number)
		if (amounts.length < (adds ? 1 : 2) || kinds.some(({ kind }) => kind === 'other' || kind === 'date')) continue;
		const told = kinds.every(({ kind }) => kind !== 'untold');
		found.push(...amounts.map(({ node }) => ({ node, told })));
	}
	return found;
};

/** The compiler's errors on a script, in the words its writer needs. */
const scriptErrors = async (
	s: Language,
	{
		file,
		root,
		source,
		wrapped,
		settled,
		left
	}: {
		readonly file: string;
		readonly root: string;
		readonly source: SourceFile;
		readonly wrapped: string;
		readonly settled: boolean;
		/** Whether a read says for itself what does not fit of it, where the compiler cannot (`MADE_AS_IT_GOES`). */
		readonly left: boolean;
	}
): Promise<{
	readonly errors: readonly ScriptDiagnostic[];
	/** Whether some of them may be left so. */
	readonly leaves: boolean;
	readonly mends: readonly Mend[];
	readonly at: readonly number[];
	readonly excess: readonly Edit[];
	readonly guards: readonly Edit[];
	/** What is said in place of its errors, where the script runs with them all the same. */
	readonly borne: readonly ScriptDiagnostic[] | undefined;
}> => {
	const { program } = s.project;
	const raw = [
		...(await program.getSyntacticDiagnostics(file)),
		...(await program.getSemanticDiagnostics(file))
	];
	const missing = raw.filter(({ code }) => NO_SUCH_NAME.has(code)).map(({ pos }) => pos),
		places = placesSet(source);
	/** Whether a call was let by with what the check cannot tell: what its answer holds is then not known either. */
	let untold = false,
		leaves = false,
		nullGiven = false;
	const out: ScriptDiagnostic[] = [],
		complaints: { readonly pos: number; readonly message: string }[] = [],
		standing: Standing[] = [];
	const guards: Edit[] = [],
		maybe: { readonly name: string; readonly pos: number }[] = [];
	for (const d of raw) {
		if (MAY_BE_MISSING.has(d.code) || (d.code === NOT_LISTED && MAYBE_A_LIST.test(d.text))) {
			if (await isFree(s.project.checker, nodeAtSpan(source, d.pos, d.end))) continue;
			const guard = guardOf(source, d.pos, d.end),
				[of] = guard,
				// (a list taken apart, `const [year] = found`, is named by what it is taken from)
				name = source.text.slice(...(d.code === NOT_LISTED && of !== undefined ? [of.start, of.end] : [d.pos, d.end])).trim();
			guards.push(...guard);
			if (guard.length > 0 && !maybe.some((one) => one.name === name)) maybe.push({ name, pos: d.pos });
			continue;
		}
		// a call with overloads says only that none matched: what is wrong stands under its last one
		const said = (d.code === 2769 ? d.messageChain?.at(-1)?.messageChain?.at(-1) : undefined) ?? d,
			flat = placeless(
				[said.text, ...(said.messageChain ?? []).map((m) => m.text)].join(' '),
				root
			);
		if (isUntypedValueDiagnostic(d.code, flat) || BY_COMPUTED_NAME.test(flat) || (settled && MISFIT.has(d.code) && ONE_OF_TEXTS.test(flat))) {
			untold ||= MISFIT.has(d.code) && insideToolCall(source, d.pos, d.end);
			continue;
		}
		if (NAMED_AS_IT_RUNS.test(flat) && asksOnly(source, d.pos, d.end)) {
			untold = true;
			continue;
		}
		if (untold && NO_SUCH_NAME.has(d.code)) continue;
		const verdict = await verdictOn(s, file, source, d, flat, missing, places);
		if (verdict === 'runs') continue;
		const { line, column } = scriptLineCol(wrapped, d.pos),
			{ message, at } = verdict === 'stands' ? scriptMessage(flat, source, d.pos) : { message: verdict.says };
		// (a request the script goes on to change is known as it runs too: the read then says which part)
		if (MISFIT.has(d.code) && (message === REQUEST_KEPT || MADE_AS_IT_GOES.test(flat)) && asksOnly(source, d.pos, d.end)) {
			leaves = true;
			if (left) {
				untold = true;
				continue;
			}
		}
		const names = verdict === 'stands' ? (namesAtOffset(source, d.pos) ?? []) : [];
		if (verdict === 'stands') {
			complaints.push({ pos: d.pos, message });
			standing.push({ pos: d.pos, end: d.end });
		}
		nullGiven ||= verdict === 'stands' && MISFIT.has(d.code) && chainOf(d).some((text) => text.includes(NULL_ALONE));
		if (out.some((one) => one.line === line && one.message === message)) continue;
		out.push({
			code: `TS${d.code}`,
			severity: verdict === 'stands' ? 'error' : 'warning',
			line,
			column,
			message,
			...(names.length === 0 ? {} : { names }),
			...(at === undefined ? {} : { at })
		});
	}
	const [first] = maybe;
	if (first !== undefined)
		out.push({
			code: 'code-mode/may-be-missing',
			severity: 'warning',
			...scriptLineCol(wrapped, first.pos),
			message: `Where one of these is missing, nothing was read of it: ${maybe.slice(0, 4).map(({ name }) => name).join(', ')}${maybe.length > 4 ? ', …' : ''}`
		});
	const amounts = await amountsAsText(s, source);
	for (const { node, told } of amounts) {
		const pos = node.getStart(source),
			{ line, column } = scriptLineCol(wrapped, pos);
		if (told) complaints.push({ pos, message: AMOUNT_AS_TEXT });
		if (out.some((one) => one.line === line && one.message === AMOUNT_AS_TEXT)) continue;
		out.push({ code: 'code-mode/amount-as-text', severity: told ? 'error' : 'warning', line, column, message: AMOUNT_AS_TEXT });
	}
	const plain = [
		...(await mapsListedByObject(s, source)).map((one) => listedByItself(source, one)),
		...linkedAnywhere(source)
	];
	for (const { at, said } of plain) {
		complaints.push({ pos: at, message: said });
		out.push({ code: 'code-mode/read-as', severity: 'error', ...scriptLineCol(wrapped, at), message: said });
	}
	const scope = complaints.length === 0 ? undefined : await s.source(`${root}/${SCOPE}`),
		names = namesDeclared(complaints.some(({ message }) => OF_NAMES.test(message)) ? await s.source(`${root}/${NAMES}`) : undefined),
		mends = [
			...amounts.flatMap(({ node, told }) => (told ? [asNumber(source, node)] : [])),
			...plain,
			...(nullGiven ? (await mayBeNull(s, filterValues(source))).map((value) => neverNull(source, value)) : []),
			...mendsOf(source, complaints, { models: scope === undefined ? [] : modelsRead(scope), ...names })
		];
	for (const complaint of complaints) {
		const said = linkLacks(source, complaint, names),
			{ line } = scriptLineCol(wrapped, complaint.pos),
			at = said === undefined ? -1 : out.findIndex((one) => one.line === line && one.message === complaint.message),
			one = out[at];
		if (said !== undefined && one !== undefined) out[at] = { ...one, message: said };
	}
	// (an amount taken as text, or what `plain` reads otherwise, answers wrongly)
	const borne = complaints.length > standing.length ? undefined : borneOf(source, standing);
	const found = (errors: readonly ScriptDiagnostic[]) => ({
		errors,
		leaves,
		mends,
		borne: borne && [
			...borne.map((message): ScriptDiagnostic => ({ code: 'code-mode/not-there', severity: 'warning', line: 1, column: 1, message })),
			...out.filter(({ severity }) => severity === 'warning')
		],
		at: complaints.map(({ pos }) => pos),
		excess: complaints.flatMap((one) => notTaken(source, one)),
		guards
	});
	const shadow = out.find((d) => d.code === 'TS2300' && d.message.includes("'input'"));
	if (shadow !== undefined)
		return found([
			{
				...shadow,
				message:
					"'input' already names this script's own input (input.files): call your variable something else."
			}
		]);
	// a request keyed by its models is one mistake, however many answers it spoils
	const misKeyed = out.findIndex((d) => d.message === REQUEST_BY_MODEL);
	return found(
		misKeyed < 0
			? out
			: out.filter(
					({ message }, at) =>
						!message.startsWith(ANSWER_BY_MODEL) && (message !== REQUEST_BY_MODEL || at === misKeyed)
				)
	);
};

/**
 * A script's answer and what a second look at it takes: the casts its calls are given and, when it is refused, where the
 * constants its calls are given end, its slips, where it is wrong, its answer if it runs with all that (`borne`), and
 * whether a read is to say some of it (`leaves`).
 */
type ScriptAnswer = {
	readonly result: ScriptCheckResult;
	readonly borne?: ScriptCheckResult;
	readonly casts: ReturnType<typeof castsGiven>;
	readonly apart: readonly number[];
	readonly mends: readonly Mend[];
	readonly wrong: readonly number[];
	/** The columns its writes name that their models do not take, left out. */
	readonly excess: readonly Edit[];
	readonly leaves: boolean;
};
/** A script as it is checked: as it stands, with the constants its calls are given held as written, or with its reads left to say what the compiler cannot. */
type Checked = 'written' | 'held' | 'left';
const scriptQuestion = (input: ScriptCheckInput, code: string, as: Checked): Question<ScriptAnswer> => {
	const names = (input.inputNames ?? []).map((name) => `readonly ${name}: string;`).join(' ');
	// (a set made empty holds whatever is put in it, as a list or a map made empty does; so does an object)
	const own = `interface SetConstructor { new (): Set<any>; } interface ObjectConstructor { entries<T = any>(of: { [name: string]: T } | ArrayLike<T>): [string, T][]; values<T = any>(of: { [name: string]: T } | ArrayLike<T>): T[]; }${names === '' ? '' : ` declare const inputs: { ${names} };`}`,
		inputs = /(?:^|\n)\s*(?:import|export)\b/.test(input.scopeDts)
			? `\ndeclare global { ${own.replace('declare const', 'const')} }\n`
			: `\n${own}\n`;
	const opening = `async function ${SCRIPT_BODY}(input: CodeModeInput) {\n`,
		wrapped = `${opening}${code}\n}\n`;
	return {
		files: [
			[SCOPE, `${input.scopeDts}${inputs}`],
			[SCRIPT, wrapped]
		],
		entries: [NAMES, FILE_TYPES, SCOPE, SCRIPT],
		// `noImplicitAny`, so an empty list grows with what is pushed; the script's own implicit `any` is no error
		options: { strict: true },
		tooMuch: { result: TOO_MUCH, casts: [], apart: [], mends: [], wrong: [], excess: [], leaves: false },
		answer: async (s, root) => {
			const file = `${root}/${SCRIPT}`,
				source = await s.source(file);
			if (source === undefined) throw new Error('the script did not open');
			const linted = lintScriptAst(source, {
				http: input.http,
				...(input.allowMultiMutation === undefined
					? {}
					: { allowMultiMutation: input.allowMultiMutation })
			});
			const apart = constantsGiven(source),
				found = await scriptErrors(s, { file, root, source, wrapped, settled: as !== 'written' || apart.length === 0, left: as === 'left' }),
				inCode = (offset: number) => offset - opening.length;
			const all = [...found.errors, ...linted.diagnostics];
			const errors = all.filter((d) => d.severity === 'error'),
				warnings = all.filter((d) => d.severity === 'warning');
			const casts = castsGiven(source).map(({ start, end }) => ({ start: inCode(start), end: inCode(end) })),
				runs = (warnings: readonly ScriptDiagnostic[]): ScriptCheckResult => ({
					ok: true,
					js: guarded(wrapped, code, found.guards, linted.implicitFinalExpr),
					warnings
				}),
				lints = linted.diagnostics.filter((d) => d.severity === 'warning');
			return errors.length > 0
				? {
						casts,
						result: { ok: false, diagnostics: [...errors, ...warnings] },
						...(found.borne === undefined || lints.length < linted.diagnostics.length ? {} : { borne: runs([...found.borne, ...lints]) }),
						apart: apart.map(inCode),
						mends: found.mends.map((mend) => ({
							...mend,
							at: inCode(mend.at),
							edits: mend.edits.map((edit) => ({ ...edit, start: inCode(edit.start), end: inCode(edit.end) }))
						})),
						wrong: found.at.map(inCode),
						excess: found.excess.map((edit) => ({ ...edit, start: inCode(edit.start), end: inCode(edit.end) })),
						leaves: found.leaves
					}
				: {
						result: runs(warnings),
						casts,
						apart: [],
						mends: [],
						wrong: [],
						excess: [],
						leaves: false
					};
		}
	};
};

/** The script as it runs: read past what is missing, with the answer it ends on returned. */
const guarded = (wrapped: string, code: string, guards: readonly Edit[], answer: Parameters<typeof stripScriptToJs>[2]): string => {
	const moved = (at: number) =>
		guards.reduce((to, { start, end, text }) => (start < at ? to + text.length - (end - start) : to), at);
	return stripScriptToJs(
		mended(wrapped, [{ edits: guards }]).text,
		code,
		answer && { start: moved(answer.start), end: moved(answer.end) }
	);
};

/** The text without these parts, whose places stay blank: what stands after them stays where it was. */
const without = (code: string, parts: ScriptAnswer['casts']): string =>
	parts.reduce((text, { start, end }) => text.slice(0, start) + ' '.repeat(end - start) + text.slice(end), code);

/** How often a refused script is mended: one slip can hide another. */
const MENDS = 7;
/** How many columns that a refused write does not take are looked past, for what else is wrong with it. */
const COLUMNS = 6;

/**
 * A script's check. One refused is checked again with the constants its calls are given held as written: it runs the
 * same, and only what is still wrong then is a mistake. What is left may be a slip in how it asks (`mendsOf`): mended, it
 * runs where the compiler agrees, and its answer says how it was read. One with nothing left wrong but what it runs with
 * all the same (`borneOf`) runs too, and says that, as does one with nothing wrong but what a read says for itself. Otherwise the script is refused as it was written.
 * One that passes by a cast in what a call is given is looked at without it, and runs as written where that settles nothing.
 */
const scriptChecked = (
	input: ScriptCheckInput,
	ask: (question: Question<ScriptAnswer>) => Effect.Effect<Metered<ScriptAnswer>, TypingError>
): Effect.Effect<Metered<ScriptCheckResult>, TypingError> =>
	Effect.gen(function* () {
		let cpuMs = 0;
		const check = Effect.fnUntraced(function* (code: string, as: Checked = 'held') {
			const { answer, cpuMs: spent } = yield* ask(scriptQuestion(input, code, as));
			cpuMs += spent;
			return { ...answer, code };
		});
		const written = yield* check(input.code, 'written');
		if (written.result.ok && written.casts.length === 0) return { answer: written.result, cpuMs };
		const first = written.result.ok ? yield* check(without(input.code, written.casts), 'written') : written;
		if (first.result.ok) return { answer: first.result, cpuMs };
		let refused = first;
		if (first.apart.length > 0) {
			const starts = [0, ...first.apart],
				exact = starts.map((start, i) => first.code.slice(start, starts[i + 1])).join(' as const');
			const held = yield* check(exact);
			if (held.result.ok) return { answer: held.result, cpuMs };
			// (held as written, a value says which part of it is wrong)
			if (
				held.result.diagnostics.length < first.result.diagnostics.length ||
				first.result.diagnostics.some(({ message }) => message.includes(WIDENED))
			)
				refused = held;
		}
		const said = new Map<string, ReturnType<typeof scriptLineCol>>(),
			undone = new Set<string>();
		let at = refused;
		for (let left = MENDS; left > 0; left--) {
			// one reading of a place at a time, the next where the compiler undid it
			const readings = new Map<number, string>(),
				likeliest = at.mends.filter((mend) => {
					if (undone.has(mend.said)) return false;
					if (!readings.has(mend.at)) readings.set(mend.at, mend.said);
					return readings.get(mend.at) === mend.said;
				}),
				first = likeliest.filter(({ waits }) => waits !== true),
				mends = first.length > 0 ? first : likeliest;
			if (mends.length === 0) break;
			const { text, spans } = mended(at.code, mends),
				tried = yield* check(text);
			// (what a mend only moves may hold a slip of its own, which is mended next)
			const kept = mends.filter(
				({ moves }, i) => moves === true || !spans[i]?.some(({ start, end }) => tried.wrong.some((pos) => pos >= start && pos < end))
			);
			for (const mend of mends) {
				if (!kept.includes(mend)) undone.add(mend.said);
				else if (!said.has(mend.said)) said.set(mend.said, scriptLineCol(`\n${at.code}`, mend.at + 1));
			}
			if (kept.length === mends.length) at = tried;
			else if (kept.length > 0) at = yield* check(mended(at.code, kept).text);
			if (at.result.ok) break;
		}
		if (!at.result.ok && !written.result.ok && at.borne === undefined && at.leaves) at = yield* check(at.code, 'left');
		const settled = at.result.ok ? at.result : written.result.ok ? written.result : (at.borne ?? refused.result);
		if (!settled.ok) {
			// (the compiler names one column a write does not take at a time, and nothing it lacks beside: all of it is said at once)
			const diagnostics = [...settled.diagnostics];
			let rest: { readonly result: ScriptCheckResult; readonly excess: readonly Edit[]; readonly code: string } = at;
			for (let left = COLUMNS; left > 0 && !rest.result.ok; left--) {
				diagnostics.push(...rest.result.diagnostics.filter((one) => one.severity === 'error' && !diagnostics.some(({ message }) => message === one.message)));
				if (rest.excess.length === 0) break;
				rest = yield* check(mended(rest.code, [{ edits: rest.excess }]).text);
			}
			return { answer: { ok: false, diagnostics }, cpuMs };
		}
		if (settled === written.result) return { answer: settled, cpuMs };
		return {
			answer: {
				...settled,
				warnings: [
					...[...said].map(([message, where]): ScriptDiagnostic => ({
						code: 'code-mode/read-as',
						severity: 'warning',
						...where,
						message
					})),
					...settled.warnings
				]
			},
			cpuMs
		};
	});
