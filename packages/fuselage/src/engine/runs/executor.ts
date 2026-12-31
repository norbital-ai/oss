// Durable attempt execution and settlement share one generation's stop and parking controls.
import { SYSTEM_COLUMNS } from '@norbital-ai/store';
import {
	Clock,
	Deferred,
	Effect,
	Option,
	Predicate,
	PubSub,
	Random,
	Result,
	Schedule,
	Schema
} from 'effect';

import { madeBy, originOfRun } from '../log.ts';
import type { AutomationSpec } from '../../decl/runtime/automation.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { exposed, viewQuery, type Holder } from '../access/authority.ts';
import { SCHEDULED_RUN } from '../agent/queue.ts';
import { THROTTLE_RUN } from '../agent/throttle.ts';
import { TURN_RUN } from '../agent/turns.ts';
import { Audit } from '../audit.ts';
import { audited } from '../audit-operation.ts';
import { decodeAutomationInput } from '../callables/decode.ts';
import { decodeOutput } from '../callables/output.ts';
import type { Authority, GuestOutcome, RowData } from '../contracts.ts';
import { CHANNEL_TRIAGE } from '../conversations/store.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { storedWireValue } from '../db/stored.ts';
import { catalog_of } from '../access/pred.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { DbError } from '@norbital-ai/host-api';
import { is_transient } from '../errors.ts';
import { DELIVER } from '../integrations/outbound.ts';
import type { EngineManifest } from '../manifest.ts';
import type { makeParking } from '../parking.ts';
import { Logs, RunUnits } from '../ports.ts';
import {
	Automations,
	Deadlines,
	Identity,
	Live,
	Manifest,
	RunEnds,
	RunHandlers,
	type AutomationJob,
	type RunHandler
} from '../services.ts';
import { retryDelay } from '../queue.ts';
import { caseSql, Chain } from '../write/sql.ts';
import type { RunAttempt, RunError } from './attempt.ts';
import { authored, type makeRunsEnded } from './ended.ts';
import { effectImages, EffectInput } from './input.ts';
import { DISABLED_ERROR_SQL, isDisabledSql } from './disabled.ts';
import { ATTEMPT, continuedRun, goesOn, HEARTBEAT_MS, settledRun, TAKES } from './leases.kernel.ts';
import { QUEUED, type Ledger } from './ledger.ts';
import { PRUNE, type makePruner } from './prune.ts';
import { effectOf } from './queue.ts';
import { liveTimerRecords, timerCurrent } from './timers.ts';
import {
	scheduleChanges,
	scheduleKey,
	scheduleWrite,
	scheduleConflict,
	staleSchedule
} from './schedules.ts';
import { inState, runPiece, type Row } from './rows.ts';
import { duration, due_at, iso, self_schedule_due_at } from './time.ts';
import { LIMITS } from '../contracts.ts';
export { RUN_LEASE_MS } from './leases.kernel.ts';

/**
 * A run retries a transient failure, a write that lost a race and a read that changed under its attempt. The guest
 * settles an act conflict and a repeated read's as a refusal with code `conflict`, so those are read off the refusal.
 */
export const retriable = (outcome: GuestOutcome): boolean =>
	outcome.kind === 'failed'
		? is_transient(outcome.error)
		: outcome.kind === 'refused' && outcome.code === 'conflict';

/** A model effect's run: the writer's authority (`sys_run.starter`), retried 3 times; it holds no policy of its own. */
const EFFECT: Pick<
	Extract<AutomationSpec, { mode?: 'job' }>,
	'description' | 'retry' | 'input' | 'output'
> = {
	description: 'A model effect.',
	retry: { attempts: 3 }
};
type ExecutionSpec = EngineManifest['automations'][string] | typeof EFFECT;
/**
 * The holder an automation run is: the reserved system identity holding exactly its declared policies. Who started it
 * (`sys_run.trigger`) never enters its authority.
 */
const policyHolder = (head: Row, policies: readonly string[]): Holder => ({
	actor: { kind: 'system', run: head.id, by: { automation: head.automation } },
	policies,
	admin: false
});
/** The columns the write itself stamps: no writer sends one. */
const STAMPS: ReadonlySet<string> = new Set([
	'created_at',
	'created_by',
	'updated_at',
	'updated_by'
]);
/**
 * An effect's images as its writer reads them: the root fields of the writer's query of the model (`default` when it
 * holds it, else the first named query it holds, in declaration order). A writer holding none sees its own write as
 * stored, as a system read does: the rows are its own write, admitted by its grant. As every read's, a row carries its
 * audit columns; a change's `set`, what was sent, carries none.
 */
function writerInput(
	m: EngineManifest,
	a: Authority,
	model: string,
	input: typeof EffectInput.Type
): Json {
	const query = viewQuery(m, a, model);
	const keep =
		a.admin || query === undefined
			? undefined
			: new Set([...SYSTEM_COLUMNS, ...exposed(m, model, model, model, query)]);
	// stored images keep int8 and numeric cells as exact text; the body reads them as the read compiler's wire values
	const columns = new Map(
		[...(catalog_of(m).models.get(model)?.fields.values() ?? [])]
			.filter((field) => field.arms === undefined)
			.map((field) => [field.column, field])
	);
	const shown = (image: RowData): RowData =>
		Object.fromEntries(
			Object.entries(image)
				.filter(([field]) => keep === undefined || keep.has(field))
				.map(([column, value]) => {
					const field = columns.get(column);
					return [column, field === undefined ? value : (storedWireValue(field, value) ?? value)];
				})
		);
	const sent = (set: RowData): RowData =>
		Object.fromEntries(Object.entries(shown(set)).filter(([field]) => !STAMPS.has(field)));
	return input.changes.map((change) => ({
		before: change.before === null ? null : shown(change.before),
		set: sent(change.set),
		after: change.after === null ? null : shown(change.after)
	}));
}
/** Row `s` is one of `rows`, held by the attempt this generation runs: each by its key, never a scan of the run table. */
const heldBy = (c: Chain, rows: readonly Row[]): string => {
	const held = c.p(
		Object.fromEntries(rows.map((row) => [row.id, ATTEMPT.map((column) => row[column])]))
	);
	return [
		inState(TAKES.held, 's.'),
		`s.id = ANY(ARRAY(SELECT jsonb_object_keys(${held}::jsonb)))`,
		...ATTEMPT.map((column, at) => `s.${column} = (${held}::jsonb->s.id->>${at})::int`)
	].join(' AND ');
};
/** SQL over a held row `s`: what `decide` answers for its automation turned on or off. */
const byOff = (decide: (off: boolean) => string): string =>
	caseSql([['off', isDisabledSql('s.automation')]], (held) => decide(held.has('off')));
/**
 * The runs that write or send a person their answer: none waits for the host's memory (`RunUnits`). A system agent's
 * turn does, once its conversation is known (`makeTurnRunner`).
 */
const ANSWERING: ReadonlySet<string> = new Set([
	TURN_RUN,
	SCHEDULED_RUN,
	THROTTLE_RUN,
	CHANNEL_TRIAGE,
	DELIVER
]);
const SettledWithNext = Schema.Struct({
	...CapturedResult.fields,
	next_queued: Schema.NullOr(Schema.String)
});

export const makeRunExecutor = Effect.fn('Runs.executor')(function* (
	parking: ReturnType<typeof makeParking>,
	halts: Map<string, Deferred.Deferred<void>>,
	stopping: Set<string>,
	prune: Effect.Success<ReturnType<typeof makePruner>>['prune'],
	ended: Effect.Success<typeof makeRunsEnded>
) {
	const m = yield* Manifest,
		db = yield* TenantDb,
		audit = yield* Audit,
		live = yield* Live,
		deadlines = yield* Deadlines;
	const identity = yield* Identity,
		automations = yield* Automations,
		registry = yield* RunHandlers,
		ends = yield* RunEnds,
		logs = yield* Logs;
	/** Per-key rapid-wake timestamps for the spin-loop breaker (`LIMITS.wakeSpin`). */
	const wakeSpins = new Map<string, number[]>();
	let pruneSpinsAt = 0;
	/** A close cut these runs: the next generation runs them again, with no loss counted (or settles them to `'stopped'` if disabled). A fired slot with no row yet gets one. */
	const interrupted = Effect.fn('Runs.interrupted')(function* (
		rows: readonly Row[],
		message: string,
		ledger: Ledger = QUEUED
	) {
		if (!ledger.written()) yield* ledger.record;
		const at = iso(yield* Clock.currentTimeMillis);
		const c = new Chain(),
			atIso = `${c.p(at)}::timestamptz`,
			error = `${c.p({ code: 'interrupted', message })}::jsonb`;
		const set = (column: (state: 'running' | 'stopped') => string) =>
			byOff((off) => column(goesOn('running', off)));
		runPiece(
			c,
			'interrupted',
			`UPDATE sys_run s SET
				state = ${set((state) => `'${state}'`)},
				key = ${set((state) => (state === 'stopped' ? 'NULL' : 's.key'))},
				finished_at = ${set((state) => (state === 'stopped' ? atIso : 's.finished_at'))},
				error = ${set((state) => (state === 'stopped' ? DISABLED_ERROR_SQL : error))}
				WHERE ${heldBy(c, rows)}`,
			{ returning: 's.id, s.state' }
		);
		const answer = yield* nativeCommit(
			db.write,
			live.publish,
			c,
			Schema.Struct({ ...CapturedResult.fields, stopped: Schema.Array(Schema.String) }),
			`(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM interrupted WHERE state = 'stopped') AS stopped`
		);
		if (answer.stopped.length > 0) yield* PubSub.publish(ends, answer.stopped);
	});
	/**
	 * `work` with the lease of each of `rows` renewed while it runs (a claimed batch waiting its turn included); a renewal
	 * that fails is retried at the next beat, inside the lease.
	 */
	const leased = <A, E, R>(rows: readonly Row[], work: Effect.Effect<A, E, R>) =>
		Effect.scoped(
			Effect.andThen(
				Effect.forkScoped(
					Effect.gen(function* () {
						const c = new Chain();
						yield* db
							.write({
								text: `UPDATE sys_run s SET started_at = ${c.p(iso(yield* Clock.currentTimeMillis))}::timestamptz WHERE ${heldBy(c, rows)}`,
								params: c.params
							})
							.pipe(
								Effect.catch((cause) => Effect.logWarning('A run lease did not renew.', cause))
							);
					}).pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_MS)), Effect.delay(HEARTBEAT_MS))
				),
				work
			)
		);
	const settle = Effect.fn('Runs.settle')(function* (
		rows: readonly Row[],
		head: Row,
		spec: ExecutionSpec | undefined,
		outcome: GuestOutcome,
		now: number,
		warnings: readonly string[],
		job?: AutomationJob
	) {
		const platformRetry = yield* registry.retry(head.automation),
			policy = spec?.retry ?? Option.getOrUndefined(platformRetry);
		const end = outcome.kind === 'ok' ? 'ok' : retriable(outcome) ? 'transient' : 'failed';
		const settles = (off: boolean) => settledRun(end, head.attempts, policy?.attempts ?? 1, off);
		const state = settles(false),
			retry = state === 'queued';
		const at = yield* Clock.currentTimeMillis,
			jitter = 0.5 + (yield* Random.next);
		const backoffMs = yield* Effect.fromResult(duration(policy?.backoff ?? '10s'));
		const wait = retryDelay(head.attempts, backoffMs, 3_600_000, jitter),
			due = retry ? due_at(at, at + wait) : null;
		const error: RunError | null =
			outcome.kind === 'ok'
				? null
				: outcome.kind === 'refused'
					? {
							code: outcome.code ?? 'refused',
							message: outcome.message,
							...(outcome.field === undefined ? {} : { field: outcome.field }),
							...(outcome.row === undefined ? {} : { row: outcome.row }),
							...(outcome.rows === undefined ? {} : { rows: outcome.rows }),
							...(outcome.rule === undefined ? {} : { rule: outcome.rule }),
							...(outcome.data === undefined ? {} : { data: outcome.data }),
							...(outcome.records === undefined ? {} : { records: outcome.records }),
							...(outcome.invocation === undefined ? {} : { invocation: outcome.invocation })
						}
					: outcome.error.cause instanceof DbError
						? {
								code: outcome.error.code,
								message: outcome.error.message,
								sqlstate: outcome.error.cause.sqlstate,
								...(outcome.error.cause.outcome_unknown === true
									? { outcome_unknown: true as const }
									: {})
							}
						: {
								code: outcome.error.code,
								message: outcome.error.message
							};
		const attemptMeta = {
			attempt: head.attempts,
			at: iso(at),
			...(warnings.length === 0 ? {} : { warnings }),
			...(head.cause === 'cron' && now - Date.parse(head.due_at) > 60_000
				? { missed: true as const }
				: {})
		};
		const result: RunAttempt =
			outcome.kind === 'ok'
				? { ...attemptMeta, state: 'succeeded', output: outcome.output }
				: {
						...attemptMeta,
						state: retry ? 'queued' : 'failed',
						...(error === null ? {} : { error })
					};
		const c = new Chain();
		// only this attempt settles its row: a stopped run, or one its lease handed to a later attempt, stays as it is
		const stateSql = c.p(state),
			errorSql = `${c.p(error)}::jsonb`,
			finishedSql = `${c.p(iso(at))}::timestamptz`,
			dueSql = `coalesce(${c.p(due === null ? null : iso(due))}::timestamptz, s.due_at)`;
		const set = (column: (state: ReturnType<typeof settledRun>) => string) =>
			byOff((off) => column(settles(off)));
		runPiece(
			c,
			'done',
			`UPDATE sys_run s SET state = ${set((next) => (next === 'stopped' ? `'stopped'` : stateSql))}, key = ${set((next) => (next === 'stopped' ? 'NULL' : 's.key'))}, output = ${c.p(outcome.kind === 'ok' ? JSON.stringify(outcome.output) : null)}::jsonb, error = ${set((next) => (next === 'stopped' ? DISABLED_ERROR_SQL : errorSql))}, finished_at = ${set((next) => (next === 'queued' ? 'NULL' : finishedSql))}, due_at = ${set((next) => (next === 'stopped' ? 's.due_at' : dueSql))}, results = s.results || jsonb_build_array(${c.p(result)}::jsonb) WHERE ${heldBy(c, rows)}`,
			{ returning: 's.id, s.state, s.due_at' }
		);
		let spinClamped = false;
		const schedules = state === 'succeeded' ? job?.schedules : undefined;
		const admitted = 'EXISTS (SELECT 1 FROM done)';
		if (schedules?.length && head.trigger?.kind === 'system' && head.trigger.cause === 'time')
			c.assert(
				timerCurrent(c, { id: head.id, attempt: head.attempts, records: head.trigger.records }),
				'fingerprint',
				null,
				admitted
			);
		const next = schedules?.length
			? scheduleChanges(c, schedules, at, admitted, (s, due) => {
					const spinKey = `${s.automation}:${s.key ?? ''}`;
					let schedDue =
						s.self && s.key !== undefined && scheduleKey(s.automation, s.key) === head.run_key
							? self_schedule_due_at(at, s.at, s.grainSeconds)
							: due;
					if (s.self && head.cause === 'schedule' && schedDue - at < LIMITS.wakeSpin.gapMs) {
						if (at >= pruneSpinsAt) {
							for (const [key, times] of wakeSpins)
								if ((times.at(-1) ?? 0) < at - LIMITS.wakeSpin.windowMs) wakeSpins.delete(key);
							pruneSpinsAt = at + LIMITS.wakeSpin.windowMs;
						}
						const recent = (wakeSpins.get(spinKey) ?? []).filter(
							(ts) => ts >= at - LIMITS.wakeSpin.windowMs
						);
						recent.push(at);
						wakeSpins.set(spinKey, recent);
						if (recent.length >= LIMITS.wakeSpin.limit) {
							schedDue = at + LIMITS.wakeSpin.backoffMs;
							spinClamped = true;
						}
					} else if (s.self) {
						wakeSpins.delete(spinKey);
					}
					return schedDue;
				})
			: undefined;
		if (spinClamped) {
			yield* logs.write({
				severity: 'warn',
				event: 'schedule.spin',
				attributes: { seconds: LIMITS.wakeSpin.backoffMs / 1000 }
			});
		}
		const rawCommit: Effect.Effect<
			typeof CapturedResult.Type & { readonly next_queued: string | null | undefined },
			DbError | FuselageError
		> =
			next === undefined
				? nativeCommit(db.write, live.publish, c, CapturedResult).pipe(
						Effect.map((r) => ({ ...r, next_queued: undefined }))
					)
				: nativeCommit(
						scheduleWrite(c, db, job?.scheduleReads, admitted),
						live.publish,
						c,
						SettledWithNext,
						`${next}::text AS next_queued`
					);
		const commit = rawCommit.pipe(
			Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4, while: is_transient })
		);
		const settledEffect =
			spec === undefined
				? commit
				: audited(
						db,
						{
							category: 'automation',
							action: `${head.automation}.finish`,
							actor: { kind: 'system', id: head.id, label: null },
							run: head.id,
							payload: {
								automation: head.automation,
								runIds: rows.map((row) => row.id),
								result
							}
						},
						commit
					).pipe(Effect.provideService(Audit, audit));
		const settled = yield* settledEffect.pipe(
			Effect.catchIf(scheduleConflict, () => Effect.succeed('conflict' as const)),
			// the row stays running: its lease hands it to a later attempt
			Effect.catch((cause) =>
				Effect.logError('A run did not settle; its lease will reclaim it.', {
					run: head.id,
					cause
				}).pipe(Effect.as(undefined))
			)
		);
		if (settled === 'conflict') return settled;
		if (settled === undefined) return null;
		const committed = settled.captured.map((row) => row.id);
		const endedIds = settled.captured
			.filter((row) => row.new?.['state'] !== 'queued')
			.map((row) => row.id);
		if (settled.next_queued !== undefined) {
			if (settled.next_queued === null || schedules?.some((s) => s.kind === 'cancel'))
				yield* deadlines.settle(settled.next_queued);
			else yield* deadlines.announce(settled.next_queued);
		}
		if (endedIds.length > 0) yield* PubSub.publish(ends, endedIds);
		// a run stopped while it ran, or handed to a later attempt, did not end here
		if (committed.includes(head.id)) yield* ended.settled(head, outcome, { due, ms: at - now });
		if (spinClamped && committed.includes(head.id)) yield* ended.paced(head);
		const stoppedByDisable =
			retry &&
			settled.captured.length > 0 &&
			settled.captured.every((row) => row.new?.['state'] === 'stopped');
		return settled.next_queued == null
			? stoppedByDisable
				? null
				: due
			: Date.parse(settled.next_queued);
	});
	/**
	 * A long 2-arg `ctx.query.<model>(read, onBatch)` yielded a durable continuation slice: requeue immediately with
	 * `progress -> '$scan'` preserved and attempts reset so the next slice starts with a fresh crossing/CPU budget
	 * (or settle directly to `'stopped'` if the automation was turned off while running).
	 */
	const requeueContinuation = Effect.fn('Runs.requeueContinuation')(function* (
		rows: readonly Row[]
	) {
		const at = yield* Clock.currentTimeMillis;
		const c = new Chain(),
			atIso = `${c.p(iso(at))}::timestamptz`;
		const set = (column: (next: ReturnType<typeof continuedRun>) => string) =>
			byOff((off) => column(continuedRun(off)));
		runPiece(
			c,
			'continued',
			`UPDATE sys_run s SET
				state = ${set((next) => `'${next.state}'`)},
				key = ${set((next) => (next.state === 'stopped' ? 'NULL' : 's.key'))},
				attempts = ${set((next) => (next.attempts === 'kept' ? 's.attempts' : String(next.attempts)))},
				started_at = ${set((next) => (next.state === 'stopped' ? 's.started_at' : 'NULL'))},
				finished_at = ${set((next) => (next.state === 'stopped' ? atIso : 'NULL'))},
				error = ${set((next) => (next.state === 'stopped' ? DISABLED_ERROR_SQL : 's.error'))},
				due_at = ${set((next) => (next.state === 'stopped' ? 's.due_at' : atIso))}
			WHERE ${heldBy(c, rows)}`,
			{ returning: 's.id, s.state' }
		);
		const answer = yield* nativeCommit(
			db.write,
			live.publish,
			c,
			Schema.Struct({ ...CapturedResult.fields, stopped: Schema.Array(Schema.String) }),
			`(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM continued WHERE state = 'stopped') AS stopped`
		).pipe(
			Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4, while: is_transient }),
			Effect.catch((cause) =>
				Effect.logError('A continued scan run did not requeue; its lease will reclaim it.', {
					run: rows[0]?.id,
					cause
				}).pipe(Effect.as(undefined))
			)
		);
		if (answer === undefined) return null;
		if (answer.stopped.length > 0) {
			yield* PubSub.publish(ends, answer.stopped);
			return null;
		}
		return at;
	});
	const execute = Effect.fn('Runs.execute')(
		function* (rows: readonly Row[], ledger: Ledger = QUEUED) {
			const first = rows[0];
			if (first === undefined) return [];
			if (!ANSWERING.has(first.automation)) {
				yield* (yield* RunUnits).next();
				// the host found memory for a generation that is closing: the run starts in the next one
				if (parking.parked) {
					yield* interrupted(rows, 'The run had not started when its generation closed.', ledger);
					return [];
				}
			}
			let head = first;
			if (first.trigger?.kind === 'system' && first.trigger.cause === 'time') {
				const records = yield* liveTimerRecords(db, first.id, first.attempts);
				if (records.length === 0) {
					const c = new Chain();
					runPiece(
						c,
						'skipped',
						`UPDATE sys_run s SET state='skipped',
						finished_at=${c.p(iso(yield* Clock.currentTimeMillis))}::timestamptz
						WHERE ${heldBy(c, rows)}`
					);
					const skipped = yield* nativeCommit(db.write, live.publish, c, CapturedResult);
					if (skipped.captured.length) yield* PubSub.publish(ends, [first.id]);
					return [];
				}
				head = { ...first, trigger: { ...first.trigger, records } };
			}
			const now = yield* Clock.currentTimeMillis,
				effect = effectOf(m, head.automation),
				spec = m.automations[head.automation] ?? (effect === undefined ? undefined : EFFECT),
				dues: number[] = [],
				warnings: string[] = [];
			let activeJob: AutomationJob | undefined;
			if (spec !== undefined) parking.enter(head.id);
			let input: Json = head.input;
			const decoded =
				spec?.input === undefined ? undefined : decodeAutomationInput(spec.input, input);
			let outcome: GuestOutcome;
			const handler =
				head.automation === PRUNE
					? Option.some<RunHandler>(() =>
							prune(now).pipe(Effect.map((result): Json => ({ ...result })))
						)
					: yield* registry.handler(head.automation);
			if (spec === undefined && Option.isSome(handler)) {
				// Platform handlers own their I/O and page statements, so claim a fired slot before handing them control.
				// A queued attempt already has its lease; a repeated cron slot must never enter the handler again, unless
				// it is idempotent (a sync read): then the slot is claimed once it wrote or failed, and a quiet one is not.
				if (!ledger.written() && !registry.idempotent(head.automation) && !(yield* ledger.record))
					return dues;
				outcome = yield* handler.value(input, head).pipe(
					Effect.map((output): GuestOutcome => ({ kind: 'ok', output })),
					Effect.catch((error) =>
						Effect.succeed({
							kind: 'failed',
							error:
								error._tag === 'FuselageError'
									? error
									: FuselageError.make(
											is_transient(error) ? 'upstream' : 'internal',
											'guest',
											error.message,
											error
										)
						} satisfies GuestOutcome)
					)
				);
			} else if (spec === undefined)
				outcome = {
					kind: 'failed',
					error: FuselageError.make(
						'unknown_automation',
						'admission',
						`no automation '${head.automation}'`
					)
				};
			else if (decoded !== undefined && decoded.problems.length > 0)
				outcome = {
					kind: 'failed',
					error: FuselageError.make('invalid_input', 'decode', 'The run input did not decode.')
				};
			else {
				if (decoded?.value !== undefined) input = decoded.value;
				// an effect runs as its writer; an automation as the system identity with its policies
				const automation = m.automations[head.automation];
				const holder: Holder | undefined =
					automation === undefined
						? (head.starter ?? undefined)
						: policyHolder(head, automation.policies);
				const images = effect === undefined ? undefined : effectImages(input);
				// an effect's writer is judged as they are now: one no longer active fails the run, never the wake
				const writer =
					holder !== undefined && images !== undefined && Option.isSome(images)
						? yield* Effect.result(identity.authority(holder))
						: undefined;
				if (holder === undefined)
					outcome = {
						kind: 'failed',
						error: FuselageError.make('no_trigger', 'admission', 'the run has no starter')
					};
				else if (images !== undefined && Option.isNone(images))
					outcome = {
						kind: 'failed',
						error: FuselageError.make(
							'invalid_input',
							'decode',
							'The effect run input did not decode.'
						)
					};
				else if (writer !== undefined && Result.isFailure(writer))
					outcome = { kind: 'failed', error: writer.failure };
				else {
					// an effect's images as its writer reads them, handed over as the body's first argument
					if (
						effect !== undefined &&
						images !== undefined &&
						Option.isSome(images) &&
						writer !== undefined &&
						Result.isSuccess(writer)
					)
						input = writerInput(m, writer.success, effect.model, images.value);
					const halt = yield* Deferred.make<void>();
					halts.set(head.id, halt);
					const job: AutomationJob = {
						ids: rows.map((row) => row.id),
						record: ledger.record,
						halt,
						stopped: () => stopping.has(head.id),
						stop: () => stopping.add(head.id),
						dues,
						warnings,
						schedules: []
					};
					activeJob = job;
					outcome = yield* automations
						.invoke(head, holder, input, job)
						.pipe(Effect.ensuring(Effect.sync(() => halts.delete(head.id))));
					if (job.suspension !== undefined) {
						const due = yield* requeueContinuation(rows);
						if (due !== null) dues.push(due);
						return dues;
					}
				}
			}
			if (outcome.kind === 'ok' && spec !== undefined) {
				const decoded = yield* Effect.result(decodeOutput(m, spec.output, outcome.output));
				outcome =
					decoded._tag === 'Success'
						? { ...outcome, output: decoded.success }
						: { kind: 'failed', error: decoded.failure };
			}
			if (outcome.kind === 'failed' && outcome.error.code === 'interrupted') {
				yield* interrupted(rows, outcome.error.message, ledger);
				return dues;
			}
			if (!ledger.written()) {
				// An authored cron that only read (and staged no schedules) writes nothing, nor an idempotent handler's slot that wrote nothing.
				const hasScheduledWork = activeJob !== undefined && activeJob.schedules.length > 0;
				const idle =
					outcome.kind === 'ok' &&
					!hasScheduledWork &&
					(spec !== undefined ||
						(Predicate.isObject(outcome.output) && outcome.output['pages'] === 0));
				if (idle || !(yield* ledger.record)) return dues;
			}
			let due = yield* settle(rows, head, spec, outcome, now, warnings, activeJob);
			if (due === 'conflict') due = yield* settle(rows, head, spec, staleSchedule, now, warnings);
			if (typeof due === 'number') dues.push(due);
			return dues;
		},
		(effect, rows, ledger?: Ledger) =>
			effect.pipe(
				(work) => {
					const [head] = rows;
					if (head === undefined) return work;
					const traced = madeBy({
						...originOfRun(head, authored(m, head.automation)),
						invocation: `${head.id}:${head.attempts}`
					})(work);
					return ANSWERING.has(head.automation) ? traced : db.background(traced);
				},
				Effect.onInterrupt(() =>
					interrupted(rows, 'The run was interrupted while its generation was draining.', ledger)
				),
				Effect.ensuring(
					Effect.sync(() => {
						for (const row of rows) stopping.delete(row.id);
						const head = rows[0];
						if (head !== undefined) parking.leave(head.id);
					})
				)
			)
	);
	return { execute, leased };
});
