// A program over files somebody sent, with arguments somebody else wrote: it has no network, reads its own inputs and the
// installed programs alone, writes to its own directory alone (Landlock), and is handed no environment. So neither an
// argument (`movie=/var/lib/…`, `tcp://…`) nor a hole in a decoder reaches another tenant's file, a key or the network.
import { runProcess } from './process.ts';

const READS = [
	'read-file,read-dir,execute:/usr',
	'read-file:/etc/ld.so.cache',
	'read-file,read-dir:/etc/fonts',
	'read-file,read-dir:/var/cache/fontconfig',
	'read-file:/dev/urandom',
	'read-file,write-file:/dev/null'
];
const WRITES = 'read-file,read-dir,write-file,truncate,remove-file,make-reg,make-dir';
/** The largest file one run may write, in bytes. */
export const OUT_BYTES = 64 * 1024 * 1024;

/** Runs `binary` in `work`, over the files `reads` names; answers what it said (its last 6,000 characters of stderr). */
export const confined = (
	binary: string,
	args: readonly string[],
	{
		reads,
		work,
		timeoutMs
	}: { readonly reads: readonly string[]; readonly work: string; readonly timeoutMs: number }
) =>
	runProcess(
		'/usr/bin/env',
		[
			...['-i', 'PATH=/usr/bin:/bin', `HOME=${work}`, `TMPDIR=${work}`],
			...['unshare', '--user', '--net', '--map-current-user'],
			...['prlimit', '--core=0', `--fsize=${OUT_BYTES}`],
			...['setpriv', '--no-new-privs', '--landlock-access', 'fs'],
			...[...READS, ...reads.map((path) => `read-file:${path}`), `${WRITES}:${work}`].flatMap(
				(rule) => ['--landlock-rule', `path-beneath:${rule}`]
			),
			binary,
			...args
		],
		{ cwd: work, detached: true, timeoutMs, maxStderrChars: 6000, answersStderr: true }
	);
