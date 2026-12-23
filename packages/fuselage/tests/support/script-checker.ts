/// <reference types="node" />
// The host's script checker as a suite asks it: over this checkout's packages, and over the same packages as a release
// without the small script type file has them.
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { afterAll } from 'vitest';
import {
	makeScriptChecker,
	type ScriptChecker,
	type ScriptWorkspace
} from '@norbital-ai/host-api/node';
import { namesFromManifest } from '../../src/engine/agent/code-mode-names.ts';
import type { EngineManifest } from '../../src/engine/manifest.ts';

/** This checkout's packages, whose build ships the small script type file. */
export const OSS_MODULES = fileURLToPath(new URL('../../../../node_modules', import.meta.url));

/** One checker for the suite that calls this, ended after it. The machine is shared: a slow check is no script's fault. */
export const scriptChecker = (): Effect.Effect<ScriptChecker> => {
	const scope = Effect.runSync(Scope.make());
	let made: Promise<ScriptChecker> | undefined;
	afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	return Effect.promise(
		() =>
			(made ??= Effect.runPromise(
				makeScriptChecker({ limitMs: 60_000 }).pipe(Scope.provide(scope))
			))
	);
};

/** The workspace of a manifest that was never built: its names written from it. */
export const scriptWorkspace = (
	id: string,
	manifest: EngineManifest | undefined,
	modules = OSS_MODULES
): ScriptWorkspace => ({
	id,
	fuselage: 'checkout',
	modules,
	types: new Map(
		manifest === undefined ? [] : [['.norbital/names.ts', namesFromManifest(manifest)]]
	)
});

/** This checkout's packages without the small script type file, removed after the suite that calls this. */
export const fullModules = (): string => {
	const dir = mkdtempSync(join(tmpdir(), 'script-types-full-')),
		modules = join(dir, 'node_modules');
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	for (const name of ['fuselage', 'host-api', 'store', 'ui', 'providers'])
		for (const part of ['package.json', 'build'])
			cpSync(
				join(OSS_MODULES, '@norbital-ai', name, part),
				join(modules, '@norbital-ai', name, part),
				{
					recursive: true,
					dereference: true,
					filter: (path) => !/\.(js|map)$|\/docs$|\/script-types\.d\.ts$/.test(path)
				}
			);
	for (const name of ['effect', 'svelte'])
		symlinkSync(join(OSS_MODULES, name), join(modules, name));
	return modules;
};
