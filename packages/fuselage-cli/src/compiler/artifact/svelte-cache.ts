/// <reference types="node" />
// Svelte compiles dominate a workspace build, and most of them are the shell's and ui's components: the same files,
// byte for byte, in every build of every workspace on this Fuselage. Each compile result is kept on disk under its inputs,
// so a rebuild compiles only what changed. A hit returns the very object the compiler returned (its code, map and the
// component CSS the virtual style module reads from `meta`), so the output is unchanged.
import type { Options } from '@sveltejs/vite-plugin-svelte';
import { createHash, randomUUID } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import type { Plugin } from 'vite';

const COMPILE = 'vite-plugin-svelte:compile';
const Strings = Schema.mutable(Schema.Array(Schema.NullOr(Schema.String)));
/** A stored compile result; one that does not decode is a miss. */
const cached = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			code: Schema.String,
			map: Schema.optionalKey(
				Schema.NullOr(
					Schema.Struct({
						file: Schema.optionalKey(Schema.NullOr(Schema.String)),
						mappings: Schema.String,
						names: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
						sources: Schema.optionalKey(Strings),
						sourcesContent: Schema.optionalKey(Strings),
						sourceRoot: Schema.optionalKey(Schema.String),
						version: Schema.optionalKey(Schema.Number),
						ignoreList: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Number))),
						x_google_ignoreList: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Number)))
					})
				)
			),
			moduleType: Schema.optionalKey(Schema.String),
			meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
		})
	)
);
/** Versioned store paths: a different compiler or plugin is a different key. */
const TOOLCHAIN = [
	import.meta.resolve('svelte/compiler'),
	import.meta.resolve('@sveltejs/vite-plugin-svelte')
];

const MAX_ENTRIES = 2048;
const prunedDirs = new Set<string>();

/** Evicts least-recently-used compile cache entries when `dir` exceeds `MAX_ENTRIES`, once per process. */
const pruneLru = (dir: string): void => {
	if (prunedDirs.has(dir)) return;
	prunedDirs.add(dir);
	const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
	if (files.length <= MAX_ENTRIES) return;
	const entries: Array<{ readonly file: string; readonly mtimeMs: number }> = [];
	for (const name of files) {
		const file = join(dir, name);
		try {
			entries.push({ file, mtimeMs: statSync(file).mtimeMs });
		} catch {
			// fuselage-check:allow empty-catch -- concurrent build may have removed or renamed entry
		}
	}
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	for (const stale of entries.slice(MAX_ENTRIES)) {
		try {
			unlinkSync(stale.file);
		} catch {
			// fuselage-check:allow empty-catch -- concurrent build may have already pruned entry
		}
	}
};

/** `svelte(options)` with its compile step cached in `dir` with bounded LRU eviction (`MAX_ENTRIES`). */
// repository-health:allow EFF3 -- Vite resolves a Promise plugin option; the compiler loads only when a build needs it.
export async function cachedSvelte(options: Partial<Options>, dir: string): Promise<Plugin[]> {
	mkdirSync(dir, { recursive: true });
	const { svelte } = await import('@sveltejs/vite-plugin-svelte');
	const plugins = svelte(options);
	for (const plugin of plugins) {
		const transform = plugin.transform;
		if (plugin.name !== COMPILE || transform === undefined || typeof transform === 'function')
			continue;
		const compile = transform.handler;
		// in place: the plugin sets its own `transform.filter` on this object when the config resolves
		// repository-health:allow EFF3 -- Vite owns this transform hook's Promise ABI.
		transform.handler = async function (code, id, meta) {
			const key = createHash('sha256')
				.update(
					JSON.stringify([
						TOOLCHAIN,
						options,
						this.environment.name,
						this.environment.config.consumer,
						id,
						code,
						this.getCombinedSourcemap().mappings
					])
				)
				.digest('hex');
			const file = join(dir, `${key}.json`);
			const hit = existsSync(file) ? cached(readFileSync(file, 'utf8')) : undefined;
			if (hit?._tag === 'Some') {
				const now = new Date();
				try {
					utimesSync(file, now, now);
				} catch {
					// fuselage-check:allow empty-catch -- best-effort LRU touch
				}
				return hit.value;
			}
			const result = await compile.call(this, code, id, meta);
			if (result !== undefined && result !== null && typeof result === 'object') {
				// written whole, then renamed: a concurrent build never reads half an entry
				const temporary = `${file}.${process.pid}.${randomUUID()}`;
				writeFileSync(temporary, JSON.stringify(result));
				renameSync(temporary, file);
				pruneLru(dir);
			}
			return result;
		};
	}
	return plugins;
}
