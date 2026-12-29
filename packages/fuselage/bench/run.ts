// `bun run --cwd packages/fuselage bench:resources`: the resource benchmark (`resources.ts`), and `bench:permissions`: what row
// permissions cost the reads around them (`permissions.ts`), over this checkout's source. As the
// suite's Vitest alias does, `@norbital-ai/fuselage` and its subpaths resolve to `src/`, so the test kit and the engine are
// one copy of the source; sibling packages load from their builds.
import { registerHooks } from 'node:module';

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
registerHooks({
	resolve: (specifier, context, next) => {
		const file = specifier.startsWith(PACKAGE)
			? SOURCE[specifier.slice(PACKAGE.length)]
			: undefined;
		return next(
			file === undefined ? specifier : new URL(`../src/${file}.ts`, import.meta.url).href,
			context
		);
	}
});
const permissions = process.argv[2] === 'permissions';
const { main } = await import(permissions ? './permissions.ts' : './resources.ts');
main(process.argv.slice(permissions ? 3 : 2));
