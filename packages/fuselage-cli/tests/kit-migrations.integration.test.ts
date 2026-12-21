// What every workspace a suite starts would repeat: its committed history verified, and that history remembered.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem } from 'effect';
import { canonical, checksum_of, sha256_hex } from '@norbital-ai/store';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { prepare_migrations } from '../src/compiler/migrations.ts';
import { CHECKPOINTS } from '../src/test/checkpoint.ts';
import { committedMigrations, rememberMigrations } from '../src/test/migrations.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';
import { manifest } from '../../fuselage/tests/engine-fixture.ts';

// a model of its own, so its history is this run's alone
const entry = `entry_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const initial: EngineManifest = {
	...manifest,
	models: {
		[entry]: {
			description: 'An entry',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		}
	},
	relationships: {},
	exposures: { [entry]: { outputs: { default: { [entry]: { fields: 'all' } } } } },
	policies: {}
};
const extended: EngineManifest = {
	...initial,
	models: {
		[entry]: {
			description: 'An entry',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, note: { kind: 'text', optional: true } }
		}
	}
};
const workspace = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const directory = yield* scratchPath(`kit-migrations-${randomUUID()}`);
	yield* fs.makeDirectory(directory, { recursive: true });
	return yield* Effect.acquireRelease(Effect.succeed(directory), (directory) =>
		fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie)
	);
});

describe('the kit’s migration histories', () => {
	it.live('verifies a committed history once per content, and again once it changes', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const directory = yield* workspace;
				const migrations = join(directory, 'migrations');
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				const first = yield* committedMigrations(migrations);
				expect(yield* committedMigrations(migrations)).toBe(first);
				yield* prepare_migrations(directory, extended, { kind: 'generate' });
				expect((yield* committedMigrations(migrations)).files).toHaveLength(first.files.length + 1);
			})
		).pipe(Effect.provide(NodeServices.layer))
	);

	it.live('remembers a ledger’s history once per process', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* workspace;
				yield* prepare_migrations(directory, initial, { kind: 'generate' });
				const bundle = yield* committedMigrations(join(directory, 'migrations'));
				const ledger = bundle.files.map((file) => ({
					name: file.name,
					checksum: checksum_of(file)
				}));
				const kept = join(CHECKPOINTS, 'migrations', `${sha256_hex(canonical(ledger))}.json`);
				yield* rememberMigrations(bundle);
				expect(yield* fs.exists(kept)).toBe(true);
				yield* fs.remove(kept);
				yield* rememberMigrations(bundle, ledger);
				expect(yield* fs.exists(kept)).toBe(false);
			})
		).pipe(Effect.provide(NodeServices.layer))
	);
});
