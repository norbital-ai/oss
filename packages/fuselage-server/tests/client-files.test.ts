// The release's own files over the real server: a stub release stands for the workspace's Fuselage (it answers nothing, so
// each request falls through to the files), and what the HTTP listener sends is the proof.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as BunHttpServer from '@effect/platform-bun/BunHttpServer';
import * as BunServices from '@effect/platform-bun/BunServices';
import { expect, it } from '@effect/vitest';
import { Context, Effect, FileSystem, Layer } from 'effect';
import * as HttpServer from 'effect/http/HttpServer';
import { HOST_API_VERSION, Unavailable } from '@norbital-ai/host-api';
import { draft_port, ServerLive } from '../src/server.ts';

const DOCUMENT = '<!doctype html><title>Stub</title>';
/** A host's facilities, none of which a file needs. */
const HOST = `const off = { _tag: 'Off' };
const none = async () => { throw new Error('a file needs no facility'); };
export default {
	storage: {
		database: { read: none, write: none, transaction: none },
		files: { put: none, get: none, url: none, remove: none, download: none }
	},
	logs: {
		runtime: { write: () => {}, query: none },
		audit: { mode: 'disabled', append: none, query: none, detail: none, pending: none }
	},
	transactional: {
		mail: { send: none }, sms: off, phone: off, push: off, challenge: off, fixed_codes: true
	},
	intelligence: { system1: off, system2: off, embed: off },
	ports: { webhooks: off, outbound: off },
	keys: { seal: none, open: none }
};`;
const RELEASE = `const done = async () => {};
export const HOST_API = {
	version: ${HOST_API_VERSION},
	contract: 'stub',
	cookies: { session: 's', preview: 'p' },
	cookie_site: () => '',
	needs_guest: async () => false,
	verify: done,
	describe: done,
	frame_policy: async () => "frame-ancestors 'self'",
	schema: { slice: done, destructive: done, carry: done },
	branch: async () => ({ schema: { migrate: done } }),
	links: async () => ({ port: {}, hook: async () => null, admin: async () => null, resume: done, close: done }),
	activate: async () => ({
		handle: async () => null, render: async () => null, wake: done, pulse: done, crons: async () => [], close: done
	})
};`;

/** The stub workspace served with `files` in its bundle; answers what the server sends at a path. */
const serve = (files: readonly string[]) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: 'client-files-' });
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		};
		write('norbital.host.ts', HOST);
		write('node_modules/@norbital-ai/fuselage/package.json', '{ "type": "module" }');
		write('node_modules/@norbital-ai/fuselage/build/host-api.js', RELEASE);
		write(
			'bundle/artifact.json',
			JSON.stringify({
				contract: 'stub',
				host_api: HOST_API_VERSION,
				handle: 'stub',
				name: 'Stub',
				schema: '',
				timers: '',
				client: { immutable: [], public_routes: [], has_embeds: false },
				hashes: { client: '' },
				hash: 'stub'
			})
		);
		write('bundle/client/index.html', DOCUMENT);
		for (const file of files) write(`bundle/${file}`, `the file ${file}`);
		const http = yield* Layer.build(BunHttpServer.layer({ hostname: '127.0.0.1', port: 0 }));
		yield* Layer.build(
			ServerLive({
				workspace: root,
				artifact: join(root, 'bundle'),
				host: '127.0.0.1',
				port: 0,
				trustProxy: [],
				httpServer: Layer.succeedContext(http),
				log: () => {}
			})
		);
		const origin = HttpServer.formatAddress(Context.get(http, HttpServer.HttpServer).address);
		return (path: string) =>
			Effect.promise(async () => {
				const response = await fetch(`${origin}${path}`);
				return { status: response.status, body: await response.text() };
			});
	});

it.live('serves a release its files and its document, and nothing named with a leading dot', () =>
	Effect.gen(function* () {
		const hidden = [
			'assets/.env',
			'assets/.git/config',
			'assets/media/.npmrc',
			'client/assets/.env',
			'client/.vite/manifest.json'
		];
		const at = yield* serve(['assets/media/logo.v2.txt', 'client/assets/shell.txt', ...hidden]);
		expect(yield* at('/assets/media/logo.v2.txt')).toEqual({
			status: 200,
			body: 'the file assets/media/logo.v2.txt'
		});
		expect(yield* at('/assets/shell.txt')).toEqual({
			status: 200,
			body: 'the file client/assets/shell.txt'
		});
		expect(yield* at('/app/sales')).toEqual({ status: 200, body: DOCUMENT });
		for (const path of [
			'/assets/.env',
			'/assets/%2eenv',
			'/assets/.git/config',
			'/assets/%2Egit%2Fconfig',
			'/assets/media/.npmrc',
			'/.vite/manifest.json',
			// one that is not there answers the same
			'/assets/.none',
			'/.well-known/none'
		])
			expect(yield* at(path), path).toEqual({ status: 404, body: '' });
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

it.live(
	'draft_port hides dotfiles, norbital.host.ts, and symlinks escaping the draft directory',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'draft-outside-' });
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'draft-root-' });
			const write = (base: string, path: string, text: string) => {
				mkdirSync(dirname(join(base, path)), { recursive: true });
				writeFileSync(join(base, path), text);
			};
			write(outside, 'secret.txt', 'outside-secret');
			write(root, 'src/+workspace.ts', 'export default {};');
			write(root, '.env', 'SECRET=1');
			write(root, '.env.local', 'SECRET=2');
			write(root, '.npmrc', '//registry/:_authToken=tok');
			write(root, 'src/.env', 'SECRET=3');
			write(root, 'norbital.host.ts', 'export default { secret: true };');
			symlinkSync(join(outside, 'secret.txt'), join(root, 'src/escape.ts'));
			symlinkSync(join(root, '.env'), join(root, 'src/env-link.ts'));
			symlinkSync(join(root, 'norbital.host.ts'), join(root, 'src/host-link.ts'));

			const port = draft_port(root);
			const files = yield* Effect.promise(() => port.files());
			expect(files).toEqual(['src/+workspace.ts']);
			expect(yield* Effect.promise(() => port.read('src/+workspace.ts'))).toBe(
				'export default {};'
			);
			for (const blocked of [
				'.env',
				'.env.local',
				'.npmrc',
				'src/.env',
				'norbital.host.ts',
				'src/escape.ts',
				'src/env-link.ts',
				'src/host-link.ts',
				'../secret.txt'
			])
				expect(yield* Effect.promise(() => port.read(blocked)), blocked).toBeNull();
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

it.live(
	'is_off(outbound) passes a rejecting fetch stub to links rather than globalThis.fetch',
	() =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: 'outbound-off-' });
			const write = (path: string, text: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), text);
			};
			let capturedFetch: typeof fetch | undefined;
			Reflect.set(globalThis, '__testCaptureOutboundFetch', (fn: typeof fetch) => {
				capturedFetch = fn;
			});
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					Reflect.deleteProperty(globalThis, '__testCaptureOutboundFetch');
				})
			);
			write('norbital.host.ts', HOST);
			write('node_modules/@norbital-ai/fuselage/package.json', '{ "type": "module" }');
			write(
				'node_modules/@norbital-ai/fuselage/build/host-api.js',
				RELEASE.replace(
					'links: async () => ({ port: {}, hook: async () => null, admin: async () => null, resume: done, close: done }),',
					'links: async (host) => { globalThis.__testCaptureOutboundFetch?.(host.fetch); return { port: {}, hook: async () => null, admin: async () => null, resume: done, close: done }; },'
				)
			);
			write(
				'bundle/artifact.json',
				JSON.stringify({
					contract: 'stub',
					host_api: HOST_API_VERSION,
					handle: 'stub',
					name: 'Stub',
					schema: '',
					timers: '',
					client: { immutable: [], public_routes: [], has_embeds: false },
					hashes: { client: '' },
					hash: 'stub'
				})
			);
			write('bundle/client/index.html', DOCUMENT);
			const http = yield* Layer.build(BunHttpServer.layer({ hostname: '127.0.0.1', port: 0 }));
			yield* Layer.build(
				ServerLive({
					workspace: root,
					artifact: join(root, 'bundle'),
					host: '127.0.0.1',
					port: 0,
					trustProxy: [],
					httpServer: Layer.succeedContext(http),
					log: () => {}
				})
			);
			const guarded = capturedFetch;
			if (guarded === undefined) throw new Error('expected fetch to be captured');
			expect(guarded).not.toBe(globalThis.fetch);
			const error = yield* Effect.promise(() =>
				guarded('https://example.com').then(
					() => null,
					(cause: unknown) => cause
				)
			);
			expect(error).toBeInstanceOf(Unavailable);
			if (!(error instanceof Unavailable)) throw new Error('expected Unavailable rejection');
			expect(error.facility).toBe('http');
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);
