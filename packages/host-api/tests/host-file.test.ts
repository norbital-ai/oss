// `load_host`: a host file that throws while loading names its own failure, not a missing default export.
import { describe, expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect, Exit, FileSystem, Path } from 'effect';
import { host_module, load_host } from '../src/node/host-file.ts';
import { type Facilities, off } from '../src/index.ts';

const facilities = (): Facilities => ({
	storage: {
		database: {
			read: async () => [],
			write: async () => ({ rows: [], affected: 0 }),
			transaction: async () => []
		},
		files: {
			put: async (bytes, meta) => ({
				key: 'file',
				bytes: bytes.length,
				mime: meta.mime,
				sha256: 'hash'
			}),
			get: async () => new Uint8Array([1]),
			url: async (key) => `https://files.example/${key}`,
			remove: async () => {},
			download: async () => ({
				key: 'file',
				name: 'file.txt',
				bytes: 1,
				mime: 'text/plain',
				sha256: 'hash'
			})
		}
	},
	logs: {
		runtime: { write: () => {}, query: async () => [] },
		audit: {
			mode: 'disabled',
			append: async () => {},
			query: async () => ({ rows: [], next: null }),
			detail: async () => null,
			pending: async () => ({ rows: [], next: null })
		}
	},
	transactional: {
		mail: { send: async () => ({ provider_id: 'sent' }) },
		sms: off,
		phone: off,
		push: off,
		challenge: off,
		fixed_codes: true
	},
	intelligence: { system1: off, system2: off, embed: off },
	ports: { webhooks: off, outbound: off },
	keys: { seal: async (bytes) => bytes, open: async (bytes) => bytes }
});

describe('host module boundary', () => {
	it('rejects empty groups and non-callable nested members while loading', () => {
		expect(() =>
			host_module({
				default: { storage: {}, logs: {}, transactional: {}, intelligence: {}, ports: {}, keys: {} }
			})
		).toThrow();
		const valid = facilities();
		expect(() =>
			host_module({
				default: {
					...valid,
					storage: { ...valid.storage, files: { ...valid.storage.files, get: 'not a callback' } }
				}
			})
		).toThrow();
	});

	it('retains callback receivers and validates their answers when called', async () => {
		const valid = facilities();
		const original: Facilities['storage']['files'] = {
			...valid.storage.files,
			async url(key) {
				expect(this).toBe(original);
				return `https://files.example/${key}`;
			}
		};
		const signal = new AbortController().signal;
		const loaded = host_module({
			default: { ...valid, storage: { ...valid.storage, files: original } }
		});
		expect(await loaded.facilities.storage.files.url('file', 60, signal)).toBe(
			'https://files.example/file'
		);
		const malformed = host_module({
			default: {
				...valid,
				storage: { ...valid.storage, files: { ...original, get: async () => 'not bytes' } }
			}
		});
		await expect(malformed.facilities.storage.files.get('file', 10, signal)).rejects.toThrow();
	});

	it('validates optional serving callbacks and ignores completion return values', async () => {
		const original = {
			convert: { targets: ['pdf'], convert: async () => 'not bytes' },
			async close() {
				expect(this).toBe(original);
				return 'host cleanup result';
			}
		};
		const loaded = host_module({ default: facilities(), serving: original });
		if (loaded.serving.convert === undefined || loaded.serving.close === undefined)
			throw new Error('Serving capabilities were lost');
		await expect(
			loaded.serving.convert.convert(
				{ markdown: '# Report' },
				'pdf',
				{},
				new AbortController().signal
			)
		).rejects.toThrow();
		expect(await loaded.serving.close()).toBeUndefined();
	});
});

describe('load_host', () => {
	it.live('reports why a host file failed to load, and a missing default export as such', () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem,
				path = yield* Path.Path;
			const dir = yield* fs.makeTempDirectoryScoped();
			const throwing = path.join(dir, 'throwing.host.mjs'),
				empty = path.join(dir, 'empty.host.mjs');
			yield* fs.writeFileString(throwing, "throw new Error('FUSELAGE_X is required');\n");
			yield* fs.writeFileString(empty, 'export default {};\n');
			const failure = (file: string) =>
				load_host(file).pipe(
					Effect.scoped,
					Effect.exit,
					Effect.map((exit) => (Exit.isFailure(exit) ? String(exit.cause) : 'loaded'))
				);
			const thrown = yield* failure(throwing);
			expect(thrown).toContain('could not load: FUSELAGE_X is required');
			expect(thrown).not.toContain('must default-export');
			expect(yield* failure(empty)).toContain('must default-export its Facilities');
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
	);
});
