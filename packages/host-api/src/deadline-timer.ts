// One clock timer over absolute deadlines, shared by the hosts that schedule wakes (Colony's) and a release's in-process
// deadline port: a due announcement during a wake signals its owner instead of starting another wake.
import { Cause, Clock, Duration, Effect, Exit, FiberHandle, FiberSet, Semaphore, type Scope } from 'effect';

/** One armed deadline: its key, the subject it wakes and its instant in epoch milliseconds. */
export type DeadlineEntry<Subject> = {
	readonly key: string;
	readonly subject: Subject;
	readonly at: number;
};
/** What a wake answers: its next deadline in epoch milliseconds (none when absent), and whether a deadline announced during the wake still counts, the earlier one winning. */
export type DeadlineCompletion = {
	readonly callbackAtEpochMs: number | null | undefined;
	readonly mergeAnnouncements: boolean;
};
export interface DeadlineTimer<Subject> {
	readonly announce: (key: string, subject: Subject, at: number) => Effect.Effect<boolean>;
	readonly settle: (key: string, subject: Subject, at: number | null) => Effect.Effect<void>;
	readonly retire: (key: string) => Effect.Effect<boolean>;
	readonly armedFor: Effect.Effect<number | undefined>;
}
type ActivePhase =
	| { readonly tag: 'waking'; readonly deferred: boolean }
	| { readonly tag: 'waking_and_pulsing' }
	| { readonly tag: 'draining_pulse'; readonly mergeAnnouncements: boolean }
	| { readonly tag: 'retired_waking' }
	| { readonly tag: 'retired_waking_and_pulsing' }
	| { readonly tag: 'retired_pulsing' };
type ActiveDeadline<Subject> = {
	readonly entry: DeadlineEntry<Subject>;
	phase: ActivePhase;
};
type Due<Subject> = {
	readonly entry: DeadlineEntry<Subject>;
	readonly owner: ActiveDeadline<Subject>;
	readonly pulse: boolean;
};
const RETRY_MS = 60_000;
/** What is no instant would be due for ever. */
const instant = (at: number): number => {
	if (Number.isNaN(at)) throw new RangeError('A deadline is an instant.');
	return at;
};

/** One clock timer; a due announcement during a wake signals its owner instead of starting another wake. */
export const DeadlineTimer = {
	make: <Subject, R = never>(callbacks: {
		readonly wake: (entry: DeadlineEntry<Subject>) => Effect.Effect<DeadlineCompletion, never, R>;
		/** False hands the notification back to the next wake, without spinning while the current one closes. */
		readonly pulse: (entry: DeadlineEntry<Subject>) => Effect.Effect<boolean, never, R>;
	}): Effect.Effect<DeadlineTimer<Subject>, never, Scope.Scope | R> =>
		Effect.gen(function* () {
			const context = yield* Effect.context<R>();
			const clock = yield* Clock.Clock;
			const timer = yield* FiberHandle.make<void, never>();
			const workers = yield* FiberSet.make<void, never>();
			const gate = yield* Semaphore.make(1);
			const held = new Map<string, { subject: Subject; at: number }>();
			const active = new Map<string, ActiveDeadline<Subject>>();
			let armedFor: number | undefined,
				alarm = 0,
				stopped = false;
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					stopped = true;
					armedFor = undefined;
					held.clear();
					active.clear();
				})
			);
			const eligible = (key: string) => {
				const owner = active.get(key);
				return owner === undefined || (owner.phase.tag === 'waking' && !owner.phase.deferred);
			};
			const arm: Effect.Effect<void> = Effect.gen(function* () {
				if (stopped) return;
				let earliest: number | undefined;
				for (const [key, entry] of held)
					if (eligible(key) && (earliest === undefined || entry.at < earliest)) earliest = entry.at;
				if (earliest === armedFor) return;
				armedFor = earliest;
				const token = ++alarm;
				if (earliest === undefined) return yield* FiberHandle.clear(timer);
				const at = earliest;
				yield* FiberHandle.run(
					timer,
					Effect.gen(function* () {
						// Absolute deadlines can exceed the platform timer range or move with the wall clock.
						for (;;) {
							const remaining = at - (yield* clock.currentTimeMillis);
							if (remaining <= 0) break;
							yield* clock.sleep(Duration.millis(Math.min(remaining, 2_147_483_647)));
						}
						yield* FiberSet.run(workers, dispatch(token));
					})
				);
			});
			const change = <A>(update: () => A): Effect.Effect<A> =>
				gate.withPermit(Effect.sync(update).pipe(Effect.tap(() => arm)));
			const keep = (entry: DeadlineEntry<Subject>) => {
				if ((held.get(entry.key)?.at ?? Infinity) > entry.at)
					held.set(entry.key, { subject: entry.subject, at: entry.at });
			};
			const applyWakeCompletion = (due: Due<Subject>, completion: DeadlineCompletion) => {
				const callbackAt =
					completion.callbackAtEpochMs != null && Number.isFinite(completion.callbackAtEpochMs)
						? completion.callbackAtEpochMs
						: undefined;
				const announced = held.get(due.entry.key)?.at;
				const at = completion.mergeAnnouncements
					? callbackAt === undefined
						? announced
						: Math.min(callbackAt, announced ?? Infinity)
					: callbackAt;
				if (at === undefined) held.delete(due.entry.key);
				else held.set(due.entry.key, { subject: due.entry.subject, at });
			};
			const runWake = (due: Due<Subject>) =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						const result = yield* Effect.suspend(() => callbacks.wake(due.entry)).pipe(
							Effect.provideContext(context),
							Effect.interruptible,
							Effect.exit
						);
						if (Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause))
							yield* Effect.logWarning(result.cause);
						const completion: DeadlineCompletion = Exit.isSuccess(result)
							? result.value
							: {
									callbackAtEpochMs: (yield* clock.currentTimeMillis) + RETRY_MS,
									mergeAnnouncements: false
								};
						yield* change(() => {
							if (stopped || active.get(due.entry.key) !== due.owner) return;
							switch (due.owner.phase.tag) {
								case 'waking':
									applyWakeCompletion(due, completion);
									active.delete(due.entry.key);
									break;
								case 'waking_and_pulsing':
									applyWakeCompletion(due, completion);
									due.owner.phase = {
										tag: 'draining_pulse',
										mergeAnnouncements: completion.mergeAnnouncements
									};
									break;
								case 'retired_waking':
									active.delete(due.entry.key);
									break;
								case 'retired_waking_and_pulsing':
									due.owner.phase = { tag: 'retired_pulsing' };
									break;
								case 'draining_pulse':
								case 'retired_pulsing':
									break;
							}
						});
					})
				);
			const runPulse = (due: Due<Subject>) =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						const result = yield* Effect.suspend(() => callbacks.pulse(due.entry)).pipe(
							Effect.provideContext(context),
							Effect.interruptible,
							Effect.exit
						);
						if (Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause))
							yield* Effect.logWarning(result.cause);
						const accepted = Exit.isSuccess(result) && result.value;
						yield* change(() => {
							if (stopped || active.get(due.entry.key) !== due.owner) return;
							switch (due.owner.phase.tag) {
								case 'waking_and_pulsing':
									if (!accepted) keep(due.entry);
									due.owner.phase = { tag: 'waking', deferred: !accepted };
									break;
								case 'draining_pulse':
									if (!accepted && due.owner.phase.mergeAnnouncements) keep(due.entry);
									active.delete(due.entry.key);
									break;
								case 'retired_waking_and_pulsing':
									due.owner.phase = { tag: 'retired_waking' };
									break;
								case 'retired_pulsing':
									active.delete(due.entry.key);
									break;
								case 'waking':
								case 'retired_waking':
									break;
							}
						});
					})
				);
			const dispatch = (token: number): Effect.Effect<void> =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						const now = yield* clock.currentTimeMillis;
						const due = yield* change((): Due<Subject> | undefined => {
							if (stopped || token !== alarm) return undefined;
							armedFor = undefined;
							let taken: DeadlineEntry<Subject> | undefined;
							for (const [key, entry] of held)
								if (
									eligible(key) &&
									entry.at <= now &&
									(taken === undefined || entry.at < taken.at)
								)
									taken = { key, ...entry };
							if (taken === undefined) return undefined;
							held.delete(taken.key);
							const owner = active.get(taken.key);
							if (owner !== undefined) {
								owner.phase = { tag: 'waking_and_pulsing' };
								return { entry: { ...taken, subject: owner.entry.subject }, owner, pulse: true };
							}
							const admitted: ActiveDeadline<Subject> = {
								entry: taken,
								phase: { tag: 'waking', deferred: false }
							};
							active.set(taken.key, admitted);
							return { entry: taken, owner: admitted, pulse: false };
						});
						if (due !== undefined)
							yield* FiberSet.run(workers, due.pulse ? runPulse(due) : runWake(due));
					})
				);
			return {
				announce: (key, subject, at) =>
					change(() => {
						if (stopped || (held.get(key)?.at ?? Infinity) <= instant(at)) return false;
						held.set(key, { subject, at });
						return true;
					}),
				settle: (key, subject, at) =>
					change(() => {
						if (stopped) return;
						if (at === null) held.delete(key);
						else held.set(key, { subject, at: instant(at) });
					}),
				retire: (key) =>
					change(() => {
						held.delete(key);
						const owner = active.get(key);
						if (owner === undefined) return true;
						switch (owner.phase.tag) {
							case 'waking':
								owner.phase = { tag: 'retired_waking' };
								break;
							case 'waking_and_pulsing':
								owner.phase = { tag: 'retired_waking_and_pulsing' };
								break;
							case 'draining_pulse':
								owner.phase = { tag: 'retired_pulsing' };
								break;
							case 'retired_waking':
							case 'retired_waking_and_pulsing':
							case 'retired_pulsing':
								break;
						}
						return false;
					}),
				armedFor: Effect.sync(() => armedFor)
			};
		})
};

/**
 * A single-process host's deadlines (fuselage-server, `fuselage dev`, a release's own port): each announced scope's earliest
 * deadline wakes it once, a due announcement during its wake pulses it, and a failed wake retries in a minute.
 */
export const scope_deadlines = <E, R>(callbacks: {
	readonly wake: (scope: string) => Effect.Effect<void, E, R>;
	readonly pulse: (scope: string) => Effect.Effect<boolean, E, R>;
}) => Effect.gen(function* () {
	const answers = new Map<string, number | null>();
	const waking = new Set<string>();
	const timer = yield* DeadlineTimer.make<string, R>({
		wake: (entry) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
			waking.add(entry.key);
			answers.delete(entry.key);
			const result = yield* restore(callbacks.wake(entry.subject)).pipe(Effect.tapCause(Effect.logWarning), Effect.exit);
			waking.delete(entry.key);
			const settled = Exit.isSuccess(result) || answers.has(entry.key);
			const callbackAtEpochMs = settled ? answers.get(entry.key) : (yield* Clock.currentTimeMillis) + RETRY_MS;
			answers.delete(entry.key);
			return { callbackAtEpochMs, mergeAnnouncements: settled };
		})),
		pulse: (entry) => callbacks.pulse(entry.subject).pipe(
			Effect.tapCause(Effect.logWarning), Effect.catchCause(() => Effect.succeed(false))
		)
	});
	return {
		announce: (scope: string, at: string) => timer.announce(scope, scope, Date.parse(at)).pipe(Effect.asVoid),
		settle: (scope: string, at: string | null) => Effect.suspend(() => waking.has(scope)
			? Effect.sync(() => { answers.set(scope, at === null ? null : Date.parse(at)); })
			: timer.settle(scope, scope, at === null ? null : Date.parse(at))),
		teardown: (scope: string) => timer.retire(scope).pipe(Effect.asVoid)
	};
});
