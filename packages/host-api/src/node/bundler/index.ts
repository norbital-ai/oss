/// <reference types="node" />
// The bundler of one workspace's file runs: rolldown in a process of its own for each bundle (`process.ts`), ended when
// it answers, so its memory and whatever a tree did to it go with it. One bundle at a time; bundles are kept by tree
// digest and entry. Where it runs decides what holds that process: a machine that is the workspace's own
// (`machine_bundler`), or the operating system's confinement (`local_bundler`).
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Effect, FiberSet, Option, Schema, Semaphore } from 'effect';
import { off } from '../../off.ts';
import type { Bundled, BundleRequest, BundlerPort } from '../../index.ts';
import { confined } from './sandbox.ts';

const MiB = 1024 * 1024;
const LIMIT = {
	/** Bundles kept, by code and map. */
	cacheBytes: 16 * MiB,
	/** A tree sent to the process, and an answer taken from it. */
	treeBytes: 16 * MiB,
	replyBytes: 16 * MiB,
	bundleMs: 30_000
} as const;
const ENVIRONMENT = {
	ROLLDOWN_WORKER_THREADS: '1',
	ROLLDOWN_MAX_BLOCKING_THREADS: '1',
	RAYON_NUM_THREADS: '1',
	TOKIO_WORKER_THREADS: '1',
	OPENSSL_CONF: '/dev/null'
};
const FLAGS = 'Bun' in globalThis ? [] : ['--max-old-space-size=48', '--max-semi-space-size=1'];
const script = () =>
	realpathSync(
		fileURLToPath(
			new URL(`./process${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url)
		)
	);

const decodeReply = Schema.decodeUnknownOption(
	Schema.Union([
		Schema.Struct({ code: Schema.String, map: Schema.String }),
		Schema.Struct({
			errors: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(50)
			)
		})
	])
);
const sizeOf = (bundled: Bundled) =>
	'code' in bundled ? bundled.code.length + bundled.map.length : 0;
const failed = (why: string): Bundled => ({ errors: [`the bundler failed: ${why}`] });
const inside = (path: string) =>
	!/[\\\0]/.test(path) &&
	path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const bundle = (command: readonly [string, ...string[]], { entry, files }: BundleRequest) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const [file, ...args] = command;
			return spawn(file, args, {
				cwd: '/',
				env: ENVIRONMENT,
				stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
				serialization: 'advanced'
			});
		}),
		(child) =>
			Effect.callback<Bundled, string>((resume) => {
				let said = '';
				child.stderr?.on('data', (chunk: Buffer) => {
					if (said.length < 4096) said += chunk.toString();
				});
				const ended = (error?: Error | null) => resume(Effect.fail(error?.message ?? said));
				child.once('message', (message) => {
					const reply = Option.getOrElse(decodeReply(message), () => failed('a malformed reply'));
					resume(
						Effect.succeed(
							sizeOf(reply) > LIMIT.replyBytes ? failed('the bundle is too large') : reply
						)
					);
				});
				child.once('error', ended);
				child.once('close', () => ended());
				child.send({ entry, files }, (error) => {
					if (error !== null) ended(error);
				});
			}).pipe(
				Effect.timeoutOrElse({
					duration: LIMIT.bundleMs,
					orElse: () => Effect.succeed(failed('it did not answer in time'))
				}),
				Effect.catch((said) =>
					Effect.logWarning('the bundler stopped', said).pipe(Effect.as(failed('it stopped')))
				)
			),
		(child) => Effect.sync(() => child.kill('SIGKILL'))
	);

const serve = Effect.fnUntraced(function* (command: readonly [string, ...string[]]) {
	const gate = yield* Semaphore.make(1);
	const run = yield* FiberSet.makeRuntimePromise();
	/** Least recently used first. */
	const kept = new Map<string, Bundled>();
	const answer = (request: BundleRequest) =>
		Effect.gen(function* () {
			if (![request.entry, ...request.files.map(([path]) => path)].every(inside))
				return failed('a path is not inside the tree');
			if (request.files.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0) > LIMIT.treeBytes)
				return failed(`the tree is over ${LIMIT.treeBytes / MiB} MiB`);
			const key = `${request.digest}\0${request.entry}`;
			const bundled = kept.get(key) ?? (yield* bundle(command, request));
			kept.delete(key);
			if ('code' in bundled) kept.set(key, bundled);
			let bytes = [...kept.values()].reduce((sum, one) => sum + sizeOf(one), 0);
			for (const [old, one] of kept) {
				if (bytes <= LIMIT.cacheBytes) break;
				kept.delete(old);
				bytes -= sizeOf(one);
			}
			return bundled;
		});
	return {
		bundle: (request, signal) => run(gate.withPermit(answer(request)), { signal })
	} satisfies BundlerPort;
});

/** For a host whose machine is the one workspace's (its box): the machine holds the process, and nothing else does. */
export const machine_bundler = Effect.fn('node.machine_bundler')(function* () {
	return yield* serve([process.execPath, ...FLAGS, script()]);
});

/** For a host on a machine that holds more than the workspace: confined by the system, `off` where it cannot be. */
export const local_bundler = Effect.fn('node.local_bundler')(function* () {
	const [file, ...args] = confined(FLAGS, script()) ?? [];
	return file === undefined ? off : yield* serve([file, ...args]);
});
