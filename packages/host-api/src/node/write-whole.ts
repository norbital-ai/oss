import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { Effect, FileSystem } from 'effect';
import type { PlatformError } from 'effect/PlatformError';

/** `data` written beside `file`, then renamed into place: no other process ever reads half of it. */
export const write_whole = (
	file: string,
	data: string | Uint8Array
): Effect.Effect<void, PlatformError> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		yield* fs.makeDirectory(dirname(file), { recursive: true });
		const next = `${file}.${randomUUID()}`;
		yield* typeof data === 'string' ? fs.writeFileString(next, data) : fs.writeFile(next, data);
		yield* fs.rename(next, file);
	}).pipe(Effect.provide(BunFileSystem.layer));
