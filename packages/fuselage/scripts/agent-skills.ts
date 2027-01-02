/// <reference types="node" />
// The agent and documentation consume the same source skills. No runtime filesystem access.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { tree_digest } from '@norbital-ai/host-api';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../skills', import.meta.url));
const entries: Record<
	string,
	{ authoring: boolean; digest: string; files: Record<string, string> }
> = {};
/** A skill's header alone says whom it is for: one that leaves it out would be offered to the wrong people, unnoticed. */
const flag = (folder: string, front: string, name: 'agent' | 'authoring'): boolean => {
	const said = new RegExp(`^${name}: (true|false)$`, 'm').exec(front)?.[1];
	if (said === undefined)
		throw new Error(`skills/${folder}/SKILL.md says no '${name}: true|false'.`);
	return said === 'true';
};
for (const folder of readdirSync(root).sort()) {
	const path = join(root, folder, 'SKILL.md');
	if (!existsSync(path)) continue;
	const text = readFileSync(path, 'utf8'),
		front = text.split(/^---$/m)[1] ?? '',
		agent = flag(folder, front, 'agent'),
		authoring = flag(folder, front, 'authoring');
	if (!agent) continue;
	const name = /^name: (.+)$/m.exec(front)?.[1];
	if (name === undefined || name !== folder)
		throw new Error(`Agent skill name must match its folder: ${folder}`);
	const files = Object.fromEntries(
		readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })
			.filter((file) => file.endsWith('.md'))
			.sort()
			.map((file) => [file, readFileSync(join(root, folder, file), 'utf8')])
	);
	entries[name] = {
		authoring,
		digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
		files
	};
}
// A build-time catalogue for private modules. Read code and licenses only, never install or run package hooks.
const png = import.meta.resolve('fast-png');
const packages = [
	{
		name: 'fflate',
		version: '0.8.3',
		entry: fileURLToPath(import.meta.resolve('fflate/browser')),
		single: true,
		digest: 'cd65e9cf7ceb3e27189e048c88bc5391f8b42dc24ce15a22561eea487a39ff5d'
	},
	{
		name: 'fast-png',
		version: '8.0.0',
		entry: fileURLToPath(png),
		digest: 'a385ed43bd04b6a9ce8c4891e99c24a052fcbdf9da3636a6e184d0cdb58dd928'
	},
	{
		name: 'iobuffer',
		version: '6.0.1',
		entry: createRequire(png).resolve('iobuffer'),
		digest: '9006cb8e87868963cb0dad85829f41e753634e124f6d80de0853a16f4fe5128a'
	}
];
const modules = packages.flatMap(({ name, version, entry, single, digest }) => {
	const root = dirname(entry);
	const paths = single
		? [basename(entry)]
		: readdirSync(root, { recursive: true, encoding: 'utf8' })
				.filter((file) => file.endsWith('.js'))
				.sort();
	const files = paths.map((path) => [path, readFileSync(join(root, path))] as const);
	if (tree_digest(files) !== digest)
		throw new Error(`Review the changed source of ${name}@${version} before bundling it.`);
	const dir = 'node_modules/' + name;
	return [
		[dir + '/package.json', JSON.stringify({ name, version, exports: './' + basename(entry) })],
		[dir + '/LICENSE', readFileSync(join(root, '..', 'LICENSE'), 'utf8')],
		...files.map(([path, bytes]) => [dir + '/' + path, bytes.toString('utf8')])
	];
});
const target = new URL('../src/engine/agent/skills.generated.ts', import.meta.url);
const generated = `// Generated from oss/skills by scripts/agent-skills.ts. Do not edit.
export const MODULE_NAMES = ${JSON.stringify(packages.map(({ name }) => name).join(', '))};
export const MODULE_SOURCES: readonly (readonly [string, string])[] = ${JSON.stringify(modules)};
export const SKILL_SOURCES: Readonly<Record<string, { readonly authoring: boolean; readonly digest: string; readonly files: Readonly<Record<string, string>> }>> = ${JSON.stringify(entries, null, '\t')};
`;
if (!existsSync(target) || readFileSync(target, 'utf8') !== generated)
	writeFileSync(target, generated);
