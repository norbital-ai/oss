import { Effect, FileSystem } from 'effect';
import { HOST_FILE } from '@norbital-ai/host-api/node';

/** What a template holds beside its source: never copied into a release's `source/`. */
const NOT_SOURCE = new Set(['node_modules', 'build', 'dist', 'coverage', HOST_FILE]);
/** The dotfiles that are source: what the workspace's repository leaves out goes with it. */
const SOURCE_DOTFILES = new Set(['.gitignore']);

/**
 * Whether a file of `assets/`, or a folder on the way to it, is named with a leading dot (`.env`, `.git/config`). No host
 * serves one (`client_page`), so none enters a release.
 */
export const isHidden = (file: string): boolean =>
	file.split('/').some((name) => name.startsWith('.'));

/**
 * Whether a release's source holds a file: it is stored, and read by whoever edits the workspace, and tools keep secrets
 * under a leading dot (`.env`, `.npmrc`, `.aws/credentials`), so at any depth such a name is left out but for a listed one.
 */
export const isSource = (file: string): boolean =>
	file.split('/').every((name) => !name.startsWith('.') || SOURCE_DOTFILES.has(name));

/** Top-level authored entries, shared by source packaging and the client's class scanner. */
export const sourceEntries = Effect.fn('fuselage.sourceEntries')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	return (yield* fs.readDirectory(root))
		.filter((name) => !NOT_SOURCE.has(name) && isSource(name))
		.sort();
});
