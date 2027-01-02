// The API reference: `scripts/docs.ts` writes it into `build/docs/` at the end of fuselage's build, so this reads
// the corpus the last build produced (`bun run --cwd oss build` first). Every public entry is a namespace and every symbol
// and component prop has a doc comment; declaration functions carry their option shapes; `workspace_lang` reads the
// same source JSDoc through the compiler.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { docs as cached } from './support/docs.ts';
import { required } from './support/required.ts';

it.effect('one namespace per public entry, with its module and the entry summary', () =>
	Effect.gen(function* () {
		const docs = yield* cached;
		const names = docs.index().namespaces.map((n) => n.namespace);
		expect(names).toEqual(
			expect.arrayContaining([
				'fuselage',
				'fuselage/page',
				'fuselage-cli/verify',
				'ui',
				'ui/layout'
			])
		);
		expect(names).toEqual([...names].sort());
		expect(docs.index().namespaces.find((n) => n.namespace === 'fuselage/page')?.module).toBe(
			'@norbital-ai/fuselage/page'
		);
		for (const n of docs.index().namespaces) expect(n.summary, n.namespace).not.toBe('');
	})
);

const Manifest = Schema.fromJsonString(
	Schema.Struct({
		exports: Schema.optionalKey(
			Schema.Record(
				Schema.String,
				Schema.Union([Schema.String, Schema.Struct({ types: Schema.optionalKey(Schema.String) })])
			)
		)
	})
);

it.effect(
	'the reference holds every public entry point, every verb, and a doc comment on every symbol and prop',
	() =>
		Effect.gen(function* () {
			const docs = yield* cached;
			const names = docs.index().namespaces.map((n) => n.namespace);
			for (const pkg of ['fuselage', 'ui', 'fuselage-cli']) {
				const manifest = yield* Schema.decodeUnknownEffect(Manifest)(
					readFileSync(new URL(`../../${pkg}/package.json`, import.meta.url), 'utf8')
				);
				for (const [key, target] of Object.entries(manifest.exports ?? {})) {
					if (
						typeof target === 'string' ||
						target.types === undefined ||
						key.includes('*') ||
						key.startsWith('./tooling')
					)
						continue;
					expect(names, `${pkg} ${key}`).toContain(key === '.' ? pkg : `${pkg}/${key.slice(2)}`);
				}
			}
			const verbs = required(docs.namespace('fuselage-cli/cli')).symbols.map((s) => s.name);
			expect(verbs).toEqual(
				expect.arrayContaining([
					'fuselage',
					'fuselage build',
					'fuselage check',
					'fuselage dev',
					'fuselage seed',
					'fuselage verify',
					'fuselage templates check',
					'fuselage templates lock',
					'fuselage templates publish',
					'fuselage templates verify'
				])
			);
			expect(
				docs.symbol('fuselage-cli/cli', 'fuselage templates lock')?.params?.map((p) => p.name)
			).toEqual(['--filter', '--check', '--pm']);
			// every source path is realm-relative under `packages/`, as the website links it
			expect(docs.symbol('fuselage-cli/cli', 'fuselage templates lock')?.source).toMatch(
				/^packages\/fuselage-cli\/src\/cli\/.+:\d+$/
			);
			expect(docs.index().missing).toEqual([]);
			for (const name of [
				'Table',
				'Board',
				'Chart',
				'RecordShell',
				'Form',
				'Field',
				'Show',
				'Editor',
				'ToolbarSearch',
				'Combobox'
			])
				expect(docs.symbol('ui', name)?.props?.length, name).toBeGreaterThan(0);
			const toolbar = docs.symbol('ui', 'Table')?.props?.find((p) => p.name === 'toolbar');
			expect(toolbar?.fields?.length).toBeGreaterThan(0);
			expect(docs.symbol('ui', 'Table')?.group).toBe('table');
			expect(
				new Set(required(docs.namespace('ui')).symbols.map((s) => s.group)).size
			).toBeGreaterThan(5);
		})
);

it.effect('the declaration functions are documented, and spec parameters list their fields', () =>
	Effect.gen(function* () {
		const docs = yield* cached;
		const fns = required(docs.namespace('fuselage'))
			.symbols.filter((s) => s.kind === 'function')
			.map((s) => s.name);
		expect(fns).toEqual([
			'app',
			'automation',
			'classifier_keeps_out',
			'classifier_of',
			'classifier_verdicts',
			'compile',
			'context',
			'custom_field',
			'evaluate',
			'files_of',
			'formula',
			'group',
			'handle_key',
			'id_of',
			'input_schema',
			'integration',
			'is_zone',
			'message_import_allows',
			'message_import_where',
			'messages',
			'model',
			'msg',
			'new_id',
			'parse_import_start',
			'policy',
			'secrets',
			'seeder',
			'sha256_hex',
			'sync',
			'teams_holding',
			'workspace'
		]);
		const model = required(docs.symbol('fuselage', 'ModelLiteral'));
		expect(model.signature).toContain('type ModelLiteral');
		expect(model.source).toMatch(/^packages\/fuselage\/src\/decl\/model\.ts:\d+$/);
		expect(model.members?.map((f) => f.name)).toContain('fields');
	})
);

it.effect(
	'keeps implementation guidance and parameter documentation on the core public contracts',
	() =>
		Effect.gen(function* () {
			const docs = yield* cached;
			// `model()` and `integration()` take their literal types: the literals and role cards carry the guidance
			for (const [name, role] of [
				['ModelLiteral', 'model'],
				['IntegrationLiteral', 'integration']
			] as const) {
				expect(docs.symbol('fuselage', name)?.summary, name).not.toBe('');
				expect(
					docs.skill('fuselage-contract')?.files.find((file) => file.path === `${role}.md`)?.text,
					name
				).toContain(`## ${name}`);
			}
			// Each example must be discoverable by role and the role must have a matching type card.
			const cards = required(docs.skill('fuselage-contract')).files;
			const examples = cards.filter((file) => file.path.startsWith('starters/'));
			for (const { path, text } of examples) {
				const role = path.slice('starters/'.length);
				expect(
					cards.some((card) => card.path === role),
					role
				).toBe(true);
				expect(text.trim().length, role).toBeGreaterThan(0);
			}
			for (const [role, declaration] of Object.entries({
				model: 'export default model(',
				access: 'export default policy(',
				automation: 'export default automation(',
				page: 'export default app(',
				verify: 'src/service/'
			}))
				expect(examples.find((f) => f.path === `starters/${role}.md`)?.text, role).toContain(
					declaration
				);
			for (const name of ['workspace', 'automation', 'secrets']) {
				const contract = docs.symbol('fuselage', name);
				expect(
					contract?.params?.every((param) => Boolean(param.summary)),
					name
				).toBe(true);
				expect(contract?.examples?.length, name).toBeGreaterThan(0);
				expect(contract?.docs, name).toContain('@returns');
			}
			expect(docs.symbol('fuselage', 'WriteInput')?.summary).toContain('write exposure');
			expect(docs.symbol('fuselage', 'WriteOutput')?.summary).toContain('records');
			expect(docs.symbol('fuselage', 'Row')?.summary).toContain('runtime');
			expect(docs.symbol('fuselage', 'InputOf')?.examples?.[0]).toContain('optional: true');
			const query = docs
				.symbol('fuselage/page', 'PageFuselage')
				?.members?.find((member) => member.name === 'query');
			expect(query?.docs).toContain('@returns');
			expect(query?.examples?.[0]).toContain('ctx.query');
		})
);

it.effect('svelte components list their props with the props docs', () =>
	Effect.gen(function* () {
		const docs = yield* cached;
		const stack = required(docs.symbol('ui/layout', 'Stack'));
		expect(stack.kind).toBe('component');
		expect(stack.props?.map((p) => p.name)).toContain('gap');
		expect(docs.symbol('ui', 'Table')?.kind).toBe('component');
	})
);

it.effect('documents a host port service with its members', () =>
	Effect.gen(function* () {
		const docs = yield* cached;
		expect(docs.symbol('fuselage/engine', 'Files')?.members?.map((member) => member.name)).toEqual(
			expect.arrayContaining(['put', 'get', 'url', 'remove', 'download'])
		);
		expect(docs.symbol('host-api', 'Sql')?.signature).toContain('readonly params');
	})
);

it.effect(
	'fuselage-contract holds a generated card per role, naming what a role is written with',
	() =>
		Effect.gen(function* () {
			const docs = yield* cached;
			const contract = docs.skill('fuselage-contract');
			expect(
				contract?.files.map((file) => file.path).filter((path) => !path.startsWith('starters/'))
			).toEqual([
				'SKILL.md',
				'model.md',
				'access.md',
				'automation.md',
				'sync.md',
				'integration.md',
				'page.md',
				'behaviors.md',
				'representation.md',
				'verify.md'
			]);
			const card = (path: string) => contract?.files.find((file) => file.path === path)?.text ?? '';
			expect(card('model.md')).toContain("kind: 'money'");
			// what an author's options name and no entry exports is spelled out: `workspace_lang` cannot answer for it
			for (const name of ['RefField', 'ColumnTree', 'QueryTree', 'WriteVerb'])
				expect(card('model.md'), name).toContain(`\n- ${name}: `);
			expect(card('access.md')).not.toMatch(/PolicyBase|PolicyFor|VerdictData/);
			expect(card('automation.md')).toContain('- policies: NonEmpty<string>');
			expect(card('automation.md')).toContain('## Notice');
			expect(card('automation.md')).toContain('## Notify');
			expect(docs.symbol('fuselage', 'Notice')?.docs).toContain('sys_integration.notifies');
			expect(card('page.md')).toContain('## Surface');
			expect(card('page.md').length).toBeLessThan(28_000);
			expect(card('behaviors.md')).toContain('## create_tree');
			expect(card('behaviors.md')).toContain('## create_reorder');
		})
);

it.effect(
	'documents the optional snapshot host bridge from its public source type and page-role card',
	() =>
		Effect.gen(function* () {
			const docs = yield* cached;
			const bridge = required(docs.symbol('fuselage/page', 'PageSnapshotHost'));
			expect(bridge.kind).toBe('interface');
			expect(bridge.source).toMatch(/^packages\/fuselage\/src\/page\/fuselage\.ts:\d+$/);
			expect(bridge.signature).toContain('readonly fuselage_refresh?');
			expect(bridge.members?.find((member) => member.name === 'fuselage_live_mode')).toMatchObject({
				optional: true,
				type: expect.stringContaining('snapshot')
			});
			expect(bridge.members?.find((member) => member.name === 'fuselage_refresh')).toMatchObject({
				optional: true,
				type: expect.stringContaining('Promise<void>'),
				summary: expect.stringContaining('read-only')
			});
			const card = docs
				.skill('fuselage-contract')
				?.files.find((file) => file.path === 'page.md')?.text;
			expect(card).toContain('## PageSnapshotHost');
			expect(card).toContain('- fuselage_refresh?: () => Promise<void>');
			expect(bridge.docs ?? bridge.summary).toContain('snapshot');
		})
);

it.effect('ships the same authoring instructions and references through docs and the agent', () =>
	Effect.gen(function* () {
		const docs = yield* cached;
		const { AUTHORING_SKILLS, platformFile } = yield* Effect.promise(
			() => import('../src/engine/agent/skills.ts')
		);
		for (const name of AUTHORING_SKILLS) {
			const skill = required(docs.skill(name));
			for (const { path, text } of skill.files)
				expect(platformFile(name, path), `${name}/${path}`).toBe(text);
		}
	})
);

it.effect(
	'exposes the complete UI behaviors catalog and anti-hand-rolling rules across Norbius skills and docs',
	() =>
		Effect.gen(function* () {
			const docs = yield* cached;
			const { PLATFORM_SKILLS } = yield* Effect.promise(
				() => import('../src/engine/agent/skills.ts')
			);

			// Bundled Norbius platform skills explicitly direct the agent to use @norbital-ai/ui/behaviors and forbid hand-rolling
			for (const skillName of ['product-ux', 'workspace-eval', 'engineering'] as const) {
				const text = PLATFORM_SKILLS[skillName]?.text ?? '';
				expect(text, skillName).toContain('@norbital-ai/ui/behaviors');
			}
			expect(PLATFORM_SKILLS['product-ux']?.text ?? '').toContain('Never hand-roll');
			expect(PLATFORM_SKILLS['workspace-eval']?.text ?? '').toContain('hand-rolled UI behavior');

			// The starter names the catalogue; the authoring reference says what to compose from and points at the generated card
			const primer =
				docs.skill('fuselage-contract')?.files.find((file) => file.path === 'starters/behaviors.md')
					?.text ?? '';
			expect(primer).toContain('Never hand-roll');
			expect(primer).toContain('create_token_input');
			expect(primer).toContain('create_panel_group');
			expect(primer).toContain('create_drawer');
			expect(primer).toContain('fuzzy_score');

			const composition =
				docs
					.skill('authoring-tenant-workspace')
					?.files.find((file) => file.path === 'references/behaviors-and-composition.md')?.text ??
				'';
			expect(composition).toContain('never hand-roll');
			expect(composition).toContain('create_file_dropzone');
			expect(composition).toContain('`fuselage-contract` → `behaviors.md`');

			// fuselage-contract behaviors.md carries generated TypeScript shapes for EVERY runtime export in @norbital-ai/ui/behaviors
			const behaviorsCard =
				docs.skill('fuselage-contract')?.files.find((file) => file.path === 'behaviors.md')?.text ??
				'';
			const runtimeBehaviors = yield* Effect.promise(() => import('@norbital-ai/ui/behaviors'));
			const runtimeNames = Object.keys(runtimeBehaviors).sort();
			expect(runtimeNames.length).toBeGreaterThanOrEqual(147);
			for (const name of runtimeNames)
				expect(behaviorsCard, `fuselage-contract behaviors.md missing ${name}`).toContain(
					`## ${name}`
				);
		})
);
