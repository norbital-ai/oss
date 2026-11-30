import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, layer } from '@effect/vitest';
import { Effect, FileSystem, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import {
	assertSha512Integrity,
	packedArchiveFilename,
	sha512Integrity
} from '../lib/package-archive.ts';
import {
	platformPackageKey,
	publicPackageDirectories,
	readManifest,
	readPublicPackageEntries
} from '../lib/package-release.ts';
import {
	Packument,
	PublishedVersion,
	resolvePublishedPackages,
	resolveWorkspacePackages
} from '../resolve-published-packages.ts';
import { PRODUCT_PACKAGES } from '../../packages/host-api/src/first-party.ts';
import { ScriptLive } from '../runtime.ts';
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const entries = [
	{
		name: '@norbital-ai/fuselage',
		version: '0.0.1',
		tarball: 'https://registry.example.test/fuselage-a.tgz',
		integrity: sha512Integrity(Buffer.from('fuselage archive'))
	},
	{
		name: '@norbital-ai/ui',
		version: '0.0.1',
		tarball: 'https://registry.example.test/ui-a.tgz',
		integrity: sha512Integrity(Buffer.from('ui archive'))
	}
] as const;
describe('published package identity', () => {
	it('emits and verifies exact sha512 SRI', () => {
		const bytes = Buffer.from('published archive bytes');
		const integrity = sha512Integrity(bytes);
		assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
		assert.doesNotThrow(() => assertSha512Integrity(bytes, integrity));
		assert.throws(
			() => assertSha512Integrity(Buffer.from('different archive bytes'), integrity),
			/does not match/
		);
	});
	it('keys package content while excluding provider-specific tarball URLs', () => {
		const original = platformPackageKey(entries);
		const moved = platformPackageKey(
			entries.map((entry) => ({
				...entry,
				tarball: entry.tarball.replace('registry.example.test', 'mirror.example.test')
			}))
		);
		const changed = platformPackageKey([
			{ ...entries[0], integrity: sha512Integrity(Buffer.from('replaced fuselage archive')) },
			entries[1]
		]);
		assert.equal(original, moved);
		assert.notEqual(original, changed);
	});
	it('is independent of entry ordering', () => {
		assert.equal(platformPackageKey(entries), platformPackageKey([...entries].reverse()));
	});
	it('reads a pack report after package lifecycle output', () => {
		const output = [
			'$ bun run build',
			'src -> build',
			JSON.stringify([{ filename: '/tmp/norbital-ai-fuselage-0.0.1.tgz' }], null, 2)
		].join('\n');
		assert.equal(packedArchiveFilename(output), '/tmp/norbital-ai-fuselage-0.0.1.tgz');
	});
	it('a selected packument version refuses missing dist.integrity', () => {
		const missing = { dist: { tarball: 'https://registry.invalid/package.tgz' } };
		assert.equal(Result.isFailure(Schema.decodeUnknownResult(PublishedVersion)(missing)), true);
		assert.equal(
			Result.isSuccess(
				Schema.decodeUnknownResult(PublishedVersion)({
					dist: { ...missing.dist, integrity: sha512Integrity(Buffer.from('archive')) }
				})
			),
			true
		);
		// Older unrelated versions need not carry the selected release's fields.
		assert.equal(
			Result.isSuccess(Schema.decodeUnknownResult(Packument)({ versions: { old: missing } })),
			true
		);
	});
});
layer(ScriptLive, { excludeTestServices: true })('release files and archives', (it) => {
	it.effect('boots before any workspace package has been built', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const directory = yield* fs.makeTempDirectoryScoped({
				prefix: 'norbital-package-manifest-test-'
			});
			const file = path.join(directory, 'package.json');
			yield* fs.writeFileString(file, '{"name":"@norbital-ai/example"}\n');
			assert.deepEqual(yield* readManifest(file), { name: '@norbital-ai/example' });
			yield* fs.writeFileString(file, '[]\n');
			const error = yield* Effect.flip(readManifest(file));
			assert.match(error.message, /is not a JSON object/);
		})
	);
	it.effect('fails on a public package outside FIRST_PARTY_PACKAGES or a renamed one', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'norbital-first-party-test-' });
			const manifest = (directory: string, fields: object) =>
				Effect.gen(function* () {
					yield* fs.makeDirectory(path.join(root, 'packages', directory), { recursive: true });
					yield* fs.writeFileString(
						path.join(root, 'packages', directory, 'package.json'),
						JSON.stringify({ version: '0.0.1', ...fields })
					);
				});
			yield* fs.writeFileString(path.join(root, 'package.json'), '{"version":"0.0.1"}');
			for (const directory of publicPackageDirectories)
				yield* manifest(directory, { name: `@norbital-ai/${directory}` });
			yield* manifest('internal', { name: '@norbital-ai/internal', private: true });
			assert.equal((yield* readPublicPackageEntries(root)).length, publicPackageDirectories.length);
			yield* manifest('extra', { name: '@norbital-ai/extra' });
			assert.match(
				(yield* Effect.flip(readPublicPackageEntries(root))).message,
				/packages\/extra is public but not in @norbital-ai\/host-api FIRST_PARTY_PACKAGES/
			);
			yield* fs.remove(path.join(root, 'packages', 'extra'), { recursive: true });
			yield* manifest('ui', { name: '@norbital-ai/renamed' });
			assert.match(
				(yield* Effect.flip(readPublicPackageEntries(root))).message,
				/Unexpected public package name in packages\/ui/
			);
		})
	);
	it.effect('keeps product packages on the release version and shared packages on their own', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'norbital-version-lines-test-' });
			const manifest = (directory: string, version: string, dependencies: object = {}) =>
				Effect.gen(function* () {
					yield* fs.makeDirectory(path.join(root, 'packages', directory), { recursive: true });
					yield* fs.writeFileString(
						path.join(root, 'packages', directory, 'package.json'),
						JSON.stringify({ name: `@norbital-ai/${directory}`, version, dependencies })
					);
				});
			const product = new Set<string>(PRODUCT_PACKAGES);
			yield* fs.writeFileString(path.join(root, 'package.json'), '{"version":"0.0.1"}');
			for (const directory of publicPackageDirectories)
				yield* manifest(
					directory,
					product.has(`@norbital-ai/${directory}`) ? '0.0.1' : '0.0.22',
					product.has(`@norbital-ai/${directory}`) ? { '@norbital-ai/ui': '0.0.22' } : {}
				);
			assert.deepEqual(
				(yield* readPublicPackageEntries(root)).map(({ version }) => version).sort(),
				publicPackageDirectories
					.map((directory) => (product.has(`@norbital-ai/${directory}`) ? '0.0.1' : '0.0.22'))
					.sort()
			);
			const [first] = PRODUCT_PACKAGES;
			const directory = first.slice('@norbital-ai/'.length);
			yield* manifest(directory, '0.0.1', { '@norbital-ai/ui': '0.0.21' });
			assert.match(
				(yield* Effect.flip(readPublicPackageEntries(root))).message,
				/dependencies\.@norbital-ai\/ui is 0\.0\.21; @norbital-ai\/ui is 0\.0\.22/
			);
			yield* manifest(directory, '0.0.22');
			assert.match(
				(yield* Effect.flip(readPublicPackageEntries(root))).message,
				/does not match the workspace release 0\.0\.1/
			);
		})
	);
	it.effect('refuses a registry version with missing integrity before requesting an archive', () =>
		Effect.gen(function* () {
			const locals = yield* readPublicPackageEntries(repositoryRoot);
			let archives = 0;
			const fetch: typeof globalThis.fetch = async (input) => {
				const url = String(input);
				if (url.endsWith('.tgz')) {
					archives += 1;
					return new Response('unsafe');
				}
				return Response.json({
					versions: Object.fromEntries(
						locals.map((local) => [
							local.version,
							{ dist: { tarball: 'https://other.invalid/archive.tgz' } }
						])
					)
				});
			};
			const failure = yield* Effect.flip(
				resolvePublishedPackages({
					registryUrl: 'https://registry.invalid/',
					token: Redacted.make('must-not-appear')
				}).pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, fetch)
				)
			);
			assert.match(failure.message, /dist.integrity/);
			assert.doesNotMatch(failure.message, /must-not-appear/);
			assert.equal(archives, 0);
		})
	);
});
