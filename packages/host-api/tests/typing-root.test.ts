/// <reference types="node" />
// The service is started from whoever asks first, and that folder may not stay: a template check's own copy goes when
// the check ends. A service whose program is gone ends when it is next asked, and its asker starts one of their own.
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from '@effect/vitest';
import { Effect } from 'effect';
import { typesClient } from '../src/node/typing/client.ts';
import { editor, modules } from './support/typing.ts';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url)),
	INSTALLED = fileURLToPath(new URL('../../../node_modules', import.meta.url));
/** A store of this file's own, so a service of its own: no other test is asked of the one it leaves without a folder. */
const store = realpathSync(mkdtempSync(join(tmpdir(), 'typing-root-store-')));
beforeAll(() => void vi.stubEnv('XDG_CACHE_HOME', store));
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(store, { recursive: true, force: true });
});

/** This package as built, installed in a folder of its own beside what it needs. */
const installedCopy = () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'typing-root-'))),
		at = join(root, 'node_modules'),
		copy = join(at, '@norbital-ai/host-api');
	mkdirSync(copy, { recursive: true });
	cpSync(join(PACKAGE, 'package.json'), join(copy, 'package.json'));
	cpSync(join(PACKAGE, 'build'), join(copy, 'build'), { recursive: true });
	for (const name of readdirSync(INSTALLED))
		if (name === '@norbital-ai') {
			for (const ours of readdirSync(join(INSTALLED, name)))
				if (ours !== 'host-api')
					symlinkSync(realpathSync(join(INSTALLED, name, ours)), join(at, name, ours));
		} else if (!name.startsWith('.')) symlinkSync(join(INSTALLED, name), join(at, name));
	return root;
};
/** The client as that copy has it: what it starts, it starts from the copy. */
const clientOf = (root: string): Promise<typeof import('../src/node/typing/client.ts')> =>
	import(
		pathToFileURL(join(root, 'node_modules/@norbital-ai/host-api/build/node/typing/client.js')).href
	);

it.live(
	'a service whose own folder is gone ends when it is asked, and its asker is answered by their own',
	() =>
		Effect.gen(function* () {
			const root = installedCopy(),
				theirs = yield* Effect.promise(() => clientOf(root));
			// the first question of all: nobody answers, so the copy's own service is started
			yield* theirs.typesClient().pipe(
				Effect.flatMap((types) =>
					types.describe(
						{ id: 'first', fuselage: 'none', types: new Map() },
						{ preamble: '', expressions: [] }
					)
				),
				Effect.scoped
			);
			rmSync(root, { recursive: true, force: true });

			const one = editor(
				yield* typesClient(),
				'a',
				{ 'src/at.ts': 'export const at: number = 1;\n' },
				yield* modules()
			);
			expect(yield* one.errors()).toEqual([]);
		})
);
