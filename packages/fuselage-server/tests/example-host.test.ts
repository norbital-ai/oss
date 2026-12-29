// The example host accepts a local PGlite workspace with the optional model providers off.
import { describe, expect, it, vi } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, FileSystem, Path } from 'effect';
import { randomBytes } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { is_off } from '@norbital-ai/host-api';
import { load_host } from '@norbital-ai/host-api/node';

const example = fileURLToPath(new URL('../example/norbital.host.ts', import.meta.url));

describe('example/norbital.host.ts', () => {
	it.live(
		'loads a copied host file outside the package into a persistent localhost workspace',
		() =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem,
					path = yield* Path.Path;
				const dir = yield* fs.makeTempDirectoryScoped();
				const copied = path.join(dir, 'norbital.host.ts');
				yield* fs.copyFile(example, copied);
				for (const name of [
					'@norbital-ai/fuselage-server',
					'@norbital-ai/host-api',
					'@effect/platform-bun',
					'@effect/platform-node',
					'effect',
					'pg'
				]) {
					const target = path.join(dir, 'node_modules', name);
					yield* fs.makeDirectory(path.dirname(target), { recursive: true });
					symlinkSync(
						fileURLToPath(
							new URL(
								name === '@norbital-ai/fuselage-server' ? '../' : `../node_modules/${name}`,
								import.meta.url
							)
						),
						target,
						'dir'
					);
				}
				const saved = { ...process.env };
				yield* Effect.addFinalizer(() =>
					Effect.sync(() => {
						process.env = saved;
						vi.unstubAllGlobals();
					})
				);
				Object.assign(process.env, {
					FUSELAGE_PUBLIC_URL: 'http://localhost:3100',
					FUSELAGE_PGLITE_DIR: path.join(dir, 'db'),
					FUSELAGE_AUDIT_DIR: path.join(dir, 'audit'),
					FUSELAGE_MASTER_KEY: randomBytes(32).toString('hex'),
					FUSELAGE_FILES_PROVIDER: 'local',
					FUSELAGE_FILES_ENDPOINT: path.join(dir, 'files'),
					FUSELAGE_TRANSACTIONAL_EMAIL: 'log',
					FUSELAGE_CONVERT_PROVIDER: 'norbital',
					FUSELAGE_CONVERT_ENDPOINT: 'http://127.0.0.1:8090',
					FUSELAGE_CONVERT_CREDENTIAL: 'fixture'
				});
				// the server's own loading: the module's shape is validated and `serving.close` runs with the scope
				const { facilities, serving } = yield* load_host(copied);
				expect(is_off(facilities.intelligence.system2)).toBe(true);

				const ingest = serving.convert?.ingest;
				if (!ingest) return yield* Effect.fail(new Error('Missing document ingestion'));
				const requests: Request[] = [];
				vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
					requests.push(new Request(input, init));
					return Response.json({ error: 'unsupported', message: 'no parser' }, { status: 415 });
				});
				const meta = { name: 'scan.pdf', mime: 'application/pdf' };
				const bytes = new Uint8Array([0, 10, 254, 255]);
				const files = facilities.storage.files;
				const { key, sha256 } = yield* Effect.promise((signal) => files.put(bytes, meta, signal));
				const file = { ...meta, sha256, lane: 'test' };
				for (const source of [
					{ ...file, key },
					{ ...file, bytes }
				]) {
					const result = yield* Effect.tryPromise((signal) => ingest(source, {}, signal));
					expect(result).toEqual({ unsupported: 'no parser' });
				}
				yield* Effect.promise((signal) => files.remove(key, signal));
				const missing = yield* Effect.tryPromise((signal) =>
					ingest({ ...file, key }, {}, signal)
				).pipe(Effect.flip);
				expect(missing).toBeDefined();
				expect(requests).toHaveLength(2);
				for (const request of requests) {
					const url = new URL(request.url);
					expect(url.searchParams.get('lane')).toBe('test');
					expect(url.searchParams.has('key')).toBe(false);
					expect(new Uint8Array(yield* Effect.promise(() => request.arrayBuffer()))).toEqual(bytes);
				}

				const transform = serving.convert?.transform;
				if (!transform) return yield* Effect.fail(new Error('Missing file transforms'));
				const kept = yield* Effect.promise((signal) => files.put(bytes, meta, signal));
				const refused = yield* Effect.tryPromise({
					try: (signal) => transform([{ ...meta, sha256, key: kept.key }], { to: 'pdf' }, signal),
					catch: String
				}).pipe(Effect.flip);
				expect(refused).toContain('answered 415');
				const [asked, sent] = requests.slice(2);
				expect([asked?.method, sent?.method]).toEqual(['GET', 'PUT']);
				expect(
					new Uint8Array(
						yield* Effect.promise(async () => (await sent?.arrayBuffer()) ?? new ArrayBuffer())
					)
				).toEqual(bytes);
			}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
	);
});
