/// <reference types="node" />
// One `tsc --api` process (TypeScript 7's API server, `@typescript/native`): how it starts, what it has spent, how it
// ends. The script checker and the editor each hold one at a time and start another when it is gone.
import { ChildProcess, execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, readFileSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { API, type APIOptions, type Project } from '@typescript/native/unstable/async';
import { Deferred, Duration, Effect, Predicate, Schema, Semaphore } from 'effect';

/** Why the checker or the editor gave no answer. */
export class TypingError extends Schema.TaggedError<TypingError>()('TypingError', {
	/** `refused`: nothing to answer (no such file, a bad name); `stopped`: the compiler ended while it was asked. */
	reason: Schema.Literals(['refused', 'timeout', 'stopped', 'failed']),
	message: Schema.String
}) {}
export const typingFailed = (cause: unknown) =>
	cause instanceof TypingError
		? cause
		: new TypingError({
				reason: 'failed',
				message: cause instanceof Error ? cause.message : String(cause)
			});

/** What the compiler reads through: its callbacks, each answering for one path. */
export type CompilerFiles = NonNullable<APIOptions['fs']>;

export type Compiler = {
	readonly pid: number;
	/** The projects open in it, by config path. */
	readonly projects: () => readonly string[];
	/** Applies a change; what the compiler held before it is dropped. */
	readonly update: (change: NonNullable<Parameters<API['updateSnapshot']>[0]>) => Promise<void>;
	/** An open project after the last update. */
	readonly project: (config: string) => Project;
	/** Runs `work` over it, failing when the process ends first: its open requests then never settle. */
	readonly ask: <A>(work: () => Promise<A>) => Effect.Effect<A, TypingError>;
	/** CPU since its start, in milliseconds; once it has ended, what the last reading of it said. */
	readonly cpuMs: Effect.Effect<number>;
	/** Ends it at once. It keeps nothing outside its memory. */
	readonly stop: Effect.Effect<void>;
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
const cpuOf = (pid: number) => {
	if (!existsSync('/proc/self/stat'))
		return clockMs(
			execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim()
		);
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	return (Number(fields[11]) + Number(fields[12])) * 10;
};

/**
 * The client leaves a write that fails in a promise nobody holds, and that would end this process with the compiler.
 * What is written to a compiler that is gone is dropped: `ask` answers for it.
 */
const dropLateWrites = (stdin: Writable) => {
	const write = stdin.write.bind(stdin);
	Object.defineProperty(stdin, 'write', {
		value: (data: string | Uint8Array, ...rest: readonly unknown[]) => {
			const written = rest.at(-1);
			return write(data, () => {
				if (typeof written === 'function') written();
			});
		}
	});
};

const notStarted = (cause: unknown) => typingFailed(`tsc --api did not start: ${String(cause)}`);
/** One start at a time: the compiler takes its memory limit from this process's environment and its client names no child. */
const starting = Semaphore.makeUnsafe(1);
const spawned = (files: CompilerFiles, memoryMiB: number | undefined) =>
	starting.withPermit(
		Effect.tryPromise({
			try: async () => {
				const before = process.env['GOMEMLIMIT'];
				let found: (child: ChildProcess) => void = () => undefined;
				const seen = new Promise<ChildProcess>((resolve) => (found = resolve));
				// Node says which processes it starts; one's arguments and pipes are set right after it says so
				const onSpawn = (message: unknown) => {
					if (!Predicate.hasProperty(message, 'process')) return;
					const { process: child } = message;
					if (child instanceof ChildProcess)
						queueMicrotask(() => {
							if (!child.spawnargs.includes('--api')) return;
							if (child.stdin !== null) dropLateWrites(child.stdin);
							found(child);
						});
				};
				subscribe('child_process', onSpawn);
				if (memoryMiB !== undefined) process.env['GOMEMLIMIT'] = `${memoryMiB}MiB`;
				try {
					const api = new API({ cwd: '/', fs: files }),
						first = api.updateSnapshot();
					const unseen = first.then(() => {
						throw new Error('its process was not seen to start');
					});
					return { api, first, child: await Promise.race([seen, unseen]) };
				} finally {
					unsubscribe('child_process', onSpawn);
					if (before === undefined) delete process.env['GOMEMLIMIT'];
					else process.env['GOMEMLIMIT'] = before;
				}
			},
			catch: notStarted
		})
	);

const START = Duration.seconds(30);
const DEATH = Duration.millis(100);
/** Starts a compiler reading `files`; near `memoryMiB`, when given, its collector works harder (`GOMEMLIMIT`). */
export const startCompiler = Effect.fn('hostApi.compiler.start')(function* (
	files: CompilerFiles,
	memoryMiB?: number
) {
	// a start given up is a process to end: from here on it is held
	const { api, child, first } = yield* Effect.uninterruptibleMask((restore) =>
		spawned(files, memoryMiB).pipe(
			Effect.flatMap(({ api, child, first }) =>
				restore(
					Effect.tryPromise({ try: () => first, catch: notStarted }).pipe(
						Effect.timeoutOrElse({
							duration: START,
							orElse: () => Effect.fail(notStarted('it took over 30 s'))
						})
					)
				).pipe(
					Effect.map((first) => ({ api, child, first })),
					Effect.onError(() => Effect.sync(() => child.kill('SIGKILL')))
				)
			)
		)
	);
	const { pid } = child;
	if (pid === undefined) return yield* notStarted('it has no process');
	const alive = () => child.exitCode === null && child.signalCode === null;
	const ended = yield* Deferred.make<void>();
	const end = () => Deferred.doneUnsafe(ended, Effect.void);
	if (alive()) child.once('exit', end);
	else end();
	const stopped = Effect.fail(
		new TypingError({ reason: 'stopped', message: 'The compiler stopped.' })
	);
	let last = first;
	let spentMs = 0;
	return {
		pid,
		projects: () => last.getProjects().map((project) => project.configFileName),
		update: async (change) => {
			const before = last;
			last = await api.updateSnapshot(change);
			await before.dispose();
		},
		project: (config) => {
			const project = last.getProject(config);
			if (project === undefined) throw new Error(`${config} did not open`);
			return project;
		},
		ask: (work) =>
			Effect.raceFirst(
				Effect.tryPromise({ try: work, catch: typingFailed }).pipe(
					// a request may fail for its death before the system says that it died
					Effect.catchIf(
						({ reason }) => reason === 'failed',
						(error) =>
							Deferred.await(ended).pipe(
								Effect.timeoutOrElse({ duration: DEATH, orElse: () => Effect.fail(error) }),
								Effect.andThen(stopped)
							)
					)
				),
				Effect.andThen(Deferred.await(ended), stopped)
			),
		cpuMs: Effect.try(() => (spentMs = cpuOf(pid))).pipe(
			// the system no longer knows the process: it ended
			Effect.catch(() => Effect.sync(() => spentMs))
		),
		stop: Effect.andThen(
			Effect.sync(() => child.kill('SIGKILL')),
			Deferred.await(ended)
		)
	} satisfies Compiler;
});
