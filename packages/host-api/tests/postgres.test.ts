// The native Postgres adapter over a fake pool of one connection: what it sends, and how it releases the connection.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { PostgresDb, type PgClient } from '../src/node/db/postgres.ts';

type Answer = Awaited<ReturnType<PgClient['query']>>;
const EMPTY: Answer = { rows: [], rowCount: 0 };
const statement = { text: 'select 1', params: [] };
/** A pool of one connection answering every query empty; what was sent and how it was released are recorded. */
function fake() {
	const sent: string[] = [],
		named: string[] = [],
		released: boolean[] = [];
	const client: PgClient = {
		query: (q) => {
			sent.push(q.text);
			if (q.name !== undefined) named.push(q.name);
			return Promise.resolve(EMPTY);
		},
		release: (destroy) => {
			released.push(destroy === true);
		}
	};
	return { pool: { connect: async () => client }, sent, named, released };
}

describe('PostgresDb', () => {
	it.effect(
		'with configured sessions a lone write is one auto-commit statement; locked, dry-run and many-statement work stays in a transaction',
		() =>
			Effect.gen(function* () {
				const f = fake();
				const db = PostgresDb.make(f.pool, { sessionConfigured: true });
				yield* db.write(statement);
				expect(f.sent).toEqual(['select 1']);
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
		'a connection that has prepared a thousand distinct statements is closed on release, freeing them on the server',
		() =>
			Effect.gen(function* () {
				const f = fake();
				const db = PostgresDb.make(f.pool, { sessionConfigured: true });
				// a statement without parameters is never prepared by name
				yield* db.read([statement]);
				for (let n = 0; n < 1_000; n++)
					yield* db.read([{ text: `select ${n} where $1::int = 1`, params: [1] }]);
				expect(new Set(f.named).size).toBe(1_000);
				expect(f.released.slice(0, 1_000).every((destroyed) => !destroyed)).toBe(true);
				expect(f.released[1_000]).toBe(true);
			})
	);

	it.effect(
		"it listens for a dropped connection only while a call holds it: idle, that is the pool's",
		() =>
			Effect.gen(function* () {
				const events = new EventEmitter(),
					listening: number[] = [];
				const client: PgClient = {
					query: () => {
						listening.push(events.listenerCount('error'));
						return Promise.resolve(EMPTY);
					},
					release: () => undefined,
					on: (event, listener) => events.on(event, listener),
					removeListener: (event, listener) => events.removeListener(event, listener)
				};
				const db = PostgresDb.make({ connect: async () => client });
				yield* db.transaction({ statements: [statement] });
				yield* db.read([statement]);
				expect(new Set(listening)).toEqual(new Set([1]));
				expect(events.listenerCount('error')).toBe(0);
			})
	);
});
