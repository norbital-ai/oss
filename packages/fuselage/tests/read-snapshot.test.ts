// A live read and the snapshot it was taken at are one statement: one exchange with the database, on no reserved
// connection (`BunSqlDb` sends a batch of one without a transaction), however many reads the batch folds.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import type { Sql } from '@norbital-ai/host-api';
import { read } from '@norbital-ai/store';
import { catalog } from '../src/protocol/catalog.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { read_engine } from '../src/engine/query/engine.ts';
import { readSnapshot, ReadSnapshots, type ReadSnapshot } from '../src/engine/query/snapshot.ts';
import { bindings, manifest } from './query.fixture.ts';

const cat = catalog(manifest);
const row = (name: string) => ({ id: '0192e5b0-0000-7000-8000-000000000001', name });
/** An engine over a database that answers the folded parts of each statement, `reads` of them rows and the last the snapshot. */
const engine = (reads: number) => {
	const calls: (readonly Sql[])[] = [];
	return {
		calls,
		engine: read_engine({
			manifest,
			db: TenantDb.typed({
				read: (statements) =>
					Effect.sync(() => {
						calls.push(statements);
						return [
							{
								rows: [
									...Array.from({ length: reads }, (_, m) => ({
										m,
										j: JSON.stringify([row(`Account ${m}`)])
									})),
									{ m: reads, j: JSON.stringify([{ snapshot: '7:12:8,9' }]) }
								],
								affected: reads + 1
							}
						];
					}),
				write: () => Effect.die(new Error('a read writes nothing')),
				transaction: () => Effect.die(new Error('a read opens no transaction'))
			})
		})
	};
};

describe('a live read', () => {
	it.effect('sends one statement, answers the rows and keeps the snapshot of that statement', () =>
		Effect.gen(function* () {
			for (const names of [['Ana'], ['Ana', 'Ben', 'Chi']]) {
				const { calls, engine: reads } = engine(names.length);
				const batch = yield* Effect.forEach(names, (name) =>
					read(cat, 'accounts', { fields: ['name'], where: { name: { eq: name } }, limit: 5 })
				);
				const snapshots = new Map<string, ReadSnapshot>();
				const answers = yield* reads
					.run(batch, { as: 'workspace' }, bindings)
					.pipe(Effect.provideService(ReadSnapshots, snapshots));
				expect(calls.map((statements) => statements.length)).toEqual([1]);
				expect(calls[0]?.[0]?.text).toContain('pg_current_snapshot()');
				expect(answers).toMatchObject(names.map((_, m) => ({ rows: [row(`Account ${m}`)] })));
				expect([...snapshots]).toEqual(
					batch.map((ir) => [JSON.stringify(ir), readSnapshot('7:12:8,9')])
				);
			}
		})
	);
	it.effect('asks for no snapshot when nobody keeps it', () =>
		Effect.gen(function* () {
			const { calls, engine: reads } = engine(0);
			const ir = yield* read(cat, 'accounts', { fields: ['name'], limit: 5 });
			yield* Effect.result(reads.run([ir], { as: 'workspace' }, bindings));
			expect(calls.flat().map(({ text }) => text.includes('pg_current_snapshot'))).toEqual([false]);
		})
	);
});
