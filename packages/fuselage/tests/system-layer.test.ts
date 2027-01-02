/// <reference types="node" />
// The built-in layer (`src/system/**`): fuselage's own models, relationships and models are
// declared as a workspace's are, discovered and loaded by the same compiler, merged into every workspace's schema plan,
// catalogue and names, and reserved against a workspace.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { discover } from '../../fuselage-cli/src/compiler/discover.ts';
import { ROLE_NAMES } from '../src/decl/layout.ts';
import { load, manifestErrors, spec, type Manifest } from '../../fuselage-cli/src/compiler/load.ts';
import { split_system_model } from '../src/decl/model-data.ts';
import { Effect, FileSystem, Layer, Result, Schema } from 'effect';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { schema_objects, schema_snapshot } from '@norbital-ai/store';
import { engineObjects } from '../src/engine/schema/engine.ts';
import { plan, schema_slice } from '../src/engine/schema/plan.ts';
import { catalog } from '../src/protocol/catalog.ts';
import { decode_identity } from '../src/engine/write/pack.ts';
import { SYSTEM } from '../src/system/index.ts';
import { install } from '../src/decl/runtime/guest.ts';
import { driver_name } from '../src/decl/runtime/integration.ts';

// the fixtures' generator bodies attach through the guest edge, as `fuselage check` installs it
install();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const Platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer);
const EMPTY: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

const capture = (match: readonly string[], position: number): string => {
	const value = match[position];
	if (value === undefined)
		throw new Error(`Missing native SQL/source capture ${position}: ${match[0]}`);
	return value;
};

describe('the built-in layer is compiled as a workspace is', () => {
	it.effect(
		'approval requests and users declare text search and install their native GIN indexes',
		() =>
			Effect.gen(function* () {
				expect(SYSTEM.models.approval_request?.search?.text).toEqual(['model']);
				expect(SYSTEM.models.sys_user?.search?.text).toEqual(['name', 'email']);
				const objects = yield* schema_objects(schema_slice(EMPTY));
				for (const table of ['approval_request', 'sys_user'])
					expect(
						objects.some(
							(object) =>
								object.table === table && object.create.some((sql) => /USING gin/i.test(sql))
						)
					).toBe(true);
			})
	);
	it.effect(
		'src/system/index.ts imports exactly the discovered declarations, and loading them gives SYSTEM',
		() =>
			Effect.gen(function* () {
				const { files, errors } = yield* discover(ROOT, 'system');
				const fs = yield* FileSystem.FileSystem;
				expect(errors).toEqual([]);
				const index = yield* fs.readFileString(join(ROOT, 'src/system/index.ts'));
				const imports = [...index.matchAll(/^import [mi]_\w+ from '\.\/([^']+)';$/gm)].map(
					(match) => capture(match, 1)
				);
				expect(imports.sort()).toEqual(
					files.map(({ path }) => path.slice('src/system/'.length)).sort()
				);
				expect(
					files
						.filter(({ role }) => role === 'model')
						.map(({ name }) => name)
						.sort()
				).toEqual(Object.keys(SYSTEM.models).sort());
				expect(
					files
						.filter(({ role }) => role === 'integration_definition')
						.map(({ name }) => name)
						.sort()
				).toEqual(Object.keys(SYSTEM.integrations).sort());
				const loaded = yield* load(ROOT, files);
				expect(loaded.errors).toEqual([]);
				expect(manifestErrors(loaded.manifest, 'system')).toEqual([]);
				// lowered as src/system/index.ts lowers them: built-in tables carry their physical `table`
				const parts = Object.entries(loaded.manifest.model).map(
					([name, d]) => [name, split_system_model(name, spec(d))] as const
				);
				expect(
					JSON.parse(
						JSON.stringify({
							models: Object.fromEntries(parts.map(([name, part]) => [name, part.model])),
							relationships: Object.assign({}, ...parts.map(([, part]) => part.relationships)),
							exposures: Object.fromEntries(
								parts.flatMap(([name, part]) =>
									part.exposure === undefined ? [] : [[name, part.exposure]]
								)
							),
							integrations: Object.fromEntries(
								Object.entries(loaded.manifest.integration_definition).map(([k, v]) => [k, spec(v)])
							)
						})
					)
				).toEqual(JSON.parse(JSON.stringify(SYSTEM)));
				// fuselage's conversation definitions: one workspace definition per conversation driver, named for it, and a
				// member's own account of each personal-capable one, `personal_<driver>`
				expect(
					Object.entries(SYSTEM.integrations).map(
						([name, d]) => `${name}:${driver_name(d)}:${d.scope ?? 'workspace'}`
					)
				).toEqual([
					'chat:chat:workspace',
					'discord:discord:workspace',
					'email:email:workspace',
					'mcp:mcp:workspace',
					'personal_email:email:personal',
					'personal_mcp:mcp:personal',
					'personal_whatsapp:whatsapp:personal',
					'slack:slack:workspace',
					'telegram:telegram:workspace',
					'wechat:wechat:workspace',
					'whatsapp:whatsapp:workspace'
				]);
			}).pipe(Effect.provide(Platform))
	);

	it('every system model has its model, and private auth, config, memory and sync models are no model', () => {
		for (const c of Object.keys(SYSTEM.exposures)) expect(SYSTEM.models[c]).toBeDefined();
		expect(
			Object.keys(SYSTEM.models)
				.filter((m) => !Object.hasOwn(SYSTEM.exposures, m))
				.sort()
		).toEqual([
			'sys_challenge',
			'sys_config',
			'sys_inbox',
			'sys_memory',
			'sys_outbox',
			'sys_session',
			'sys_sync',
			'sys_sync_row'
		]);
	});
});

describe('the schema plan renders the built-in native contract', () => {
	it.effect('guards every system table with its native row rules', () =>
		Effect.gen(function* () {
			const triggers = (yield* schema_objects(schema_slice(EMPTY)))
				.filter((o) => o.id.startsWith('trigger:') && Object.hasOwn(SYSTEM.models, o.table))
				.map((o) => o.id)
				.sort();
			expect(triggers).toEqual(
				Object.keys(SYSTEM.models)
					.map((table) => `trigger:${table}.store_row_rules`)
					.sort()
			);
		})
	);

	it.effect(
		"the empty-database plan creates the layer's tables and the engine's private objects; the same slice plans no step",
		() =>
			Effect.gen(function* () {
				const p = yield* plan(null, EMPTY);
				for (const t of Object.keys(SYSTEM.models))
					expect(p.steps.some((s) => s.id === `create:table:${t}`)).toBe(true);
				expect(p.steps.filter((s) => s.id.startsWith('create:engine:'))).toHaveLength(
					engineObjects().length
				);
				expect((yield* plan(yield* schema_snapshot(p.slice), EMPTY)).steps).toEqual([]);
			})
	);

	it.effect(
		'an FK to a system table takes its key type: text to sys_user, uuid to approval_request; a workspace model uuid',
		() =>
			Effect.gen(function* () {
				const m: EngineManifest = {
					...EMPTY,
					models: {
						notes: {
							description: 'n',
							record_label: 'record.body',
							fields: { body: { kind: 'text' } }
						}
					},
					relationships: {
						'notes.owner': { to: 'sys_user' },
						'notes.request': { to: 'approval_request', optional: true },
						'notes.parent': { to: 'notes', optional: true }
					}
				};
				const objects = yield* schema_objects(schema_slice(m));
				const col = (c: string) => objects.find((o) => o.id === `column:notes.${c}`)?.create[0];
				expect([col('owner'), col('request'), col('parent')]).toEqual([
					'alter table "notes" add column "owner" text',
					'alter table "notes" add column "request" uuid',
					'alter table "notes" add column "parent" uuid'
				]);
			})
	);

	it.effect(
		'a system table has no engine columns or approval index, and its uniques are plain (an on-conflict arbiter)',
		() =>
			Effect.gen(function* () {
				const run = (yield* schema_objects(schema_slice(EMPTY))).filter(
					(o) => o.table === 'sys_run'
				);
				expect(run.some((o) => o.id.includes('__approval__'))).toBe(false);
				expect(run.flatMap((o) => o.create).filter((s) => s.includes('deferrable'))).toEqual([]);
			})
	);
});

describe('the catalogue reads the system models from their declarations', () => {
	const cat = catalog(EMPTY);
	it('exposes every system model with its declared fields and relationships', () => {
		expect([...cat.exposures.keys()].sort()).toEqual(Object.keys(SYSTEM.exposures).sort());
		const user = cat.models.get('sys_user');
		if (user === undefined) throw new Error('Missing sys_user in the system catalogue');
		expect(user.fields.get('email')).toMatchObject({ email: true, pg: 'text' });
		expect(user.fields.get('id')).toMatchObject({ pg: 'text' });
		expect(user.fields.has('approval_id')).toBe(false);
		expect(user.one.get('team')?.targets).toEqual(['sys_team']);
		expect(user.fields.get('team')).toMatchObject({ kind: 'id', of: 'sys_team', pg: 'text' });
		expect(cat.models.get('approval_request')?.fields.get('id')).toMatchObject({ pg: 'uuid' });
		expect(cat.exposures.get('sys_api_key')?.fields).toEqual(
			new Set([
				'name',
				'prefix',
				'team',
				'created_by',
				'revoked_at',
				'last_used_at',
				'revision',
				'created_at'
			])
		);
	});
});

describe('a workspace cannot reach into the built-in layer', () => {
	const workspace = (files: { [path: string]: string }) =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-system-' });
				for (const [path, text] of Object.entries({
					'src/+workspace.ts': 'export default {};',
					...files
				})) {
					yield* fs.makeDirectory(dirname(join(root, path)), { recursive: true });
					yield* fs.writeFileString(join(root, path), text);
				}
				return (yield* discover(root)).errors.map((e) => `${e.code} ${e.path}`);
			})
		).pipe(Effect.provide(Platform));
	it.effect(
		"refuses a model or model named as the layer's (sys_*, fus_*, approval_request): discover/reserved-name",
		() =>
			Effect.gen(function* () {
				expect(
					yield* workspace({
						'src/data/model/sys_user/+model.ts': '',
						'src/data/model/fus_x/+model.ts': '',
						'src/data/model/approval_request/+model.ts': '',
						'src/data/model/orders/+model.ts': ''
					})
				).toEqual([
					'discover/reserved-name src/data/model/approval_request/+model.ts',
					'discover/reserved-name src/data/model/fus_x/+model.ts',
					'discover/reserved-name src/data/model/sys_user/+model.ts'
				]);
			})
	);
	it('refuses system table metadata on a workspace model', () => {
		const manifest: Manifest = Schema.decodeUnknownSync(
			Schema.Record(Schema.Literals(ROLE_NAMES), Schema.Record(Schema.String, Schema.Unknown))
		)({
			...Object.fromEntries(ROLE_NAMES.map((role) => [role, {}])),
			model: {
				notes: {
					name: 'notes',
					spec: {
						description: 'Notes',
						record_label: 'record.body',
						fields: { body: { kind: 'text' } },
						table: { primary: 'text' }
					}
				}
			}
		});
		expect(manifestErrors(manifest).map((error) => error.code)).toEqual(['load/system-only']);
		expect(manifestErrors(manifest, 'system')).toEqual([]);
	});
});

describe('a seed pack seeds runtime accounts of defined integrations', () => {
	const m: EngineManifest = EMPTY;
	const decode = (row: { [field: string]: string | boolean }) => {
		return Result.match(
			Result.try({
				try: () => decode_identity(m, { sys_integration: [row] }),
				catch: (error) => (error instanceof Error ? error.message : String(error))
			}),
			{
				onSuccess: () => null,
				onFailure: (message) => message
			}
		);
	};
	it('admits an arbitrary runtime account id; refuses named metadata, envoy deployment, an unknown definition and a row without an id', () => {
		const id = '0199a000-0000-7000-8000-000000000001';
		expect(
			decode({
				id,
				integration: 'personal_whatsapp',
				name: 'Sales line',
				owner: 'u1',
				active: false
			})
		).toBeNull();
		expect(decode({ id: 'mail', integration: 'email', name: 'Mail' })).toBeNull();
		// an instance is of its definition's one kind: the workspace's has no owner, a member's own names them
		expect(decode({ id, integration: 'whatsapp', name: 'Sales line', owner: 'u1' })).toMatch(
			/'whatsapp' is a workspace integration: its instance has no owner/
		);
		expect(decode({ id, integration: 'personal_email', name: 'Mail' })).toMatch(
			/'personal_email' is a personal integration: its instance names its member as owner/
		);
		expect(decode({ id, integration: 'whatsapp', name: 'x', named: true })).toMatch(
			/'named' is not seeded/
		);
		expect(decode({ id, integration: 'whatsapp', name: 'x', envoy: 'desk' })).toMatch(
			/'envoy' is not seeded/
		);
		expect(decode({ id, integration: 'kingdee', name: 'x' })).toMatch(
			/no integration 'kingdee' is defined/
		);
		expect(decode({ integration: 'whatsapp', name: 'x' })).toMatch(/every row carries its id/);
	});
	it("decodes a seeded configuration as a created instance's: its defaults filled, an invalid one refused", () => {
		const erp: EngineManifest = {
			...m,
			integrations: {
				erp: {
					description: 'ERP',
					driver: 'http',
					configuration: { region: { kind: 'text' }, lag: { kind: 'int', default: 15 } }
				}
			}
		};
		const id = '0199a000-0000-7000-8000-000000000001';
		expect(
			decode_identity(erp, {
				sys_integration: [
					{ id, integration: 'erp', name: 'Ledger', configuration: { region: 'sg' } }
				]
			})['sys_integration']
		).toEqual([
			{ id, integration: 'erp', name: 'Ledger', configuration: { lag: 15, region: 'sg' } }
		]);
		// a null is absent, so the default fills it: a body reads every defaulted field present, an optional one may be null
		const definition = erp.integrations['erp'];
		if (definition === undefined) throw new Error('Missing ERP fixture definition');
		const note: EngineManifest = {
			...erp,
			integrations: {
				erp: {
					...definition,
					configuration: {
						lag: { kind: 'int', default: 15 },
						note: { kind: 'text', optional: true, default: 'x' }
					}
				}
			}
		};
		expect(
			decode_identity(note, {
				sys_integration: [
					{ id, integration: 'erp', name: 'Ledger', configuration: { lag: null, note: null } }
				]
			})['sys_integration']
		).toEqual([{ id, integration: 'erp', name: 'Ledger', configuration: { lag: 15, note: null } }]);
		expect(() =>
			decode_identity(erp, {
				sys_integration: [
					{ id, integration: 'erp', name: 'Ledger', configuration: { lag: 'soon' } }
				]
			})
		).toThrow(
			/sys_integration\[0\]: The configuration is invalid: region is required; lag Expected number \| null\./
		);
	});
});
