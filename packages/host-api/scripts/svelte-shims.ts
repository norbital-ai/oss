// The declarations components are read with come inside the pinned `svelte-check-native`, which writes them beside a
// project it checks. The type service hands them to the compiler itself, so the build takes them from there:
// `node scripts/svelte-shims.ts <folder>`.
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapperProgram } from '../src/node/typing/process.ts';

const [to] = process.argv.slice(2),
	program = mapperProgram();
if (to === undefined) throw new Error('usage: svelte-shims.ts <folder>');
if (program === undefined) throw new Error('svelte-check-native has no build for this machine.');
const project = mkdtempSync(join(tmpdir(), 'svelte-shims-'));
try {
	mkdirSync(join(project, 'node_modules'));
	const installed = (name: string) =>
			dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`))),
		here = (name: string) => join(project, 'node_modules', name);
	symlinkSync(installed('tsrs'), here('tsrs'));
	// a copy: it takes `declare module '*.svelte'` out of the `svelte` it finds, where it stands
	cpSync(installed('svelte'), here('svelte'), { recursive: true, dereference: true });
	writeFileSync(join(project, 'package.json'), '{}');
	writeFileSync(join(project, 'tsconfig.json'), '{ "include": ["*.svelte"] }');
	// it writes them first, and then finds this project not set up to be checked
	const said = spawnSync(program, ['--workspace', project], { encoding: 'utf8' });
	const cache = join(project, 'node_modules/.cache/svelte-check-native');
	mkdirSync(to, { recursive: true });
	try {
		copyFileSync(join(cache, 'svelte-shims.d.ts'), join(to, 'svelte-shims.d.ts'));
		copyFileSync(join(cache, 'ts7/svelte-native-jsx.d.ts'), join(to, 'svelte-native-jsx.d.ts'));
	} catch (cause) {
		throw new Error(`svelte-check-native wrote no declarations: ${said.stdout}${said.stderr}`, {
			cause
		});
	}
} finally {
	rmSync(project, { recursive: true, force: true });
}
