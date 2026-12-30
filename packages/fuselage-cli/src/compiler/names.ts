/// <reference types="node" />
// The names index: each part of the evaluated declarations' data as literal type text (strings and numbers as literals,
// arrays as readonly tuples, bodies dropped); a model is printed as its three parts (`split_model`). No part reads a
// source file, so a body typed from the index is never circular; the path-derived parts (pages, groups, skills) are
// unions of names.
import { Effect, FileSystem, Path, Predicate } from 'effect';
import { COMPILER_OPTIONS } from '@norbital-ai/host-api';
import type { Discovered } from './discover.ts';
import { layer_models, literal, split_model, SYSTEM } from '@norbital-ai/fuselage/tooling';
import { type Manifest, spec } from './load.ts';

type ModelParts = ReturnType<typeof split_model>;
type RelationshipSpec = ModelParts['relationships'][string];

const key = JSON.stringify;
const record = (entries: readonly (readonly [string, string])[], indent: string) =>
	entries.length === 0
		? '{}'
		: `{\n${[...entries]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([k, v]) => `${indent}\t${key(k)}: ${v};`)
				.join('\n')}\n${indent}}`;

/** Each model's three parts, by name; a literal that is no model literal is refused (`check` keeps the last good index). */
function modelParts(models: { readonly [name: string]: unknown }): [string, ModelParts][] {
	return Object.entries(models).map(([name, d]) => [name, split_model(name, spec(d))]);
}
/**
 * The three model parts as `Names` parts, and `layers`: each exposed model's declared paths below its root → the model
 * behind each, resolved over `extra` relationships too (the built-in layer's). A path that resolves to nothing is left out
 * (`fuselage check` names it, `model/layer`).
 */
function modelTypes(
	models: { readonly [name: string]: unknown },
	indent: string,
	extra: { readonly [key: string]: RelationshipSpec } = {}
) {
	const parts = modelParts(models);
	const relationships: { readonly [key: string]: RelationshipSpec } = Object.fromEntries([
		...Object.entries(extra),
		...parts.flatMap(([, p]) => Object.entries(p.relationships))
	]);
	return {
		layers: record(
			parts.flatMap(([name, p]): [string, string][] => {
				if (p.exposure === undefined) return [];
				const deep = Object.entries(layer_models(name, p.exposure, relationships).models).filter(
					([path]) => path !== name
				);
				return deep.length === 0 ? [] : [[name, literal(Object.fromEntries(deep), `${indent}\t`)]];
			}),
			indent
		),
		models: record(
			parts.map(([name, p]) => [name, literal(p.model, `${indent}\t`)]),
			indent
		),
		relationships: record(
			parts.flatMap(([, p]) =>
				Object.entries(p.relationships).map(([k, r]): [string, string] => [
					k,
					literal(r, `${indent}\t`)
				])
			),
			indent
		),
		exposures: record(
			parts.flatMap(([name, p]): [string, string][] =>
				p.exposure === undefined ? [] : [[name, literal(p.exposure, `${indent}\t`)]]
			),
			indent
		)
	};
}

/** `Names` part → the role whose evaluated declarations it prints: `spec` parts wrap each literal as `{ spec }`. */
const PARTS: { part: string; role: Discovered['role']; shape: 'each' | 'spec' | 'one' }[] = [
	{ part: 'apps', role: 'app', shape: 'each' },
	{ part: 'automations', role: 'automation', shape: 'spec' },
	{ part: 'integrations', role: 'integration_definition', shape: 'spec' },
	{ part: 'custom_fields', role: 'custom_field', shape: 'spec' },
	{ part: 'locales', role: 'locale', shape: 'each' },
	{ part: 'messages', role: 'messages', shape: 'one' },
	{ part: 'policies', role: 'policy', shape: 'each' },
	{ part: 'workspace', role: 'workspace', shape: 'one' },
	{ part: 'secrets', role: 'secrets', shape: 'one' }
];

/**
 * The tools a host advertises: the render facility's browser, web search and a host's workbench authoring.
 * ponytail: one declared list for every host; read the host port's manifest when hosts advertise different tools.
 */
const HOST_TOOLS = [
	'browser',
	'http',
	'reference',
	'web_search',
	'workspace_commit',
	'workspace_diagnose',
	'workspace_edit',
	'workspace_lang',
	'workspace_move',
	'workspace_patch',
	'workspace_preview',
	'workspace_review',
	'workspace_verify',
	'workspace_write'
] as const;

/** The index's text, from the evaluated declarations (`manifest`). Throws when a model literal cannot be split. */
export function namesIndex(files: readonly Discovered[], manifest: Manifest): string {
	const t = '\t\t';
	const lines = new Map<string, string>();
	for (const { part, role, shape } of PARTS) {
		const of = Object.entries(manifest[role]);
		const first = of.at(0);
		if (first === undefined) continue;
		lines.set(
			part,
			shape === 'one'
				? literal(first[1], t)
				: record(
						of.map(([name, d]): [string, string] => [
							name,
							shape === 'spec' ? `{ spec: ${literal(spec(d), `${t}\t`)} }` : literal(d, `${t}\t`)
						]),
						t
					)
		);
	}
	if (Object.keys(manifest.model).length > 0)
		for (const [part, text] of Object.entries(modelTypes(manifest.model, t, SYSTEM.relationships)))
			if (part !== 'layers' || text !== '{}') lines.set(part, text);
	// pages: app → union of its page names; groups: group → union of its child app and group folder names.
	const children = (parts: Discovered['role'][], of: string, name: (f: Discovered) => string) =>
		files
			.filter(
				(f) =>
					parts.includes(f.role) && f.name.slice(0, Math.max(0, f.name.lastIndexOf('/'))) === of
			)
			.map((f) => key(name(f)))
			.sort()
			.join(' | ') || 'never';
	const leaf = (f: Discovered) => f.name.slice(f.name.lastIndexOf('/') + 1);
	const apps = files.filter((f) => f.role === 'app');
	if (files.some((f) => f.role === 'page'))
		lines.set(
			'pages',
			record(
				apps.map((a) => [a.name, children(['page'], a.name, leaf)]),
				t
			)
		);
	const groups = files.filter((f) => f.role === 'group');
	if (groups.length > 0)
		lines.set(
			'groups',
			record(
				groups.map((g) => [g.name, children(['app', 'group'], g.name, leaf)]),
				t
			)
		);
	const skills = files.filter((f) => f.role === 'skill');
	if (skills.length > 0)
		lines.set(
			'skills',
			record(
				skills.map((f) => [f.name, 'true']),
				t
			)
		);
	lines.set(
		'host_tools',
		record(
			HOST_TOOLS.map((tool) => [tool, 'true']),
			t
		)
	);

	// Automatic zero-boilerplate component seals: every authored page and representation is verified
	// against its declared app/page policies (`AppPageContext`) or model readers (`ModelPageContext`/`ModelRecordView`).
	const sealImports: string[] = [];
	const sealChecks: string[] = [];
	const pageFiles = files
		.filter((f) => f.role === 'page')
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	let pageIdx = 0;
	for (const f of pageFiles) {
		const slash = f.name.lastIndexOf('/');
		if (slash < 1) continue;
		const appName = f.name.slice(0, slash);
		const pageName = f.name.slice(slash + 1);
		const appDecl = manifest.app[appName];
		const appPages = Predicate.isObject(appDecl) ? appDecl['pages'] : undefined;
		if (!Predicate.isObject(appPages) || !Object.hasOwn(appPages, pageName)) continue;
		const sym = `__page_${pageIdx++}`;
		sealImports.push(`import type ${sym} from ${key(`../${f.path}`)};`);
		sealChecks.push(
			`export const __seal_${sym}: CheckPage<typeof ${sym}, ${key(appName)}, ${key(pageName)}> = true;`
		);
	}
	const exposedModels = new Set(
		Object.entries(manifest.model)
			.filter(([, d]) => {
				const s = spec(d);
				return (
					s['queries'] !== undefined ||
					s['create'] !== undefined ||
					s['update'] !== undefined ||
					s['delete'] !== undefined
				);
			})
			.map(([name]) => name)
	);
	const repFiles = files
		.filter((f) => f.role === 'representation' && exposedModels.has(f.name))
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	let repIdx = 0;
	for (const f of repFiles) {
		const sym = `__rep_${repIdx++}`;
		sealImports.push(`import type ${sym} from ${key(`../${f.path}`)};`);
		sealChecks.push(
			`export const __seal_${sym}: CheckRepresentation<typeof ${sym}, ${key(f.name)}> = true;`
		);
	}

	const imports =
		sealChecks.length > 0
			? `import type { Check, CheckPage, CheckRepresentation, Verify } from '@norbital-ai/fuselage';\n${sealImports.join('\n')}`
			: `import type { Check, Verify } from '@norbital-ai/fuselage';`;

	return `// The names index, printed from the evaluated declarations. Never edited.
${imports}

declare module '@norbital-ai/fuselage' {
	interface Names {
${[...lines]
	.sort(([a], [b]) => (a < b ? -1 : 1))
	.map(([part, type]) => `\t\t${part}: ${type};`)
	.join('\n')}
	}
}

// Every cross-file declaration error of the workspace fails here.
export const __verify: Check<Verify> = true;
${sealChecks.length > 0 ? `\n// Every page and representation component is sealed against its surface contract.\n${sealChecks.join('\n')}\n` : ''}`;
}

/**
 * The generated type setup: the workspace `tsconfig.json` extends `.norbital/tsconfig.json`, which carries the
 * compiler options and includes `fuselage.d.ts` for `?bytes` imports, and `EDITOR_NAMES`, the names index an editor reads
 * (`cli/editor.ts` evaluates its text; the type service is handed it as data). A workspace writes no declaration of its
 * own. Each file is written only when its text changes.
 */
export const EDITOR_NAMES = 'names.fuselage';
const TSCONFIG = `${JSON.stringify(
	{
		compilerOptions: {
			...COMPILER_OPTIONS,
			verbatimModuleSyntax: true,
			allowImportingTsExtensions: true,
			resolveJsonModule: true
		},
		include: [
			'../src/**/*.ts',
			'../src/**/*.svelte',
			'../seed/**/*.ts',
			EDITOR_NAMES,
			'fuselage.d.ts'
		],
		contentMappers: [{ package: '@norbital-ai/fuselage-cli' }]
	},
	null,
	'\t'
)}\n`;
const FUSELAGE_DTS = `// Generated by fuselage. Never edited.
// a server asset: the file's bytes, read synchronously in the isolate
declare module '*?bytes' {
	const bytes: Uint8Array;
	export default bytes;
}
/** Brands \`{ id, name, mime }\` as a stored-file handle for guest writes (prelude; not \`/client\`). */
declare function file_ref(file: { readonly id: string; readonly name: string; readonly mime: string }): import('@norbital-ai/fuselage').FileRef;
declare module 'tla-ts:io' {
	export function io<T>(fn: () => T): T;
}
`;
export const writeTypeSetup = Effect.fn('fuselage.writeTypeSetup')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dir = path.join(root, '.norbital');
	yield* fs.makeDirectory(dir, { recursive: true });
	for (const [file, text] of [
		['tsconfig.json', TSCONFIG],
		['fuselage.d.ts', FUSELAGE_DTS],
		[
			EDITOR_NAMES,
			'An editor reads the names of the workspace here: evaluated from its models, never edited.\n'
		]
	] as const) {
		const target = path.join(dir, file);
		if (!(yield* fs.exists(target)) || (yield* fs.readFileString(target)) !== text)
			yield* fs.writeFileString(target, text);
	}
});
