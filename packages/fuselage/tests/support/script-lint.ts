// A script's check as a suite asks it: in the scope an administrator's scripts are checked in.
import { Effect } from 'effect';
import { compile_authority } from '../../src/engine/access/authority.ts';
import { buildCodeModeScopeDts, type WorkspaceScope } from '../../src/engine/agent/code-mode-scope.ts';
import type { AgentTool } from '../../src/engine/agent/tools/types.ts';
import type { EngineActor } from '../../src/engine/contracts.ts';
import { layered, type EngineManifest } from '../../src/engine/manifest.ts';
import { scriptChecker, scriptWorkspace } from './script-checker.ts';

export const checker = scriptChecker();

/** A manifest with every output, write, automation and file sync in reach, its system models' included. */
export const everything = (manifest: EngineManifest): WorkspaceScope => ({
	writable: (model, verb, path) => new Set(layered(manifest).exposures[model]?.[verb]?.columns[path] ?? []),
	acts: new Set(
		Object.entries(layered(manifest).exposures).flatMap(([model, exposure]) => [
			...(exposure.create === undefined ? [] : [`${model}.create`, `${model}.import`]),
			...(exposure.update === undefined ? [] : [`${model}.update`]),
			...(exposure.delete === undefined ? [] : [`${model}.delete`])
		])
	),
	automations: new Set(Object.keys(manifest.automations).filter((name) => manifest.automations[name]?.agent !== 'never')),
	syncs: new Set(
		Object.entries(manifest.exposures).flatMap(([model, exposure]) =>
			Object.entries(exposure.syncs ?? {}).flatMap(([sync, entry]) => (entry.with === 'file' ? [`${model}.${sync}`] : []))
		)
	),
	settings: 'workspace'
});

type ScopeSpec = { readonly scopeDts: string; readonly tenant: string };

const ADMIN = '00000000-0000-4000-8000-000000000001',
	actor: EngineActor = { kind: 'member', id: ADMIN, email: null, phone: null, external: false, teams: [], team_path: [], admin: true, party: null };
/** The scope an administrator's scripts are checked in; without a manifest, one that holds the tools alone. */
export const scopeFor = async (
	tools: readonly AgentTool[],
	m?: EngineManifest,
	options: { readonly http: boolean; readonly files: boolean } = { http: false, files: true },
	tenant = 'code-mode-test'
): Promise<ScopeSpec> => {
	const workspace =
		m === undefined
			? undefined
			: {
					manifest: m,
					scope: everything(m),
					authority: await Effect.runPromise(compile_authority(m, { actor, policies: [], admin: true }, ADMIN))
				};
	return {
		scopeDts: buildCodeModeScopeDts(workspace, tools.filter(({ caller }) => caller === 'script' || caller === 'any'), options),
		tenant
	};
};

export const lintScript = async (
	code: string,
	spec: ScopeSpec,
	options: {
		readonly inputNames?: readonly string[];
		readonly prependScopeDts?: string;
		readonly appendScopeDts?: string;
	} = {}
) => {
	const service = await Effect.runPromise(checker),
		{ answer } = await Effect.runPromise(
			service.check(scriptWorkspace(spec.tenant), {
				code,
				scopeDts: `${options.prependScopeDts ?? ''}${spec.scopeDts}${options.appendScopeDts ?? ''}`,
				...(options.inputNames === undefined ? {} : { inputNames: options.inputNames })
			})
		);
	return answer;
};
