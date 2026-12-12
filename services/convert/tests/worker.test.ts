import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { spawned } from '../src/job.ts';
import { ProcessFailed, runProcess } from '../src/process.ts';

const job = { name: 'notes.txt', mime: 'text/plain', path: 'in', out: 'answer' };

it.effect('the job keeps the deadline and the failure category supplied by its worker', () =>
	Effect.gen(function* () {
		for (const [kind, signal, message] of [
			['spawn', null, 'Required program unavailable: reader'],
			['timeout', 'SIGKILL', 'longer than 2 s'],
			['exit', 'SIGKILL', 'out of memory'],
			['exit', null, 'missing page 7']
		] as const) {
			const read = spawned(2000, (_, args, options) => {
				expect(options).toEqual({ timeoutMs: 2000, detached: true });
				expect(args.at(-1)).toBe(JSON.stringify(job));
				return Effect.fail(new ProcessFailed({
					kind, signal, message, code: null, stderr: kind === 'exit' ? 'missing page 7' : ''
				}));
			});
			expect((yield* Effect.flip(read(job))).message).toContain(message);
		}
	})
);

it.live('a missing program is identified without depending on the host search path', () =>
	Effect.gen(function* () {
		const failure = yield* Effect.flip(runProcess('/fixture/not-installed/reader', []));
		expect(failure.kind).toBe('spawn');
		expect(failure.message).toBe('Required program unavailable: /fixture/not-installed/reader');
	})
);
