/// <reference types="node" />
// The host's type service as a suite asks it, over this checkout's packages.
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { afterAll } from 'vitest';
import { folderScripts, installed, typesClient, type Types } from '@norbital-ai/host-api/node';

/** This checkout's packages, whose build ships the small script type file. */
export const OSS_MODULES = fileURLToPath(new URL('../../../../node_modules', import.meta.url));

/** One client for the suite that calls this, ended after it. */
export const scriptChecker = (): Effect.Effect<Types> => {
	const scope = Effect.runSync(Scope.make());
	let made: Promise<Types> | undefined;
	afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	return Effect.promise(
		() => (made ??= Effect.runPromise(typesClient().pipe(Scope.provide(scope))))
	);
};

/** A workspace whose scripts bring their names in their own scope. */
export const scriptWorkspace = (id: string) =>
	folderScripts(id, undefined, installed(OSS_MODULES));
