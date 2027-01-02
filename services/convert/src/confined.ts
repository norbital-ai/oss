// A program over files somebody sent, with arguments somebody else wrote: it has no network, reads its own inputs and the
// installed programs alone, writes to its own directory alone (Landlock), and is handed no environment. So neither an
// argument (`movie=/var/lib/…`, `tcp://…`) nor a hole in a decoder reaches another tenant's file, a key or the network.
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { Effect } from 'effect';
import { ProcessFailed, runProcess } from './process.ts';

const READS = [
	'read-file,read-dir,execute:/usr',
	'read-file:/etc/ld.so.cache',
	'read-file,read-dir:/etc/fonts',
	'read-file,read-dir:/var/cache/fontconfig',
	'read-file:/dev/urandom',
	'read-file,write-file:/dev/null'
];
const WRITES = 'read-file,read-dir,write-file,truncate,remove-file,make-reg,make-dir';
/** The largest file a conversion or a transform may write, in bytes: what it writes is its answer. */
export const OUT_BYTES = 64 * 1024 * 1024;

export type ConfinedCommandOptions = {
	readonly reads: readonly string[];
	readonly work: string;
	readonly extraReads?: readonly string[];
	readonly extraWorkRights?: readonly string[];
	/** The largest file it may write, `OUT_BYTES` unless given. */
	readonly fileBytes?: number;
};

export type ConfinedOptions = ConfinedCommandOptions & {
	/** Its own deadline, in a process group of its own. Without one it ends with the read it belongs to, at that read's. */
	readonly timeoutMs?: number;
	readonly captureStdout?: boolean;
	readonly input?: string | Uint8Array;
	readonly maxStdoutBytes?: number;
};

/** Rejects symlinks, directories, FIFOs and devices: confined inputs and outputs must be regular files. */
export const assertRegularFile = (path: string): void => {
	const info = lstatSync(path);
	if (info.isSymbolicLink() || !info.isFile())
		throw new Error(`Refusing non-regular file: ${path}`);
};

/** Reads a regular file without following symlinks (`O_NOFOLLOW`), rejecting non-regular files and oversized reads. */
export const readRegularFile = async (
	path: string,
	options?: { readonly signal?: AbortSignal; readonly maxBytes?: number }
): Promise<Buffer> => {
	const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const info = await fd.stat();
		if (!info.isFile()) throw new Error(`Refusing non-regular file: ${path}`);
		if (options?.maxBytes !== undefined && info.size > options.maxBytes)
			throw new Error(`Output file exceeds ${options.maxBytes} bytes: ${path}`);
		return await fd.readFile(options?.signal === undefined ? {} : { signal: options.signal });
	} finally {
		await fd.close();
	}
};

const rulePath = (rule: string) => {
	const at = rule.indexOf(':');
	return at === -1 ? rule : rule.slice(at + 1);
};

const verifiedReads = (paths: readonly string[]): string[] => {
	const seen = new Set<string>();
	for (const path of paths) {
		assertRegularFile(path);
		seen.add(path);
	}
	return [...seen];
};

const verifiedWork = (work: string): string[] => {
	const info = lstatSync(work);
	if (info.isSymbolicLink() || !info.isDirectory())
		throw new Error(`Refusing non-directory work path: ${work}`);
	return [...new Set([work, realpathSync(work)])];
};

/** Builds the confined `/usr/bin/env` command for running `binary` in `work` with network, PID/IPC, env, and Landlock isolation. */
export const confinedCommand = (
	binary: string,
	args: readonly string[],
	{
		reads,
		work,
		extraReads = [],
		extraWorkRights = [],
		fileBytes = OUT_BYTES
	}: ConfinedCommandOptions
): { readonly file: '/usr/bin/env'; readonly argv: readonly string[] } => {
	const workRights =
		extraWorkRights.length === 0 ? WRITES : `${WRITES},${extraWorkRights.join(',')}`;
	const allowedExtraReads =
		process.platform === 'linux'
			? extraReads.filter((rule) => existsSync(rulePath(rule)))
			: extraReads;
	const workPaths = verifiedWork(work);
	const rules = [
		...READS,
		...allowedExtraReads,
		...verifiedReads(reads).map((path) => `read-file:${path}`),
		...workPaths.map((path) => `${workRights}:${path}`)
	];
	return {
		file: '/usr/bin/env',
		argv: [
			...[
				'-i',
				'PATH=/usr/local/bin:/usr/bin:/bin',
				'LANG=C.UTF-8',
				`HOME=${work}`,
				`TMPDIR=${work}`
			],
			...[
				'unshare',
				'--user',
				'--net',
				'--pid',
				'--fork',
				'--ipc',
				'--kill-child',
				'--map-current-user'
			],
			...['prlimit', '--core=0', `--fsize=${fileBytes}`],
			...['setpriv', '--no-new-privs', '--landlock-access', 'fs'],
			...rules.flatMap((rule) => ['--landlock-rule', `path-beneath:${rule}`]),
			binary,
			...args
		]
	};
};

/** Runs `binary` in `work`, over the files `reads` names; answers stdout when `captureStdout`, else its last 6,000 characters of stderr. */
export const confined = (binary: string, args: readonly string[], options: ConfinedOptions) =>
	Effect.try({
		try: () => confinedCommand(binary, args, options),
		catch: (cause) =>
			new ProcessFailed({
				kind: 'spawn',
				message: cause instanceof Error ? cause.message : String(cause),
				code: null,
				signal: null,
				stderr: ''
			})
	}).pipe(
		Effect.flatMap(({ file, argv }) => {
			const captureStdout = options.captureStdout ?? false;
			return runProcess(file, argv, {
				cwd: options.work,
				...(options.timeoutMs === undefined
					? {}
					: { detached: true, timeoutMs: options.timeoutMs }),
				maxStderrChars: 6000,
				captureStdout,
				answersStderr: !captureStdout,
				...(options.input === undefined ? {} : { input: options.input }),
				...(options.maxStdoutBytes === undefined ? {} : { maxStdoutBytes: options.maxStdoutBytes })
			});
		})
	);
