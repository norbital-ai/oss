// Native Bun.SQL adapter tests: 1-RTT configured auto-commit, prepared-statement cap destruction,
// PG OID normalization, `$n::jsonb` parameter adaptation, and SQLSTATE error mapping.
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import {
	BunSqlDb,
	bunDbError,
	bunParams,
	normalizeBunRows,
	type BunSqlExecutor,
	type BunSqlQueryHandle,
	type BunSqlReserved
} from '../src/node/db/bun-sql.ts';
import { PG_OID } from '../src/wire.ts';

const statement = { text: 'select 1', params: [] };
const makeHandle = (run: () => Promise<unknown>): BunSqlQueryHandle => {
	let started: Promise<unknown> | undefined;
	const exec = () => (started ??= run());
	return {
		then: (onfulfilled, onrejected) => exec().then(onfulfilled, onrejected),
		simple: () => exec()
	};
};

function fake() {
	const sent: string[] = [];
	const released: boolean[] = [];
	const unsafe = (text: string) =>
		makeHandle(async () => {
			sent.push(text);
			return Object.assign([], { count: 0 });
		});
	const reserved: BunSqlReserved = {
		unsafe,
		release: () => {
			released.push(false);
		},
		close: async () => {
			released.push(true);
		}
	};
	const pool: BunSqlExecutor = {
		unsafe,
		reserve: async () => reserved
	};
	return { pool, sent, released };
}

describe('BunSqlDb', () => {
	it.effect(
		'with configured sessions a lone write is one auto-commit statement; locked, dry-run and multi-statement work stays in a transaction',
		() =>
			Effect.gen(function* () {
				const f = fake();
				const db = BunSqlDb.make(f.pool, { sessionConfigured: true });
				yield* db.write(statement);
				expect(f.sent).toEqual(['select 1']);
				expect(f.released).toEqual([]);
				f.sent.length = 0;
				yield* db.write(statement, { advisory: ['k'] });
				expect(f.sent).toEqual([
					"begin;\nselect pg_advisory_xact_lock(hashtext('k'))",
					'select 1',
					'commit'
				]);
				f.sent.length = 0;
				yield* db.transaction({ statements: [statement, statement] });
				expect(f.sent).toEqual(['begin', 'select 1', 'select 1', 'commit']);
				f.sent.length = 0;
				yield* db.transaction({ statements: [statement], rollback: true });
				expect(f.sent).toEqual(['begin', 'select 1', 'rollback']);
				expect(f.released.every((destroyed) => !destroyed)).toBe(true);
			})
	);

	it.effect(
		'a connection that has prepared a thousand distinct parameterized statements is closed on release',
		() =>
			Effect.gen(function* () {
				const f = fake();
				const db = BunSqlDb.make(f.pool);
				yield* db.read([statement]);
				for (let n = 0; n < 1_000; n++) {
					yield* db.read([{ text: `select ${n} where $1::int = 1`, params: [1] }]);
				}
				expect(f.released.slice(0, 1_000).every((destroyed) => !destroyed)).toBe(true);
				expect(f.released[1_000]).toBe(true);
			})
	);

	it('normalizes PG OIDs (date, timestamp, timestamptz, bigint, arrays) and adapts $n::jsonb params', () => {
		const raw = Object.assign(
			[
				{
					d: new Date('2026-03-04T00:00:00.000Z'),
					ts: new Date('2026-03-04T12:34:56.000Z'),
					tz: new Date('2026-03-04T12:34:56.000Z'),
					small: 42n,
					huge: 9007199254740993n,
					dates: [new Date('2026-03-04T00:00:00.000Z')],
					bigs: [1n, 9007199254740993n]
				}
			],
			{
				count: 1,
				columns: [
					{ name: 'd', type: PG_OID.DATE },
					{ name: 'ts', type: PG_OID.TIMESTAMP },
					{ name: 'tz', type: PG_OID.TIMESTAMPTZ },
					{ name: 'small', type: PG_OID.INT8 },
					{ name: 'huge', type: PG_OID.INT8 },
					{ name: 'dates', type: PG_OID.DATE_ARRAY },
					{ name: 'bigs', type: PG_OID.INT8_ARRAY }
				]
			}
		);
		expect(normalizeBunRows(raw)).toEqual({
			rows: [
				{
					d: '2026-03-04',
					ts: '2026-03-04T12:34:56.000',
					tz: '2026-03-04T12:34:56.000Z',
					small: 42,
					huge: '9007199254740993',
					dates: ['2026-03-04'],
					bigs: [1, '9007199254740993']
				}
			],
			affected: 1
		});
		expect(
			bunParams('insert into t values ($1::jsonb, $2, $3::jsonb)', [
				'{"a":1}',
				'{"b":2}',
				'not-json'
			])
		).toEqual([{ a: 1 }, '{"b":2}', 'not-json']);
		expect(
			bunDbError(Object.assign(new Error('dup'), { errno: '23505', constraint: 'u_email' }))
		).toMatchObject({ _tag: 'DbError', sqlstate: '23505', constraint: 'u_email', message: 'dup' });
	});
});
