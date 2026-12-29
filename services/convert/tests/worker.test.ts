import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { spawned, workerCommand } from '../src/job.ts';
import { ProcessFailed, runProcess, SpentCpu } from '../src/process.ts';

/** A program's outcome and the CPU told for it, in ms. */
const counted = (script: string, timeoutMs?: number) =>
	Effect.gen(function* () {
		const told: number[] = [];
		const outcome = yield* runProcess(process.execPath, ['-e', script], {
			detached: true,
			...(timeoutMs === undefined ? {} : { timeoutMs })
		}).pipe(
			Effect.provideService(SpentCpu, (ms) => told.push(ms)),
			Effect.result
		);
		return { outcome, told };
	});
/** Uses 150 ms of CPU, however long a busy machine takes to give it. */
const burn = 'while (process.cpuUsage().user < 150_000);';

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
				return Effect.fail(
					new ProcessFailed({
						kind,
						signal,
						message,
						code: null,
						stderr: kind === 'exit' ? 'missing page 7' : ''
					})
				);
			});
			expect((yield* Effect.flip(read(job))).message).toContain(message);
		}
	})
);

it.live('a program is counted by the CPU it used, never by how long it took', () =>
	Effect.gen(function* () {
		const waits = yield* counted('setTimeout(() => {}, 1500)');
		expect(waits.told).toHaveLength(1);
		expect(waits.told[0]).toBeLessThan(1500);
	})
);

it.live("a program's children are counted with it", () =>
	Effect.gen(function* () {
		const works = yield* counted(
			`${burn} require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(burn)}])`
		);
		expect(works.told[0]).toBeGreaterThan(300);
	})
);

it.live('a program stopped at its deadline, or killed, still fails as it did and is counted', () =>
	Effect.gen(function* () {
		const stopped = yield* counted('for (;;);', 700);
		expect(stopped.outcome).toMatchObject({ failure: { kind: 'timeout' } });
		expect(stopped.told[0]).toBeGreaterThan(0);
		const killed = yield* counted(`${burn} process.kill(process.pid, 'SIGKILL')`);
		expect(killed.outcome).toMatchObject({ failure: { kind: 'exit', signal: 'SIGKILL' } });
		expect(killed.told[0]).toBeGreaterThan(150);
		const missing = yield* Effect.flip(runProcess('/not/installed/reader', [], { detached: true }));
		expect(missing).toMatchObject({
			kind: 'spawn',
			message: expect.stringContaining('unavailable')
		});
	})
);

it.live('a missing program is identified without depending on the host search path', () =>
	Effect.gen(function* () {
		const failure = yield* Effect.flip(runProcess('/fixture/not-installed/reader', []));
		expect(failure.kind).toBe('spawn');
		expect(failure.message).toBe('Required program unavailable: /fixture/not-installed/reader');
	})
);

it('workerCommand uses worker.aot under AOT and falls back to src/worker.ts in dev/tests', () => {
	expect(workerCommand([], false, () => true)[0]).toMatch(/src\/worker\.ts$/);
	expect(workerCommand([], true, () => true)[0]).toMatch(
		/^--aot-program-file=.*build\/worker\.aot$/
	);
	expect(
		workerCommand(
			['--aot-program-file=/app/build/server.aot'],
			false,
			(p) => p === '/app/build/worker.aot'
		)
	).toEqual(['--aot-program-file=/app/build/worker.aot']);
	expect(
		workerCommand(
			['--aot-program-file', '/app/build/server.aot'],
			false,
			(p) => p === '/app/build/worker.aot'
		)
	).toEqual(['--aot-program-file=/app/build/worker.aot']);
	expect(workerCommand([], false, (p) => p.endsWith('build/worker.aot'))[0]).toMatch(
		/^--aot-program-file=.*build\/worker\.aot$/
	);
});
