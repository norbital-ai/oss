/// <reference types="node" />
// One `tsrs --api` process: the Rust port of TypeScript 7.1, and beside it the Rust reader of `.svelte` files that it
// starts itself. It is asked over a socket of its own, reads the disk only through links it is given, and keeps nothing
// outside its memory.
import { spawn, execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { API } from 'tsrs/async';
import { Deferred, Duration, Effect, Option, Schedule, Schema } from 'effect';

/** Why a question about types has no answer. */
export class TypingError extends Schema.TaggedError<TypingError>()('TypingError', {
	/**
	 * `refused`: nothing to answer (no such file, a bad name); `limit`: it needs more than a question may use; `unopened`:
	 * its base is not open, and is to be sent; `stopped`: the compiler or the service ended while it was asked.
	 */
	reason: Schema.Literals(['refused', 'limit', 'unopened', 'stopped', 'failed']),
	message: Schema.String
}) {}
/** What `cause` says, as the type service's failure: `cause` itself when it is one. */
export const typingFailed = (cause: unknown) =>
	cause instanceof TypingError
		? cause
		: new TypingError({
				reason: 'failed',
				message: cause instanceof Error ? cause.message : String(cause)
			});

/** Whether someone listens at a socket. */
export const answers = (socket: string) =>
	Effect.callback<boolean>((resume) => {
		const dialled = connect(socket);
		dialled.once('connect', () => {
			dialled.destroy();
			resume(Effect.succeed(true));
		});
		dialled.once('error', () => resume(Effect.succeed(false)));
	});

/** Where the compiler finds what is ours and no workspace's. */
const OURS = '/norbital';
/** Every workspace's root: a file two of them share is loaded once. */
export const ROOT = '/w';
/** The mapper's folder as the compiler sees it: a real one, since the mapper is started in it. */
export const MAPPER = `${OURS}/svelte`;
/** The declarations every component is read with, taken from the pinned mapper when this package is built. */
export const SHIMS = ['svelte-shims.d.ts', 'svelte-native-jsx.d.ts'].map((name) =>
	fileURLToPath(new URL(`../../svelte/${name}`, import.meta.url))
);
/** The same where the compiler finds them. */
export const shims = () =>
	SHIMS.map((path): [string, string] => [`${OURS}/${basename(path)}`, readFileSync(path, 'utf8')]);
/** What the reader of components is told as it starts: the workspace, and the declarations each names. */
export const mapperEnv = (root: string, declarations: readonly string[]) => ({
	SVN_MAPPER_ROOT: root,
	SVN_MAPPER_SVELTE_MAJOR: '5',
	SVN_MAPPER_SHIMS: [...declarations, `${root}/node_modules/svelte/svelte-html.d.ts`].join(':')
});

const from = createRequire(import.meta.url);
/** A tool's program for this machine: a package of its own, beside the tool's. */
const program = (tool: string, names: readonly string[], file: string) => {
	const beside = createRequire(from.resolve(`${tool}/package.json`));
	for (const name of names)
		try {
			return join(dirname(beside.resolve(`${name}/package.json`)), file);
		} catch {
			// fuselage-check:allow empty-catch -- the next name is tried, and none found is an error below
		}
	return undefined;
};
const machine = `${process.platform}-${process.arch}`;
export const compilerProgram = () =>
	program(
		'tsrs',
		process.platform === 'linux'
			? // both may be installed, and only one starts
				(existsSync('/etc/alpine-release') ? ['musl', 'gnu'] : ['gnu', 'musl']).map(
					(libc) => `@tsrs/${machine}-${libc}`
				)
			: [`@tsrs/${machine}`],
		process.platform === 'win32' ? 'tsrs.exe' : 'tsrs'
	);
/** Why a component has no answer where its reader has no build; `.ts` files and scripts have theirs. */
export const NO_COMPONENTS = `Components cannot be checked on this machine: svelte-check-native has no build for ${machine}${existsSync('/etc/alpine-release') ? ' with musl' : ''}.`;
export const mapperProgram = () => {
	const found = program(
		'svelte-check-native',
		[`svelte-check-native-${machine}`],
		join('bin', process.platform === 'win32' ? 'svelte-check-native.exe' : 'svelte-check-native')
	);
	return found === undefined || existsSync('/etc/alpine-release') ? undefined : found;
};

export type Usage = { readonly cpuMs: number; readonly memoryMiB: number };
const run = promisify(execFile);
const PAGE = 4096;
const usedBy = (pid: number): Usage => {
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'),
		fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '),
		mine = {
			cpuMs: (Number(fields[11]) + Number(fields[12])) * 10,
			memoryMiB: (Number(fields[21]) * PAGE) / 1024 ** 2
		};
	return readdirSync(`/proc/${pid}/task`)
		.flatMap((task) =>
			readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').split(' ').filter(Boolean)
		)
		.map((child) => usedBy(Number(child)))
		.reduce(
			(sum, each) => ({
				cpuMs: sum.cpuMs + each.cpuMs,
				memoryMiB: sum.memoryMiB + each.memoryMiB
			}),
			mine
		);
};
/** `ps`'s `[days-][hours:]minutes:seconds`. */
const clockMs = (text: string) => {
	const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
	const seconds = (clock ?? '')
		.split(':')
		.reverse()
		.reduce((sum, part, i) => sum + Number(part) * 60 ** i, 0);
	return (Number(days) * 86_400 + seconds) * 1000;
};
/** What the compiler has used, its mapper included where the system says it cheaply. */
const usageOf = async (pid: number): Promise<Usage> => {
	if (existsSync('/proc/self/stat')) return usedBy(pid);
	const { stdout } = await run('ps', ['-o', 'time=,rss=', '-p', String(pid)]),
		[time = '', kilobytes] = stdout.trim().split(/\s+/);
	return { cpuMs: clockMs(time), memoryMiB: Number(kilobytes) / 1024 };
};

export type Engine = {
	readonly api: API;
	/** The real folder behind `MAPPER`; none where components cannot be read. */
	readonly mapper: string | undefined;
	/** Runs `work` over it, failing when the process ends first. */
	readonly ask: <A>(work: () => Promise<A>) => Effect.Effect<A, TypingError>;
	/** None once it has ended. */
	readonly usage: Effect.Effect<Usage | undefined>;
	/** Ends it at once. */
	readonly stop: Effect.Effect<void>;
};

const notStarted = (cause: unknown) => typingFailed(`the compiler did not start: ${String(cause)}`);
const START = Duration.seconds(30);
const DEATH = Duration.millis(100);

export const startEngine = Effect.fn('hostApi.types.start')(function* () {
	const binary = compilerProgram();
	if (binary === undefined) return yield* notStarted(`no build for ${machine}`);
	const reader = mapperProgram();
	const folder = yield* Effect.tryPromise({
		// (a link leads the compiler nowhere, and macOS's own folder is behind one)
		try: async () => mkdtemp(join(await realpath(tmpdir()), 'types-')),
		catch: notStarted
	});
	const clean = Effect.promise(() => rm(folder, { recursive: true, force: true }));
	const started = Effect.gen(function* () {
		const mapper = join(folder, 'svelte');
		yield* Effect.tryPromise({
			try: async () => {
				await mkdir(mapper);
				await writeFile(
					join(mapper, 'package.json'),
					JSON.stringify({
						name: '@norbital-ai/svelte',
						version: '1.0.0',
						typescript: {
							contentMapper: {
								exec: [reader, '--content-mapper'],
								compilerOptions: ['isolatedDeclarations'],
								extensions: ['.svelte']
							}
						}
					})
				);
			},
			catch: notStarted
		});
		// the compiler makes this folder, and its socket in it
		const pipe = join(folder, 'pipe');
		const child = spawn(
			binary,
			[
				'--api',
				'--async',
				'--cwd',
				'/',
				'--useCaseSensitiveFileNames=true',
				...(reader === undefined ? [] : ['--runExternalCode']),
				'--pipe',
				pipe
			],
			{
				stdio: 'ignore',
				env: {
					...(process.env['TMPDIR'] === undefined ? {} : { TMPDIR: process.env['TMPDIR'] }),
					TSRS_FAST: '1',
					...mapperEnv(
						ROOT,
						SHIMS.map((path) => `${OURS}/${basename(path)}`)
					)
				}
			}
		);
		const ended = yield* Deferred.make<void>();
		const end = () => Deferred.doneUnsafe(ended, Effect.void);
		child.once('exit', end);
		child.once('error', end);
		const gone = Effect.andThen(
			Deferred.await(ended),
			Effect.fail(new TypingError({ reason: 'stopped', message: 'The compiler stopped.' }))
		);
		const socket = join(pipe, 'socket');
		yield* Effect.sync(() => existsSync(socket) && statSync(socket).isSocket()).pipe(
			Effect.repeat({ until: (there) => there, schedule: Schedule.spaced('2 millis') }),
			Effect.raceFirst(gone),
			Effect.timeoutOrElse({
				duration: START,
				orElse: () => Effect.fail(notStarted('it took over 30 s'))
			}),
			Effect.onError(() => Effect.sync(() => child.kill('SIGKILL')))
		);
		const { pid } = child;
		if (pid === undefined) return yield* notStarted('it has no process');
		const api = new API({ pipe: socket });
		return {
			api,
			mapper: reader === undefined ? undefined : mapper,
			ask: (work) =>
				Effect.raceFirst(
					Effect.tryPromise({ try: work, catch: typingFailed }).pipe(
						// a request may fail for its death before the system says that it died
						Effect.catchIf(
							({ reason }) => reason === 'failed',
							(error) =>
								gone.pipe(
									Effect.timeoutOrElse({ duration: DEATH, orElse: () => Effect.fail(error) })
								)
						)
					),
					gone
				),
			// none where the system no longer knows the process: it ended
			usage: Effect.map(
				Effect.option(Effect.tryPromise(() => usageOf(pid))),
				Option.getOrUndefined
			),
			stop: Effect.gen(function* () {
				child.kill('SIGKILL');
				yield* Deferred.await(ended);
				yield* clean;
			})
		} satisfies Engine;
	});
	return yield* started.pipe(Effect.onError(() => clean));
});
