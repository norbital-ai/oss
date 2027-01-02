// An ingest job: one file read to one answer on the disk. Each runs in a process of its own, so the server stays small and
// answers through any burst, a file that hangs or eats its memory ends alone, and all a read held goes when it exits.
// ponytail: a process per job costs about 110 ms of start; a kept worker pays off only if bursts of tiny files dominate.
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import type { Ingester, Ingested, IngestRequest } from './ingest.ts';
import { runProcess, io } from './process.ts';
import { fromDisk, route } from './route.ts';

export type IngestJob = Readonly<{
	name: string;
	mime: string;
	/** The file, spooled on the volume. */
	path: string;
	options?: IngestRequest['options'];
	/** Where the answer goes. */
	out: string;
}>;
export type Reads = (job: IngestJob) => Effect.Effect<void, Error>;

const WORKER = fileURLToPath(new URL('./worker.ts', import.meta.url));
const WORKER_AOT = fileURLToPath(new URL('../build/worker.aot', import.meta.url));

const aotProgramFile = (execArgv: readonly string[]): string | undefined => {
	for (let i = 0; i < execArgv.length; i++) {
		const arg = execArgv[i];
		if (arg === undefined) continue;
		if (arg.startsWith('--aot-program-file=')) {
			const value = arg.slice('--aot-program-file='.length);
			return value === '' ? undefined : value;
		}
		if (arg === '--aot-program-file') return execArgv[i + 1];
	}
	return undefined;
};

const isStandaloneAot = (): boolean => {
	const bun: unknown = Reflect.get(globalThis, 'Bun');
	return (
		typeof bun === 'object' && bun !== null && Reflect.get(bun, 'isStandaloneExecutable') === true
	);
};

/**
 * Worker invocation arguments for `process.execPath`: uses `worker.aot` when running under AOT (or when `src/worker.ts`
 * is absent in a stripped runtime image), and falls back to `src/worker.ts` for direct dev and test runs.
 */
export const workerCommand = (
	execArgv: readonly string[] = process.execArgv,
	standalone: boolean = isStandaloneAot(),
	exists: (path: string) => boolean = existsSync
): readonly [string] => {
	const aotProgram = aotProgramFile(execArgv);
	if (aotProgram !== undefined) {
		const besideServer = resolve(dirname(aotProgram), 'worker.aot');
		if (exists(besideServer)) return [`--aot-program-file=${besideServer}`];
	}
	if (aotProgram !== undefined || standalone || !exists(WORKER)) {
		if (exists(WORKER_AOT)) return [`--aot-program-file=${WORKER_AOT}`];
	}
	return [WORKER];
};

/** An answer's JSON in pieces, a picture each: whole it would be held three times over. */
function* json({ images, meta, ...parsed }: Ingested) {
	yield `${JSON.stringify(parsed).slice(0, -1)},"images":[`;
	for (const [i, image] of images.entries()) yield `${i === 0 ? '' : ','}${JSON.stringify(image)}`;
	yield `],"meta":${JSON.stringify(meta)}}`;
}
/** The read itself, its answer landing whole. */
export const readTo =
	(ingest: Ingester): Reads =>
	({ name, mime, path, options, out }) =>
		Effect.gen(function* () {
			const where = route(name, mime),
				bytes =
					where.ok && fromDisk(where.reader) ? new Uint8Array() : yield* io(() => readFile(path)),
				answer = yield* ingest({
					name,
					mime,
					path,
					bytes,
					...(options === undefined ? {} : { options })
				}).pipe(Effect.mapError((failure) => new Error(failure.message)));
			yield* io(() => writeFile(`${out}.part`, json(answer)));
			yield* io(() => rename(`${out}.part`, out));
		});
const WORKER_ENV_KEYS = [
	'PATH',
	'HOME',
	'TMPDIR',
	'LANG',
	'LC_ALL',
	'TZ',
	'NODE_ENV',
	'SSL_CERT_FILE',
	'SSL_CERT_DIR',
	'CONVERT_DATA',
	'CONVERT_CHROMIUM_EXECUTABLE'
] as const;

/** Explicit allowlisted environment for `worker.ts`: strips auth secrets and forwards AI keys only for audio jobs. */
export const workerEnv = (
	job: Pick<IngestJob, 'name' | 'mime'>,
	source: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = {};
	for (const key of WORKER_ENV_KEYS) {
		const value = source[key];
		if (value !== undefined) env[key] = value;
	}
	const where = route(job.name, job.mime);
	if (where.ok && where.reader === 'audio') {
		for (const [key, value] of Object.entries(source)) {
			if (
				value !== undefined &&
				(key.startsWith('CONVERT_AI_') || key === 'CONVERT_TRANSCRIBE_MODEL')
			)
				env[key] = value;
		}
	}
	return env;
};

/** A process for each read, in a group of its own so its engines end with it; past `wallMs` the group is killed. */
export const spawned =
	(wallMs: number, execute: typeof runProcess = runProcess): Reads =>
	(job) =>
		execute(process.execPath, [...workerCommand()], {
			env: workerEnv(job),
			input: JSON.stringify(job),
			detached: true,
			timeoutMs: wallMs
		}).pipe(
			Effect.asVoid,
			Effect.mapError(
				(failure) =>
					new Error(
						failure.kind === 'timeout'
							? `The read took longer than ${Math.round(wallMs / 1000)} s.`
							: failure.signal === 'SIGKILL'
								? 'The read ran out of memory.'
								: failure.stderr.trim() ||
									(failure.kind === 'spawn'
										? failure.message
										: `The read ended with ${failure.code ?? failure.signal}.`)
					)
			)
		);
