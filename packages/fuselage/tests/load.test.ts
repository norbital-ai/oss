/// <reference types="node" />
// A box starts as a copy of a machine that already loaded this release, so whatever a module draws, reads or opens as it
// loads is the same in every box: one box's ids and keys would be another's, and its clock would stand still.
import { Worker } from 'node:worker_threads';
import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';

/** What loading `url` touched: `<source> <the line that did>`. */
const loading = (url: string) =>
	Effect.acquireUseRelease(
		Effect.sync(
			() => new Worker(new URL('./support/load-trap.ts', import.meta.url), { workerData: url })
		),
		(worker) =>
			Effect.callback<unknown, unknown>((resume) => {
				worker.once('message', (touched: unknown) => resume(Effect.succeed(touched)));
				worker.once('error', (error) => resume(Effect.fail(error)));
			}),
		(worker) => Effect.promise(() => worker.terminate())
	);

it.live('the built engine loads without randomness, a clock, a timer or a handle', () =>
	Effect.gen(function* () {
		// the built release, as a host loads it
		expect(yield* loading(new URL('../build/host-api.js', import.meta.url).href)).toEqual([]);
	})
);

it.live('the trap names each source a module touches as it loads', () =>
	Effect.gen(function* () {
		const source = `
			import { randomBytes } from 'node:crypto';
			export const boot = [randomBytes(8), Math.random(), Date.now(), new Date(), new Date(0), setTimeout(() => {}, 0), crypto.randomUUID()];
		`;
		const touched = yield* loading(`data:text/javascript,${encodeURIComponent(source)}`);
		expect(
			Array.isArray(touched) ? touched.map((line) => String(line).split(' at ')[0]) : touched
		).toEqual([
			'randomBytes',
			'Math.random',
			'Date.now',
			'new Date',
			'setTimeout',
			'crypto.randomUUID'
		]);
	})
);
