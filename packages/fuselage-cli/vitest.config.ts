import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** `@norbital-ai/fuselage` and its subpaths as Fuselage's source: the suite and this source share one copy of every module. */
const FUSELAGE = Object.entries({
	'': 'index',
	'/artifact': 'engine/artifact/index',
	'/engine': 'engine/index',
	'/errors': 'decl/errors',
	'/host-api': 'host-api',
	'/protocol': 'protocol/index',
	'/tooling': 'tooling/index'
}).map(([subpath, file]) => ({
	find: new RegExp(`^@norbital-ai/fuselage${subpath}$`),
	replacement: fileURLToPath(new URL(`../fuselage/src/${file}.ts`, import.meta.url))
}));

// One Node project, as Fuselage's: files share a worker (`isolate: false`) under a minute's hang guard.
export default defineConfig({
	test: {
		projects: [
			{
				extends: false,
				plugins: [svelte()],
				resolve: { conditions: ['svelte', 'browser'], alias: FUSELAGE },
				test: {
					name: 'node',
					environment: 'node',
					// a stubbed global or env var must not reach the next file
					restoreMocks: true,
					unstubEnvs: true,
					unstubGlobals: true,
					include: ['tests/*.test.ts'],
					exclude: ['build/**', '.norbital/**'],
					pool: 'forks',
					isolate: false,
					testTimeout: 60_000,
					hookTimeout: 60_000
				}
			}
		]
	},
	server: { fs: { strict: true, allow: [fileURLToPath(new URL('../..', import.meta.url))] } }
});
