// The engines are programs of their own: each starts for one file, and all it held ends with it.
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { PICTURES_BYTES, RESERVE_BYTES } from '../budget.kernel.ts';
import { assertRegularFile, confined } from '../confined.ts';
import { io } from '../process.ts';

/** What one engine may answer: a document with all the pictures an answer carries, in base64, and as much text. */
const ANSWER_BYTES = 2 * PICTURES_BYTES;

export type ToolOptions = {
	readonly reads: readonly string[];
	readonly work?: string;
};

/** A directory for one read, gone with the scope. */
export const scratch = Effect.acquireRelease(
	io(() => mkdtemp(join(tmpdir(), 'convert-'))),
	(dir) =>
		io(() => rm(dir, { recursive: true, force: true })).pipe(
			Effect.tapCause((cause) => Effect.logWarning('convert temp cleanup failed', cause)),
			Effect.ignore
		)
);
export const tool = (binary: string, args: readonly string[], options: ToolOptions) =>
	Effect.scoped(
		Effect.gen(function* () {
			const work = options.work ?? (yield* scratch);
			return yield* confined(binary, args, {
				reads: options.reads,
				work,
				fileBytes: RESERVE_BYTES,
				captureStdout: true,
				maxStdoutBytes: ANSWER_BYTES
			});
		})
	).pipe(Effect.mapError((failure) => new Error(failure.message)));
export type NamedFile = {
	/** Extension-bearing path passed as a tool argument (may be a host-created symlink to `readPath`). */
	readonly path: string;
	/** Regular file path for Landlock `reads` and direct host opens (never a symlink). */
	readonly readPath: string;
};

/** The file under `name` in a directory of its own: a link to it on the disk, or its bytes written there. */
export const named = (file: { readonly bytes: Uint8Array; readonly path?: string }, name: string) =>
	Effect.gen(function* () {
		const dir = yield* scratch,
			path = join(dir, name);
		if (file.path === undefined) {
			yield* io(() => writeFile(path, file.bytes));
			return { path, readPath: path };
		}
		const source = file.path;
		yield* Effect.try({
			try: () => assertRegularFile(source),
			catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
		});
		yield* io(() => symlink(source, path));
		return { path, readPath: source };
	});
