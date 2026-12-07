/// <reference types="node" />
// Shared Node worker runner and upstream failure mapping for isolated CPU/memory-capped workers
// (images, office/PDF document extraction) and media downloads.
import { Worker } from 'node:worker_threads';
import { Effect, Predicate } from 'effect';
import { FacilityFailure, Port } from '../index.ts';

/** Maps an unknown thrown/worker/stream error into an `upstream` `FacilityFailure`, preserving its message. */
export const upstreamFailure = (error: unknown, fallback?: string): FacilityFailure =>
	new FacilityFailure({
		kind: 'upstream',
		message:
			Predicate.isObject(error) &&
			'message' in error &&
			Predicate.isString(error.message) &&
			error.message !== ''
				? error.message
				: (fallback ?? String(error))
	});

export type RunWorkerOptions = {
	readonly url: URL;
	readonly workerData: unknown;
	readonly maxOldGenerationSizeMb: number;
	readonly facility: string;
	readonly wallMs: number;
	readonly timeoutMessage?: string;
	readonly fallbackError: string;
	readonly unexpectedErrorLabel: string;
	readonly earlyExitMessage: string;
};

/**
 * Runs one isolated `node:worker_threads` worker inside the current scope under `Port.call`'s timeout wall.
 * Keeps a post-interruption `'error'` listener attached so late errors during teardown log a warning instead
 * of crashing the Node process with an unhandled `'error'` event.
 */
export const runWorker = (options: RunWorkerOptions) =>
	Effect.gen(function* () {
		let listening = false;
		const fail = (cause: unknown) => upstreamFailure(cause, options.fallbackError);
		const worker = yield* Effect.acquireRelease(
			Effect.try({
				try: () => {
					const started = new Worker(options.url, {
						workerData: options.workerData,
						resourceLimits: {
							maxOldGenerationSizeMb: options.maxOldGenerationSizeMb,
							stackSizeMb: 4
						}
					});
					// An interrupted call stops listening before the worker terminates: log unexpected errors without crashing the process.
					started.on('error', (cause: Error) => {
						if (!listening) Effect.runSync(Effect.logWarning(options.unexpectedErrorLabel, cause));
					});
					return started;
				},
				catch: fail
			}),
			(worker) =>
				Effect.tryPromise({ try: () => worker.terminate(), catch: fail }).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				)
		);
		return yield* Effect.callback<unknown, FacilityFailure>((resume) => {
			listening = true;
			const message = (value: unknown) => resume(Effect.succeed(value));
			const error = (cause: Error) => resume(Effect.fail(fail(cause)));
			const exit = () => resume(Effect.fail(fail(new Error(options.earlyExitMessage))));
			worker.once('message', message);
			worker.once('error', error);
			worker.once('exit', exit);
			return Effect.sync(() => {
				listening = false;
				worker.off('message', message);
				worker.off('error', error);
				worker.off('exit', exit);
			});
		}).pipe(Port.call(options.facility, options.wallMs, options.timeoutMessage));
	});
