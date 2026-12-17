// Manifest-derived `.norbital/names.ts` synthesis: produces the exact same `declare module '@norbital-ai/fuselage' { interface Names { ... } }`
// augmentation as `fuselage sync` (`fuselage-cli/src/compiler/names.ts`), used as a virtual fallback only when a synthetic
// test workspace or legacy artifact has no `.norbital/names.ts` on disk.
import { layer_models } from '../../decl/model.ts';
import type { RelationshipSpec } from '../../decl/names.ts';
import { SYSTEM } from '../../system/index.ts';
import { literal } from '../../tooling/literal.ts';
import type { EngineManifest } from '../manifest.ts';

const key = JSON.stringify;

const record = (entries: readonly (readonly [string, string])[], indent: string): string =>
	entries.length === 0
		? '{}'
		: `{\n${[...entries]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([k, v]) => `${indent}\t${key(k)}: ${v};`)
				.join('\n')}\n${indent}}`;

const cache = new WeakMap<EngineManifest, string>();

/**
 * Emits a virtual `.norbital/names.ts` augmenting `@norbital-ai/fuselage`'s `Names` directly from an `EngineManifest`.
 * Cached once per manifest instance.
 */
export function namesFromManifest(
	manifest: EngineManifest,
	fuselage = '@norbital-ai/fuselage'
): string {
	if (fuselage === '@norbital-ai/fuselage') {
		const hit = cache.get(manifest);
		if (hit !== undefined) return hit;
	}
	const t = '\t\t';
	const lines = new Map<string, string>();

	const relationships: { readonly [k: string]: RelationshipSpec } = {
		...SYSTEM.relationships,
		...manifest.relationships
	};

	const modelEntries = Object.entries(manifest.models).filter(
		([name, spec]) => SYSTEM.models[name] !== spec
	);
	if (modelEntries.length > 0) {
		lines.set(
			'models',
			record(
				modelEntries.map(([name, m]) => [name, literal(m, `${t}\t`)]),
				t
			)
		);
	}

	const relEntries = Object.entries(manifest.relationships).filter(
		([k, r]) => SYSTEM.relationships[k] !== r
	);
	if (relEntries.length > 0) {
		lines.set(
			'relationships',
			record(
				relEntries.map(([k, r]) => [k, literal(r, `${t}\t`)]),
				t
			)
		);
	}

	const expEntries = Object.entries(manifest.exposures).filter(
		([name, ex]) => SYSTEM.exposures[name] !== ex
	);
	if (expEntries.length > 0) {
		lines.set(
			'exposures',
			record(
				expEntries.map(([name, ex]) => [name, literal(ex, `${t}\t`)]),
				t
			)
		);
		const deepLayers = expEntries.flatMap(([name, ex]): [string, string][] => {
			const deep = Object.entries(layer_models(name, ex, relationships).models).filter(
				([path]) => path !== name
			);
			return deep.length === 0 ? [] : [[name, literal(Object.fromEntries(deep), `${t}\t`)]];
		});
		if (deepLayers.length > 0) {
			lines.set('layers', record(deepLayers, t));
		}
	}

	const autoEntries = Object.entries(manifest.automations);
	if (autoEntries.length > 0) {
		lines.set(
			'automations',
			record(
				autoEntries.map(([name, spec]) => [name, `{ spec: ${literal(spec, `${t}\t`)} }`]),
				t
			)
		);
	}

	const customEntries = Object.entries(manifest.custom_fields);
	if (customEntries.length > 0) {
		lines.set(
			'custom_fields',
			record(
				customEntries.map(([name, spec]) => [name, `{ spec: ${literal(spec, `${t}\t`)} }`]),
				t
			)
		);
	}

	const intEntries = Object.entries(manifest.integrations);
	if (intEntries.length > 0) {
		lines.set(
			'integrations',
			record(
				intEntries.map(([name, spec]) => [name, `{ spec: ${literal(spec, `${t}\t`)} }`]),
				t
			)
		);
	}

	const policyEntries = Object.entries(manifest.policies);
	if (policyEntries.length > 0) {
		lines.set(
			'policies',
			record(
				policyEntries.map(([name, spec]) => [name, literal(spec, `${t}\t`)]),
				t
			)
		);
	}

	const appEntries = Object.entries(manifest.apps);
	if (appEntries.length > 0) {
		lines.set(
			'apps',
			record(
				appEntries.map(([name, spec]) => [name, literal(spec, `${t}\t`)]),
				t
			)
		);
	}

	const mcpEntries = Object.entries(manifest.mcp);
	if (mcpEntries.length > 0) {
		lines.set(
			'mcp',
			record(
				mcpEntries.map(([name, spec]) => [name, literal(spec, `${t}\t`)]),
				t
			)
		);
	}

	lines.set('workspace', literal(manifest.workspace, t));

	const text = `// Virtual names index derived from EngineManifest.\ndeclare module ${key(fuselage)} {\n\tinterface Names {\n${[...lines]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([part, type]) => `\t\t${part}: ${type};`)
		.join('\n')}\n\t}\n}\nexport {};\n`;

	if (fuselage === '@norbital-ai/fuselage') cache.set(manifest, text);
	return text;
}
