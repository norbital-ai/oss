import { expect, it } from '@effect/vitest';
import { Effect, Fiber, Result, Scheduler } from 'effect';
import { DbError, type Sql } from '@norbital-ai/host-api';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import { coalescing, read_composed } from '../src/engine/query/engine.ts';
import { composable } from '../src/engine/query/reader.ts';

const present = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};

const sql = (n: number): Sql => ({ text: 'SELECT $1 AS n', params: [n] });
const unused = () => Effect.die(new Error('unused'));
const macrotask = Effect.callback<void>((resume) => {
	const handle = setImmediate(() => resume(Effect.void));
	return Effect.sync(() => clearImmediate(handle));
});
const fixture = () => {
	const calls: (readonly Sql[])[] = [];
	const db = TenantDb.typed({
		read: (statements) =>
			Effect.sync(() => {
				calls.push(statements);
				return statements.map((s) => ({ rows: [{ n: present(s.params[0]) }], affected: 1 }));
			}),
		write: unused,
		transaction: unused
	});
	return { calls, db };
};

it.effect(
	'participant waves wait across native awaits and shrink when a participant finishes without reading',
	() =>
		Effect.gen(function* () {
			const { db, calls } = fixture(),
				reader = yield* coalescing(db, 3);
			const first = yield* reader.read([sql(1), sql(2)]).pipe(Effect.forkScoped);
			yield* macrotask;
			expect(calls).toEqual([]);
			const second = yield* reader.read([sql(3)]).pipe(Effect.forkScoped);
			yield* Effect.yieldNow;
			expect(calls).toEqual([]);
			yield* reader.done;
			const answers = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
				concurrency: 'unbounded'
			});
			expect(calls).toHaveLength(1);
			expect(calls[0]?.map((s) => s.params[0])).toEqual([1, 2, 3]);
			expect(answers.map((rs) => rs.map((r) => r.rows[0]?.['n']))).toEqual([[1, 2], [3]]);
			const next = yield* reader.read([sql(4)]).pipe(Effect.forkScoped);
			yield* Effect.yieldNow;
			expect(calls).toHaveLength(1);
			yield* reader.done;
			expect((yield* Fiber.join(next))[0]?.rows[0]?.['n']).toBe(4);
			expect(calls).toHaveLength(2);
			yield* reader.done;
			expect(reader.write).toBe(db.write);
			expect(reader.transaction).toBe(db.transaction);
		})
);

it.effect(
	'default scope gathers microtask-separated reads in one macrotask and isolates later waves and scopes',
	() =>
		Effect.gen(function* () {
			const { db, calls } = fixture(),
				first = yield* coalescing(db),
				second = yield* coalescing(db);
			expect(yield* first.read([])).toEqual([]);
			expect(calls).toEqual([]);
			const a = yield* first.read([sql(1)]).pipe(Effect.forkScoped);
			yield* Effect.promise(() => Promise.resolve());
			const b = yield* first.read([sql(2)]).pipe(Effect.forkScoped);
			expect(calls).toEqual([]);
			yield* Effect.all([Fiber.join(a), Fiber.join(b)], { concurrency: 'unbounded' });
			expect(calls).toHaveLength(1);
			yield* first.read([sql(3)]);
			yield* second.read([sql(4)]);
			expect(calls).toHaveLength(3);
			expect(calls.map((ss) => ss.map((s) => s.params[0]))).toEqual([[1, 2], [3], [4]]);
		}).pipe(Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler('sync')))
);

it.effect('a failed wave fails every waiter with the same error and a later wave can proceed', () =>
	Effect.gen(function* () {
		const failure = DbError.make('08006', 'database');
		let calls = 0;
		const db = TenantDb.typed({
			read: (statements) =>
				Effect.suspend(() =>
					++calls === 1
						? Effect.fail(failure)
						: Effect.succeed(statements.map(() => ({ rows: [], affected: 0 })))
				),
			write: unused,
			transaction: unused
		});
		const reader = yield* coalescing(db, 2);
		const outcomes = yield* Effect.all(
			[Effect.result(reader.read([sql(1)])), Effect.result(reader.read([sql(2)]))],
			{ concurrency: 'unbounded' }
		);
		for (const outcome of outcomes) {
			expect(Result.isFailure(outcome)).toBe(true);
			if (Result.isFailure(outcome)) expect(outcome.failure).toBe(failure);
		}
		yield* reader.done;
		expect(yield* reader.read([sql(3)])).toEqual([{ rows: [], affected: 0 }]);
		yield* reader.done;
		expect(calls).toBe(2);
	})
);

it.effect(
	'many participants keep distinct ordered answers across repeated waves and native await interleaving',
	() =>
		Effect.gen(function* () {
			const { db, calls } = fixture(),
				reader = yield* coalescing(db, 100);
			yield* Effect.forEach(
				Array.from({ length: 100 }, (_, i) => i),
				(participant) =>
					Effect.gen(function* () {
						for (let wave = 0; wave < 10; wave++) {
							for (let i = 0; i < participant % 3; i++) yield* Effect.yieldNow;
							const n = wave * 100 + participant;
							expect((yield* reader.read([sql(n)]))[0]?.rows[0]?.['n']).toBe(n);
						}
					}).pipe(Effect.ensuring(reader.done)),
				{ concurrency: 'unbounded' }
			);
			expect(calls).toHaveLength(10);
			expect(calls.every((batch) => batch.length === 100)).toBe(true);
		})
);

it.effect(
	'composed reads heavy with sub-selects cross once as several statements, answered in order',
	() =>
		Effect.gen(function* () {
			const heavy = `SELECT $1 AS n WHERE ${Array.from({ length: 400 }, () => '(SELECT true)').join(' AND ')}`;
			const calls: (readonly Sql[])[] = [];
			const db = TenantDb.typed({
				read: (statements) =>
					Effect.sync(() => {
						calls.push(statements);
						let m = 0;
						return statements.map((s) => ({
							rows: s.params.map((n) => ({ m: m++, j: JSON.stringify([{ n }]) })),
							affected: s.params.length
						}));
					}),
				write: unused,
				transaction: unused
			});
			const answers = yield* read_composed(
				db,
				[1, 2, 3, 4, 5].map((n) => composable({ text: heavy, params: [n] }))
			);
			expect(answers.map((r) => r.rows)).toEqual([1, 2, 3, 4, 5].map((n) => [{ n }]));
			expect(calls).toHaveLength(1);
			expect(calls[0]?.map((s) => s.params)).toEqual([[1, 2], [3, 4], [5]]);
			for (const { text } of calls[0] ?? [])
				expect(text.split('(SELECT ').length - 1).toBeLessThanOrEqual(LIMITS.statement.selects);
		})
);

it.effect(
	'a compiled read answers its rows, parsed once, over a reader that composes what it is sent',
	() =>
		Effect.gen(function* () {
			// PostgreSQL as both levels ask it: a statement alone answers its rows, a composed one a JSON array a member
			const order = { id: 'o1', lines: [{ id: 'l1' }] };
			const calls: (readonly Sql[])[] = [];
			const db = TenantDb.typed({
				read: (statements) =>
					Effect.sync(() => {
						calls.push(statements);
						return statements.map(({ text, params }) => {
							const members = text.split('\nUNION ALL\n');
							const rows = text.startsWith('SELECT 0 AS m')
								? members.map((member, m) => ({
										m,
										j: member.includes('string_agg')
											? JSON.stringify([order, null])
											: member.includes('AS n')
												? JSON.stringify([{ n: params[m] ?? null }])
												: JSON.stringify([{ j: JSON.stringify(order) }, { j: null }])
									}))
								: text.includes('AS n')
									? [{ n: params[0] ?? null }]
									: [{ j: JSON.stringify(order) }, { j: null }];
							return { rows, affected: rows.length };
						});
					}),
				write: unused,
				transaction: unused
			});
			const read = (n: number) => ({ text: 'SELECT r.j FROM r WHERE r.n = $1', params: [n] });
			const rows = [{ j: order }, { j: null }];
			const answered = (answers: readonly { readonly rows: readonly unknown[] }[]) =>
				answers.map((answer) => answer.rows);

			// a write's one read, alone in its wave, whether it may be folded or not
			const alone = yield* coalescing(db, 1);
			expect(answered(yield* read_composed(alone, [{ printed: composable(read(1)) }]))).toEqual([
				rows
			]);
			expect(answered(yield* read_composed(alone, [{ printed: read(1) }]))).toEqual([rows]);
			// two reads of one batch, folded before the reader has them
			expect(
				answered(
					yield* read_composed(alone, [
						{ printed: composable(read(1)) },
						{ printed: composable(read(2)) }
					])
				)
			).toEqual([rows, rows]);
			expect(calls.map((batch) => batch.length)).toEqual([1, 1, 1]);

			// one read beside another participant's, folded by the reader itself
			const shared = yield* coalescing(db, 2);
			const [mine, other] = yield* Effect.all(
				[
					read_composed(shared, [{ printed: composable(read(1)) }]),
					shared.read([composable(sql(7))])
				],
				{ concurrency: 'unbounded' }
			);
			expect(answered(mine)).toEqual([rows]);
			expect(answered(other)).toEqual([[{ n: 7 }]]);
			expect(calls).toHaveLength(4);
			expect(calls[3]).toHaveLength(1);
		})
);
