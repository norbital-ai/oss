/// <reference types="node" />
// `fuselage check`'s type stage: the whole program's diagnosis over the
// workspace on disk, every package (the component shims' `svelte` included) from the workspace's own `node_modules`.
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect } from 'effect';
import { NAMES_INDEX } from '@norbital-ai/host-api';
import { types } from '../src/cli/check.ts';

const SVELTE = realpathSync(
	fileURLToPath(new URL('../../../node_modules/svelte', import.meta.url))
);
const CONFIG = {
	compilerOptions: {
		target: 'ES2022',
		module: 'ESNext',
		moduleResolution: 'bundler',
		strict: true,
		skipLibCheck: true,
		verbatimModuleSyntax: true,
		types: []
	},
	include: ['src/**/*.ts', 'src/**/*.svelte']
};

/** The names of a workspace that declares none. */
const NO_NAMES = 'export {};\n';
/** An empty workspace and how to write in it, gone when its test ends. */
const workspace = Effect.acquireRelease(
	Effect.sync(() => mkdtempSync(join(tmpdir(), 'norbital-types-'))),
	(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
).pipe(
	Effect.map((root) => ({
		root,
		write: (file: string, text: string) => {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), text);
		}
	}))
);

it.live('without the type errors, the names index is left for whoever asks for them', () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		mkdirSync(join(root, '.norbital'));
		write('tsconfig.json', JSON.stringify(CONFIG));
		expect(yield* types(root, NO_NAMES, { tsTypes: false })).toEqual({ errors: [], advice: [] });
		expect(readFileSync(join(root, NAMES_INDEX), 'utf8')).toBe(NO_NAMES);
	}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.live('a workspace without a tsconfig.json is held to the generated options', () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(SVELTE, join(root, 'node_modules', 'svelte'));
		write('.norbital/tsconfig.json', JSON.stringify({ ...CONFIG, include: ['../src/**/*.ts'] }));
		write('src/main.ts', "const n: number = 'many';\nconst strict: string = null;\n");
		const { errors } = yield* types(root, NO_NAMES);
		expect(errors.map(({ code, path, line }) => `${path}:${line}:${code}`)).toEqual([
			'src/main.ts:1:types/TS2322',
			'src/main.ts:2:types/TS2322'
		]);
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live(
	"checks .ts files and components against the workspace's own svelte, writing nothing",
	() =>
		Effect.gen(function* () {
			const { root, write } = yield* workspace;
			// a second physical copy of svelte, the workspace's: the shims must type against it, not Fuselage's
			const svelte = join(root, 'node_modules', 'svelte');
			cpSync(SVELTE, svelte, {
				recursive: true,
				filter: (from) => !from.startsWith(join(SVELTE, 'node_modules'))
			});
			symlinkSync(join(SVELTE, 'node_modules'), join(svelte, 'node_modules'));
			const found = (kind: 'errors' | 'advice') =>
				types(root, NO_NAMES).pipe(
					Effect.map((all) => all[kind].map((d) => `${d.path}:${d.line}:${d.code}`))
				);
			const diagnostics = () => found('errors');

			write('tsconfig.json', JSON.stringify(CONFIG));
			write('src/value.ts', 'export const value = 1;\n');
			write('src/main.ts', "import { value } from './value';\nconst n: number = value;\n");
			write(
				'src/Card.svelte',
				'<script lang="ts">\n\timport type { Snippet } from \'svelte\';\n\tlet { children, footer }: { children: Snippet; footer?: Snippet } = $props();\n</script>\n\n{@render children()}\n{@render footer?.()}\n'
			);
			write(
				'src/Page.svelte',
				'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<Card>\n\t<p>body</p>\n\t{#snippet footer()}<p>end</p>{/snippet}\n</Card>\n'
			);
			expect(yield* diagnostics()).toEqual([]);
			expect(readdirSync(root).sort()).toEqual(['node_modules', 'src', 'tsconfig.json']);

			write('src/value.ts', "export const value = 'changed';\n");
			write(
				'src/Bad.svelte',
				'<script lang="ts">\n\tconst count: number = \'many\';\n</script>\n\n<p>{count}</p>\n'
			);
			const errors = yield* diagnostics();
			expect(errors).toEqual(['src/Bad.svelte:2:types/TS2322', 'src/main.ts:2:types/TS2322']);
			expect(yield* diagnostics()).toEqual(errors);

			write('src/Bad.svelte', '<p>fine</p>\n');
			write(
				'src/main.ts',
				"import { value } from './value';\nconst n: string = value;\nconst optional: string = null;\n"
			);
			expect(yield* diagnostics()).toEqual(['src/main.ts:3:types/TS2322']);
			write(
				'tsconfig.json',
				JSON.stringify({
					...CONFIG,
					compilerOptions: { ...CONFIG.compilerOptions, strictNullChecks: false }
				})
			);
			expect(yield* diagnostics()).toEqual([]);

			// the Svelte compiler's warnings are advice, but for one: a page's `ctx` is one object while it is mounted
			write(
				'src/Photo.svelte',
				'<script lang="ts">\n\tlet { ctx, name }: { ctx: { day: string }; name: string } = $props();\n\tconst day = ctx.day;\n\tconst first = name;\n</script>\n\n<img src="photo.png" />{day}{first}\n'
			);
			expect(yield* diagnostics()).toEqual([]);
			expect(yield* found('advice')).toEqual([
				'src/Photo.svelte:4:svelte/state_referenced_locally',
				'src/Photo.svelte:7:svelte/a11y_missing_attribute'
			]);
			write('src/Photo.svelte', '<p>fine</p>\n');

			// a component missing a required prop in markup fails on its tag, as a script error does
			write(
				'src/Missing.svelte',
				'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<p>above</p>\n<Card />\n'
			);
			expect(yield* diagnostics()).toEqual([
				expect.stringMatching(/^src\/Missing\.svelte:6:types\/TS\d+$/)
			]);
		}).pipe(Effect.provide(NodeServices.layer))
);
