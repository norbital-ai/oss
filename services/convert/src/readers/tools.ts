// The engines are programs of their own: each starts for one file, and all it held ends with it.
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { runProcess } from '../process.ts';

/** What one engine may answer: past this a file's answer could not be one string anyway. */
const ANSWER_BYTES = 1024 * 1024 * 1024;
export const tool = (binary: string, args: readonly string[]) =>
	runProcess(binary, args, { captureStdout: true, maxStdoutBytes: ANSWER_BYTES }).pipe(
		Effect.mapError((failure) => new Error(failure.message))
	);
const io = <A>(work: () => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});
/** A directory for one read, gone with the scope. */
export const scratch = Effect.acquireRelease(
	io(() => mkdtemp(join(tmpdir(), 'convert-'))),
	(dir) =>
		io(() => rm(dir, { recursive: true, force: true })).pipe(
			Effect.tapCause((cause) => Effect.logWarning('convert temp cleanup failed', cause)),
			Effect.ignore
		)
);
/** The file under `name` in a directory of its own: a link to it on the disk, or its bytes written there. */
export const named = (file: { readonly bytes: Uint8Array; readonly path?: string }, name: string) =>
	Effect.gen(function* () {
		const dir = yield* scratch,
			path = join(dir, name);
		yield* io(() =>
			file.path === undefined ? writeFile(path, file.bytes) : symlink(file.path, path)
		);
		return path;
	});
