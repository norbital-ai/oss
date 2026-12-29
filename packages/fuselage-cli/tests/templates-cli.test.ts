import { actualCounts, templateMetadata } from '../src/compiler/template.ts';
import { it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { FIRST_PARTY_BUNFIG } from '@norbital-ai/host-api';
import { describe, expect } from 'vitest';
import {
	TemplateError,
	checkTemplates,
	delegateTemplate,
	discoverTemplates,
	lockTemplates,
	publishTemplates,
	resolveLockfile,
	unsatisfiedFirstPartyPeers,
	withoutThirdParty
} from '../src/cli/templates.ts';

const metadata = {
	schema_version: 1,
	key: 'norbital-fixture',
	name: 'Fixture',
	industry: 'Operations',
	description: 'Fixture workspace',
	visibility: 'public',
	counts: { models: 0, apps: 0, automations: 0 },
	tags: []
};
/** A bun.lock (JSON with trailing commas): `packages` maps an install path to `[id, registry, meta, integrity]`. */
const bunLock = (packages: Record<string, readonly unknown[]>) =>
	`${JSON.stringify({ lockfileVersion: 1, workspaces: { '': { name: 'fixture' } }, packages }, null, 2).replace(/\n(\s*)([}\]])/g, ',\n$1$2')}\n`;
/** A template in `root` pinning `fuselage`: this CLI's own release unless named. */
const template = Effect.fnUntraced(function* (
	root: string,
	slug: string,
	manifest: object,
	fuselage?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const { version: own } = yield* Schema.decodeUnknownEffect(
		Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
	)(yield* fs.readFileString(path.join(import.meta.dirname, '..', 'package.json')));
	const directory = path.join(root, slug);
	yield* fs.makeDirectory(directory);
	yield* fs.writeFileString(
		path.join(directory, 'norbital.template.json'),
		JSON.stringify(manifest)
	);
	yield* fs.writeFileString(
		path.join(directory, 'package.json'),
		JSON.stringify({
			private: true,
			scripts: { build: 'fuselage build', verify: 'fuselage verify' },
			dependencies: { '@norbital-ai/fuselage': fuselage ?? own }
		})
	);
	yield* fs.writeFileString(path.join(directory, 'bun.lock'), bunLock({}));
	return directory;
});
const fixture = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-template-cli-' });
	return { root, directory: yield* template(root, 'fixture', metadata) };
});
describe('fuselage templates', () => {
	it.live(
		'a delegated lock failure explains the version move and keeps the install diagnosis',
		() =>
			Effect.gen(function* () {
				const { root } = yield* fixture;
				const sibling = (yield* discoverTemplates(root))[0];
				if (sibling === undefined) throw new Error('fixture template missing');
				const error = yield* delegateTemplate(sibling, ['lock'], () =>
					Effect.fail(
						new TemplateError({ message: 'lockfile had changes, but lockfile is frozen' })
					)
				).pipe(Effect.flip);
				expect(error.message).toContain(
					`update the repository's @norbital-ai/fuselage-cli to ${sibling.fuselage} first`
				);
				expect(error.message).toContain('lockfile had changes, but lockfile is frozen');
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('discovers metadata and resolves both a directory slug and a handle', () =>
		Effect.gen(function* () {
			const { root } = yield* fixture;
			const templates = yield* discoverTemplates(root);
			expect(templates).toHaveLength(1);
			expect(yield* discoverTemplates(root, 'fixture')).toEqual(templates);
			expect(yield* discoverTemplates(root, 'norbital-fixture')).toEqual(templates);
			expect(
				(yield* discoverTemplates(root, 'no-such-template').pipe(Effect.flip)).message
			).toContain('No template matched');
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('refuses non-DNS underscore organization handles', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-template-bad-handle-' });
			yield* template(root, 'bad', { ...metadata, key: 'norbital_bad' });
			expect((yield* discoverTemplates(root).pipe(Effect.flip)).message).toContain(
				'invalid organization handle: norbital_bad'
			);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('refuses legacy tests/ directories and vitest.config.ts in templates', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { root, directory } = yield* fixture;
			yield* fs.makeDirectory(path.join(directory, 'tests'));
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain(
				'legacy tests/ directory'
			);
			yield* fs.remove(path.join(directory, 'tests'), { recursive: true });
			yield* fs.writeFileString(path.join(directory, 'vitest.config.ts'), 'export default {};');
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain(
				'legacy vitest.config.ts'
			);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('derives catalogue counts from source roles while preserving authored copy', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { root, directory } = yield* fixture;
			for (const file of [
				'src/data/model/agreements/+model.ts',
				'src/data/model/agreements/fees/+model.ts',
				'src/data/model/helpers.ts',
				'src/data/model/fees/README.md',
				'src/app/service/+app.ts',
				'src/app/service/+agreements.page.svelte',
				'src/automation/+fee_review.automation.ts'
			]) {
				yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true });
				yield* fs.writeFileString(path.join(directory, file), '');
			}
			expect(yield* actualCounts(directory)).toEqual({ models: 2, apps: 1, automations: 1 });
			yield* templateMetadata(directory);
			const updated = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
				yield* fs.readFileString(path.join(directory, 'norbital.template.json'))
			);
			expect(updated).toEqual({ ...metadata, counts: { models: 2, apps: 1, automations: 1 } });
			yield* checkTemplates(root);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		"a changed count changes its digits alone: every other byte stays as the repository's formatter left it",
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const { directory } = yield* fixture;
				const file = path.join(directory, 'norbital.template.json');
				// as a formatter leaves it: a short list on one line, which a whole rewrite would spread over four
				const authored = (models: number) =>
					`{\n\t"schema_version": 1,\n\t"key": "norbital-fixture",\n\t"name": "Fixture",\n\t"industry": "Operations",\n\t"description": "Fixture workspace",\n\t"visibility": "public",\n\t"counts": {\n\t\t"models": ${models},\n\t\t"apps": 0,\n\t\t"automations": 0\n\t},\n\t"tags": ["Field", "Finance"]\n}\n`;
				yield* fs.writeFileString(file, authored(12));
				yield* fs.makeDirectory(path.join(directory, 'src/data/model/agreements'), {
					recursive: true
				});
				yield* fs.writeFileString(path.join(directory, 'src/data/model/agreements/+model.ts'), '');
				yield* templateMetadata(directory);
				expect(yield* fs.readFileString(file)).toBe(authored(1));
				// a file that names no counts yet gains them
				const { counts: _, ...uncounted } = metadata;
				yield* fs.writeFileString(file, JSON.stringify(uncounted));
				yield* templateMetadata(directory);
				expect(
					yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
						yield* fs.readFileString(file)
					)
				).toEqual({ ...uncounted, counts: { models: 1, apps: 0, automations: 0 } });
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('requires an exact first-party pin, a committed bun.lock and no .npmrc', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { root, directory } = yield* fixture;
			yield* checkTemplates(root);
			yield* fs.writeFileString(path.join(directory, '.npmrc'), '');
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain(
				'.npmrc has no place'
			);
			yield* fs.remove(path.join(directory, '.npmrc'));
			yield* fs.remove(path.join(directory, 'bun.lock'));
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain('missing bun.lock');
			yield* fs.writeFileString(
				path.join(directory, 'package.json'),
				JSON.stringify({
					private: true,
					scripts: { build: 'fuselage build', verify: 'fuselage verify' },
					dependencies: { '@norbital-ai/fuselage': '^0.0.1' }
				})
			);
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain('exact version');
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('refuses source imports outside the template and misplaced committed migrations', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { root, directory } = yield* fixture;
			yield* fs.makeDirectory(path.join(directory, 'src'));
			yield* fs.writeFileString(
				path.join(directory, 'src/foreign.ts'),
				"import data from '../../seed_bank/private.json';"
			);
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toContain('seed_bank');
			yield* fs.remove(path.join(directory, 'src/foreign.ts'));
			yield* fs.makeDirectory(path.join(directory, '.norbital/migrations'), { recursive: true });
			expect((yield* checkTemplates(root).pipe(Effect.flip)).message).toBe(
				'fixture: committed migrations belong in migrations/, beside src/'
			);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('runs a sibling on another Fuselage release through its own toolchain, unread', () =>
		Effect.gen(function* () {
			const { root } = yield* fixture;
			// another release's manifest shape: this CLI's schema cannot decode it, and never tries
			yield* template(
				root,
				'older',
				{ schemaVersion: 1, key: 'norbital-older', counts: { models: 0 } },
				'0.0.0'
			);
			const delegated: Array<readonly [string, readonly string[]]> = [];
			const delegate = (sibling: { slug: string }, args: readonly string[]) =>
				Effect.sync(() => {
					delegated.push([sibling.slug, args]);
					return '';
				});
			expect(
				(yield* discoverTemplates(root)).map(({ handle, fuselage }) => [handle, fuselage])
			).toEqual([
				['norbital-fixture', expect.any(String)],
				['norbital-older', '0.0.0']
			]);
			yield* checkTemplates(root, 'fixture', delegate);
			expect(delegated).toEqual([]);
			yield* checkTemplates(root, undefined, delegate);
			yield* lockTemplates({ root, filter: 'older', check: true }, delegate);
			yield* publishTemplates({ root, out: 'out', filter: 'norbital-older' }, delegate);
			expect(delegated).toEqual([
				['older', ['check']],
				['older', ['lock', '--check']],
				['older', ['publish', `--out=${root}/out`]]
			]);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'fails on a repo root bunfig.toml that drifts from FIRST_PARTY_BUNFIG, and writes it',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-template-bunfig-' });
				yield* template(root, 'older', { key: 'norbital-older' }, '0.0.0');
				const delegate = () => Effect.succeed('');
				const file = path.join(root, 'bunfig.toml');
				yield* fs.writeFileString(
					file,
					FIRST_PARTY_BUNFIG.replace('"@norbital-ai/host-api", ', '')
				);
				expect(
					(yield* lockTemplates({ root, check: true }, delegate).pipe(Effect.flip)).message
				).toContain('repo root: bunfig.toml differs from FIRST_PARTY_BUNFIG');
				// a filtered run is a delegated release's: it leaves the root alone
				yield* lockTemplates({ root, filter: 'older', check: true }, delegate);
				yield* lockTemplates({ root, check: false }, delegate);
				expect(yield* fs.readFileString(file)).toBe(FIRST_PARTY_BUNFIG);
				yield* lockTemplates({ root, check: true }, delegate);
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live(
		'runs a delegated release with the repo root registry configuration and environment',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const { root } = yield* fixture;
				yield* fs.writeFileString(
					path.join(root, '.npmrc'),
					'@norbital-ai:registry=https://example.test\n'
				);
				yield* fs.writeFileString(path.join(root, 'bunfig.toml'), '[install]\n');
				const sibling = (yield* discoverTemplates(root))[0];
				if (sibling === undefined) throw new Error('fixture template missing');
				const calls: Array<{
					command: string;
					npmrc: string;
					bunfig: string;
					extendEnv?: boolean;
				}> = [];
				yield* delegateTemplate(sibling, ['lock', '--check'], (command, _args, options) =>
					Effect.gen(function* () {
						if (options?.cwd === undefined) throw new Error('fixture execution cwd missing');
						const read = (file: string) =>
							fs
								.readFileString(path.join(options.cwd ?? '', file))
								.pipe(Effect.orElseSucceed(() => ''));
						calls.push({
							command,
							npmrc: yield* read('.npmrc'),
							bunfig: yield* read('bunfig.toml'),
							...(options.extendEnv === undefined ? {} : { extendEnv: options.extendEnv })
						});
						return '';
					})
				);
				expect(calls.at(-1)).toEqual({
					command: path.join(sibling.directory, 'node_modules', '.bin', 'fuselage'),
					npmrc: '@norbital-ai:registry=https://example.test\n',
					bunfig: '[install]\n',
					extendEnv: true
				});
			}).pipe(Effect.provide(BunServices.layer))
	);
	it.live('resolves a lockfile from the committed one without its first-party entries', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { root, directory } = yield* fixture;
			yield* fs.writeFileString(
				path.join(directory, 'bun.lock'),
				bunLock({
					'@norbital-ai/fuselage': ['@norbital-ai/fuselage@0.0.1', '', {}, 'sha512-old'],
					effect: ['effect@4.0.0', '', {}, 'sha512-e']
				})
			);
			const template = (yield* discoverTemplates(root))[0];
			if (template === undefined) throw new Error('fixture template missing');
			const resolved = yield* resolveLockfile(template, (command, args, options) =>
				Effect.gen(function* () {
					expect(command).toBe('bun');
					expect(args).toEqual(expect.arrayContaining(['install', '--lockfile-only']));
					if (options?.cwd === undefined) throw new Error('fixture execution cwd missing');
					const handed = yield* fs.readFileString(path.join(options.cwd, 'bun.lock'));
					expect(handed).not.toContain('sha512-old');
					expect(handed).toContain('sha512-e');
					return '';
				})
			);
			expect(resolved).not.toContain('sha512-old');
		}).pipe(Effect.provide(BunServices.layer))
	);
});
it.effect(
	'holds a lockfile to its first-party entries and specifiers, not floated third-party versions',
	() =>
		Effect.gen(function* () {
			const lock = (ui: string, helpers: string) =>
				bunLock({
					'@norbital-ai/ui': ['@norbital-ai/ui@0.0.1', '', {}, ui],
					'@swc/helpers': [`@swc/helpers@${helpers}`, '', {}, `sha512-${helpers}`]
				});
			const held = yield* withoutThirdParty(lock('sha512-a', '0.5.23'));
			expect(yield* withoutThirdParty(lock('sha512-a', '0.5.24'))).toBe(held);
			expect(yield* withoutThirdParty(lock('sha512-b', '0.5.23'))).not.toBe(held);
			expect(
				yield* withoutThirdParty(lock('sha512-a', '0.5.23').replace('fixture', 'other'))
			).not.toBe(held);
		})
);

it.effect('names an exact peer the locked install resolves to another version', () =>
	Effect.gen(function* () {
		const lock = (effect: string) =>
			bunLock({
				'@norbital-ai/fuselage': [
					'@norbital-ai/fuselage@0.0.103',
					'',
					{ peerDependencies: { effect: '4.0.0-rc.112', svelte: '^5.0.0' } },
					'sha512-x'
				],
				effect: [`effect@${effect}`, '', {}, 'sha512-e']
			});
		expect(yield* unsatisfiedFirstPartyPeers(lock('4.0.0-rc.111'))).toEqual([
			'@norbital-ai/fuselage@0.0.103 needs effect@4.0.0-rc.112 but the install resolves effect@4.0.0-rc.111'
		]);
		expect(yield* unsatisfiedFirstPartyPeers(lock('4.0.0-rc.112'))).toEqual([]);
	})
);
