import { describe, expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { detectPackageManager } from '../src/cli/toolchain.kernel.ts';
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

describe('toolchain kernel & multi-PM support', () => {
	it('hands the package manager each install argument by itself', () => {
		const frozen = (lockfile: string) =>
			detectPackageManager({ lockfiles: [lockfile] }).frozenInstallArgs;
		expect(frozen('bun.lock')).toEqual(['install', '--frozen-lockfile']);
		expect(frozen('pnpm-lock.yaml')).toEqual(['install', '--frozen-lockfile']);
		expect(frozen('yarn.lock')).toEqual(['install', '--immutable']);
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
		'bundles the guest with its ?bytes assets, refuses a node import, and keys the client by any lockfile',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-guest-bundle-' });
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

				const built = yield* compile(root, { migrations: { kind: 'generate' }, timing: false });
				expect(built.errors).toEqual([]);
				expect(
					Object.values(built.guest?.assets ?? {}).map((bytes) => new TextDecoder().decode(bytes))
				).toEqual(['hello-bytes']);

				// `clientKey` hashes whichever lockfile from LOCKFILE_NAMES exists (here pnpm-lock.yaml).
				const { files } = yield* discover(root);
				const manifest = built.manifest;
				if (manifest === undefined) return yield* Effect.fail(new Error('Expected manifest'));
				const keyBefore = yield* clientKey(root, 'Toolchain fixture', manifest, files);
				yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n');
				const keyAfter = yield* clientKey(root, 'Toolchain fixture', manifest, files);
				expect(keyAfter).not.toBe(keyBefore);

				// guest code runs in the isolate, which has no node modules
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
				const bad = yield* compile(root, { migrations: { kind: 'verify' }, timing: false });
				expect(bad.errors.some((e) => e.code === 'guest/node-import')).toBe(true);
			}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
	);
});
