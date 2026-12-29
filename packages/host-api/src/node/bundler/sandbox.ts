/// <reference types="node" />
// The operating system's confinement of a bundler process, for a host whose own machine holds more than one workspace's
// files: macOS `sandbox-exec` (no network, no writes, no other program, no reads but the runtime's and rolldown's), on
// Linux bubblewrap (an empty network, no other processes, a read-only filesystem of the same), and in both Node's
// permission model (rolldown is a native addon, which that model cannot hold).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';

const BWRAP = '/usr/bin/bwrap';
const SANDBOX = '/usr/bin/sandbox-exec';
const Package = Schema.fromJsonString(
	Schema.Struct({
		dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
	})
);
const quote = (path: string) => JSON.stringify(path);

/** What the process reads: this package (its code), rolldown with its dependencies, and where Node finds rolldown. */
const readable = (script: string) => {
	const rolldown = realpathSync(
		dirname(createRequire(import.meta.url).resolve('rolldown/package.json'))
	);
	const manifest = Schema.decodeUnknownSync(Package)(
		readFileSync(join(rolldown, 'package.json'), 'utf8')
	);
	const beside = dirname(rolldown);
	const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })
		.map((name) => join(beside, name))
		.filter((dir) => existsSync(dir));
	const links: string[] = [];
	for (let dir = dirname(script); links.length === 0 && dir !== dirname(dir); dir = dirname(dir))
		if (existsSync(join(dir, 'node_modules', 'rolldown'))) links.push(join(dir, 'node_modules'));
	const own = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
	return [
		...new Set(
			[own, beside, rolldown, ...dependencies, ...links].flatMap((path) => [
				path,
				realpathSync(path)
			])
		)
	];
};

/** `node <flags> <script>` under the system's confinement; `undefined` where the system has none. */
export const confined = (
	flags: readonly string[],
	script: string
): readonly string[] | undefined => {
	const tool = process.platform === 'darwin' ? SANDBOX : BWRAP;
	if (!existsSync(tool)) return undefined;
	const reads = readable(script),
		node = realpathSync(process.execPath),
		prefix = dirname(dirname(node));
	const isBun = 'Bun' in globalThis;
	const argv = isBun
		? [node, ...flags, script]
		: [
				node,
				...flags,
				'--permission',
				'--allow-addons',
				...reads.map((path) => `--allow-fs-read=${path}`),
				script
			];
	if (tool === SANDBOX) {
		const ancestors: string[] = [];
		for (let dir = dirname(script); dir !== dirname(dir); dir = dirname(dir)) {
			ancestors.push(dir);
			if (existsSync(join(dir, 'node_modules', 'rolldown'))) break;
		}
		const ancestorRules = ancestors
			.flatMap((dir) => [
				`(literal ${quote(dir)})`,
				`(literal ${quote(join(dir, 'package.json'))})`
			])
			.join(' ');
		return [
			tool,
			'-p',
			`(version 1)
(allow default)
(deny network*)
(deny file-write*)
(deny process-exec*)
(allow process-exec* (literal ${quote(node)}))
(deny file-read* (subpath "/Users") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/private/etc") (subpath "/Volumes") (subpath "/opt"))
(allow file-read* (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt") (subpath ${quote(prefix)}) ${ancestorRules} ${reads.map((path) => `(subpath ${quote(path)})`).join(' ')})
(allow file-read-metadata)`,
			...argv
		];
	}
	return [
		tool,
		'--unshare-all',
		'--die-with-parent',
		'--new-session',
		...['--ro-bind', '/usr', '/usr'],
		...['/lib', '/lib64', '/etc/ld.so.cache'].flatMap((path) => ['--ro-bind-try', path, path]),
		...[prefix, ...reads].flatMap((path) => ['--ro-bind', path, path]),
		...['--proc', '/proc', '--dev', '/dev', '--chdir', '/', '--'],
		...argv
	];
};
