/// <reference types="node" />
// The host's script checker as a suite asks it, over this checkout's packages.
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { afterAll } from 'vitest';
import {
	makeScriptChecker,
	type ScriptChecker,
	type ScriptWorkspace
} from '@norbital-ai/host-api/node';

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

/** A workspace whose scripts bring their names in their own scope. */
export const scriptWorkspace = (id: string): ScriptWorkspace => ({
	id,
	fuselage: 'checkout',
	modules: OSS_MODULES,
	types: new Map()
});
