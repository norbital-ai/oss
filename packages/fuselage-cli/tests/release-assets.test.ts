/// <reference types="node" />
// What a release holds of a workspace's `assets/`, and what its page dev server serves. The workspace declares no model and
// has no `migrations/`, so building it opens no database.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as BunServices from '@effect/platform-bun/BunServices';
import { expect, it } from '@effect/vitest';
import { Effect, FileSystem } from 'effect';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { asksHidden } from '../src/compiler/artifact/client.ts';
import { writeArtifact, writeSource } from '../src/compiler/artifact/index.ts';
import { check } from '../src/compiler/check/index.ts';
import { discover } from '../src/compiler/discover.ts';

/** Every file under `dir`, by its path there. */
const shipped = (dir: string): readonly string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
		.toSorted();
const HIDDEN = ['.env', '.git/config', 'media/.npmrc', '.aws/credentials', 'media/.cache/key'];
const SERVED = ['media/logo.txt', 'media/logo.v2.txt'];

it.live('a release holds no name of assets/ with a leading dot', () =>
	Effect.gen(function* () {
		const root = yield* scratchPath(`release-assets-${randomUUID()}`);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => rmSync(root, { recursive: true, force: true }))
		);
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		};
		write('package.json', '{ "name": "assets", "private": true, "type": "module" }');
		write(
			'src/+workspace.ts',
			"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
		);
		for (const file of [...HIDDEN, ...SERVED]) write(`assets/${file}`, `the file ${file}`);
		write('src/.env', 'KEY=1');
		symlinkSync(
			fileURLToPath(new URL('../../../node_modules', import.meta.url)),
			join(root, 'node_modules')
		);

		const {
			errors,
			manifest,
			guest,
			names = ''
		} = yield* check(root, { guest: true, timing: false });
		expect(errors).toEqual([]);
		if (manifest === undefined || guest === undefined) throw new Error('nothing was compiled');
		const { files } = yield* discover(root);
		const bundle = join(root, '.norbital/bundle'),
			source = join(root, '.norbital/source');
		yield* writeArtifact(root, { manifest, guest, names }, files, bundle);
		yield* writeSource(root, source);
		expect(shipped(join(bundle, 'assets'))).toEqual(SERVED);
		expect(shipped(join(source, 'assets'))).toEqual(SERVED);
		expect(shipped(join(bundle, 'workspace/src'))).toEqual(['+workspace.ts']);
		const client = shipped(join(bundle, 'client'));
		expect(client).toEqual(expect.arrayContaining(SERVED.map((file) => `assets/${file}`)));
		expect(client.filter((file) => /(^|\/)\./.test(file))).toEqual([]);
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

// A release's source is stored, and read by whoever edits the workspace.
it.effect('a release’s source holds no dotfile but the one its repository needs', () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: 'release-source-' });
		const source = join(root, '.norbital/source');
		const kept = [
			'.gitignore',
			'docs/README.md',
			'package.json',
			'src/+workspace.ts',
			'src/service/stock/.gitignore',
			'src/service/stock/+service.ts'
		];
		for (const file of [
			...kept,
			'.env',
			'.env.local',
			'.npmrc',
			'.netrc',
			'.pgpass',
			'.git/config',
			'.aws/credentials',
			'.ssh/id_ed25519',
			'.DS_Store',
			'src/.env',
			'src/service/stock/.env.production',
			'src/service/.aws/credentials',
			'docs/.npmrc',
			'node_modules/left/index.js'
		]) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), file);
		}
		yield* writeSource(root, source);
		expect(shipped(source)).toEqual(kept.toSorted());
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

it('the page dev server leaves a name with a leading dot to its host, its packages aside', () => {
	// the workspace itself may lie in such a folder
	const root = '/home/ada/.work/shop';
	for (const base of ['/', '/__fuselage/dev/shop/']) {
		const asks = (path: string) => asksHidden(root, base, `${base}${path}`);
		for (const file of HIDDEN)
			for (const path of [
				`assets/${file}`,
				`assets/${file.replaceAll('.', '%2e')}`,
				`assets/${file}?raw`,
				`@fs${root}/assets/${file}`,
				`@id/__x00__${root}/assets/${file}`
			])
				expect(asks(path), path).toBe(true);
		for (const path of [
			'',
			...SERVED.map((file) => `assets/${file}`),
			'src/app/sales/+orders.page.svelte?svelte&type=style',
			'@vite/client',
			'@id/virtual:fuselage-client',
			'node_modules/.vite/deps/svelte.js?v=1a2b',
			`@fs${root}/node_modules/.vite/deps/svelte.js`,
			'@fs/home/ada/.bun/install/cache/svelte/index.js'
		])
			expect(asks(path), path).toBe(false);
	}
});
