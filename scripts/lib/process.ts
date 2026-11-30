import path from 'node:path';
import { Effect, FileSystem, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { ProcessEnvironment } from '../runtime.ts';
import { PublicationFailed } from './error.ts';
export const capture = Effect.fn('Publication.capture')(
	(command: string, args: ReadonlyArray<string>, cwd: string) =>
		Effect.scoped(
			Effect.gen(function* () {
				const environment = yield* ProcessEnvironment;
				const child = yield* ChildProcess.make(command, [...args], {
					cwd,
					env: { ...environment },
					extendEnv: false,
					stdin: 'ignore',
					stdout: 'pipe',
					stderr: 'pipe',
					forceKillAfter: 15_000
				});
				const [stdout, stderr, code] = yield* Effect.all(
					[
						Stream.mkString(Stream.decodeText(child.stdout)),
						Stream.mkString(Stream.decodeText(child.stderr)),
						child.exitCode
					],
					{ concurrency: 'unbounded' }
				);
				if (code !== 0)
					return yield* new PublicationFailed({
						message: `${command} ${args.join(' ')} failed: ${(stderr || stdout.slice(-4000) || `exit ${code}`).trim()}`
					});
				return stdout;
			})
		).pipe(Effect.mapError(PublicationFailed.from))
);
/** `bun pm pack` of one workspace package into an empty `destination`: the archive is the one file it leaves there. */
export const packInto = Effect.fn('Publication.packInto')(function* (
	packageDirectory: string,
	destination: string
) {
	const fs = yield* FileSystem.FileSystem;
	yield* fs.makeDirectory(destination, { recursive: true });
	yield* capture('bun', ['pm', 'pack', '--destination', destination], packageDirectory);
	const archives = (yield* fs.readDirectory(destination)).filter((name) => name.endsWith('.tgz'));
	if (archives.length !== 1)
		return yield* new PublicationFailed({
			message: `bun pm pack left ${archives.length} archives for ${path.basename(packageDirectory)}`
		});
	return path.join(destination, archives[0] ?? '');
});
