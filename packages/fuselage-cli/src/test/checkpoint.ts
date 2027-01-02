// Checkpoints shared by every test process and run on this machine: compiled guests by source, databases by schema. Each kind is keyed by the Fuselage modules it is built through, so an unrelated Fuselage edit keeps it.
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import { Effect, FileSystem, Option } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { module_hash } from '@norbital-ai/host-api/node';
import { FUSELAGE, EXT } from '../compiler/fuselage.ts';

export const CHECKPOINTS = join(tmpdir(), 'norbital-fuselage-test');
/** What a worker may hold before it closes the databases it is done with. */
export const WORKER_MEMORY = 3 * 1024 ** 3;

/** This package's own tree (its source here, its build in an install). */
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Modules by path without extension: this package's own (`cli:`) or Fuselage's, plus Store behind their bare imports. */
const hashed = (...modules: ReadonlyArray<string>) =>
	module_hash(
		...modules.map((module) =>
			module.startsWith('cli:')
				? join(CLI, `${module.slice('cli:'.length)}${EXT}`)
				: join(FUSELAGE, `${module}${EXT}`)
		),
		createRequire(import.meta.url).resolve('@norbital-ai/store')
	);
/** The modules each kind of checkpoint is built through: this package's and Fuselage's, without extension. */
export const inputs = {
	/**
	 * A schema's planned DDL in PGlite, and the shape `database.ts` reads of it: planned by Fuselage's engine through the store, whose
	 * builds a bare import hides from this package's closure, so a changed DDL compiler never reuses an older image.
	 */
	image: hashed('cli:test/database', 'engine/index'),
	/** A guest bundled through the attachment edge, with whatever of Fuselage it imports. */
	guest: hashed('cli:test/guest', 'index', 'decl/runtime/guest', 'decl/body', 'decl/errors')
};

const pruned = new Set<string>();
const stem = (name: string) => name.split('.', 1)[0] ?? name;
/**
 * Keeps a checkpoint directory's newest `count` entries (an entry, its companions and its in-flight writes share the
 * name before the first dot); once per directory and process, after its first write. Another process may prune the
 * same directory: an entry gone meanwhile is skipped.
 */
export const prune = (dir: string, count: number): Effect.Effect<void, PlatformError> =>
	Effect.suspend(() => {
		if (pruned.has(dir)) return Effect.void;
		pruned.add(dir);
		return Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const names = yield* fs.readDirectory(dir);
			const latest = new Map<string, number>();
			for (const name of names) {
				const info = yield* fs.stat(join(dir, name)).pipe(Effect.option);
				if (Option.isNone(info)) continue;
				const at = Option.getOrElse(info.value.mtime, () => new Date(0)).getTime();
				latest.set(stem(name), Math.max(latest.get(stem(name)) ?? 0, at));
			}
			const old = new Set(
				[...latest]
					.toSorted((a, b) => b[1] - a[1])
					.slice(count)
					.map(([name]) => name)
			);
			for (const name of names)
				if (old.has(stem(name)))
					yield* fs.remove(join(dir, name), { recursive: true, force: true });
		}).pipe(Effect.provide(BunFileSystem.layer));
	});
