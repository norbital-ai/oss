import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as BunServices from '@effect/platform-bun/BunServices';
import { expect, it } from '@effect/vitest';
import { Effect, FileSystem } from 'effect';
import { client_page } from '../src/client.ts';

it.live(
	'client_page rejects symlinks escaping root and symlinks to dotfiles while serving normal files',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'client-page-outside-' });
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'client-page-bundle-' });
			const write = (root: string, path: string, text: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), text);
			};
			write(outside, 'secret.txt', 'host-secret');
			write(dir, 'client/index.html', '<!doctype html>');
			write(dir, 'client/app.js', 'console.log(1);');
			write(dir, 'assets/logo.txt', 'ok');
			write(dir, 'assets/.env', 'SECRET=1');
			symlinkSync(join(outside, 'secret.txt'), join(dir, 'assets/escape.txt'));
			symlinkSync(join(outside, 'secret.txt'), join(dir, 'client/escape.js'));
			symlinkSync(join(dir, 'assets/.env'), join(dir, 'assets/hidden-link.txt'));

			const normal = yield* client_page(dir, '/assets/logo.txt');
			expect(normal?.document).toBe(false);
			expect(normal?.file).toBe(join(dir, 'assets/logo.txt'));

			const clientFile = yield* client_page(dir, '/app.js');
			expect(clientFile?.document).toBe(false);
			expect(clientFile?.file).toBe(join(dir, 'client/app.js'));

			// Escaping symlinks and dotfile symlinks must never serve the target file; they fall back to the SPA document.
			for (const path of ['/assets/escape.txt', '/escape.js', '/assets/hidden-link.txt']) {
				const result = yield* client_page(dir, path);
				expect(result?.document, path).toBe(true);
				expect(result?.file, path).toBe(join(dir, 'client/index.html'));
			}

			// Dotfile paths directly still answer undefined (404).
			for (const path of ['/assets/.env', '/assets/%2eenv'])
				expect(yield* client_page(dir, path), path).toBeUndefined();
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);
