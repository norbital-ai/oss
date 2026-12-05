import { it } from '@effect/vitest';
import { HOST_API_VERSION } from '@norbital-ai/host-api';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, FileSystem, Path } from 'effect';
import { cpSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect } from 'vitest';
import {
	artifact_hash,
	CONTRACT,
	read_artifact,
	public_page_keys,
	type ArtifactJson
} from '../../fuselage/src/engine/artifact/read.ts';
import { Port, tree_hash } from '@norbital-ai/host-api';
import { read_lock, read_snapshot, sha256_hex, snapshot_of } from '@norbital-ai/store';
import { artifact_port, Pristine } from '@norbital-ai/host-api/node';
import { DOCS_DIR } from '../../fuselage/src/node/docs.ts';
import { prepare_migrations } from '../src/compiler/migrations.ts';
import { clientKey, pagesKey, writeSource } from '../src/compiler/artifact/index.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';
import { fingerprint, schema_slice } from '../../fuselage/src/engine/schema/plan.ts';
import { TestWorkspace } from '../src/test/index.ts';

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: {},
	automations: {},
	mcp: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};

it.effect('selects public SSR routes by audience, independently of portal chrome', () =>
	Effect.sync(() => {
		const app = {
			title: 'App',
			description: 'Example',
			icon: 'lucide:layout',
			pages: { home: { title: 'Home' } }
		};
		expect(
			public_page_keys({
				...manifest,
				apps: {
					internal: { ...app, pages: { home: { title: 'Home', portal: true } } },
					site: { ...app, audience: { public: ['visitors'] } },
					portal: { ...app, audience: 'external' },
					shared: { ...app, audience: 'all' },
					'kiosk/clock': { ...app, audience: 'external' },
					private: { ...app, shell: 'kiosk', policies: ['kiosk'] },
					clock: { ...app, shell: 'kiosk', audience: { public: ['kiosk'] } },
					account: { ...app, shell: 'kiosk', audience: 'external', policies: ['kiosk'] },
					common: { ...app, shell: 'kiosk', audience: 'all', policies: ['kiosk'] }
				}
			})
		).toEqual([
			'app/kiosk/clock/home',
			'app/portal/home',
			'app/shared/home',
			'app/site/home',
			'kiosk/account/home',
			'kiosk/clock/home',
			'kiosk/common/home'
		]);
	})
);

const publicManifest: EngineManifest = {
	...manifest,
	apps: {
		site: {
			title: 'Site',
			description: 'Example',
			icon: 'lucide:globe',
			audience: 'external',
			pages: { home: { title: 'Home' } }
		}
	}
};
/** Each manifest's generated migrations, prepared (and replay-verified) once for the whole file. */
const prepared = await Effect.runPromise(
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const generate = (m: EngineManifest) =>
			Effect.gen(function* () {
				const dir = yield* fs.makeTempDirectory({ prefix: 'fuselage-artifact-migrations-' });
				yield* prepare_migrations(dir, m, { kind: 'generate' });
				return join(dir, 'migrations');
			});
		return { plain: yield* generate(manifest), public: yield* generate(publicManifest) };
	}).pipe(Effect.provide(Pristine.layer), Effect.provide(NodeServices.layer))
);
afterAll(() => {
	for (const migrations of Object.values(prepared))
		rmSync(dirname(migrations), { recursive: true, force: true });
});
const publicFixture = Effect.fnUntraced(function* () {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-public-artifact-' });
	const text = `${JSON.stringify(publicManifest)}\n`;
	const source = 'export default {};';
	const pageSource =
		'export default { page: { "app/site/home": { body: () => ({ body: "<h1>Site</h1>", head: "", reads: {}, messages: {} }) } } };';
	yield* fs.makeDirectory(path.join(dir, 'client', 'assets'), { recursive: true });
	yield* fs.makeDirectory(path.join(dir, 'client', 'public', 'app', 'site', 'home'), {
		recursive: true
	});
	yield* fs.makeDirectory(path.join(dir, 'server', 'app', 'site'), { recursive: true });
	yield* fs.writeFileString(path.join(dir, 'manifest.json'), text);
	yield* fs.writeFileString(path.join(dir, 'guest.mjs'), source);
	cpSync(prepared.public, path.join(dir, 'migrations'), { recursive: true });
	yield* fs.writeFileString(path.join(dir, 'client', 'assets', 'site.js'), '/* public client */');
	yield* fs.writeFileString(path.join(dir, 'client', 'assets', 'site.css'), 'h1{color:orange}');
	yield* fs.writeFileString(
		path.join(dir, 'client', 'public', 'app', 'site', 'home', 'index.html'),
		'<!doctype html><div id="fuselage"><!--fuselage-public-body--></div>'
	);
	yield* fs.writeFileString(path.join(dir, 'server', 'app', 'site', 'home.mjs'), pageSource);
	const body: Omit<ArtifactJson, 'hash'> = {
		format: 1,
		contract: CONTRACT,
		host_api: HOST_API_VERSION,
		handle: 'norbital-public',
		name: 'Public fixture',
		schema: fingerprint(schema_slice(publicManifest)),
		client: { entry: '', css: [] },
		pages: {
			'app/site/home': {
				entry: 'assets/site.js',
				css: ['assets/site.css'],
				server: { file: 'server/app/site/home.mjs', sha256: sha256_hex(pageSource) }
			}
		},
		hashes: {
			manifest: sha256_hex(text),
			guest: sha256_hex(source),
			client: yield* tree_hash(path.join(dir, 'client')),
			server: yield* tree_hash(path.join(dir, 'server'))
		}
	};
	const save = Effect.fnUntraced(function* (value: Omit<ArtifactJson, 'hash'>) {
		yield* fs.writeFileString(
			path.join(dir, 'artifact.json'),
			JSON.stringify({ ...value, hash: yield* artifact_hash(dir, value) })
		);
	});
	yield* save(body);
	return { dir, body, pageSource, save };
});

it.live('verifies private public-page programs and refuses server-tree tampering', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const fixture = yield* publicFixture();
		const artifact = yield* read_artifact(fixture.dir);
		expect(artifact.pages['app/site/home']).toEqual({
			program: { source: fixture.pageSource },
			entry: 'assets/site.js',
			css: ['assets/site.css']
		});
		yield* fs.writeFileString(
			path.join(fixture.dir, 'server', 'app', 'site', 'home.mjs'),
			`${fixture.pageSource}\n// changed`
		);
		expect(yield* read_artifact(fixture.dir).pipe(Effect.flip)).toMatchObject({
			code: 'artifact_digest'
		});
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('a page that needs sign-in sends a signed-out document request to sign in, and back', () =>
	Effect.gen(function* () {
		const artifact = yield* read_artifact((yield* publicFixture()).dir);
		const res = yield* Effect.flatMap(TestWorkspace, (t) =>
			t.handle(new Request('https://acme.example/app/site/home?x=1', { redirect: 'manual' }))
		).pipe(
			Effect.provide(
				TestWorkspace.layer({ artifact, host: { public_url: 'https://acme.example' } })
			)
		);
		expect(res.status).toBe(303);
		expect(res.headers.get('location')).toBe(
			'https://acme.example/sign-in?next=%2Fapp%2Fsite%2Fhome%3Fx%3D1'
		);
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('a release its host admitted is checked again only for what runs in the cell', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const fixture = yield* publicFixture();
		yield* fs.writeFileString(
			path.join(fixture.dir, 'client', 'assets', 'site.js'),
			'/* changed */'
		);
		expect(yield* read_artifact(fixture.dir).pipe(Effect.flip)).toMatchObject({
			code: 'artifact_digest'
		});
		expect((yield* read_artifact(fixture.dir, 'executed')).pages['app/site/home']?.entry).toBe(
			'assets/site.js'
		);
		yield* fs.writeFileString(path.join(fixture.dir, 'guest.mjs'), '// changed');
		expect(yield* read_artifact(fixture.dir, 'executed').pipe(Effect.flip)).toMatchObject({
			code: 'artifact_digest'
		});
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('requires exact public routes and validates each program digest independently', () =>
	Effect.gen(function* () {
		const fixture = yield* publicFixture();
		yield* fixture.save({ ...fixture.body, pages: {} });
		expect(yield* read_artifact(fixture.dir).pipe(Effect.flip)).toMatchObject({
			code: 'artifact_digest'
		});
		yield* fixture.save({
			...fixture.body,
			pages: {
				'app/site/home': {
					entry: 'assets/site.js',
					css: ['assets/site.css'],
					server: { file: 'server/app/site/home.mjs', sha256: sha256_hex('different program') }
				}
			}
		});
		expect(yield* read_artifact(fixture.dir).pipe(Effect.flip)).toMatchObject({
			code: 'artifact_digest'
		});
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live(
	'refuses public page paths that escape the artifact; its host port refuses a symlink out of it',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const fixture = yield* publicFixture();
			yield* fixture.save({
				...fixture.body,
				pages: {
					'app/site/home': {
						entry: '../guest.mjs',
						css: [],
						server: { file: 'server/app/site/home.mjs', sha256: sha256_hex(fixture.pageSource) }
					}
				}
			});
			expect(yield* read_artifact(fixture.dir).pipe(Effect.flip)).toMatchObject({
				code: 'artifact_digest'
			});
			const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-public-outside-' });
			yield* fs.writeFileString(path.join(outside, 'page.mjs'), fixture.pageSource);
			yield* fs.remove(path.join(fixture.dir, 'server', 'app', 'site', 'home.mjs'));
			yield* fs.symlink(
				path.join(outside, 'page.mjs'),
				path.join(fixture.dir, 'server', 'app', 'site', 'home.mjs')
			);
			const release = artifact_port(fixture.dir, fileURLToPath(DOCS_DIR));
			expect(
				yield* Effect.flip(
					Port.attempt('artifact', (signal) => release.read('server/app/site/home.mjs', signal))
				)
			).toMatchObject({ kind: 'invalid', message: expect.stringContaining('has no path') });
		}).pipe(Effect.provide(NodeServices.layer))
);
it.live(
	'Studio release source retains authored tests and excludes generated builds',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-release-source-' });
			for (const [file, text] of Object.entries({
				'src/+workspace.ts': 'workspace',
				'src/notes.test.ts': 'colocated test',
				'tests/flows.test.ts': 'workflow test',
				'src/.DS_Store': 'finder',
				'node_modules/x/index.js': 'installed',
				'.norbital/bundle/manifest.json': 'built'
			})) {
				yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
				yield* fs.writeFileString(path.join(root, file), text);
			}
			// `fuselage build` writes the source under the workspace's own `.norbital/`
			const out = path.join(root, '.norbital', '.next', 'source');
			const digest = yield* writeSource(root, out);
			expect((yield* fs.readDirectory(out, { recursive: true })).toSorted()).toEqual([
				'src',
				'src/+workspace.ts',
				'src/notes.test.ts',
				'tests',
				'tests/flows.test.ts'
			]);
			expect(digest).toBe(yield* tree_hash(out));
		}).pipe(Effect.provide(NodeServices.layer))
);
it.live('artifact digests depend on bytes and sorted paths, never mtimes', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-artifact-hash-' });
		yield* fs.writeFileString(path.join(root, 'b'), 'second');
		yield* fs.writeFileString(path.join(root, 'a'), 'first');
		const hash = yield* tree_hash(root);
		expect(hash).toBe(sha256_hex(`a\0${sha256_hex('first')}\nb\0${sha256_hex('second')}`));
		yield* fs.utimes(
			path.join(root, 'a'),
			new Date('2000-01-01T00:00:00Z'),
			new Date('2020-01-01T00:00:00Z')
		);
		expect(yield* tree_hash(root)).toBe(hash);
		yield* fs.writeFileString(path.join(root, 'a'), 'changed');
		expect(yield* tree_hash(root)).not.toBe(hash);
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('reads lazily, decodes artifact files once and refuses a changed digest', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-artifact-read-' });
		const pending = read_artifact(dir);
		const text = `${JSON.stringify(manifest)}\n`;
		const source = 'export default {};';
		yield* fs.writeFileString(path.join(dir, 'manifest.json'), text);
		yield* fs.writeFileString(path.join(dir, 'guest.mjs'), source);
		cpSync(prepared.plain, path.join(dir, 'migrations'), { recursive: true });
		const body: Omit<ArtifactJson, 'hash'> = {
			format: 1,
			contract: CONTRACT,
			host_api: HOST_API_VERSION,
			handle: 'norbital-fixture',
			name: 'Fixture',
			schema: fingerprint(schema_slice(manifest)),
			client: { entry: '', css: [] },
			pages: {},
			hashes: {
				manifest: sha256_hex(text),
				guest: sha256_hex(source),
				client: yield* tree_hash(path.join(dir, 'client')),
				server: yield* tree_hash(path.join(dir, 'server'))
			}
		};
		const artifact: ArtifactJson = { ...body, hash: yield* artifact_hash(dir, body) };
		yield* fs.writeFileString(path.join(dir, 'artifact.json'), JSON.stringify(artifact));
		expect((yield* pending).manifest).toEqual(manifest);
		yield* fs.writeFileString(path.join(dir, 'guest.mjs'), `${source}\n// tampered`);
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({
			_tag: 'FuselageError',
			code: 'artifact_digest'
		});
		yield* fs.writeFileString(path.join(dir, 'artifact.json'), '{}');
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({ _tag: 'ManifestInvalid' });
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('refuses a different contract and validates the current contract schema', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path;
		const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-artifact-pinned-' });
		const text = `${JSON.stringify(manifest)}\n`,
			source = 'export default {};';
		yield* fs.writeFileString(path.join(dir, 'manifest.json'), text);
		yield* fs.writeFileString(path.join(dir, 'guest.mjs'), source);
		cpSync(prepared.plain, path.join(dir, 'migrations'), { recursive: true });
		const write = (contract: string) =>
			Effect.gen(function* () {
				const body: Omit<ArtifactJson, 'hash'> = {
					format: 1,
					contract,
					host_api: HOST_API_VERSION,
					handle: 'pinned',
					name: 'Pinned',
					// an older engine's system layer fingerprints the same manifest differently
					schema: sha256_hex('an older system layer'),
					client: { entry: '', css: [] },
					pages: {},
					hashes: {
						manifest: sha256_hex(text),
						guest: sha256_hex(source),
						client: yield* tree_hash(path.join(dir, 'client')),
						server: yield* tree_hash(path.join(dir, 'server'))
					}
				};
				yield* fs.writeFileString(
					path.join(dir, 'artifact.json'),
					JSON.stringify({ ...body, hash: yield* artifact_hash(dir, body) })
				);
			});
		const older = sha256_hex('@norbital-ai/fuselage@0.0.0-older');
		yield* write(older);
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({ code: 'contract' });
		yield* write(CONTRACT);
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({ code: 'schema_mismatch' });
		const snapshotPath = path.join(dir, 'migrations', 'snapshot.json');
		const lockPath = path.join(dir, 'migrations', 'migrations.lock.json');
		const { schema: snapshot } = yield* read_snapshot(yield* fs.readFileString(snapshotPath));
		const user = snapshot.tables['sys_user'];
		if (user === undefined) throw new Error('fixture has no sys_user');
		// The older system layer did not declare the user search index.
		const olderUser = { ...user };
		delete olderUser.search;
		const olderSnapshot = snapshot_of({
			...snapshot,
			tables: { ...snapshot.tables, sys_user: olderUser }
		});
		const lock = yield* read_lock(yield* fs.readFileString(lockPath));
		yield* fs.writeFileString(snapshotPath, olderSnapshot);
		yield* fs.writeFileString(
			lockPath,
			JSON.stringify({ ...lock, snapshot: sha256_hex(olderSnapshot) })
		);
		yield* write(older);
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({ code: 'contract' });
		yield* write(CONTRACT);
		expect(yield* read_artifact(dir).pipe(Effect.flip)).toMatchObject({ code: 'schema_moved' });
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('refuses obsolete native snapshot metadata without reading its bytes', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path;
		const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-untrusted-snapshot-' });
		const text = `${JSON.stringify(manifest)}\n`,
			source = 'export default {};',
			bytes = new Uint8Array([0, 1, 2, 3]);
		yield* fs.writeFileString(path.join(dir, 'manifest.json'), text);
		yield* fs.writeFileString(path.join(dir, 'guest.mjs'), source);
		cpSync(prepared.plain, path.join(dir, 'migrations'), { recursive: true });
		yield* fs.writeFile(path.join(dir, 'guest.snapshot'), bytes);
		const body: Omit<ArtifactJson, 'hash'> = {
			format: 1,
			contract: CONTRACT,
			host_api: HOST_API_VERSION,
			handle: 'untrusted',
			name: 'Untrusted snapshot',
			schema: fingerprint(schema_slice(manifest)),
			client: { entry: '', css: [] },
			pages: {},
			hashes: {
				manifest: sha256_hex(text),
				guest: sha256_hex(source),
				client: yield* tree_hash(path.join(dir, 'client')),
				server: yield* tree_hash(path.join(dir, 'server'))
			}
		};
		const artifact = {
			...body,
			hash: yield* artifact_hash(dir, body),
			snapshot: { key: 'obsolete', sha: sha256_hex(bytes) }
		};
		yield* fs.writeFileString(path.join(dir, 'artifact.json'), JSON.stringify(artifact));
		const controlled: FileSystem.FileSystem = {
			...fs,
			readFile: (file) =>
				file.endsWith('guest.snapshot')
					? Effect.die(new Error('native snapshot bytes must never be read'))
					: fs.readFile(file)
		};
		expect(
			yield* read_artifact(dir).pipe(
				Effect.provideService(FileSystem.FileSystem, controlled),
				Effect.flip
			)
		).toMatchObject({ _tag: 'ManifestInvalid' });
	}).pipe(Effect.provide(NodeServices.layer))
);

it.live('invalidates clientKey and pagesKey when Fuselage/UI versions or bun.lock change', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem,
			path = yield* Path.Path;
		const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-cache-key-' });
		const fuselagePkg = path.join(dir, 'node_modules', '@norbital-ai', 'fuselage', 'package.json');
		const uiPkg = path.join(dir, 'node_modules', '@norbital-ai', 'ui', 'package.json');
		const lockFile = path.join(dir, 'bun.lock');
		const pageFile = path.join(dir, 'src', 'app', 'site', 'home', '+page.svelte');
		yield* fs.makeDirectory(path.dirname(fuselagePkg), { recursive: true });
		yield* fs.makeDirectory(path.dirname(uiPkg), { recursive: true });
		yield* fs.makeDirectory(path.dirname(pageFile), { recursive: true });
		yield* fs.writeFileString(fuselagePkg, JSON.stringify({ name: '@norbital-ai/fuselage', version: '0.0.35' }));
		yield* fs.writeFileString(uiPkg, JSON.stringify({ name: '@norbital-ai/ui', version: '0.0.35' }));
		yield* fs.writeFileString(lockFile, 'lock-v1');
		yield* fs.writeFileString(pageFile, '<h1>Site</h1>');
		const sources = ['src/app/site/home/+page.svelte'];

		const k0 = yield* clientKey(dir, 'Cache test', publicManifest, []);
		const p0 = yield* pagesKey(dir, k0, sources);

		// Bump @norbital-ai/fuselage version -> invalidates clientKey and pagesKey
		yield* fs.writeFileString(fuselagePkg, JSON.stringify({ name: '@norbital-ai/fuselage', version: '0.0.36' }));
		const kFuselage = yield* clientKey(dir, 'Cache test', publicManifest, []);
		const pFuselage = yield* pagesKey(dir, kFuselage, sources);
		expect(kFuselage).not.toBe(k0);
		expect(pFuselage).not.toBe(p0);

		// Bump @norbital-ai/ui version -> invalidates clientKey and pagesKey
		yield* fs.writeFileString(uiPkg, JSON.stringify({ name: '@norbital-ai/ui', version: '0.0.36' }));
		const kUi = yield* clientKey(dir, 'Cache test', publicManifest, []);
		const pUi = yield* pagesKey(dir, kUi, sources);
		expect(kUi).not.toBe(kFuselage);
		expect(pUi).not.toBe(pFuselage);

		// Change bun.lock -> invalidates clientKey and pagesKey
		yield* fs.writeFileString(lockFile, 'lock-v2');
		const kLock = yield* clientKey(dir, 'Cache test', publicManifest, []);
		const pLock = yield* pagesKey(dir, kLock, sources);
		expect(kLock).not.toBe(kUi);
		expect(pLock).not.toBe(pUi);
	}).pipe(Effect.provide(NodeServices.layer))
);
