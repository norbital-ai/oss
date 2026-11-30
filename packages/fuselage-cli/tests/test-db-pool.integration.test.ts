import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { TestDb } from '../src/test/database.ts';

// `fuselage seed` rehearses on a pooled database: left open, PGlite's armed timers keep the command from exiting.
// A release pools the database, or closes it at once past the worker's memory budget; either way none stays open.
it.live('closing the idle pool leaves no released database open', () =>
	Effect.gen(function* () {
		const pg = yield* Effect.scoped(TestDb.open());
		yield* TestDb.close_idle;
		expect(pg.closed).toBe(true);
	})
);
