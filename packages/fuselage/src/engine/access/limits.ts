// The workspace's own rate windows: one memory for every limit a request, a message or a manual start charges. Each
// charge is counted here first and saved in the statement of the work it admitted (an act's `rate`, a message's
// `chargedPiece`), so an engine that closes seconds after its last request opens with the same counts.
import { Clock, Context, Effect, Layer, Ref } from 'effect';
import type { DbError } from '@norbital-ai/host-api';
import { TenantDb } from '../db/tenant-db.ts';
import { lazyKeys } from '../identity/session.ts';
import { Chain } from '../write/sql.ts';
import {
	addressBucket,
	chargedPiece,
	macKey,
	OPEN_WINDOWS_SQL,
	OpenWindow,
	RateWindows,
	type Charged
} from './rate.ts';

export class RateLimits extends Context.Service<
	RateLimits,
	{
		readonly ipBucket: (address: string) => Effect.Effect<string, DbError>;
		readonly charge: (
			charges: Parameters<RateWindows['charge']>[0],
			now: number
		) => Effect.Effect<ReturnType<RateWindows['charge']>>;
		/** Saves charges whose work writes nothing of its own; any other's are a piece of that work's statement. */
		readonly save: (charged: Charged) => Effect.Effect<void, DbError>;
	}
>()('fuselage/RateLimits') {
	static readonly layer = Layer.effect(
		RateLimits,
		Effect.gen(function* () {
			const db = yield* TenantDb;
			// an activation restores its persisted open windows, so a restart resets no budget; a cold start owes this
			// rather than doing it, and the keys wait for the first caller who needs them
			const loaded = new RateWindows(),
				keys = lazyKeys(db);
			db.owe(
				Effect.gen(function* () {
					loaded.load(
						yield* db.rows(OpenWindow, { text: OPEN_WINDOWS_SQL, params: [] }),
						yield* Clock.currentTimeMillis
					);
				}).pipe(Effect.catchTag('FuselageError', Effect.die))
			);
			const windows = yield* Ref.make(loaded);
			return {
				ipBucket: (address: string) =>
					Effect.map(keys, ({ ipMac }) => macKey(ipMac, addressBucket(address))),
				charge: (charges: Parameters<RateWindows['charge']>[0], now: number) =>
					Ref.modify(windows, (w) => [w.charge(charges, now), w]),
				save: Effect.fn('RateLimits.save')(function* (charged: Charged) {
					if (charged.charges.length === 0) return;
					const chain = new Chain();
					chargedPiece(chain, charged);
					yield* db.write(chain.sql('true'));
				})
			};
		})
	);
}
