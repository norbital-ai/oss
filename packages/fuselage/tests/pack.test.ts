import { expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Result, Stream } from 'effect';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import { join } from 'node:path';
import type { Sql } from '@norbital-ai/host-api';
import { decode_identity, read_pack, read_pack_source } from '../src/engine/write/pack.ts';
import { restorer, restore_source } from '../src/engine/write/seed.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { PgliteDb } from '@norbital-ai/host-api/node';
import { TestDb } from '../../fuselage-cli/src/test/database.ts';

it.effect('a malformed rows line fails the pack read as a seed decode', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const dir = yield* fs.makeTempDirectoryScoped();
			yield* fs.makeDirectory(join(dir, 'rows'));
			yield* fs.writeFileString(
				join(dir, 'pack.json'),
				JSON.stringify({
					format: 1,
					name: 'base',
					hash: 'hash',
					start: [],
					rows: { orders: 1 },
					assets: []
				})
			);
			yield* fs.writeFileString(join(dir, 'rows', 'orders.jsonl'), '{\n');
			expect(yield* Effect.flip(read_pack(dir))).toMatchObject({ code: 'seed_decode' });
		})
	).pipe(Effect.provide(BunFileSystem.layer), Effect.provide(BunPath.layer))
);

it.effect(
	'chunked resumes jump to the nearest line checkpoint instead of rescanning from byte 0',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const realFs = yield* FileSystem.FileSystem;
				const dir = yield* realFs.makeTempDirectoryScoped();
				yield* realFs.makeDirectory(join(dir, 'rows'));
				const total = 300;
				const lines = Array.from({ length: total }, (_, i) =>
					JSON.stringify({ id: `row-${i}`, n: i })
				);
				yield* realFs.writeFileString(
					join(dir, 'pack.json'),
					JSON.stringify({
						format: 1,
						name: 'base',
						hash: 'hash',
						start: [],
						rows: { items: total },
						assets: []
					})
				);
				yield* realFs.writeFileString(join(dir, 'rows', 'items.jsonl'), `${lines.join('\n')}\n`);

				const scanStarts: number[] = [];
				const trackedFs = Layer.succeed(FileSystem.FileSystem, {
					...realFs,
					readFile: (path) =>
						realFs.readFile(path).pipe(
							Effect.map((bytes) => {
								if (!path.endsWith('items.jsonl')) return bytes;
								const orig = bytes.indexOf.bind(bytes);
								Object.defineProperty(bytes, 'indexOf', {
									value: (search: number, fromIndex = 0) => {
										scanStarts.push(fromIndex);
										return orig(search, fromIndex);
									}
								});
								return bytes;
							})
						)
				});

				const source = yield* read_pack_source(dir).pipe(Effect.provide(trackedFs));
				// Simulate a chunk overflow at row 200 (after Stream chunkSize 64 buffered past row 200)
				const firstChunk = yield* Stream.runCollect(Stream.take(source.rows('items', 0), 200));
				expect(Array.from(firstChunk).map((r) => r['n'])).toEqual(
					Array.from({ length: 200 }, (_, i) => i)
				);

				const beforeResume = scanStarts.length;
				const secondChunk = yield* Stream.runCollect(source.rows('items', 200));
				expect(Array.from(secondChunk).map((r) => r['n'])).toEqual(
					Array.from({ length: 100 }, (_, i) => i + 200)
				);

				const resumeStarts = scanStarts.slice(beforeResume);
				expect(resumeStarts.length).toBeGreaterThan(0);
				// Line 192's byte offset is well past 0; resume must NEVER restart from byte 0
				expect(resumeStarts[0]).toBeGreaterThan(0);
				expect(resumeStarts).not.toContain(0);
			})
		).pipe(Effect.provide(BunFileSystem.layer), Effect.provide(BunPath.layer))
);

it.effect(
	'rejects invalid model names, prototype-polluted model keys, and unsafe asset paths',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const dir = yield* fs.makeTempDirectoryScoped();
				yield* fs.makeDirectory(join(dir, 'rows'));

				// 1. Unsafe asset paths rejected by PackSchema
				for (const badPath of [
					'',
					'/etc/passwd',
					'../secret',
					'assets/../secret',
					'./a.jpg',
					'a//b.jpg',
					'a\\b.jpg',
					'a\0b.jpg'
				]) {
					yield* fs.writeFileString(
						join(dir, 'pack.json'),
						JSON.stringify({
							format: 1,
							name: 'base',
							hash: 'hash',
							start: [],
							rows: {},
							assets: [
								{ path: badPath, sha256: 'a'.repeat(64), bytes: 1, content_type: 'text/plain' }
							]
						})
					);
					expect(yield* Effect.flip(read_pack_source(dir)), badPath).toMatchObject({
						code: 'seed_decode'
					});
				}

				// 2. Valid pack.json, but bad model name in rows() and bad path in asset() are refused
				yield* fs.writeFileString(
					join(dir, 'pack.json'),
					JSON.stringify({
						format: 1,
						name: 'base',
						hash: 'hash',
						start: [],
						rows: { '../escape': 1, BadModel: 1 },
						assets: []
					})
				);
				const source = yield* read_pack_source(dir);
				for (const badModel of ['../escape', 'BadModel', 'toString', '']) {
					expect(
						yield* Effect.flip(Stream.runCollect(source.rows(badModel, 0))),
						badModel
					).toMatchObject({
						code: 'seed_decode'
					});
				}
				for (const badPath of ['', '/abs', '../up', 'a/../b', 'a\\b', 'a\0b', './dot']) {
					expect(yield* Effect.flip(source.asset(badPath)), badPath).toMatchObject({
						code: 'seed_decode'
					});
				}

				// 3. decode_identity uses Object.hasOwn so Object.prototype keys are refused as unknown models
				const stubManifest = { models: {}, policies: {}, integrations: {} };
				for (const protoKey of ['toString', 'constructor', 'valueOf']) {
					expect(() => decode_identity(stubManifest, { [protoKey]: [] })).toThrow(
						new RegExp(`unknown model '${protoKey}'`)
					);
				}
			})
		).pipe(Effect.provide(BunFileSystem.layer), Effect.provide(BunPath.layer))
);

it.effect(
	'restorer flushes WAL with synchronous_commit = on on final commit even when finish() has zero statements',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const manifest = Result.getOrThrow(
					decode_projected_manifest({
						workspace: { tz: 'UTC', locale: 'en' },
						models: {
							notes: {
								description: 'A note',
								record_label: 'record.body',
								fields: { body: { kind: 'text' } }
							}
						},
						relationships: {},
						exposures: { notes: { queries: { default: { notes: { fields: 'all' } } } } },
						integrations: {},
						policies: {},
						automations: {},
						apps: {},
						custom_fields: {},
						agent: { skills: {} }
					})
				);
				const pg = yield* TestDb.open(manifest);
				const rawDb = PgliteDb.make(pg);
				const baseDb = TenantDb.typed(rawDb);
				const txSql: (readonly string[])[] = [];
				const trackedDb = TenantDb.typed({
					...rawDb,
					transaction: (batch) => {
						txSql.push(batch.statements.map((s: Sql) => s.text));
						return rawDb.transaction(batch);
					}
				});
				const restore = yield* restorer(
					manifest,
					trackedDb,
					restore_source({
						notes: [{ id: '0199a000-0000-7000-8000-0000000000c1', body: 'durable' }]
					}),
					'2026-01-01T00:00:00Z'
				);
				while (yield* restore.step) {
					// drain
				}
				expect(txSql.length).toBe(2);
				// Chunk 1 runs with synchronous_commit = 'off'
				expect(txSql[0]?.[0]).toContain("set_config('synchronous_commit', 'off', true)");
				// Final commit barrier runs with synchronous_commit = 'on' and an XID-assigning flush
				expect(txSql[1]?.[0]).toContain("set_config('synchronous_commit', 'on', true)");
				expect(txSql[1]?.[0]).toContain('pg_current_xact_id()');
				expect(
					yield* baseDb.read([{ text: 'SELECT count(*)::int AS n FROM notes', params: [] }])
				).toMatchObject([{ rows: [{ n: 1 }] }]);
			})
		)
);
