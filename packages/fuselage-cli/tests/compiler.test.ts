import { Effect } from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
/// <reference types="node" />
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect } from 'vitest';
import { it } from '@effect/vitest';
import { discover, sourcePath } from '../src/compiler/discover.ts';
import { LAYOUT_HELP } from '../../fuselage/src/decl/layout.ts';
import { buildPacks, seedRows } from '../src/compiler/artifact/seed.ts';
import { rowsIn } from '../src/compiler/seed.ts';
import type { CheckDiagnostic } from '@norbital-ai/host-api';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';
import { engine_manifest } from '../../fuselage/tests/support/engine-manifest.ts';
import { load, manifestErrors } from '../src/compiler/load.ts';
import { namesIndex } from '../src/compiler/names.ts';
import { install } from '../../fuselage/src/decl/runtime/guest.ts';
install();
const fixture = (name: string) =>
	fileURLToPath(new URL(`../../fuselage/tests/fixtures/${name}`, import.meta.url));
describe('next compiler: discover', () => {
	it.live(
		'loads nested model folders by leaf identity, with parent models and sibling representations',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-nested-models-${randomUUID()}`);
				const write = (path: string, text: string) => {
					mkdirSync(dirname(join(root, path)), { recursive: true });
					writeFileSync(join(root, path), text);
				};
				const folders = [
					'jurisdiction_settings',
					'jurisdiction_settings/leave_catalog',
					'jurisdiction_settings/leave_catalog/leave_catalog_entry',
					'payroll/payroll_run'
				];
				try {
					write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
					for (const folder of folders)
						write(
							`src/data/model/${folder}/+model.ts`,
							`export default { name: '${folder.split('/').at(-1)}', spec: {
							description: 'Nested model', record_label: 'record.name', fields: { name: { kind: 'text' } }, queries: { default: { fields: 'all' } }
						} };`
						);
					const representation =
						'src/data/model/jurisdiction_settings/leave_catalog/leave_catalog_entry/+representation.svelte';
					write(representation, '<p>entry</p>');
					write('seed/public/catalogue/leave_catalog_entry.json', '[]');
					const { files, errors } = yield* discover(root);
					expect(errors).toEqual([]);
					expect(files.filter((file) => file.role === 'model')).toEqual(
						folders.map((folder) => ({
							role: 'model',
							name: folder.split('/').at(-1),
							path: `src/data/model/${folder}/+model.ts`
						}))
					);
					expect(sourcePath('model', 'payroll_run', files)).toBe(
						'src/data/model/payroll/payroll_run/+model.ts'
					);
					expect(sourcePath('model', 'payroll_run')).toBe('src/data/model/payroll_run/+model.ts');
					const loaded = yield* load(root, files);
					expect(loaded.errors).toEqual([]);
					expect(manifestErrors(loaded.manifest, 'workspace', files)).toEqual([]);
					expect(loaded.manifest.representation.leave_catalog_entry).toBe(representation);
					expect(Object.keys(engine_manifest(loaded.manifest).models).sort()).toEqual(
						folders.map((folder) => folder.split('/').at(-1)).sort()
					);
					const index = namesIndex(files, loaded.manifest);
					// a duplicate here is a type error in every workspace's generated names
					const tools = [...index.matchAll(/"((?:workspace|browser)_\w+)": true/g)].map(
						(m) => m[1]
					);
					expect(tools.length).toBeGreaterThan(0);
					expect(new Set(tools).size).toBe(tools.length);
					expect(index).toContain('"leave_catalog_entry": {');
					expect(index).not.toContain('"jurisdiction_settings/leave_catalog');
					write('src/automation/+payroll_run.automation.ts', 'export default {};');
					expect((yield* discover(root)).errors.map((error) => error.code)).toEqual([
						'discover/name-clash'
					]);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('preserves model layout guards across grouping folders', () =>
		Effect.gen(function* () {
			for (const { paths, codes } of [
				{
					paths: [
						'payroll/entries/+model.ts',
						'payroll/entries/+representation.svelte',
						'rules/entries/+model.ts',
						'rules/entries/+representation.svelte'
					],
					codes: ['discover/duplicate-declaration', 'discover/name-clash']
				},
				{
					paths: ['payroll/entries/+model.ts', 'rules/entries/+representation.svelte'],
					codes: ['discover/representation-without-model']
				},
				{ paths: ['payroll/sys_thing/+model.ts'], codes: ['discover/reserved-name'] },
				{ paths: ['payroll/fus_thing/+model.ts'], codes: ['discover/reserved-name'] },
				{ paths: ['Bad/entries/+model.ts'], codes: ['discover/bad-name'] },
				{ paths: ['payroll/Entries/+model.ts'], codes: ['discover/bad-name'] }
			]) {
				const root = yield* scratchPath(`compiler-nested-guards-${randomUUID()}`);
				try {
					mkdirSync(join(root, 'src'), { recursive: true });
					writeFileSync(join(root, 'src/+workspace.ts'), 'export default {};');
					for (const path of paths) {
						const file = join(root, 'src/data/model', path);
						mkdirSync(dirname(file), { recursive: true });
						writeFileSync(file, 'export default {};');
					}
					expect((yield* discover(root)).errors.map((error) => error.code)).toEqual(codes);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('discovers model folders and policies', () =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-layout-${randomUUID()}`);
			const write = (path: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), 'export default {};');
			};
			try {
				for (const path of [
					'src/+workspace.ts',
					'src/data/model/orders/+model.ts',
					'src/access_control/policy/+sales.policy.ts'
				])
					write(path);
				const found = yield* discover(root);
				expect(found.errors).toEqual([]);
				expect(found.files).toContainEqual({
					role: 'model',
					name: 'orders',
					path: 'src/data/model/orders/+model.ts'
				});
				expect(found.files).toContainEqual({
					role: 'policy',
					name: 'sales',
					path: 'src/access_control/policy/+sales.policy.ts'
				});
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('discovers named integration definitions and requires setup companions', () =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-integrations-${randomUUID()}`);
			const write = (path: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), 'export default {};');
			};
			try {
				write('src/+workspace.ts');
				write('src/integration/calendar/+integration.ts');
				write('src/integration/calendar/+integration.svelte');
				expect((yield* discover(root)).errors).toEqual([]);
				expect((yield* discover(root)).files).toContainEqual({
					role: 'integration_definition',
					name: 'calendar',
					path: 'src/integration/calendar/+integration.ts'
				});
				expect((yield* discover(root)).files).toContainEqual({
					role: 'integration_setup',
					name: 'calendar',
					path: 'src/integration/calendar/+integration.svelte'
				});
				write('src/integration/orphan/+integration.svelte');
				expect((yield* discover(root)).errors.map((error) => error.code)).toEqual([
					'discover/setup-without-integration'
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'loads +secrets.ts into the tenant manifest, indexes its names and rejects values or unknown keys',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-secrets-${randomUUID()}`);
				try {
					mkdirSync(join(root, 'src'), { recursive: true });
					writeFileSync(
						join(root, 'src/+workspace.ts'),
						"export default { tz: 'UTC', locale: 'en' };"
					);
					writeFileSync(
						join(root, 'src/+secrets.ts'),
						"export default { API_URL: { label: 'API', description: 'The base URL' }, API_SECRET: { label: 'Secret' } };"
					);
					const { files, errors } = yield* discover(root);
					expect(errors).toEqual([]);
					expect(files).toContainEqual({ role: 'secrets', name: '', path: 'src/+secrets.ts' });
					const loaded = yield* load(root, files);
					expect(loaded.errors).toEqual([]);
					expect(engine_manifest(loaded.manifest).workspace.secrets).toEqual({
						API_URL: { label: 'API', description: 'The base URL' },
						API_SECRET: { label: 'Secret' }
					});
					expect(namesIndex(files, loaded.manifest)).toContain('"API_URL": {');
					loaded.manifest.secrets[''] = {
						API_SECRET: { label: 'Secret', default: 'must-not-ship' }
					};
					expect(manifestErrors(loaded.manifest).map((error) => error.code)).toContain(
						'load/secrets-shape'
					);
					loaded.manifest.secrets[''] = { api_secret: { label: 'Secret' } };
					expect(manifestErrors(loaded.manifest).map((error) => error.code)).toContain(
						'load/secrets-shape'
					);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('names every role from its path', () =>
		Effect.gen(function* () {
			const { files, errors } = yield* discover(fixture('good'));
			expect(errors).toEqual([]);
			expect(files.map((f) => `${f.role} ${f.name}`).sort()).toEqual([
				'agent ',
				'app clock',
				'app hr/kiosk',
				'app sales',
				'automation nightly',
				'custom_field rating',
				'group hr',
				'integration_definition erp',
				'integration_definition mail',
				'locale ms',
				'messages ',
				'model customers',
				'model notices',
				'model orders',
				'page clock/clock',
				'page hr/kiosk/clock',
				'page sales/board',
				'page sales/list',
				'policy kiosk_reader',
				'policy sales_rep',
				'renderer rating',
				'representation orders',
				'secrets ',
				'skill triage',
				'sync notices.messages',
				'workspace '
			]);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('refuses every layout mistake with a stable code and the role table as help', () =>
		Effect.gen(function* () {
			const { errors } = yield* discover(fixture('bad'));
			expect(errors.map((e) => `${e.code} ${e.path}`).sort()).toEqual(
				[
					'discover/app-and-group src/app/sales/+app.ts',
					'discover/app-and-group src/app/sales/+group.ts',
					'discover/app-nesting src/app/shop/inner/+app.ts',
					'discover/bad-name src/data/model/Bad/+model.ts',
					'discover/representation-without-model src/data/model/ghost/+representation.svelte',
					'discover/custom-field-without-definition src/data/custom_field/stars/+renderer.svelte',
					'discover/messages-missing src/i18n/+ms.messages.ts',
					'discover/name-clash src/automation/+orders.automation.ts',
					'discover/one-per-folder src/data/model/orders/+erp.integration.ts',
					'discover/page-without-app src/app/empty/+board.page.svelte',
					'discover/plural-folder src/automations/+sync.automation.ts',
					'discover/reserved-name src/data/custom_field/phone/+custom_field.ts',
					'discover/reserved-name src/data/model/sys_thing/+model.ts',
					'discover/reserved-name src/integration/whatsapp/+integration.ts',
					'discover/seed-layout seed/stray.json',
					'discover/seed-unknown-model seed/public/nope.json',
					'discover/unknown-role src/+layout.ts',
					'discover/unknown-role src/lib/+helper.ts',
					'discover/workspace-missing src/+workspace.ts',
					'discover/wrong-folder src/access_control/policy/+late.automation.ts',
					'discover/wrong-folder src/data/model/orders/+integration.ts'
				].sort()
			);
			expect(errors.every((e) => e.help === LAYOUT_HELP)).toBe(true);
			expect(LAYOUT_HELP).toContain('src/integration/<name>/+integration.ts');
			expect(LAYOUT_HELP).toContain('src/data/model/<name>/+model.ts');
			expect(LAYOUT_HELP).toContain('src/access_control/policy/+<name>.policy.ts');
			expect(errors.find((e) => e.code === 'discover/plural-folder')?.message).toContain(
				"'automations' is 'automation'"
			);
		}).pipe(Effect.provide(BunServices.layer))
	);

	it.live('admits seed/public/sys_config.json as a valid seedable system table', () =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-seed-sys-config-${randomUUID()}`);
			try {
				mkdirSync(join(root, 'src'), { recursive: true });
				mkdirSync(join(root, 'seed/public'), { recursive: true });
				writeFileSync(join(root, 'src/+workspace.ts'), 'export default {};');
				writeFileSync(
					join(root, 'seed/public/sys_config.json'),
					JSON.stringify([{ key: 'theme', value: JSON.stringify({ palette: 'neutral' }) }])
				);
				const { errors } = yield* discover(root);
				expect(errors).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
});
describe('next compiler: load', () => {
	it.live('reports nested model name and reserved-field failures at their actual source path', () =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-nested-load-${randomUUID()}`);
			const file = 'src/data/model/payroll/entries/+model.ts';
			try {
				mkdirSync(dirname(join(root, file)), { recursive: true });
				writeFileSync(join(root, 'src/+workspace.ts'), 'export default {};');
				writeFileSync(
					join(root, file),
					"export default { name: 'payroll_entries', spec: { fields: { revision: { kind: 'number' } }, table: 'entries' } };"
				);
				const { files, errors } = yield* discover(root);
				expect(errors).toEqual([]);
				const loaded = yield* load(root, files);
				expect(loaded.errors).toEqual([]);
				expect(
					manifestErrors(loaded.manifest, 'workspace', files).map(({ code, path }) => ({
						code,
						path
					}))
				).toEqual([
					{ code: 'load/name-path', path: file },
					{ code: 'load/reserved-field', path: file },
					{ code: 'load/system-only', path: file }
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'splits inline model refs and merges sync files beside integration definitions and runtime accounts',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-integration-load-${randomUUID()}`);
				const write = (path: string, text: string) => {
					mkdirSync(dirname(join(root, path)), { recursive: true });
					writeFileSync(join(root, path), text);
				};
				try {
					write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
					write(
						'src/data/model/entries/+model.ts',
						`export default { name: 'entries', spec: {
					description: 'Ledger entries', record_label: 'record.code', constraints: { one_code: { unique: ['source', 'code'], import_key: true } },
					fields: { code: { kind: 'text' }, source: { kind: 'ref', to: 'sys_integration', where: { integration: { eq: 'books' } } } },
					queries: { default: { fields: 'all' } }
				}, bodies: {} };`
					);
					write(
						'src/data/model/entries/+ledger.sync.ts',
						"export default { model: 'entries', name: 'ledger', spec: { with: 'books', read: function* () { return { rows: [] }; } }, bodies: {} };"
					);
					write(
						'src/integration/books/+integration.ts',
						"export default { name: 'books', spec: { description: 'Books', driver: 'sqlserver', every: '1h', check: function* () { return {}; } }, bodies: {} };"
					);
					const found = yield* discover(root),
						loaded = yield* load(root, found.files);
					expect(found.errors).toEqual([]);
					expect([...loaded.errors, ...manifestErrors(loaded.manifest)]).toEqual([]);
					const manifest = engine_manifest(loaded.manifest);
					expect(manifest.integrations['books']).toEqual({
						description: 'Books',
						driver: 'sqlserver',
						every: '1h',
						check: true
					});
					expect(manifest.relationships['entries.source']).toMatchObject({ to: 'sys_integration' });
					expect(manifest.exposures['entries']?.syncs?.['ledger']).toEqual({
						with: 'books',
						read: true
					});
					expect(manifest).not.toHaveProperty('connections');
					expect(manifest.workspace).not.toHaveProperty('connections');
					const names = namesIndex(found.files, loaded.manifest);
					expect(names).toContain('"syncs": {');
					expect(names).toContain('"read": true;');
					expect(names).not.toContain('typeof import');
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);

	it.live(
		'merges each +<sync>.sync.ts into the model beside it and refuses one its path does not name',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-sync-files-${randomUUID()}`);
				const write = (path: string, text: string) => {
					mkdirSync(dirname(join(root, path)), { recursive: true });
					writeFileSync(join(root, path), text);
				};
				try {
					write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
					write(
						'src/data/model/contacts/+model.ts',
						"export default { name: 'contacts', spec: { description: 'Contacts', record_label: 'record.name', fields: { name: { kind: 'text' } }, queries: { default: { fields: 'all' } } }, bodies: {} };"
					);
					write(
						'src/data/model/contacts/+crm.sync.ts',
						"export default { model: 'contacts', name: 'crm', spec: { with: 'crm' }, bodies: { read: function* () { return { rows: [] }; }, parse: {} } };"
					);
					write(
						'src/data/model/contacts/+sheet.sync.ts',
						"export default { model: 'contacts', name: 'other', spec: { with: 'file' }, bodies: { parse: {} } };"
					);
					write(
						'src/data/model/ghost/+feed.sync.ts',
						"export default { model: 'ghost', name: 'feed', spec: { with: 'crm' }, bodies: { parse: {} } };"
					);
					const found = yield* discover(root);
					expect(found.errors.map((e) => `${e.code} ${e.path}`)).toEqual([
						'discover/sync-without-model src/data/model/ghost/+feed.sync.ts'
					]);
					const loaded = yield* load(root, found.files);
					expect(loaded.errors).toEqual([]);
					expect(loaded.manifest.model['contacts']).toMatchObject({
						spec: { syncs: { crm: { with: 'crm' }, sheet: { with: 'file' } } },
						bodies: { syncs: { sheet: { parse: {} } } }
					});
					expect(loaded.manifest.model['contacts']).toHaveProperty(
						'bodies.syncs.crm.read',
						expect.any(Function)
					);
					expect(
						manifestErrors(loaded.manifest, 'workspace', found.files).map(
							(e) => `${e.code} ${e.path}`
						)
					).toEqual(['load/name-path src/data/model/contacts/+sheet.sync.ts']);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);

	it.live("reserves fuselage's conversation definitions and the inbox", () =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-reserved-integrations-${randomUUID()}`);
			const write = (path: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), 'export default {};');
			};
			try {
				for (const path of [
					'src/+workspace.ts',
					'src/integration/email/+integration.ts',
					'src/integration/inbox/+integration.ts',
					'src/integration/supplier_mail/+integration.ts'
				])
					write(path);
				const { errors } = yield* discover(root);
				expect(errors.map((e) => `${e.code} ${e.path}`)).toEqual([
					'discover/reserved-name src/integration/email/+integration.ts',
					'discover/reserved-name src/integration/inbox/+integration.ts'
				]);
				expect(errors[0]?.message).toContain('is a built-in integration');
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('imports each default export into the manifest', () =>
		Effect.gen(function* () {
			const root = fixture('good');
			const { manifest, errors } = yield* load(root, (yield* discover(root)).files);
			expect(errors).toEqual([]);
			expect(manifestErrors(manifest)).toEqual([]);
			expect(Object.keys(manifest.model).sort()).toEqual(['customers', 'notices', 'orders']);
			expect(manifest.model.orders).toHaveProperty(
				['spec', 'queries', 'default', 'customer', 'fields'],
				['name', 'rating']
			);
			expect(manifest.model.orders).not.toHaveProperty('bodies.queries');
			expect(manifest.custom_field.rating).toHaveProperty('check', expect.any(Function));
			expect(manifest.integration_definition.mail).toMatchObject({
				name: 'mail',
				spec: { driver: 'email' }
			});
			expect(manifest.model.notices).toHaveProperty(
				'bodies.syncs.messages.read',
				expect.any(Function)
			);
			// a skill is its folder: `+skill.md` is its SKILL.md, beside its scripts
			expect(manifest.skill.triage).toEqual({
				text: expect.stringContaining('description: Triage a notice'),
				digest: expect.stringMatching(/^[0-9a-f]{64}$/),
				files: ['SKILL.md', 'scripts/count.js']
			});
			expect(manifest.page['sales/board']).toBe('src/app/sales/+board.page.svelte');
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('refuses declarations that do not load or do not match their path', () =>
		Effect.gen(function* () {
			const root = fixture('load-bad');
			const found = yield* discover(root);
			expect(found.errors).toEqual([]);
			const loaded = yield* load(root, found.files);
			const errors = [...loaded.errors, ...manifestErrors(loaded.manifest)];
			expect(errors.map((e) => `${e.code} ${e.path}`).sort()).toEqual([
				'app/page-unlisted src/app/sales/+stray.page.svelte',
				'load/failed src/integration/broken/+integration.ts',
				'load/name-path src/data/model/lines/+model.ts',
				'load/name-path src/integration/orders_source/+integration.ts',
				'load/no-default src/data/model/orders/+model.ts',
				'load/skill-description src/agent/skill/nodesc/+skill.md'
			]);
			expect(errors.find((e) => e.code === 'load/failed')?.message).toContain('boom at load');
		}).pipe(Effect.provide(BunServices.layer))
	);
});
describe('next compiler: names index', () => {
	it.live('prints each evaluated declaration as literal types, sorted', () =>
		Effect.gen(function* () {
			const root = fixture('good');
			const { files } = yield* discover(root);
			const { manifest } = yield* load(root, files);
			const text = namesIndex(files, manifest);
			expect(text).toContain('models: {');
			expect(text).toContain('"description": "Buyers";');
			expect(text).toContain('"orders.customer": "customers";');
			expect(text).toContain('"syncs": {');
			expect(text).not.toContain('typeof import');
			expect(text).toContain('"sales": "board" | "list";');
			expect(text).toContain('"hr": "kiosk";');
			expect(text).toContain('"triage": true;');
			expect(text).toContain('"browser": true;');
			expect(text).toContain('export const __verify: Check<Verify> = true;');
			const parts = [...text.matchAll(/^\t\t(\w+):/gm)].map((m) => m[1]);
			expect(parts).toEqual([...parts].sort());
		}).pipe(Effect.provide(BunServices.layer))
	);

	it.live(
		'emits CheckPage and CheckRepresentation seals for declared pages and exposed model representations',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-seals-${randomUUID()}`);
				const write = (path: string, text: string) => {
					mkdirSync(dirname(join(root, path)), { recursive: true });
					writeFileSync(join(root, path), text);
				};
				try {
					write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
					write(
						'src/data/model/orders/+model.ts',
						`export default { name: 'orders', spec: {
						description: 'Orders', record_label: 'record.code',
						fields: { code: { kind: 'text' } },
						queries: { default: { fields: 'all' } }
					} };`
					);
					write('src/data/model/orders/+representation.svelte', '<p>order</p>');
					write(
						'src/data/model/internal_log/+model.ts',
						`export default { name: 'internal_log', spec: {
						description: 'Unexposed model', record_label: 'record.msg',
						fields: { msg: { kind: 'text' } }
					} };`
					);
					write('src/data/model/internal_log/+representation.svelte', '<p>log</p>');
					write(
						'src/access_control/policy/+staff.policy.ts',
						`export default { audience: 'member', description: 'Staff', grants: { orders: { queries: { default: {} } } } };`
					);
					write(
						'src/app/sales/+app.ts',
						`export default { title: 'Sales', description: 'Sales', icon: 'lucide:box', policies: ['staff'], pages: { board: { title: 'Board' } } };`
					);
					write('src/app/sales/+board.page.svelte', '<p>board</p>');
					write('src/app/sales/+stray.page.svelte', '<p>stray</p>');

					const { files, errors } = yield* discover(root);
					expect(errors).toEqual([]);
					const loaded = yield* load(root, files);
					expect(loaded.errors).toEqual([]);
					const index = namesIndex(files, loaded.manifest);

					expect(index).toContain(
						"import type { Check, CheckPage, CheckRepresentation, Verify } from '@norbital-ai/fuselage';"
					);
					expect(index).toContain(
						'import type __page_0 from "../src/app/sales/+board.page.svelte";'
					);
					expect(index).toContain(
						'export const __seal___page_0: CheckPage<typeof __page_0, "sales", "board"> = true;'
					);
					expect(index).not.toContain('+stray.page.svelte');
					expect(index).toContain(
						'import type __rep_0 from "../src/data/model/orders/+representation.svelte";'
					);
					expect(index).toContain(
						'export const __seal___rep_0: CheckRepresentation<typeof __rep_0, "orders"> = true;'
					);
					expect(index).not.toContain('internal_log/+representation.svelte');
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
});
describe('next compiler: seed packs', () => {
	const m: EngineManifest = {
		needs: [],
		workspace: { tz: 'UTC', locale: 'en' },
		models: {},
		relationships: {},
		exposures: {},
		policies: {},
		integrations: {},
		automations: {},

		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	};
	const member = (id: string) => ({
		id,
		name: id,
		email: null,
		kind: 'staff',
		admin: false,
		team: null
	});
	const write = (root: string, files: { readonly [path: string]: string }) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
	};
	it.live(
		'the release carries the public rows of seed/public/ as its base pack and never a bank pack',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-packs-${randomUUID()}`),
					out = join(root, '.norbital/seed');
				try {
					write(root, { 'seed/public/sys_user.json': JSON.stringify([member('ada')]) });
					const errors: CheckDiagnostic[] = [];
					const packs = yield* buildPacks(root, m, out, errors);
					expect(errors).toEqual([]);
					expect(Object.keys(packs)).toEqual(['base']);
					expect(packs['base']?.rows).toEqual({ sys_user: 1 });
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('enforces single-policy member/kiosk sys_team constraints in seed packs', () =>
		Effect.gen(function* () {
			const withPolicies: EngineManifest = {
				...m,
				policies: {
					staff: { audience: 'member', description: 'Staff', grants: {} },
					lead: { audience: 'member', extends: ['staff'], description: 'Lead', grants: {} },
					desk: { audience: 'kiosk', description: 'Kiosk', grants: {} },
					runner: { audience: 'system', description: 'System', grants: {} },
					guest: { audience: 'external', description: 'External', grants: {} },
					anon: { audience: 'visitor', description: 'Visitor', grants: {} }
				}
			};
			const checkTeams = (teams: readonly unknown[]) =>
				Effect.gen(function* () {
					const root = yield* scratchPath(`compiler-team-seed-${randomUUID()}`);
					const out = join(root, '.norbital/seed');
					try {
						write(root, { 'seed/public/sys_team.json': JSON.stringify(teams) });
						const errors: CheckDiagnostic[] = [];
						yield* buildPacks(root, withPolicies, out, errors);
						return errors;
					} finally {
						rmSync(root, { recursive: true, force: true });
					}
				});

			// Valid: 0 policies, 1 member policy, or 1 kiosk policy
			expect(
				yield* checkTeams([
					{ id: 't_empty', name: 'Empty', policies: [] },
					{ id: 't_staff', name: 'Staff', policies: ['staff'] },
					{ id: 't_desk', name: 'Desk', policies: ['desk'] }
				])
			).toEqual([]);

			// Refused: more than one policy per team
			const multi = yield* checkTeams([
				{ id: 't_multi', name: 'Multi', policies: ['staff', 'lead'] }
			]);
			expect(multi).toEqual([
				expect.objectContaining({
					code: 'seed/decode',
					message: expect.stringContaining('at most one policy')
				})
			]);

			// Refused: unknown policy
			const unknown = yield* checkTeams([{ id: 't_ghost', name: 'Ghost', policies: ['ghost'] }]);
			expect(unknown).toEqual([
				expect.objectContaining({
					code: 'seed/decode',
					message: expect.stringContaining('not a policy declared in source')
				})
			]);

			// Refused: system, external, or visitor policy on sys_team
			for (const bad of ['runner', 'guest', 'anon']) {
				const errs = yield* checkTeams([{ id: `t_${bad}`, name: bad, policies: [bad] }]);
				expect(errs).toEqual([
					expect.objectContaining({
						code: 'seed/decode',
						message: expect.stringContaining("only 'member' and 'kiosk' policies")
					})
				]);
			}
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'fuselage seed reads the seeder’s bank tree rows into memory beside the public rows; a refused row or a missing tree is reported',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-seed-${randomUUID()}`),
					bank = join(root, 'bank'),
					cache = join(root, '.norbital/cache');
				try {
					write(root, {
						'seed/public/sys_user.json': JSON.stringify([member('ada')]),
						'seed/+seeder.ts': `export default { bank: { tree: 'acme' } };`,
						'bank/acme/rows/people/sys_user.json': JSON.stringify([
							{ ...member('ada'), name: 'Ada Private' },
							member('grace')
						])
					});
					const errors: CheckDiagnostic[] = [];
					const seeding = yield* seedRows(root, m, bank, cache, errors);
					expect(errors).toEqual([]);
					expect(seeding?.rows['sys_user']?.map((r) => [r['id'], r['name']])).toEqual([
						['ada', 'Ada Private'],
						['grace', 'grace']
					]);
					expect(existsSync(join(root, '.norbital/seed'))).toBe(false);
					write(root, {
						'bank/acme/rows/people/sys_user.json': JSON.stringify([
							{ ...member('x'), team: 'nobody' }
						])
					});
					expect(yield* seedRows(root, m, bank, cache, errors)).toBeUndefined();
					expect(errors.map((e) => e.code)).toEqual(['seed/decode']);
					errors.length = 0;
					expect(yield* seedRows(root, m, join(root, 'elsewhere'), cache, errors)).toBeUndefined();
					expect(errors.map((e) => e.code)).toEqual(['seed/bank']);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'a model of hundreds of thousands of rows is read whole, its parts in natural order',
		() =>
			Effect.gen(function* () {
				const root = yield* scratchPath(`compiler-seed-${randomUUID()}`);
				const rows = (from: number, n: number) =>
					Array.from({ length: n }, (_, i) => ({ id: String(from + i) }));
				try {
					write(root, {
						'rows/notes/2/notes.json': JSON.stringify(rows(0, 300_000)),
						'rows/notes/10/notes.json': JSON.stringify(rows(300_000, 1))
					});
					const errors: CheckDiagnostic[] = [];
					const pack = yield* rowsIn(join(root, 'rows'), 'rows', errors);
					expect(errors).toEqual([]);
					expect(pack['notes']?.length).toBe(300_001);
					expect(pack['notes']?.at(-1)).toEqual({ id: '300000' });
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}).pipe(Effect.provide(BunServices.layer))
	);
});
describe('next compiler: datatypes named in a seeded JSON Schema', () => {
	const period = {
		type: 'object',
		format: 'period',
		properties: {
			from: { type: 'string', format: 'date' },
			to: { type: ['string', 'null'], format: 'date' }
		},
		required: ['from', 'to']
	};
	const schemaOf = (range: object) => ({
		$schema: 'https://json-schema.org/draft/2020-12/schema',
		type: 'object',
		properties: { range }
	});
	const packErrors = (schema: object) =>
		Effect.gen(function* () {
			const root = yield* scratchPath(`compiler-datatype-${randomUUID()}`);
			const write = (path: string, text: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), text);
			};
			try {
				write('src/+workspace.ts', "export default { tz: 'UTC', locale: 'en' };");
				write(
					'src/data/model/forms/+model.ts',
					"export default { name: 'forms', spec: { description: 'Forms', record_label: 'record.name', fields: { name: { kind: 'text' }, schema: { kind: 'json' } }, queries: { default: { fields: 'all' } } } };"
				);
				write('seed/public/forms.json', JSON.stringify([{ id: 'f1', name: 'one', schema }]));
				const found = yield* discover(root),
					loaded = yield* load(root, found.files);
				expect([...found.errors, ...loaded.errors]).toEqual([]);
				const errors: CheckDiagnostic[] = [];
				yield* buildPacks(
					root,
					engine_manifest(loaded.manifest),
					join(root, '.norbital/seed'),
					errors
				);
				return errors.map((e) => `${e.code} ${e.message}`);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}).pipe(Effect.provide(BunServices.layer));
	it.live('a field naming a datatype in its exact shape builds', () =>
		Effect.gen(function* () {
			expect(yield* packErrors(schemaOf(period))).toEqual([]);
		})
	);
	it.live('a format naming no datatype fails the build with its path', () =>
		Effect.gen(function* () {
			const [error, ...rest] = yield* packErrors(schemaOf({ ...period, format: 'periodd' }));
			expect(rest).toEqual([]);
			expect(error).toContain('seed/datatype');
			expect(error).toContain(
				"forms[0].schema /properties/range: format 'periodd' names no datatype"
			);
		})
	);
	it.live('a field naming a datatype in another shape fails the build with the difference', () =>
		Effect.gen(function* () {
			const [error, ...rest] = yield* packErrors(
				schemaOf({
					...period,
					properties: { from: { type: 'number' }, note: { type: 'string' } },
					required: ['from']
				})
			);
			expect(rest).toEqual([]);
			expect(error).toContain("/properties/range: 'period' does not match its shape");
			expect(error).toContain("missing 'to'");
			expect(error).toContain("extra 'note'");
			expect(error).toContain("'from' is number, not string (date)");
		})
	);
});
