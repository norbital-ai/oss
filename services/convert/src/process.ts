// Scoped child-process runner shared across conversion, ingest workers, readers and audio normalisation.
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { Context, Deferred, Effect, Schema } from 'effect';

/** A promise's work, its rejection as the Error it was. */
export const io = <A>(work: () => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});

/** Told the CPU, in ms, of each program a conversion or a read ran: what its workspace is billed. */
export const SpentCpu = Context.Reference<(cpuMs: number) => void>('convert/SpentCpu', {
	defaultValue: () => () => {}
});
/**
 * Runs a program and then says what its whole process tree used, as the kernel counted it (`times`, second line). It
 * outlives a TERM to its group, so a program stopped at its deadline is counted too; only this shell holds fd 3.
 */
const TIMED = 'trap : TERM; "$@" 3>&-; status=$?; times >&3; exit $status';
const TIMES = /\n(\d+)m([\d.]+)s (\d+)m([\d.]+)s\s*$/;
const cpuMsOf = (times: string) => {
	const read = TIMES.exec(times);
	if (read === null) return undefined;
	const [userMinutes = 0, user = 0, systemMinutes = 0, system = 0] = read.slice(1).map(Number);
	return ((userMinutes + systemMinutes) * 60 + user + system) * 1000;
};
/** A shell's exit code past 128 is the signal its program ended by. */
const signalOf = (code: number | null) =>
	code === null || code <= 128
		? undefined
		: Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0];

export class ProcessFailed extends Schema.TaggedError<ProcessFailed>()('ProcessFailed', {
	kind: Schema.Literals(['spawn', 'timeout', 'exit']),
	message: Schema.String,
	code: Schema.NullOr(Schema.Number),
	signal: Schema.NullOr(Schema.String),
	stderr: Schema.String
}) {}

export type ProcessOptions = {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly input?: string | Uint8Array;
	/** In a process group of its own, stopped whole and its CPU told to `SpentCpu`. */
	readonly detached?: boolean;
	readonly timeoutMs?: number;
	readonly captureStdout?: boolean;
	/** What it wrote to stderr is the answer. */
	readonly answersStderr?: boolean;
	readonly maxStdoutBytes?: number;
	readonly maxStderrChars?: number;
};

const spawnMessage = (binary: string, cause: unknown) =>
	typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT'
		? `Required program unavailable: ${binary}`
		: cause instanceof Error
			? cause.message
			: String(cause);

const isMissingProcess = (cause: unknown): boolean =>
	typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ESRCH';

const killDirect = (child: ChildProcess): Effect.Effect<void> =>
	Effect.try({
		try: () => {
			child.kill('SIGKILL');
		},
		catch: (cause) => cause
	}).pipe(
		Effect.catchIf(isMissingProcess, () => Effect.void),
		Effect.tapError((cause) => Effect.logWarning('Failed to kill child process', cause)),
		Effect.ignore
	);

const killChild = (
	child: ChildProcess,
	detached: boolean,
	signal: 'SIGTERM' | 'SIGKILL'
): Effect.Effect<void> => {
	if (!detached || child.pid === undefined) return killDirect(child);
	const pid = child.pid;
	return Effect.try({
		try: () => {
			process.kill(-pid, signal);
		},
		catch: (cause) => cause
	}).pipe(
		Effect.catchIf(isMissingProcess, () => killDirect(child)),
		Effect.tapError((cause) =>
			Effect.logWarning('Failed to kill detached child process group', cause)
		),
		Effect.catch(() => killDirect(child))
	);
};

/**
 * Runs `binary` inside an Effect `acquireUseRelease` scope with optional stdin, bounded stdout/stderr capture,
 * process-group isolation (`detached`), and `Effect.timeoutOrElse`. Interruption or timeout ends the child, a group
 * by `SIGTERM` first so its CPU is still counted, and waits for exit before completing finalization. Nothing of a group
 * is left running once its program ended.
 */
export const runProcess = (
	binary: string,
	args: readonly string[],
	options: ProcessOptions = {}
): Effect.Effect<Buffer, ProcessFailed> =>
	Effect.gen(function* () {
		const spent = yield* SpentCpu;
		const detached = options.detached ?? false;
		const captureStdout = options.captureStdout ?? false;
		const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024 * 1024;
		const maxStderrChars = options.maxStderrChars ?? 2000;

		let closed = false;
		let spawnError: Error | undefined;
		let stderr = '';
		let times = '';
		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;

		const onStderr = (chunk: Buffer) => {
			stderr = (stderr + chunk.toString('utf8')).slice(-maxStderrChars);
		};
		const onError = (cause: Error) => {
			spawnError = cause;
		};
		const onClose = () => {
			closed = true;
		};
		const onStdinError = () => {
			// A rejected pipe reports the process's own diagnostic on close.
		};

		const exec = Effect.acquireUseRelease(
			Effect.try({
				try: () => {
					const [file, argv] = detached
						? (['/bin/sh', ['-c', TIMED, 'timed', binary, ...args]] as const)
						: ([binary, args] as const);
					const child = spawn(file, argv, {
						...(options.cwd === undefined ? {} : { cwd: options.cwd }),
						...(options.env === undefined ? {} : { env: options.env }),
						...(detached ? { detached: true } : {}),
						stdio: [
							options.input === undefined ? 'ignore' : 'pipe',
							captureStdout ? 'pipe' : 'ignore',
							'pipe',
							...(detached ? (['pipe'] as const) : [])
						]
					});
					child.once('close', onClose);
					child.on('error', onError);
					child.stderr?.on('data', onStderr);
					child.stdio[3]?.on('data', (chunk: Buffer) => {
						times += chunk.toString('utf8');
					});
					child.stdin?.on('error', onStdinError);
					return child;
				},
				catch: (cause) =>
					new ProcessFailed({
						kind: 'spawn',
						message: spawnMessage(binary, cause),
						code: null,
						signal: null,
						stderr: ''
					})
			}),
			(child) =>
				Effect.callback<Buffer, ProcessFailed>((resume) => {
					const onStdout = (chunk: Buffer) => {
						stdoutBytes += chunk.length;
						if (stdoutBytes > maxStdoutBytes) {
							child.stdout?.off('data', onStdout);
							resume(
								Effect.fail(
									new ProcessFailed({
										kind: 'exit',
										message: `${binary} stdout exceeded maxBuffer (${maxStdoutBytes} bytes)`,
										code: null,
										signal: 'SIGKILL',
										stderr
									})
								)
							);
							return;
						}
						stdoutChunks.push(chunk);
					};
					const fail = (cause: Error) =>
						resume(
							Effect.fail(
								new ProcessFailed({
									kind: 'spawn',
									message: spawnMessage(binary, cause),
									code: null,
									signal: null,
									stderr
								})
							)
						);
					const done = (code: number | null, ended: NodeJS.Signals | null) => {
						const signal = ended ?? (detached ? signalOf(code) : undefined) ?? null;
						resume(
							code === 0
								? Effect.succeed(
										captureStdout
											? Buffer.concat(stdoutChunks)
											: Buffer.from(options.answersStderr === true ? stderr : '')
									)
								: Effect.fail(
										detached && code === 127
											? new ProcessFailed({
													kind: 'spawn',
													message: `Required program unavailable: ${binary}`,
													code: null,
													signal: null,
													stderr
												})
											: new ProcessFailed({
													kind: 'exit',
													message: stderr.trim() || `${binary} exited with ${signal ?? code}`,
													code,
													signal,
													stderr
												})
									)
						);
					};
					if (spawnError !== undefined) return fail(spawnError);
					if (closed) return done(child.exitCode, child.signalCode);
					if (captureStdout) child.stdout?.on('data', onStdout);
					child.once('error', fail);
					child.once('close', done);
					if (options.input !== undefined) child.stdin?.end(options.input);
					return Effect.sync(() => {
						if (captureStdout) child.stdout?.off('data', onStdout);
						child.off('error', fail);
						child.off('close', done);
					});
				}),
			(child) =>
				Effect.gen(function* () {
					if (!closed) {
						const exited = yield* Deferred.make<void>();
						const onExit = () => {
							Deferred.doneUnsafe(exited, Effect.void);
						};
						child.once('close', onExit);
						if (detached) {
							yield* killChild(child, detached, 'SIGTERM');
							yield* Deferred.await(exited).pipe(Effect.timeoutOption('2 seconds'));
						}
						if (!closed) yield* killChild(child, detached, 'SIGKILL');
						if (!closed) yield* Deferred.await(exited);
						child.off('close', onExit);
					}
					// what it started and left running: an engine sits out the TERM, and outlives a read that ran out of memory
					if (detached) yield* killChild(child, detached, 'SIGKILL');
					if (detached) {
						const cpuMs = cpuMsOf(times);
						if (cpuMs === undefined)
							yield* Effect.logWarning(
								`${binary} was killed before its CPU was counted; it goes unbilled`
							);
						else spent(cpuMs);
					}
					child.stderr?.off('data', onStderr);
					child.off('error', onError);
					child.off('close', onClose);
					child.stdin?.off('error', onStdinError);
				})
		);

		if (options.timeoutMs === undefined) return yield* exec;
		const timeoutMs = options.timeoutMs;
		return yield* exec.pipe(
			Effect.timeoutOrElse({
				duration: timeoutMs,
				orElse: () =>
					Effect.fail(
						new ProcessFailed({
							kind: 'timeout',
							message: `${binary} timed out after ${timeoutMs} ms`,
							code: null,
							signal: 'SIGKILL',
							stderr
						})
					)
			})
		);
	});
