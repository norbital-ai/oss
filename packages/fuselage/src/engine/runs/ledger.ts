import { Effect, Schema } from 'effect';
import { TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import type { EngineError } from '../errors.ts';
import { Live } from '../services.ts';
import { slotCommit } from './ledger.sql.ts';
import type { Row } from './rows.ts';
import { iso } from './time.ts';

/**
 * Where a run's row stands. A queued run has its row; a fired cron's run writes it only with its first effect:
 * `record` writes it once and answers false when the slot already ran.
 */
export type Ledger = {
	readonly record: Effect.Effect<boolean, EngineError>;
	readonly written: () => boolean;
};
export const QUEUED: Ledger = { record: Effect.succeed(true), written: () => true };

/** A cron records its slot at its first effect; the cached answer belongs to this invocation. */
export const cronLedger = Effect.fn('Runs.cronLedger')(function* (run: Row, now: number) {
	const db = yield* TenantDb,
		live = yield* Live;
	let written = false;
	const record = yield* Effect.cached(
		Effect.gen(function* () {
			const slot = slotCommit(run, iso(now));
			const result = yield* nativeCommit(
				db.write,
				live.publish,
				slot.chain,
				Schema.Struct({ ...CapturedResult.fields, n: Schema.Number }),
				slot.select
			);
			written = result.n > 0;
			return written;
		})
	);
	return { record, written: () => written };
});
