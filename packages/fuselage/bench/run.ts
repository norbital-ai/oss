// `bun run --cwd packages/fuselage bench:resources`: the resource benchmark (`resources.ts`), and `bench:permissions`: what row
// permissions cost the reads around them (`permissions.ts`), over this checkout's source. As the
// suite's Vitest alias does, `@norbital-ai/fuselage` and its subpaths resolve to `src/`, so the test kit and the engine are
// one copy of the source; sibling packages load from their builds.
import { fileURLToPath } from 'node:url';

const PACKAGE = '@norbital-ai/fuselage';
const SOURCE: Readonly<Record<string, string>> = {
	'': 'index',
	'/artifact': 'engine/artifact/index',
	'/engine': 'engine/index',
	'/errors': 'decl/errors',
	'/host-api': 'host-api',
	'/protocol': 'protocol/index',
	'/tooling': 'tooling/index'
};

const sourceUrl = (specifier: string): URL | undefined => {
	if (!specifier.startsWith(PACKAGE)) return undefined;
	const file = SOURCE[specifier.slice(PACKAGE.length)];
	return file === undefined ? undefined : new URL(`../src/${file}.ts`, import.meta.url);
};

type BunPluginRegistration = (plugin: {
	readonly name: string;
	readonly setup: (build: {
		readonly onResolve: (
			options: { readonly filter: RegExp },
			callback: (args: { readonly path: string }) => { readonly path: string } | undefined
		) => void;
	}) => void;
}) => void;

const getBunPlugin = (): BunPluginRegistration | undefined => {
	const bun: unknown = Reflect.get(globalThis, 'Bun');
	if (typeof bun !== 'object' || bun === null) return undefined;
	const plugin: unknown = Reflect.get(bun, 'plugin');
	if (typeof plugin !== 'function') return undefined;
	return (def) => {
		Reflect.apply(plugin, bun, [def]);
	};
};

const registerBunPlugin = getBunPlugin();
if (registerBunPlugin !== undefined) {
	registerBunPlugin({
		name: 'fuselage-bench-source',
		setup(build) {
			build.onResolve({ filter: /^@norbital-ai\/fuselage(\/.*)?$/ }, (args) => {
				const target = sourceUrl(args.path);
				return target === undefined ? undefined : { path: fileURLToPath(target) };
			});
		}
	});
} else {
	const mod = await import('node:module');
	if (typeof mod.registerHooks === 'function') {
		mod.registerHooks({
			resolve: (specifier, context, next) => {
				const target = sourceUrl(specifier);
				return next(target === undefined ? specifier : target.href, context);
			}
		});
	}
}

const permissions = process.argv[2] === 'permissions';
const { main } = await import(permissions ? './permissions.ts' : './resources.ts');
main(process.argv.slice(permissions ? 3 : 2));
