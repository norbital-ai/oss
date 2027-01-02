import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from '@effect/vitest';
import { Effect } from 'effect';
import { spawned, workerCommand, workerEnv } from '../src/job.ts';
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
				expect(options).toEqual({
					env: workerEnv(job),
					input: JSON.stringify(job),
					timeoutMs: 2000,
					detached: true
				});
				expect(args).toEqual([...workerCommand()]);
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

it.live('spawned delivers the ingest job to worker.ts over stdin', () =>
	Effect.gen(function* () {
		const dir = mkdtempSync(join(tmpdir(), 'convert-worker-'));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const input = join(dir, 'notes.txt');
		const output = join(dir, 'answer.json');
		writeFileSync(input, 'hello via stdin');
		yield* spawned(10_000)({
			name: 'notes.txt',
			mime: 'text/plain',
			path: input,
			out: output,
			options: { password: 'secret-password' }
		});
		expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({
			kind: 'document',
			html: '<pre>\nhello via stdin\n</pre>'
		});
	})
);

it('workerEnv strips auth keys and forwards AI credentials only for audio jobs', () => {
	const hostEnv: NodeJS.ProcessEnv = {
		PATH: '/usr/bin',
		HOME: '/tmp',
		TMPDIR: '/tmp',
		LANG: 'C.UTF-8',
		CONVERT_DATA: '/var/lib/convert',
		CONVERT_CHROMIUM_EXECUTABLE: '/opt/chromium/headless_shell',
		CONVERT_API_KEYS: 'super-secret-api-key',
		CONVERT_CLIENT_KEYS: 'client-public-key',
		CONVERT_AI_API_KEY: 'ai-secret-key',
		CONVERT_AI_BASE_URL: 'https://openrouter.ai/api/v1',
		CONVERT_TRANSCRIBE_MODEL: 'whisper-v3',
		UNRELATED_SECRET: 'do-not-leak'
	};
	for (const nonAudio of [
		{ name: 'notes.txt', mime: 'text/plain' },
		{ name: 'report.pdf', mime: 'application/pdf' },
		{
			name: 'sheet.xlsx',
			mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		}
	]) {
		const env = workerEnv(nonAudio, hostEnv);
		expect(env['PATH']).toBe('/usr/bin');
		expect(env['CONVERT_DATA']).toBe('/var/lib/convert');
		expect(env['CONVERT_API_KEYS']).toBeUndefined();
		expect(env['CONVERT_CLIENT_KEYS']).toBeUndefined();
		expect(env['CONVERT_AI_API_KEY']).toBeUndefined();
		expect(env['CONVERT_AI_BASE_URL']).toBeUndefined();
		expect(env['CONVERT_TRANSCRIBE_MODEL']).toBeUndefined();
		expect(env['UNRELATED_SECRET']).toBeUndefined();
	}
	const audioEnv = workerEnv({ name: 'call.mp3', mime: 'audio/mpeg' }, hostEnv);
	expect(audioEnv['CONVERT_API_KEYS']).toBeUndefined();
	expect(audioEnv['CONVERT_CLIENT_KEYS']).toBeUndefined();
	expect(audioEnv['UNRELATED_SECRET']).toBeUndefined();
	expect(audioEnv['CONVERT_AI_API_KEY']).toBe('ai-secret-key');
	expect(audioEnv['CONVERT_AI_BASE_URL']).toBe('https://openrouter.ai/api/v1');
	expect(audioEnv['CONVERT_TRANSCRIBE_MODEL']).toBe('whisper-v3');
});

it.live('spawned worker subprocess never inherits CONVERT_API_KEYS or CONVERT_CLIENT_KEYS', () =>
	Effect.gen(function* () {
		const prevApi = process.env['CONVERT_API_KEYS'];
		const prevClient = process.env['CONVERT_CLIENT_KEYS'];
		process.env['CONVERT_API_KEYS'] = 'leaked-api-key';
		process.env['CONVERT_CLIENT_KEYS'] = 'leaked-client-key';
		onTestFinished(() => {
			if (prevApi === undefined) delete process.env['CONVERT_API_KEYS'];
			else process.env['CONVERT_API_KEYS'] = prevApi;
			if (prevClient === undefined) delete process.env['CONVERT_CLIENT_KEYS'];
			else process.env['CONVERT_CLIENT_KEYS'] = prevClient;
		});
		const stdout = yield* runProcess(
			process.execPath,
			[
				'-e',
				'console.log(JSON.stringify({ api: process.env.CONVERT_API_KEYS ?? null, client: process.env.CONVERT_CLIENT_KEYS ?? null }))'
			],
			{ env: workerEnv(job), captureStdout: true }
		);
		expect(JSON.parse(stdout.toString('utf8'))).toEqual({ api: null, client: null });
	})
);
