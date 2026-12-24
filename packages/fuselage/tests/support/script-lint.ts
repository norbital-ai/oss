// A script's check as a suite asks it: in the scope an actor's scripts are checked in, over both forms of the types.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect } from 'vitest';
import type { TypingError } from '@norbital-ai/host-api/node';
import { buildCodeModeScopeDts, type WorkspaceScope } from '../../src/engine/agent/code-mode-scope.ts';
import type { AgentTool } from '../../src/engine/agent/tools/types.ts';
import { layered, type EngineManifest } from '../../src/engine/manifest.ts';
import { fullModules, OSS_MODULES, scriptChecker, scriptWorkspace } from './script-checker.ts';

export const checker = scriptChecker();
const FULL_MODULES = fullModules();
/** Every script and type below is asked twice, over the small type file and over the full declarations: one answer. */
export const bothTypes = async <A>(
	ask: (modules: string) => Effect.Effect<{ readonly answer: A }, TypingError>
) => {
	expect(existsSync(join(OSS_MODULES, '@norbital-ai/fuselage/build/script-types.d.ts'))).toBe(true);
	const { answer } = await Effect.runPromise(ask(OSS_MODULES));
	expect(answer).toEqual((await Effect.runPromise(ask(FULL_MODULES))).answer);
	return answer;
};

/** A manifest with every output, write, automation and file sync in reach, its system models' included. */
export const everything = (manifest: EngineManifest): WorkspaceScope => ({
	outputs: (model) => Object.keys(layered(manifest).exposures[model]?.outputs ?? {}),
	writable: (model, verb, path) => new Set(layered(manifest).exposures[model]?.[verb]?.columns[path] ?? []),
	acts: new Set(
		Object.entries(layered(manifest).exposures).flatMap(([model, exposure]) => [
			...(exposure.create === undefined ? [] : [`${model}.create`, `${model}.import`]),
			...(exposure.update === undefined ? [] : [`${model}.update`]),
			...(exposure.delete === undefined ? [] : [`${model}.delete`])
		])
	),
	automations: new Set(Object.keys(manifest.automations ?? {})),
	syncs: new Map(
		Object.entries(manifest.exposures).flatMap(([model, exposure]) =>
			Object.entries(exposure.syncs ?? {}).flatMap(([sync, entry]) =>
				entry.with === 'file' ? [[`${model}.${sync}`, ['import'] as const] as const] : []
			)
		)
	),
	admin: true,
	settings: 'workspace'
});

type ScopeSpec = {
	readonly scopeDts: string;
	readonly manifest: EngineManifest | undefined;
	readonly tenant: string;
};

/** The scope an actor's scripts are checked in, and the manifest its names are written from. */
export const scopeFor = (
	tools: readonly AgentTool[],
	m?: EngineManifest,
	options: {
		readonly http: boolean;
		readonly files: boolean;
		readonly ledgers?: readonly string[];
	} = { http: false, files: true },
	tenant = 'code-mode-test'
): ScopeSpec => ({
	scopeDts: buildCodeModeScopeDts(
		m === undefined ? undefined : { manifest: m, scope: everything(m) },
		tools.filter((tool) => tool.caller !== 'direct'),
		{ ledgers: ['$runs', '$approvals', '$logs', '$audit'], ...options }
	),
	manifest: m,
	tenant
});

export const lintScript = async (
	code: string,
	spec: ScopeSpec,
	options: {
		readonly http: boolean;
		readonly allowMultiMutation?: boolean;
		readonly inputNames?: readonly string[];
		readonly prependScopeDts?: string;
		readonly appendScopeDts?: string;
	} = { http: false }
) => {
	const service = await Effect.runPromise(checker);
	const scopeDts = `${options.prependScopeDts ?? ''}${spec.scopeDts}${options.appendScopeDts ?? ''}`;
	return bothTypes((modules) =>
		service.check(scriptWorkspace(spec.tenant, spec.manifest, modules), {
			code,
			scopeDts,
			http: options.http,
			...(options.allowMultiMutation === undefined ? {} : { allowMultiMutation: options.allowMultiMutation }),
			...(options.inputNames === undefined ? {} : { inputNames: options.inputNames })
		})
	);
};
