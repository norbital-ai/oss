// The names index a person's scripts are checked under: the workspace's own, which its release carries, said again for
// what this actor may read, write and start. The SDK's types read nothing else, so `ctx` is the pages' own client, and
// only what it may name differs by who asks.
import { query_fields, query_of } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import { SYSTEM } from '../../system/index.ts';
import { literal } from '../../tooling/literal.ts';
import { catalog_of } from '../access/pred.ts';
import type { Authority } from '../contracts.ts';
import { layered, layers, type EngineManifest } from '../manifest.ts';
import type { WorkspaceScope } from './code-mode-scope.ts';
import { queryLayers, readQueries } from './tools/helpers.ts';

const key = JSON.stringify;
const INDENT = '\t\t';
const record = (entries: readonly (readonly [string, string])[]): string =>
	entries.length === 0
		? '{}'
		: `{\n${entries
				.toSorted(([a], [b]) => (a < b ? -1 : 1))
				.map(([name, type]) => `${INDENT}\t${key(name)}: ${type};`)
				.join('\n')}\n${INDENT}}`;

/** The layers `query` of `root` declares, each with its model and the fields its rows carry. */
const layersRead = (m: EngineManifest, root: string, query: string) => {
	const read = query_of(catalog_of(m), root, query);
	return Object.keys(queryLayers(m, root, query)).flatMap((path) => {
		const level = path === root ? read?.root : read?.layers.get(path);
		return level === undefined ? [] : [{ path, model: level.name, fields: query_fields(level) }];
	});
};

type Columns = { readonly [path: string]: readonly string[] };
/** The columns of a write at each layer that the actor may set. */
const granted = (columns: Columns, may: (path: string) => ReadonlySet<string>): Columns =>
	Object.fromEntries(
		Object.entries(columns).flatMap(([path, names]) => {
			const set = may(path),
				held = names.filter((name) => set.has(name));
			return held.length === 0 ? [] : [[path, held]];
		})
	);

/** The declarations no actor's rights change, made once a manifest. */
const shared = new WeakMap<EngineManifest, ReadonlyMap<string, string>>();
const sharedParts = (m: EngineManifest): ReadonlyMap<string, string> => {
	const known = shared.get(m);
	if (known !== undefined) return known;
	const own = <T>(of: { readonly [name: string]: T }, system: { readonly [name: string]: T }) =>
		Object.entries(of).filter(([name, spec]) => system[name] !== spec);
	const parts = new Map([
		[
			'models',
			record(
				own(m.models, SYSTEM.models).map(([name, spec]) => [name, literal(spec, `${INDENT}\t`)])
			)
		],
		[
			'relationships',
			record(
				own(m.relationships, SYSTEM.relationships).map(([name, spec]) => [
					name,
					literal(spec, `${INDENT}\t`)
				])
			)
		],
		[
			'custom_fields',
			record(
				Object.entries(m.custom_fields).map(([name, spec]) => [
					name,
					`{ spec: ${literal(spec, `${INDENT}\t`)} }`
				])
			)
		],
		[
			'integrations',
			record(
				own(m.integrations, SYSTEM.integrations).map(([name, spec]) => [
					name,
					`{ spec: ${literal(spec, `${INDENT}\t`)} }`
				])
			)
		],
		['policies', record(Object.keys(m.policies).map((name) => [name, '{}']))],
		['workspace', literal(m.workspace, INDENT)]
	]);
	shared.set(m, parts);
	return parts;
};

/** The names index of `m` as `a` reads, writes and starts what it declares. */
export function scriptNames(m: EngineManifest, a: Authority, scope: WorkspaceScope): string {
	// (most layers of one model give the same fields: each list is written once)
	const lists = new Map<string, string>(),
		listed = (names: readonly string[]) => {
			const list = `readonly [${names.map((name) => key(name)).join(', ')}]`,
				known = lists.get(list) ?? `Fields${lists.size}`;
			lists.set(list, known);
			return known;
		};
	const exposures: [string, string][] = [],
		paths: [string, string][] = [];
	for (const [root, exposure] of Object.entries(layered(m).exposures)) {
		const models = new Map<string, string>();
		const queries = readQueries(m, a, root).map((query): [string, string] => [
			query,
			`{ ${layersRead(m, root, query)
				.map(({ path, model, fields }) => {
					models.set(path, model);
					return `${key(path)}: { fields: ${listed(fields)} }`;
				})
				.join('; ')} }`
		]);
		const { create, update, delete: removed, syncs = {} } = exposure,
			may = (verb: 'create' | 'update') => (path: string) => scope.writable(root, verb, path),
			writes: { readonly [verb: string]: Json | undefined } = {
				create:
					create !== undefined && scope.acts.has(`${root}.create`)
						? {
								columns: granted(create.columns, may('create')),
								...(create.filled === undefined
									? {}
									: { filled: granted(create.filled, may('create')) })
							}
						: undefined,
				update:
					update !== undefined && scope.acts.has(`${root}.update`)
						? { columns: granted(update.columns, may('update')) }
						: undefined,
				delete: removed !== undefined && scope.acts.has(`${root}.delete`) ? {} : undefined
			},
			held = Object.fromEntries(
				Object.entries(syncs).filter(([sync]) => scope.syncs.has(`${root}.${sync}`))
			);
		// (a layer only a write names leads somewhere too)
		for (const [path, model] of Object.entries(layers(m)[root] ?? {})) models.set(path, model);
		// (a model that is neither read nor written here is none a script may name)
		if (
			queries.length === 0 &&
			Object.values(writes).every((write) => write === undefined) &&
			Object.keys(held).length === 0
		)
			continue;
		exposures.push([
			root,
			`{ queries: { ${queries.map(([query, type]) => `${key(query)}: ${type}`).join('; ')} } } & ${literal({ ...writes, syncs: held })}`
		]);
		models.delete(root);
		if (models.size > 0) paths.push([root, literal(Object.fromEntries(models), `${INDENT}\t`)]);
	}
	const automations = Object.entries(m.automations)
		.filter(([name]) => scope.automations.has(name))
		.map(([name, spec]): [string, string] => [name, `{ spec: ${literal(spec, `${INDENT}\t`)} }`]);
	const parts = new Map([
		...sharedParts(m),
		['exposures', record(exposures)],
		['layers', record(paths)],
		['automations', record(automations)]
	]);
	return [
		"declare module '@norbital-ai/fuselage' {",
		...[...lists].map(([list, name]) => `\ttype ${name} = ${list};`),
		'\tinterface Names {',
		...[...parts].map(([part, type]) => `${INDENT}${part}: ${type};`),
		'\t}',
		'}'
	].join('\n');
}
