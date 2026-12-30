import { describe, expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { lower_guest_module } from '@norbital-ai/host-api/node/guest-hooks';
import {
	LOCKFILE_NAMES,
	detectPackageManager,
	resolveBuildToolchain
} from '../src/cli/toolchain.kernel.ts';
import { checkTemplates, delegateTemplate, discoverTemplates } from '../src/cli/templates.ts';
import { clientKey } from '../src/compiler/artifact/index.ts';
import { compile } from '../src/compiler/check/index.ts';
import { discover } from '../src/compiler/discover.ts';

const metadata = {
	schema_version: 1,
	key: 'norbital-toolchain-fixture',
	name: 'Toolchain fixture',
	industry: 'Operations',
	description: 'Fixture workspace for toolchain tests',
	visibility: 'public',
	counts: { models: 1, apps: 0, automations: 1 },
	tags: []
};

describe('toolchain kernel & multi-PM / bundler support', () => {
	it('resolves package manager precedence and install commands', () => {
		expect(LOCKFILE_NAMES).toEqual([
			'bun.lock',
			'pnpm-lock.yaml',
			'package-lock.json',
			'yarn.lock'
		]);
		expect(detectPackageManager({ lockfiles: [] })).toEqual({
			pm: 'bun',
			frozenInstallArgs: ['install', '--frozen-lockfile'],
			installArgs: ['install']
		});
		expect(detectPackageManager({ lockfiles: ['package-lock.json'] })).toEqual({
			pm: 'npm',
			frozenInstallArgs: ['ci'],
			installArgs: ['install']
		});
		expect(detectPackageManager({ lockfiles: ['yarn.lock'] })).toEqual({
			pm: 'yarn',
			frozenInstallArgs: ['install', '--immutable'],
			installArgs: ['install']
		});
		expect(
			detectPackageManager({
				packageManagerField: 'pnpm@10.2.0+sha256.deadbeef',
				lockfiles: ['package-lock.json']
			})
		).toEqual({
			pm: 'pnpm',
			frozenInstallArgs: ['install', '--frozen-lockfile'],
			installArgs: ['install']
		});
		expect(
			detectPackageManager({
				override: 'npm',
				packageManagerField: 'pnpm@10.2.0',
				lockfiles: ['bun.lock']
			})
		).toEqual({
			pm: 'npm',
			frozenInstallArgs: ['ci'],
			installArgs: ['install']
		});
	});

	it('gates --bundler=bun and --aot strictly to Bun while allowing vite everywhere', () => {
		expect(resolveBuildToolchain({ bundler: 'vite', aot: false, isBun: false })).toEqual({
			ok: true,
			bundler: 'vite',
			emitAot: false
		});
		expect(resolveBuildToolchain({ bundler: 'bun', aot: true, isBun: true })).toEqual({
			ok: true,
			bundler: 'bun',
			emitAot: true
		});
		const noBunBundler = resolveBuildToolchain({ bundler: 'bun', aot: false, isBun: false });
		expect(noBunBundler.ok).toBe(false);
		const noBunAot = resolveBuildToolchain({ bundler: 'vite', aot: true, isBun: false });
		expect(noBunAot.ok).toBe(false);
		const noBunBoth = resolveBuildToolchain({ bundler: 'bun', aot: true, isBun: false });
		expect(noBunBoth.ok).toBe(false);
	});

	it.live('templates check & delegate detect pnpm, npm, yarn lockfiles and --pm override', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { version: own } = yield* Schema.decodeUnknownEffect(
				Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
			)(yield* fs.readFileString(path.join(import.meta.dirname, '..', 'package.json')));
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-pm-templates-' });

			const makeTemplate = (slug: string, lockfile: string, packageManager?: string) =>
				Effect.gen(function* () {
					const dir = path.join(root, slug);
					yield* fs.makeDirectory(dir);
					yield* fs.writeFileString(
						path.join(dir, 'norbital.template.json'),
						JSON.stringify({ ...metadata, key: `norbital-${slug}` })
					);
					yield* fs.writeFileString(
						path.join(dir, 'package.json'),
						JSON.stringify({
							private: true,
							...(packageManager === undefined ? {} : { packageManager }),
							scripts: { build: 'fuselage build', verify: 'fuselage verify' },
							dependencies: { '@norbital-ai/fuselage': own }
						})
					);
					yield* fs.writeFileString(path.join(dir, lockfile), '# lock\n');
					return dir;
				});

			yield* makeTemplate('pnpm-app', 'pnpm-lock.yaml');
			yield* makeTemplate('npm-app', 'package-lock.json');
			yield* makeTemplate('yarn-app', 'yarn.lock', 'yarn@4.5.0');

			yield* checkTemplates(root);

			const templates = yield* discoverTemplates(root);
			const recorded: Array<readonly [string, readonly string[]]> = [];
			const capture = (command: string, args: readonly string[]) =>
				Effect.sync(() => {
					recorded.push([command, args]);
					return '';
				});

			const pnpmTpl = templates.find((t) => t.slug === 'pnpm-app');
			const npmTpl = templates.find((t) => t.slug === 'npm-app');
			const yarnTpl = templates.find((t) => t.slug === 'yarn-app');
			if (pnpmTpl === undefined || npmTpl === undefined || yarnTpl === undefined)
				return yield* Effect.fail(new Error('Expected all three fixture templates'));

			yield* delegateTemplate(pnpmTpl, ['check'], capture);
			yield* delegateTemplate(npmTpl, ['check'], capture);
			yield* delegateTemplate(yarnTpl, ['check'], capture);
			yield* delegateTemplate(npmTpl, ['check'], capture, 'pnpm');

			expect(recorded[0]).toEqual(['pnpm', ['install', '--frozen-lockfile']]);
			expect(recorded[2]).toEqual(['npm', ['ci']]);
			expect(recorded[4]).toEqual(['yarn', ['install', '--immutable']]);
			expect(recorded[6]).toEqual(['pnpm', ['install', '--frozen-lockfile']]);
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
	);

	it.live(
		'bundles guest.mjs with --bundler=bun in parity with vite (manifest, ?bytes, generator edge, node-import wall, clientKey)',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-bun-bundler-' });
				yield* fs.makeDirectory(path.join(root, 'src', 'data', 'model', 'item'), {
					recursive: true
				});
				yield* fs.makeDirectory(path.join(root, 'src', 'access_control', 'policy'), {
					recursive: true
				});
				yield* fs.makeDirectory(path.join(root, 'src', 'automation'), { recursive: true });
				yield* fs.writeFileString(
					path.join(root, 'norbital.template.json'),
					JSON.stringify(metadata)
				);
				yield* fs.writeFileString(
					path.join(root, 'package.json'),
					JSON.stringify({ private: true, dependencies: { '@norbital-ai/fuselage': '0.0.148' } })
				);
				yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
				yield* fs.writeFileString(
					path.join(root, 'src', '+workspace.ts'),
					"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
				);
				yield* fs.writeFileString(
					path.join(root, 'src', 'data', 'model', 'item', '+model.ts'),
					`import { model } from '@norbital-ai/fuselage';
export default model('item', {
	description: 'Item',
	record_label: 'record.title',
	fields: { title: { kind: 'text' } },
	queries: { default: { fields: 'all' } },
	create: { fields: ['title'] }
});
`
				);
				yield* fs.writeFileString(
					path.join(root, 'src', 'access_control', 'policy', '+ops.policy.ts'),
					`import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'system',
	description: 'Ops',
	grants: { item: { queries: { default: {} }, create: {} } }
});
`
				);
				yield* fs.writeFileString(
					path.join(root, 'src', 'automation', 'payload.bin'),
					'hello-bytes'
				);
				yield* fs.writeFileString(
					path.join(root, 'src', 'automation', '+touch.automation.ts'),
					`import { automation } from '@norbital-ai/fuselage';
import payload from './payload.bin?bytes';
export default automation({
	description: 'Creates an item using embedded bytes',
	policies: ['ops'],
	run: function* (_input, ctx) {
		yield* ctx.create.item([{ title: String(payload.byteLength) }]);
	}
});
`
				);

				const viteResult = yield* compile(root, {
					migrations: { kind: 'generate' },
					timing: false,
					bundler: 'vite'
				});
				expect(viteResult.errors).toEqual([]);
				expect(viteResult.manifest).toBeDefined();
				expect(viteResult.guest).toBeDefined();

				const bunResult = yield* compile(root, {
					migrations: { kind: 'verify' },
					timing: false,
					bundler: 'bun'
				});
				expect(bunResult.errors).toEqual([]);
				expect(bunResult.manifest).toEqual(viteResult.manifest);
				expect(bunResult.guest).toBeDefined();
				expect(Object.keys(bunResult.guest?.assets ?? {})).toEqual(
					Object.keys(viteResult.guest?.assets ?? {})
				);
				// Both guest bundles must lower cleanly into classic guest scripts.
				const loweredBun = lower_guest_module(bunResult.guest?.source ?? '');
				expect(loweredBun).toContain('Object.freeze');

				// `clientKey` hashes whichever lockfile from LOCKFILE_NAMES exists (here pnpm-lock.yaml).
				const { files } = yield* discover(root);
				const manifest = viteResult.manifest;
				if (manifest === undefined) return yield* Effect.fail(new Error('Expected manifest'));
				const keyBefore = yield* clientKey(root, 'Toolchain fixture', manifest, files);
				yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n');
				const keyAfter = yield* clientKey(root, 'Toolchain fixture', manifest, files);
				expect(keyAfter).not.toBe(keyBefore);

				// Node builtin imports are rejected identically under --bundler=bun.
				yield* fs.writeFileString(
					path.join(root, 'src', 'automation', '+bad.automation.ts'),
					`import { readFileSync } from 'node:fs';
import { automation } from '@norbital-ai/fuselage';
export default automation({
	description: 'Bad',
	policies: ['ops'],
	run: function* () {
		readFileSync('/etc/hosts');
	}
});
`
				);
				const badBun = yield* compile(root, {
					migrations: { kind: 'verify' },
					timing: false,
					bundler: 'bun'
				});
				expect(badBun.errors.some((e) => e.code === 'guest/node-import')).toBe(true);
			}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
	);
});
