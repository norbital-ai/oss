import {
	Cause,
	Clock,
	Deferred,
	Effect,
	FiberHandle,
	FiberSet,
	Layer,
	Option,
	PubSub,
	Schedule,
	Semaphore
} from 'effect';
import type { Row } from './rows.ts';
import { makeParking } from '../parking.ts';
import type { EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { Held } from '../db/held.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { Drivers } from '../ports.ts';
import {
	Live,
	Manifest,
	RunEnds,
	RunHandlers,
	Runs,
	Wake,
	type RetrySpec,
	type RunHandler,
	type RunRest,
	type RunsShape
} from '../services.ts';

import { canonical, sha256_hex } from '@norbital-ai/store';
import { makePruner, PRUNE } from './prune.ts';
import { makeRunExecutor } from './executor.ts';
import { makeRunsEnded } from './ended.ts';
import { makeRunStore } from './store.ts';
import { cronLedger } from './ledger.ts';
import { disabledAutomations } from './disabled.ts';
import { triggers_of } from './queue.ts';
import { dispatchTimers } from './timers.ts';
import {
	alarmAt,
	ask,
	CLOSED,
	closes,
	heldBack,
	nextWake,
	OPENED,
	passBegins,
	passEnds,
	passFailed,
	runEnded,
	type Tick
} from './tick.kernel.ts';
import { iso } from './time.ts';
import { notice_push } from './push.ts';
import { notice_mail } from './mail.ts';
import { notice_sms } from './sms.ts';
import { NOTICE_MAIL, NOTICE_PUSH, NOTICE_SMS } from '../notifications/queue.ts';
import { fileSyncHandlers } from '../sync/file.ts';
import { syncTriggers } from '../sync/index.ts';
import { EMBED, embedRun } from '../integrations/embed.ts';
import { translateRun } from '../integrations/translate.ts';
import { TRANSLATE } from './translation.ts';
import { INDEX, indexRun } from '../write/index-run.ts';
import { MEMORY_UPKEEP_RUN } from '../agent/memory.ts';
import { memoryUpkeepRun } from '../agent/memory-upkeep.ts';
import { TURN_RUN } from '../agent/turns.ts';
/** How often an awake database's queue is checked for a wake lost after its commit. */
const RECHECK_MS = 5 * 60_000,
	/** Rest window returned by `Runs.fire` for a disabled cron so Colony's timetable never hot-spins. */
	DISABLED_REST_MS = 24 * 3_600_000;
export const RunEndsLive = Layer.effect(RunEnds, PubSub.unbounded<readonly string[]>());
export const RunHandlersLive = Layer.sync(RunHandlers, () => {
	const handlers = new Map<string, RunHandler>(),
		retries = new Map<string, RetrySpec>();
	const rests = new Map<string, RunRest>();
	const idempotent = new Set<string>();
	let stop: RunsShape['stop'] = () => Effect.succeedNone;
	return {
		stops: (by: RunsShape['stop']) =>
			Effect.sync(() => {
				stop = by;
			}),
		stop: (authority, id) => Effect.suspend(() => stop(authority, id)),
		register: (
			next: {
				readonly [name: string]: RunHandler;
			},
			policy: {
				readonly [name: string]: RetrySpec;
			} = {},
			resting: {
				readonly [name: string]: RunRest;
			} = {},
			safe: readonly string[] = []
		) =>
			Effect.sync(() => {
				for (const [name, handler] of Object.entries(next)) handlers.set(name, handler);
				for (const [name, retry] of Object.entries(policy)) retries.set(name, retry);
				for (const [name, rest] of Object.entries(resting)) rests.set(name, rest);
				for (const name of safe) idempotent.add(name);
			}),
		idempotent: (name: string) => idempotent.has(name),
		handler: (name: string) => Effect.sync(() => Option.fromNullishOr(handlers.get(name))),
		resting: (name: string, now: number) => rests.get(name)?.(now) ?? Effect.succeed(undefined),
		retry: (name: string) => Effect.sync(() => Option.fromNullishOr(retries.get(name)))
	};
});
/**
 * Whether an administrator turned an automation off, from memory while no statement writing `sys_config` has finished
 * since the read began and 5 s have not passed: a switch that lands while it reads is read again at the next slot.
 */
export const turnedOff = (db: TenantDbShape) => {
	let held: Held<ReadonlySet<string>> | undefined;
	return Effect.fn('Runs.isDisabled')(function* (automation: string, now: number) {
		if (held === undefined || !held.stands(now))
			held = yield* Held.reading(db.configWrites, () =>
				Effect.map(db.quietly(disabledAutomations(db)), (names) => new Set(names))
			);
		return held.value.has(automation);
	});
};
export const RunsLive = Layer.effect(
	Runs,
	Effect.gen(function* () {
		const m = yield* Manifest,
			db = yield* TenantDb,
			live = yield* Live,
			registry = yield* RunHandlers,
			wake = yield* Wake,
			drivers = yield* Drivers;
		const crons = [...triggers_of(m).crons, ...(drivers.available ? syncTriggers(m) : [])];
		const stopping = new Set<string>();
		/** A running run's stop signal: `stop` completes it, which ends the crossing in flight (an inference has no time limit). */
		const halts = new Map<string, Deferred.Deferred<void>>();
		const tickPermit = yield* Semaphore.make(1),
			pulseGate = yield* Semaphore.make(1),
			/** The running automations: a planned close waits for them, and no run starts after it. */
			parking = makeParking();
		// how many runs of one automation go side by side: every reply does (one a conversation, `Agents.drain`), an
		// authored automation's up to its concurrency; any other platform automation is absent and runs one after another
		const capacities: Record<string, number> = { [TURN_RUN]: 2 ** 31 - 1 };
		for (const [name, automation] of Object.entries(m.automations))
			capacities[name] = automation.concurrency?.max ?? 1;
		// Local permits match native admission; undeclared platform handlers keep one permit.
		const locks = new Map<string, Semaphore.Semaphore>();
		/** Each resting cron's end, as this generation learned it. */
		const restEnds = new Map<string, number>();
		const isDisabled = turnedOff(db);
		/**
		 * The slots this generation fired of idempotent handlers, which claim no row before they run: a repeat of one is
		 * still never entered again, without asking the database. Recent ones are enough: a repeat follows its slot.
		 */
		const fired = new Set<string>();
		const lock = (automation: string) => {
			let held = locks.get(automation);
			if (held === undefined)
				locks.set(automation, (held = Semaphore.makeUnsafe(capacities[automation] ?? 1)));
			return held;
		};
		let state: Tick = CLOSED,
			/** Starts the open tick's next claim pass. */
			startPass: Effect.Effect<void> = Effect.void;
		const pulse = pulseGate.withPermit(
			Effect.suspend(() => {
				const asked = ask(state, parking.parked);
				state = asked.tick;
				return (asked.answer === 'begins' ? startPass : Effect.void).pipe(
					Effect.as(asked.answer !== 'refused')
				);
			})
		);
		yield* registry.register(
			{
				[NOTICE_PUSH]: yield* notice_push,
				[NOTICE_MAIL]: yield* notice_mail,
				[NOTICE_SMS]: yield* notice_sms,
				[EMBED]: yield* embedRun,
				[TRANSLATE]: yield* translateRun,
				[INDEX]: yield* indexRun,
				[MEMORY_UPKEEP_RUN]: yield* memoryUpkeepRun,
				...(yield* fileSyncHandlers)
			},
			{
				[NOTICE_PUSH]: { attempts: 3, backoff: '10s' },
				[NOTICE_MAIL]: { attempts: 3, backoff: '10s' },
				[NOTICE_SMS]: { attempts: 3, backoff: '10s' },
				[TRANSLATE]: { attempts: 3, backoff: '10s' }
			}
		);
		const announce = (yield* Wake).at;
		const ended = yield* makeRunsEnded;
		const { boot, claim, next, view, stop } = yield* makeRunStore(
			parking,
			capacities,
			halts,
			stopping,
			ended
		);
		yield* registry.stops(stop);
		const { prune, daily } = yield* makePruner();

		const { execute, leased } = yield* makeRunExecutor(parking, halts, stopping, prune, ended);
		const tick = tickPermit.withPermit(
			Effect.scoped(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					// this generation is closing: the wake comes back soon and lands on the next one
					const back = heldBack(parking.parked, now);
					if (back !== null) return yield* wake.settle(iso(back));
					yield* pulseGate.withPermit(
						Effect.sync(() => {
							state = OPENED;
						})
					);
					const inflight = yield* FiberSet.make<void, never>();
					const fork = yield* FiberSet.runtime(inflight)();
					/** Asks for a pass as what the last one left comes due, while others still run; it ends with the tick. */
					const alarm = yield* FiberHandle.make<boolean>();
					const ring = Effect.fnUntraced(function* (at: number | null) {
						if (at === null) return yield* FiberHandle.clear(alarm);
						const wait = at - (yield* Clock.currentTimeMillis);
						yield* FiberHandle.run(alarm, Effect.andThen(Effect.sleep(wait), pulse));
					});
					let errors: Cause.Cause<EngineError> = Cause.empty;
					const dues: number[] = [];
					const track = (work: Effect.Effect<void, EngineError>) =>
						Effect.sync(() => {
							// in the set before it starts, so a close that comes meanwhile waits for its end
							fork(
								Effect.yieldNow.pipe(
									Effect.andThen(work),
									Effect.catchCause((cause) =>
										Effect.sync(() => {
											errors = Cause.combine(errors, cause);
										})
									)
								)
							);
						});
					const run = (automation: string, rows: readonly Row[]) =>
						lock(automation)
							.withPermit(execute(rows))
							.pipe(
								Effect.tap((times) =>
									Effect.sync(() => {
										dues.push(...times);
									})
								),
								Effect.ensuring(
									Effect.sync(() => {
										state = runEnded(state);
									})
								),
								Effect.asVoid
							);
					const pass = yield* daily(now);
					let pruned = pass !== undefined;
					if (pass?.continued !== undefined) dues.push(pass.continued);
					// Each settled run frees room in its automation: it claims again.
					const start = (claimed: readonly Row[]) => {
						if (claimed.some((row) => row.automation === PRUNE)) pruned = true;
						return Effect.forEach(
							Map.groupBy(claimed, (row) => row.automation),
							([automation, rows]) =>
								capacities[automation] === undefined
									? track(
											leased(
												rows,
												Effect.forEach(rows, (row) => run(automation, [row]), { discard: true })
											).pipe(Effect.ensuring(pulse))
										)
									: Effect.forEach(
											rows,
											(row) =>
												track(leased([row], run(automation, [row])).pipe(Effect.ensuring(pulse))),
											{ discard: true }
										),
							{ discard: true }
						);
					};
					const scan = Effect.gen(function* () {
						for (;;) {
							yield* pulseGate.withPermit(
								Effect.sync(() => {
									state = passBegins(state);
								})
							);
							const began = yield* Clock.currentTimeMillis;
							const timers = yield* dispatchTimers(m, db, live.publish, began);
							const claimed = yield* claim(yield* Clock.currentTimeMillis, pruned);
							yield* start(claimed.runs);
							yield* ring(alarmAt(claimed.next == null ? null : Date.parse(claimed.next), began));
							const again = yield* pulseGate.withPermit(
								Effect.sync(() => {
									const ended = passEnds(state, {
										runs: claimed.runs.length,
										// the cleanup this tick leaves for the next one is due too: the queue says so at the close
										next: pruned ? undefined : claimed.next,
										more: claimed.more,
										timersFull: timers.full
									});
									state = ended.tick;
									return ended.again;
								})
							);
							if (!again) return;
						}
					}).pipe(
						Effect.onError(() =>
							pulseGate.withPermit(
								Effect.sync(() => {
									state = passFailed(state);
								})
							)
						)
					);
					startPass = track(scan);
					yield* startPass;
					for (;;) {
						yield* FiberSet.awaitEmpty(inflight);
						const closed = yield* pulseGate.withPermit(
							Effect.gen(function* () {
								const left = yield* FiberSet.size(inflight);
								state = closes(state, left);
								return state.tag === 'closed';
							})
						);
						if (closed) break;
					}
					const queued = state.next !== undefined ? state.next : yield* next;
					const at = nextWake(dues, queued === null ? null : Date.parse(queued));
					yield* wake.settle(at === null ? null : iso(at));
					if (errors.reasons.length > 0) return yield* Effect.failCause(errors);
				}).pipe(
					Effect.ensuring(
						pulseGate.withPermit(
							Effect.sync(() => {
								state = CLOSED;
							})
						)
					)
				)
			)
		);
		// A wake lost after its commit (a deadline port that failed): while the database is awake anyway, its next due run
		// is announced again; an asleep database is never woken for it. A process that died recovers at its next boot.
		yield* Effect.gen(function* () {
			if (!(yield* db.awake)) return;
			const queued = yield* db
				.quietly(next)
				.pipe(
					Effect.catch((cause) => Effect.logWarning('runs recheck', cause).pipe(Effect.as(null)))
				);
			if (queued !== null) yield* announce(queued);
		}).pipe(
			Effect.repeat(Schedule.spaced(RECHECK_MS)),
			Effect.delay(RECHECK_MS),
			Effect.forkScoped
		);
		/** Cron `id` at `slot`: the run id is their digest, so a repeat meets the row its first effect wrote. */
		const fire = Effect.fn('Runs.fire')(function* (id: string, slot: string) {
			const at = Date.parse(slot);
			const cronEntry = crons.find((entry) => entry.id === id);
			if (cronEntry === undefined || !Number.isFinite(at))
				return yield* Effect.fail(
					FuselageError.make('invalid_input', 'admission', `no cron '${id}' fires at '${slot}'`)
				);
			const now = yield* Clock.currentTimeMillis;
			const until = yield* registry.resting(id, now);
			if (until !== undefined) return { ran: false, until: iso(until) };
			// a cron that rests depends on the data alone: while nothing touched the database, its last read still stands
			const rested = restEnds.get(id);
			if (rested !== undefined && rested > now && !(yield* db.awake))
				return { ran: false, until: iso(rested) };
			const rest = triggers_of(m).rests.get(id);
			if (m.automations[id] !== undefined && (yield* isDisabled(id, now)))
				return { ran: false, until: iso(now + Math.max(rest ?? 0, DISABLED_REST_MS)) };
			const runId = sha256_hex(canonical(['cron', id, iso(at)])).slice(0, 32);
			if (registry.idempotent(id)) {
				if (fired.has(runId)) return { ran: false };
				fired.add(runId);
				if (fired.size > 1_000) fired.delete(fired.values().next().value ?? runId);
			}
			const run: Row = {
				id: runId,
				automation: id,
				input: {},
				due_at: iso(at),
				run_key: null,
				cause: 'cron',
				depth: 0,
				attempts: 1,
				leases: 0,
				actor: null,
				starter: null,
				trigger: { kind: 'system', cause: 'cron', zone: cronEntry.zone, at: iso(at) }
			};
			const ledger = yield* cronLedger(run, now).pipe(
				Effect.provideService(TenantDb, db),
				Effect.provideService(Live, live)
			);
			// a slot that only read leaves the database as idle as it found it, rest or not
			const dues = yield* db.quietly(
				leased([run], lock(run.automation).withPermit(execute([run], ledger)))
			);
			if (dues.length > 0) yield* announce(iso(Math.min(...dues)));
			// a slot that used the database ticks once: its settle may have freed room for a queued run, and the tick prunes;
			// a pass is no reason to wake it
			if (ledger.written()) {
				restEnds.delete(id);
				yield* announce(iso(now));
				return { ran: true };
			}
			if (rest === undefined) return { ran: false };
			// on a whole multiple, so a workspace's resting crons wake its database together
			const end = (Math.floor(now / rest) + 1) * rest;
			restEnds.set(id, end);
			return { ran: false, until: iso(end) };
		});
		return {
			boot,
			tick,
			pulse,
			park: parking.park,
			view,
			stop,
			crons: Effect.succeed(crons),
			fire
		};
	})
);
