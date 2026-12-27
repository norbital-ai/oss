/// <reference types="node" />
// The type service's work: one compiler that holds the workspaces people work in, all at one path, and answers one
// question at a time. A workspace is opened once, as a base; what someone changed in it is a thin layer over that base, and
// a whole check runs on a layer that is thrown away, so only its answers stay. A question that takes more than it may is
// ended with its compiler, and so is a compiler that holds too much: what was open is sent again when it is asked for.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Project, Snapshot } from 'tsrs/async';
import { SpanMapFeature } from 'tsrs/ast';
import { isStringLiteralLikeNode } from 'tsrs/ast/is';
import { createFileSystemLayer, createFileSystemWithLib } from 'tsrs/fs';
import { Deferred, Effect, Exit, Schedule } from 'effect';
import {
	COMPILER_OPTIONS,
	NAMES_INDEX,
	type ScriptCheckInput,
	type TypeDescribeInput
} from '../../typing.ts';
import { modulesOf, type PackageSet } from './packages.ts';
import {
	MAPPER,
	ROOT,
	shims,
	startEngine,
	TypingError,
	type Engine,
	type Usage
} from './process.ts';
import type {
	Base,
	Copy,
	LangCompletion,
	LangDiagnostic,
	LangHover,
	LangPosition,
	LangType,
	ScriptWorkspace
} from './questions.ts';
import {
	modulesQuestion,
	PROBE,
	scriptQuestion,
	typesQuestion,
	type ScriptQuestion
} from './scripts.ts';
import { aliases, language, located, type Language } from './view.ts';

export type ServiceOptions = {
	/** The folder of `filePackages`. */
	readonly store: string;
	/** Past this the compiler is started afresh. Default 2,000. */
	readonly memoryMiB?: number;
};

const CONFIG = `${ROOT}/tsconfig.types.json`;
const DEFAULT_TSCONFIG = JSON.stringify({ compilerOptions: COMPILER_OPTIONS });
const EMPTY = 'export {};\n';
const FUSELAGE = '@norbital-ai/fuselage';
/** The declarations scripts need, in one file (`fuselage/scripts/script-types.ts`). */
const SCRIPT_TYPES = `node_modules/${FUSELAGE}/build/script-types.d.ts`;
const CONFIGURATION = /(?:^|\/)(?:tsconfig[^/]*|package)\.json$/;
/** One export of one module, alone or as `typeof`: what a component is asked for as. */
const EXPORTED = /^\s*(?:typeof\s+)?(import\((?:'[^']+'|"[^"]+")\)\.\w+)\s*$/;

const LIMIT = {
	/** CPU of one script, and of one file or an opening. */
	scriptMs: 2_000,
	questionMs: 10_000,
	/** What one question may add. */
	memoryMiB: 500,
	/** How long a whole check goes on before others have their turn. */
	turnMs: 50,
	diagnostics: 500,
	bases: 24,
	copies: 32,
	kept: 200
} as const;
const LOOK = '200 millis';

const digest = (...parts: readonly string[]) => {
	const hash = createHash('sha256');
	for (const part of parts) hash.update(`${part.length}\0${part}`);
	return hash.digest('hex');
};
/** Sets `key` as the newest of at most `most`; what falls out is returned. */
const keep = <V>(map: Map<string, V>, key: string, value: V, most: number) => {
	map.delete(key);
	map.set(key, value);
	const [oldest] = map;
	if (map.size <= most || oldest === undefined) return undefined;
	map.delete(oldest[0]);
	return oldest[1];
};
/** What stands in for a component that does not parse, so that the files using it are told nothing false of it. */
const ANY_COMPONENT = '<script lang="ts">\n\tlet props: any = $props();\n</script>\n';
const TOO_MUCH =
	'The types of this file take more time or memory than a check has. Write simpler ones.';
const FOLDER = /^[0-9a-f]{32}$/;
const PACKAGE = /^(?:@[\w.~-]+\/)?[\w~-][\w.~-]*$/;
const refused = (message: string) => new TypingError({ reason: 'refused', message });
const checkName = (rel: string) => {
	if (!rel.split('/').every((part) => /^[^\\\0]+$/.test(part) && !/^\.\.?$/.test(part)))
		throw refused(`${JSON.stringify(rel)} is no file name.`);
};
/** Whether a file is the workspace's to give: a package comes from the store, and the project's setup from here. */
const own = (rel: string) =>
	!rel.split('/').includes('node_modules') && `${ROOT}/${rel}` !== CONFIG && rel !== PROBE;

/** A file as a whole check last found it. */
type Checked = {
	readonly hash: string;
	/** The workspace's files it imports. */
	readonly imports: readonly string[];
	/** Whether a change to it reaches files that do not import it: a script, or one that adds to another module. */
	readonly global: boolean;
	readonly found: readonly LangDiagnostic[];
};
/** A workspace as a whole check last found it: a later one asks again only for what changed and what reaches it. */
type State = {
	readonly packages: string;
	readonly configuration: string;
	readonly files: ReadonlyMap<string, Checked>;
	/** The program's own: its configuration's, and those of no file. */
	readonly program: readonly LangDiagnostic[];
};
/** A whole check on its way. */
type Check = {
	readonly todo: string[];
	readonly files: Map<string, Checked>;
	readonly hashes: ReadonlyMap<string, string>;
	program: readonly LangDiagnostic[] | undefined;
};
type Opened = {
	readonly snapshot: Snapshot;
	/** Path → its text's hash. */
	readonly files: ReadonlyMap<string, string>;
	readonly packages: string;
	/** Where each package it may import is. */
	readonly names: PackageSet['names'];
	/** What does not parse among its components, once a whole check has asked. */
	unread: readonly LangDiagnostic[] | undefined;
};
/** A compiler and what it holds open. */
type Held = {
	readonly engine: Engine;
	readonly bases: Map<string, Opened>;
	readonly copies: Map<string, Snapshot>;
	/** The copies being checked whole. */
	readonly checks: Map<
		string,
		{ readonly snapshot: Snapshot; readonly unread: readonly LangDiagnostic[] }
	>;
	readonly scripts: Map<string, Snapshot>;
};

const projectOf = (snapshot: Snapshot): Project => {
	const project = snapshot.getConfiguredProject(CONFIG);
	if (project === undefined)
		throw new TypingError({ reason: 'failed', message: 'The workspace did not open.' });
	return project;
};
/** Asks a snapshot made for this question alone. */
const once = async <A>(snapshot: Snapshot, work: (s: Language) => Promise<A>) => {
	try {
		return await work(language(projectOf(snapshot)));
	} finally {
		await snapshot.dispose();
	}
};
/** `snapshot` with these files over it, `null` for one it is not to have. */
const over = (
	snapshot: Snapshot,
	has: (rel: string) => boolean,
	files: Iterable<readonly [string, string | null]>
) => {
	const texts: [string, string][] = [],
		notes: Record<'changed' | 'created' | 'deleted', string[]> = {
			changed: [],
			created: [],
			deleted: []
		};
	for (const [rel, text] of files) {
		checkName(rel);
		const at = `${ROOT}/${rel}`;
		if (text === null) {
			if (has(rel)) notes.deleted.push(at);
			continue;
		}
		texts.push([at, text]);
		(has(rel) ? notes.changed : notes.created).push(at);
	}
	return snapshot.update({
		openProjects: [CONFIG],
		fileSystem: createFileSystemLayer(texts, { removedPaths: notes.deleted }),
		fileNotifications: notes
	});
};
/** The project of a script or of the types asked for one. */
const scriptConfig = (entries: readonly string[], options: Readonly<Record<string, boolean>>) =>
	JSON.stringify({
		compilerOptions: {
			...COMPILER_OPTIONS,
			lib: ['ES2025'],
			types: [],
			paths: { [FUSELAGE]: [`${ROOT}/${SCRIPT_TYPES}`] },
			...options
		},
		files: entries.map((rel) => `${ROOT}/${rel}`)
	});

export const makeService = Effect.fn('hostApi.types.service')(function* ({
	store,
	memoryMiB = 2_000
}: ServiceOptions) {
	const scope = yield* Effect.scope;
	let held: Held | undefined;
	/** The compiler's last reading, and what those before it used. */
	let used: Usage = { cpuMs: 0, memoryMiB: 0 };
	/** CPU no answer has told of yet, by workspace. */
	const owed = new Map<string, number>();
	/** Whole checks by workspace, and those cut short by copy: they go on where they stopped. */
	const states = new Map<string, State>(),
		cut = new Map<string, Check>();
	/** How often a question ended its compiler: once may be another's doing, twice is not. */
	const ended = new Map<string, number>();

	const stop = Effect.gen(function* () {
		const last = held;
		held = undefined;
		used = { cpuMs: 0, memoryMiB: 0 };
		if (last !== undefined) yield* last.engine.stop;
	});
	yield* Effect.addFinalizer(() => stop);

	// ── turns ──

	type Turn = { readonly id: string; readonly first: boolean; readonly go: Deferred.Deferred<void> };
	const waiting = new Set<Turn>(),
		served = new Map<string, number>();
	let busy = false,
		turns = 0;
	/** Gives the next turn: a script's before any other, then the workspace's whose last turn is longest ago. */
	const next = Effect.suspend(() => {
		const [turn] = [...waiting].sort(
			(a, b) =>
				Number(b.first) - Number(a.first) || (served.get(a.id) ?? 0) - (served.get(b.id) ?? 0)
		);
		busy = turn !== undefined;
		last = performance.now();
		if (turn === undefined) return Effect.void;
		waiting.delete(turn);
		served.set(turn.id, (turns += 1));
		return Deferred.succeed(turn.go, undefined);
	});
	/** When a turn last began or ended. */
	let last = performance.now();
	/**
	 * `work` when its turn comes. The compiler cannot be told to leave a question, so one whose asker goes is finished,
	 * and only then is the next one asked.
	 */
	const inTurn = <A>(id: string, first: boolean, work: Effect.Effect<A, TypingError>) =>
		Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const turn: Turn = { id, first, go: yield* Deferred.make<void>() };
				waiting.add(turn);
				if (!busy) yield* next;
				yield* restore(Deferred.await(turn.go)).pipe(
					// one that was given its turn as it left passes it on
					Effect.onInterrupt(() => (waiting.delete(turn) ? Effect.void : next))
				);
				const answer = yield* Deferred.make<A, TypingError>();
				yield* Effect.interruptible(work).pipe(
					Effect.exit,
					Effect.flatMap((exit) => Deferred.done(answer, exit)),
					Effect.ensuring(next),
					Effect.forkIn(scope)
				);
				return yield* restore(Deferred.await(answer));
			})
		);

	// ── one question ──

	const read = (id: string, engine: Engine) =>
		Effect.map(engine.usage, (now) => {
			if (now === undefined) return;
			owed.set(id, (owed.get(id) ?? 0) + Math.max(0, now.cpuMs - used.cpuMs));
			used = now;
		});
	const running = Effect.gen(function* () {
		return (held ??= {
			engine: yield* startEngine(),
			bases: new Map(),
			copies: new Map(),
			checks: new Map(),
			scripts: new Map()
		});
	});
	/** Asks the compiler, ending it when it takes more than one question may, or holds more than it may afterwards. */
	const question = <A>(id: string, cpuMs: number, work: (held: Held) => Promise<A>) =>
		Effect.gen(function* () {
			const on = yield* running,
				before = used;
			const tooMuch = on.engine.usage.pipe(
				Effect.repeat({
					schedule: Schedule.spaced(LOOK),
					until: (now) =>
						now !== undefined &&
						(now.cpuMs - before.cpuMs > cpuMs ||
							now.memoryMiB - before.memoryMiB > LIMIT.memoryMiB)
				}),
				Effect.delay(LOOK),
				Effect.andThen(
					Effect.fail(
						new TypingError({
							reason: 'limit',
							message:
								'These types take more time or memory than one question may. Write simpler ones.'
						})
					)
				)
			);
			const exit = yield* Effect.exit(
				Effect.raceFirst(
					on.engine.ask(() => work(on)),
					tooMuch
				)
			);
			yield* read(id, on.engine);
			const failed =
				Exit.isFailure(exit) &&
				!Exit.findErrorOption(exit).pipe(
					(error) =>
						error._tag === 'Some' && ['refused', 'unopened'].includes(error.value.reason)
				);
			if (failed || used.memoryMiB > memoryMiB) yield* stop;
			return yield* exit;
		}).pipe(Effect.onInterrupt(() => stop));
	/**
	 * `ask` in turn, and once more when its compiler ended, since another question may have left it little room. What ended
	 * two is not asked again under the same `key`, which stands for all it read.
	 */
	const twice = <A>(
		{ id, key, first = false }: { readonly id: string; readonly key: string; readonly first?: boolean },
		ask: Effect.Effect<A, TypingError>
	) => {
		const once = Effect.suspend(() =>
			(ended.get(key) ?? 0) > 1
				? Effect.fail(
						new TypingError({
							reason: 'limit',
							message:
								'These types stopped the type check twice: they take more time or memory than it has. Write simpler ones.'
						})
					)
				: inTurn(id, first, ask)
		);
		const byEnding = ({ reason }: TypingError) => reason === 'limit' || reason === 'stopped';
		return once.pipe(
			Effect.catchIf(byEnding, (error) => {
				if ((ended.get(key) ?? 0) > 1) return Effect.fail(error);
				keep(ended, key, (ended.get(key) ?? 0) + 1, LIMIT.kept);
				return once.pipe(
					Effect.tapError((error) =>
						Effect.sync(() => {
							if (byEnding(error) && (ended.get(key) ?? 0) < 2)
								keep(ended, key, 2, LIMIT.kept);
						})
					)
				);
			})
		);
	};

	// ── bases and copies ──

	const links = ({ names, folders }: PackageSet, mapper: string | undefined) => {
		for (const folder of [...folders, ...Object.values(names)])
			if (!FOLDER.test(folder)) throw refused(`${JSON.stringify(folder)} is no package's folder.`);
		for (const name of Object.keys(names))
			if (!PACKAGE.test(name)) throw refused(`${JSON.stringify(name)} is no package's name.`);
		return Object.fromEntries([
			...(mapper === undefined ? [] : [[MAPPER, { target: mapper, host: true }] as const]),
			...folders.map(
				(folder) => [join(store, folder), { target: join(store, folder), host: true }] as const
			),
			...Object.entries(names).map(
				([name, folder]) =>
					[
						`${ROOT}/node_modules/${name}`,
						{ target: join(store, folder, 'node_modules', name) }
					] as const
			)
		]);
	};
	const open = async (on: Held, name: string, { files, packages }: Base) => {
		if (on.bases.has(name)) return null;
		const texts = [...files].filter(([rel]) => own(rel));
		for (const [rel] of texts) checkName(rel);
		const { mapper } = on.engine;
		const snapshot = await on.engine.api.createSnapshot({
			openProjects: [CONFIG],
			fileSystem: createFileSystemWithLib(
				[
					...shims(),
					...texts.map(([rel, text]) => [`${ROOT}/${rel}`, text] as const),
					...(files.has('tsconfig.json')
						? []
						: [[`${ROOT}/tsconfig.json`, DEFAULT_TSCONFIG] as const]),
					[`${ROOT}/${PROBE}`, EMPTY],
					[
						CONFIG,
						// written here, since a workspace's own could name a program of its own to read its files
						JSON.stringify({
							extends: './tsconfig.json',
							compilerOptions: { noEmit: true },
							files: [...(files.has(NAMES_INDEX) ? [NAMES_INDEX] : []), PROBE],
							contentMappers: mapper === undefined ? [] : [{ package: MAPPER }]
						})
					]
				],
				{ symlinks: links(packages, mapper) }
			)
		});
		const least = keep(on.bases, name, {
			snapshot,
			files: new Map(texts.map(([rel, text]) => [rel, digest(text)])),
			packages: digest(...packages.folders, JSON.stringify(packages.names)),
			names: packages.names,
			unread: undefined
		}, LIMIT.bases);
		await least?.snapshot.dispose();
		return null;
	};
	const baseOf = (on: Held, { base }: Copy) => {
		const opened = on.bases.get(base);
		if (opened === undefined)
			throw new TypingError({ reason: 'unopened', message: `${base} is not open.` });
		return opened;
	};
	const changesOf = ({ changed }: Copy) =>
		[...changed].flatMap(([rel, text]): [string, string | null][] =>
			!own(rel)
				? []
				: [[rel, rel === 'tsconfig.json' ? (text ?? DEFAULT_TSCONFIG) : text]]
		);
	const keyOf = (copy: Copy) =>
		digest(copy.base, ...changesOf(copy).flatMap(([rel, text]) => [rel, text ?? '\0']));
	const copyOf = async (on: Held, copy: Copy) => {
		const base = baseOf(on, copy),
			changes = changesOf(copy);
		if (changes.length === 0) return base.snapshot;
		const key = keyOf(copy),
			made =
				on.copies.get(key) ?? (await over(base.snapshot, (rel) => base.files.has(rel), changes));
		await keep(on.copies, key, made, LIMIT.copies)?.dispose();
		return made;
	};

	// ── a whole check ──

	const importsOf = async (project: Project, rel: string, files: ReadonlyMap<string, string>) => {
		const at = `${ROOT}/${rel}`,
			source = await project.program.getSourceFile(at);
		if (source === undefined) return { imports: [], global: false };
		const resolved = await Promise.all(
			source.imports
				.filter(isStringLiteralLikeNode)
				.map((name) => project.program.getResolvedModuleFromModuleSpecifier(name, at))
		);
		return {
			imports: [
				...new Set(
					resolved
						.map((found) => found?.resolvedFileName.slice(ROOT.length + 1) ?? '')
						.filter((path) => files.has(path))
				)
			].sort(),
			global:
				(source.externalModuleIndicator === undefined && !rel.endsWith('.json')) ||
				source.moduleAugmentations.length > 0 ||
				source.ambientModuleNames.length > 0
		};
	};
	/** What a check of `copy` has to ask, against what the last one of its workspace found. */
	const plan = async (
		project: Project,
		copy: Copy,
		base: Opened,
		every: boolean
	): Promise<Check> => {
		const hashes = new Map(base.files);
		for (const [rel, text] of changesOf(copy))
			if (text === null) hashes.delete(rel);
			else hashes.set(rel, digest(text));
		const inProgram = (await project.program.getSourceFileNames())
			.filter((path) => path.startsWith(`${ROOT}/`) && !path.includes('/node_modules/'))
			.map((path) => path.slice(ROOT.length + 1))
			.filter((rel) => rel !== PROBE)
			.sort();
		const last = states.get(copy.id);
		const configuration = configurationOf(hashes);
		const before =
			every || last?.packages !== base.packages || last.configuration !== configuration
				? undefined
				: last;
		const all: Check = { todo: inProgram, files: new Map(), hashes, program: undefined };
		if (before === undefined) return all;
		const dirty = new Set(
			[...new Set([...inProgram, ...before.files.keys()])].filter(
				(rel) => before.files.get(rel)?.hash !== hashes.get(rel) || !inProgram.includes(rel)
			)
		);
		// a file that came or went may change where an import of another leads
		if ([...dirty].some((rel) => !before.files.has(rel) || !hashes.has(rel)))
			for (const rel of inProgram) {
				const { imports } = await importsOf(project, rel, hashes);
				if (imports.join('\0') !== before.files.get(rel)?.imports.join('\0')) dirty.add(rel);
			}
		for (const rel of dirty)
			if (
				before.files.get(rel)?.global === true ||
				(hashes.has(rel) && (await importsOf(project, rel, hashes)).global)
			)
				return all;
		const importers = new Map<string, string[]>();
		for (const [rel, { imports }] of before.files)
			for (const path of imports) importers.set(path, [...(importers.get(path) ?? []), rel]);
		for (const rel of dirty) for (const by of importers.get(rel) ?? []) dirty.add(by);
		return {
			todo: inProgram.filter((rel) => dirty.has(rel)),
			files: new Map(
				inProgram.flatMap((rel) => {
					const file = before.files.get(rel);
					return dirty.has(rel) || file === undefined ? [] : [[rel, file] as const];
				})
			),
			hashes,
			program: before.program
		};
	};
	const configurationOf = (hashes: ReadonlyMap<string, string>) =>
		digest(...[...hashes].filter(([rel]) => CONFIGURATION.test(rel)).flat());
	/** What does not parse among components of a workspace's own. */
	const unparsed = async (snapshot: Snapshot, components: readonly string[]) =>
		components.length === 0
			? []
			: located(
					await projectOf(snapshot).program.getSyntacticDiagnostics(
						components.map((rel) => `${ROOT}/${rel}`)
					)
				).filter(({ code }) => code === 0);
	/** A copy to check whole, and what does not parse in it. */
	const checked = async (base: Opened, copy: Copy, key: string) => {
		const has = (rel: string) => rel === PROBE || base.files.has(rel),
			component = (rel: string) => rel.endsWith('.svelte');
		base.unread ??= await unparsed(base.snapshot, [...base.files.keys()].filter(component));
		// a layer even where nothing changed: the types a whole check makes go with it
		const changed = new Map(changesOf(copy)),
			files = new Map([...changed, [PROBE, `${EMPTY}// ${key}\n`] as const]),
			snapshot = await over(base.snapshot, has, [...files]);
		const unread = [
			...base.unread.filter(({ path }) => !changed.has(path)),
			...(await unparsed(
				snapshot,
				[...changed].flatMap(([rel, text]) => (text !== null && component(rel) ? [rel] : []))
			))
		];
		if (unread.length === 0) return { snapshot, unread };
		await snapshot.dispose();
		return {
			snapshot: await over(base.snapshot, has, [
				...new Map([...files, ...unread.map(({ path }) => [path, ANY_COMPONENT] as const)])
			]),
			unread
		};
	};
	/** The next files of a check, for as long as one turn lasts; whether more are left. */
	const some = async (on: Held, copy: Copy, key: string, every: boolean) => {
		const base = baseOf(on, copy),
			started = performance.now();
		const at = on.checks.get(key) ?? (await checked(base, copy, key)),
			{ snapshot, unread } = at;
		on.checks.set(key, at);
		const project = projectOf(snapshot),
			s = language(project);
		const check = cut.get(key) ?? (await plan(project, copy, base, every));
		keep(cut, key, check, LIMIT.copies);
		for (
			let [rel] = check.todo;
			rel !== undefined && performance.now() - started < LIMIT.turnMs;
			[rel] = check.todo
		) {
			const again = `${key}\0${rel}`,
				refusedFile = (ended.get(again) ?? 0) > 1;
			if (!refusedFile) keep(ended, again, (ended.get(again) ?? 0) + 1, LIMIT.kept);
			const faults = unread.filter(({ path }) => path === rel);
			const found: readonly LangDiagnostic[] = refusedFile
				? [
						{
							path: rel,
							line: 1,
							column: 1,
							code: 0,
							category: 'error',
							message: TOO_MUCH
						}
					]
				: faults.length > 0
					? faults
					: await s.diagnostics([`${ROOT}/${rel}`]);
			check.files.set(rel, {
				hash: check.hashes.get(rel) ?? '',
				...(await importsOf(project, rel, check.hashes)),
				found
			});
			if (!refusedFile) ended.delete(again);
			check.todo.shift();
		}
		if (check.todo.length > 0) return true;
		// (these are said after every file is looked at, the one that is too much as well)
		const beyond = [...check.files.values()].some(({ found }) =>
			found.some(({ message }) => message === TOO_MUCH)
		);
		check.program ??= located([
			...(await project.program.getConfigFileParsingDiagnostics()),
			...(beyond ? [] : await project.program.getGlobalDiagnostics())
		]);
		states.set(copy.id, {
			packages: base.packages,
			configuration: configurationOf(check.hashes),
			files: check.files,
			program: check.program
		});
		on.checks.delete(key);
		await snapshot.dispose();
		return false;
	};
	const errors = (copy: Copy, every: boolean) =>
		Effect.gen(function* () {
			const key = digest(keyOf(copy), String(every));
			const piece = inTurn(
				copy.id,
				false,
				question(copy.id, LIMIT.questionMs, (on) => some(on, copy, key, every))
			);
			// what ends a compiler here is one file, which is told from the others by asking for it twice
			while (
				yield* piece.pipe(
					Effect.catchIf(
						({ reason }) => reason === 'limit' || reason === 'stopped',
						() => Effect.succeed(true)
					)
				)
			);
			const check = cut.get(key);
			cut.delete(key);
			return [
				...[...(check?.files ?? [])]
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.flatMap(([, { found }]) => found),
				...(check?.program ?? [])
			].slice(0, LIMIT.diagnostics);
		});

	// ── the questions ──

	const answered = <A, E>(id: string, work: Effect.Effect<A, E>) =>
		Effect.map(work, (answer) => {
			const cpuMs = owed.get(id) ?? 0;
			owed.delete(id);
			return { answer, cpuMs };
		});
	const ask = <A>(copy: Copy, said: string, work: (s: Language) => Promise<A>) =>
		answered(
			copy.id,
			twice(
				{ id: copy.id, key: digest(keyOf(copy), said) },
				question(copy.id, LIMIT.questionMs, async (on) =>
					work(language(projectOf(await copyOf(on, copy))))
				)
			)
		);
	type At = { readonly copy: Copy; readonly at: LangPosition };
	const at =
		<A>(
			feature: SpanMapFeature,
			empty: A,
			work: (s: Language, file: string, offset: number) => Promise<A>
		) =>
		({ copy, at }: At) =>
			ask(copy, JSON.stringify([feature, at]), async (s) => {
				const place = await s.placed(at, feature);
				return place === null ? empty : work(s, place.file, place.offset);
			});
	const script = <A>(
		{ id, fuselage, types }: ScriptWorkspace,
		fallbackNames: string | undefined,
		asked: ScriptQuestion<A>
	) => {
		const own = new Map([
				...(fallbackNames === undefined ? [] : [[NAMES_INDEX, fallbackNames] as const]),
				...types,
				...asked.files
			]),
			entries = asked.entries.filter((rel) => own.has(rel)),
			config = scriptConfig(entries, asked.options);
		const work = question(id, LIMIT.scriptMs, async (on) => {
			const base = on.scripts.get(fuselage) ?? (await scriptsOf(on, fuselage));
			on.scripts.set(fuselage, base);
			return once(
				await over(base, (rel) => `${ROOT}/${rel}` === CONFIG, [
					...own,
					[CONFIG.slice(ROOT.length + 1), config]
				]),
				asked.answer
			);
		});
		return answered(
			id,
			twice(
				{ id, first: true, key: digest(fuselage, config, ...[...own].flat()) },
				work
			).pipe(
				Effect.catchIf(
					({ reason }) => reason === 'limit' || reason === 'stopped',
					() => Effect.succeed(asked.tooMuch)
				)
			)
		);
	};
	/** One release's declarations for scripts, held so that each script's own project need not read them again. */
	const scriptsOf = (on: Held, fuselage: string) => {
		if (!FOLDER.test(fuselage) || !existsSync(join(store, fuselage, SCRIPT_TYPES)))
			throw refused('This release has no declarations for scripts.');
		return on.engine.api.createSnapshot({
			openProjects: [CONFIG],
			fileSystem: createFileSystemWithLib([[CONFIG, scriptConfig([SCRIPT_TYPES], {})]], {
				symlinks: links({ names: { [FUSELAGE]: fuselage }, folders: [fuselage] }, undefined)
			})
		});
	};

	return {
		open: ({ id, name, base }: { id: string; name: string; base: Base }) =>
			answered(
				id,
				twice(
					{ id, key: digest('open', name) },
					question(id, LIMIT.questionMs, (on) => open(on, name, base))
				)
			),
		hover: at<LangHover | null>(SpanMapFeature.Hover, null, (s, file, offset) =>
			s.hover(file, offset)
		),
		definition: at<LangPosition | null>(
			SpanMapFeature.Definition,
			null,
			async (s, file, offset) => (await s.hover(file, offset))?.at ?? null
		),
		references: at<readonly LangPosition[]>(SpanMapFeature.References, [], (s, file, offset) =>
			s.references(file, offset)
		),
		completions: at<readonly LangCompletion[]>(
			SpanMapFeature.Completion,
			[],
			(s, file, offset) => s.completions(file, offset)
		),
		signature: at<readonly string[]>(SpanMapFeature.SignatureHelp, [], (s, file, offset) =>
			s.signature(file, offset)
		),
		outline: ({ copy, path }: { copy: Copy; path: string }) =>
			ask(copy, `outline ${path}`, async (s) => s.outline(await s.file(path))),
		diagnose: ({ copy, path }: { copy: Copy; path: string }) =>
			ask(copy, `diagnose ${path}`, async (s) => s.diagnostics([await s.file(path)])),
		type: ({ copy, imports, type }: { copy: Copy; imports: string; type: string }) => {
			// a component is read by what it takes, never by its class: asked beside it, and unheard for any other export
			const component = EXPORTED.exec(type)?.[1],
				props =
					component === undefined ? [] : [`import('svelte').ComponentProps<typeof ${component}>`];
			const text = aliases(imports, [type, ...props]),
				file = `${ROOT}/${PROBE}`;
			const answer = (names: PackageSet['names']) => async (s: Language): Promise<LangType | null> => {
				const found = (await s.diagnostics([file])).filter((d) => d.category === 'error'),
					beside = await s.aliased(file, 1),
					diagnostics = found.filter(({ line }) => beside === undefined || line < beside.from);
				if (diagnostics.length > 0) {
					const lacks = diagnostics.find(({ code }) => code === 2694),
						guessed = diagnostics.find(({ code }) => code === 2307),
						near =
							lacks !== undefined
								? await s.namesNear(file, lacks.message)
								: guessed !== undefined
									? modulesOf(store, names, guessed.message)
									: [];
					return { diagnostics, ...(near.length === 0 ? {} : { near }) };
				}
				const is = await (await s.aliased(file, 0))?.resolve(),
					takes = found.length === 0 ? await beside?.resolve() : undefined;
				return is === undefined || takes === undefined
					? (is ?? null)
					: { ...takes, type: `Component<${takes.type}>`, docs: is.docs };
			};
			const work = question(copy.id, LIMIT.questionMs, async (on) =>
				once(
					await over(await copyOf(on, copy), () => true, [[PROBE, text]]),
					answer(baseOf(on, copy).names)
				)
			);
			return answered(copy.id, twice({ id: copy.id, key: digest(keyOf(copy), text) }, work));
		},
		errors: ({ copy, every }: { copy: Copy; every: boolean }) =>
			answered(copy.id, errors(copy, every)),
		check: ({ workspace, input }: { workspace: ScriptWorkspace; input: ScriptCheckInput }) =>
			script(
				workspace,
				input.fallbackNames,
				input.moduleFiles === undefined
					? scriptQuestion(input)
					: modulesQuestion(input.scopeDts, input.moduleFiles)
			),
		describe: ({ workspace, input }: { workspace: ScriptWorkspace; input: TypeDescribeInput }) =>
			input.expressions.length === 0
				? Effect.succeed({ answer: [], cpuMs: 0 })
				: script(workspace, input.fallbackNames, typesQuestion(input)),
		idleMs: () => (busy ? 0 : performance.now() - last),
		/** The compiler that runs now, and what it holds. */
		compiler: () =>
			held === undefined
				? undefined
				: {
						pid: held.engine.pid,
						memoryMiB: used.memoryMiB,
						bases: held.bases.size,
						copies: held.copies.size
					}
	};
});
