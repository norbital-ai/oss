import { Clock, Effect, Layer } from 'effect';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { DeadlinePort } from '../ports.ts';
import type { PortFailure } from '@norbital-ai/host-api';
import { Activation, Wake, type WakeShape } from '../services.ts';
import { afterSettled } from './deadlines.kernel.ts';
import { iso } from './time.ts';
import { branchNextDue } from './timers.ts';

/** The host's deadline for this activation: one next-due instant, forgotten when its generation closes. */
export const WakeLive = Layer.effect(
	Wake,
	Effect.gen(function* () {
		const port = yield* DeadlinePort;
		const activation = yield* Activation;
		const absent = (effect: Effect.Effect<void, PortFailure>) =>
			effect.pipe(
				Effect.catchTags({
					Unavailable: () => Effect.void,
					FacilityFailure: (failure) => Effect.logWarning('deadline port failed', failure)
				})
			);
		yield* Effect.addFinalizer(() => absent(port.teardown(activation.scope)));
		return {
			at: (notLaterThan: string) => absent(port.announce(activation.scope, notLaterThan)),
			settle: (nextDue: string | null) => absent(port.settle(activation.scope, nextDue))
		};
	})
);

/**
 * Tells the host what is due once queued work was removed: `due`, as the statement that removed it read it. The queue is
 * read again after, so work someone else queued in between keeps its wake. The queue's own wake and a boot settle without
 * this: the host adds what it hears during a wake to that wake's answer, and a boot settles before anything else is queued.
 */
export const settleWake = Effect.fn('Runs.settleWake')(function* (
	wake: WakeShape,
	db: TenantDbShape,
	due: string | null
) {
	yield* wake.settle(due);
	const next = yield* branchNextDue(db).pipe(
		// what is due is not known: the queue looks for itself, now
		Effect.catch((cause) =>
			Effect.andThen(
				Effect.logWarning('what is due was not read again', cause),
				Effect.map(Clock.currentTimeMillis, iso)
			)
		)
	);
	const missed = afterSettled(due, next);
	if (missed !== null) yield* wake.at(missed);
}, Effect.uninterruptible);
