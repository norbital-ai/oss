// Scoped child-process runner shared across conversion, ingest workers, readers and audio normalisation.
import { spawn, type ChildProcess } from 'node:child_process';
import { Deferred, Effect, Schema } from 'effect';

export class ProcessFailed extends Schema.TaggedError<ProcessFailed>()('ProcessFailed', {
	kind: Schema.Literals(['spawn', 'timeout', 'exit']),
	message: Schema.String,
	code: Schema.NullOr(Schema.Number),
	signal: Schema.NullOr(Schema.String),
	stderr: Schema.String
}) {}

export type ProcessOptions = {
	readonly cwd?: string;
	readonly input?: string | Uint8Array;
	readonly detached?: boolean;
	readonly timeoutMs?: number;
	readonly captureStdout?: boolean;
	readonly maxStdoutBytes?: number;
	readonly maxStderrChars?: number;
};

const spawnMessage = (binary: string, cause: unknown) =>
	typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT'
		? `Required program unavailable: ${binary}`
		: cause instanceof Error ? cause.message : String(cause);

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

const killChild = (child: ChildProcess, detached: boolean): Effect.Effect<void> => {
	if (!detached || child.pid === undefined) return killDirect(child);
	const pid = child.pid;
	return Effect.try({
		try: () => {
			process.kill(-pid, 'SIGKILL');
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
 * process-group isolation (`detached`), and `Effect.timeoutOrElse`. Interruption or timeout kills the child with
 * `SIGKILL` and waits for exit before completing finalization.
 */
export const runProcess = (
	binary: string,
	args: readonly string[],
	options: ProcessOptions = {}
): Effect.Effect<Buffer, ProcessFailed> =>
	Effect.suspend(() => {
		const detached = options.detached ?? false;
		const captureStdout = options.captureStdout ?? false;
		const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024 * 1024;
		const maxStderrChars = options.maxStderrChars ?? 2000;

		let closed = false;
		let spawnError: Error | undefined;
		let stderr = '';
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
					const child = spawn(binary, args, {
						...(options.cwd === undefined ? {} : { cwd: options.cwd }),
						...(detached ? { detached: true } : {}),
						stdio: [
							options.input === undefined ? 'ignore' : 'pipe',
							captureStdout ? 'pipe' : 'ignore',
							'pipe'
						]
					});
					child.once('close', onClose);
					child.on('error', onError);
					child.stderr?.on('data', onStderr);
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
					const done = (code: number | null, signal: NodeJS.Signals | null) =>
						resume(
							code === 0
								? Effect.succeed(captureStdout ? Buffer.concat(stdoutChunks) : Buffer.alloc(0))
								: Effect.fail(
										new ProcessFailed({
											kind: 'exit',
											message: stderr.trim() || `${binary} exited with ${code ?? signal}`,
											code,
											signal,
											stderr
										})
									)
						);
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
						yield* killChild(child, detached);
						if (!closed) yield* Deferred.await(exited);
						child.off('close', onExit);
					}
					child.stderr?.off('data', onStderr);
					child.off('error', onError);
					child.off('close', onClose);
					child.stdin?.off('error', onStdinError);
				})
		);

		if (options.timeoutMs === undefined) return exec;
		const timeoutMs = options.timeoutMs;
		return exec.pipe(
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
