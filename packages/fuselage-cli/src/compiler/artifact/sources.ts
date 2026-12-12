import { Effect, FileSystem } from 'effect';
import { HOST_FILE } from '@norbital-ai/host-api/node';

/** What a template holds beside its source: never copied into a release's `source/`. */
const NOT_SOURCE = new Set([
	'node_modules',
	'.norbital',
	'.git',
	'.tmp',
	'.turbo',
	'.svelte-kit',
	'build',
	'dist',
	'coverage',
	'.DS_Store',
	HOST_FILE
]);

/** Top-level authored entries, shared by source packaging and the client's class scanner. */
export const sourceEntries = Effect.fn('fuselage.sourceEntries')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	return (yield* fs.readDirectory(root)).filter((name) => !NOT_SOURCE.has(name)).sort();
});
