/// <reference types="node" />
// Workspaces for the type service's tests: a folder of files with a small `node_modules`, asked about as an editor would.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, vi } from '@effect/vitest';
import { Effect } from 'effect';
import { folderScripts, folderSources, installed } from '../../src/node/typing/folder.ts';
import type { Source, Types } from '../../src/node/typing/client.ts';
import type { LangDiagnostic, LangPosition } from '../../src/node/typing/questions.ts';

export type Files = Readonly<Record<string, string>>;
const INSTALLED = fileURLToPath(new URL('../../../../node_modules', import.meta.url));

/** Files what a test file's packages are in a store of the run's own: made-up ones never reach this user's. */
export const ownStore = () => {
	beforeAll(
		() => void vi.stubEnv('XDG_CACHE_HOME', realpathSync(process.env['NORBITAL_TYPES'] ?? tmpdir()))
	);
	afterAll(() => void vi.unstubAllEnvs());
};
/** A folder with these files, gone when its test ends. */
export const written = (files: Files) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), 'typing-')));
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
			return dir;
		}),
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
	);
/** A `node_modules` with Svelte and Effect as installed here, and these files of packages made up. */
export const modules = (files: Files = {}) =>
	written(files).pipe(
		Effect.tap((dir) =>
			Effect.sync(() => {
				for (const name of ['svelte', 'effect'])
					if (!existsSync(join(dir, name))) symlinkSync(join(INSTALLED, name), join(dir, name));
			})
		)
	);
const FUSELAGE = '@norbital-ai/fuselage';
/** A Fuselage whose declarations for scripts say which release it is. */
export const fuselage = (release: string): Files => ({
	[`${FUSELAGE}/package.json`]: JSON.stringify({
		name: FUSELAGE,
		version: '1.0.0',
		types: './build/script-types.d.ts'
	}),
	[`${FUSELAGE}/build/script-types.d.ts`]: `declare module '${FUSELAGE}' { export type Release = '${release}'; }\n`
});
export const TSCONFIG = {
	compilerOptions: {
		target: 'ES2024',
		module: 'ESNext',
		moduleResolution: 'bundler',
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		verbatimModuleSyntax: true,
		allowImportingTsExtensions: true,
		types: []
	},
	include: ['src/**/*.ts', 'src/**/*.svelte', '.norbital/*.ts']
};

/** One person's copy of a workspace. */
export const editor = (types: Types, id: string, files: Files, packages: string) => {
	const source = folderSources();
	let now = new Map(Object.entries({ 'tsconfig.json': JSON.stringify(TSCONFIG), ...files }));
	const on = <A, E>(ask: (source: Source) => Effect.Effect<A, E>) =>
		Effect.flatMap(installed(packages), (set) => ask(source(id, now, set)));
	return {
		/** Writes files, `null` for one taken away. */
		edit: (edits: Readonly<Record<string, string | null>>) => {
			const next = new Map(now);
			for (const [path, text] of Object.entries(edits))
				if (text === null) next.delete(path);
				else next.set(path, text);
			now = next;
		},
		hover: (at: LangPosition) => on((of) => types.hover(of, at)),
		definition: (at: LangPosition) => on((of) => types.definition(of, at)),
		references: (at: LangPosition) => on((of) => types.references(of, at)),
		completions: (at: LangPosition) => on((of) => types.completions(of, at)),
		signature: (at: LangPosition) => on((of) => types.signature(of, at)),
		outline: (path: string) => on((of) => types.outline(of, path)),
		type: (type: string, imports = '') => on((of) => types.type(of, { imports, type })),
		diagnose: (path: string) => on((of) => types.diagnose(of, path)),
		errors: (every = false) => on((of) => types.errors(of, { every }))
	};
};
/** A release's scripts, under these names. */
export const scripts = (types: Types, id: string, packages: string, names = 'export {};\n') =>
	written({ '.norbital/names.ts': names, '.norbital/fuselage.d.ts': '' }).pipe(
		Effect.flatMap((root) => folderScripts(id, root, installed(packages))),
		Effect.map((workspace) => {
			if (workspace === null) throw new Error('no Fuselage');
			return {
				workspace,
				check: (code: string, scopeDts = '', inputType?: string) =>
					types.check(workspace, {
						code,
						scopeDts,
						...(inputType === undefined ? {} : { inputType })
					}),
				graph: (...moduleFiles: readonly (readonly [string, string])[]) =>
					types.check(workspace, { code: '', scopeDts: '', moduleFiles }),
				describe: (preamble: string, ...expressions: readonly string[]) =>
					types.describe(workspace, { preamble, expressions })
			};
		})
	);
/** Each error's file, line and code. */
export const places = (found: readonly LangDiagnostic[]) =>
	found.map((d) => `${d.path}:${d.line}:${d.code}`).sort();
