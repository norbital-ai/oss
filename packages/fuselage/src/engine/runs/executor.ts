// Durable attempt execution and settlement share one generation's stop and parking controls.
import { Clock, Deferred, Effect, Option, Predicate, PubSub, Random, Result, Schedule, Schema } from 'effect';

import type { EffectEvent } from '../../protocol/effect-events.ts';
import type { AutomationSpec } from '../../decl/runtime/automation.ts';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { exposed, viewOutput, type Holder } from '../access/authority.ts';
import { Audit } from '../audit.ts';
import { audited } from '../audit-operation.ts';
import { decodeAutomationInput } from '../callables/decode.ts';
import { decodeOutput } from '../callables/output.ts';
import type { Authority, GuestOutcome, RowData } from '../contracts.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { storedWireValue } from '../db/stored.ts';
import { catalog_of } from '../access/pred.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { DbError } from '@norbital-ai/host-api';
import { is_transient } from '../errors.ts';
import type { EngineManifest } from '../manifest.ts';
import type { makeParking } from '../parking.ts';
import { Logs, RunUnits } from '../ports.ts';
import { WorkspaceAlertsService } from '../alerts.ts';
import { Automations, Deadlines, Identity, Live, Manifest, RunEnds, RunHandlers, type AutomationJob, type RunHandler } from '../services.ts';
import { retryDelay } from '../queue.ts';
import { Chain } from '../write/sql.ts';
import type { RunAttempt, RunError } from './attempt.ts';
import { effectImages, EffectInput } from './input.ts';
import { QUEUED, type Ledger } from './ledger.ts';
import { PRUNE, type makePruner } from './prune.ts';
import { effectOf, enqueue, next_due, wakeKey } from './queue.ts';
import { runPiece, type Row } from './rows.ts';
import { duration, due_at, exact_due_at, iso } from './time.ts';
import { LIMITS } from '../contracts.ts';
import { waitJson } from './wait.ts';

/**
 * A run retries a transient failure and a write that lost a race. The guest settles an act conflict as a
 * refusal with code `conflict`, so that one is read off the refusal.
 */
export const retriable = (outcome: GuestOutcome): boolean =>
	outcome.kind === 'failed'
		? is_transient(outcome.error)
		: outcome.kind === 'refused' && outcome.code === 'conflict';

/** A model effect's run: the writer's authority (`sys_run.starter`), retried 3 times; it holds no policy of its own. */
const EFFECT: Pick<Extract<AutomationSpec, { mode?: 'job' }>, 'description' | 'retry' | 'input' | 'output'> = {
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
/**
 * An effect's images as its writer reads them: the root fields of the writer's output of the model (`default` when it
 * holds it, else the first named output it holds, in declaration order). A writer holding none sees its own write as
 * stored, as a system read does: the rows are its own write, admitted by its grant.
 */
function writerInput(
	m: EngineManifest,
	a: Authority,
	model: string,
	input: typeof EffectInput.Type
): { readonly changes: Json; readonly event: EffectEvent } {
	const output = viewOutput(m, a, model);
	const keep = a.admin || output === undefined ? undefined : new Set(['id', 'revision', ...exposed(m, model, model, model, output)]);
	// stored images keep int8 and numeric cells as exact text; the body reads them as the read compiler's wire values
	const columns = new Map([...(catalog_of(m).models.get(model)?.fields.values() ?? [])]
		.filter((field) => field.arms === undefined).map((field) => [field.column, field]));
	const shown = (image: RowData): RowData => Object.fromEntries(Object.entries(image)
		.filter(([field]) => keep === undefined || keep.has(field))
		.map(([column, value]) => {
			const field = columns.get(column);
			return [column, field === undefined ? value : storedWireValue(field, value) ?? value];
		}));
	const changes = input.changes.map((change) => ({
		before: change.before === null ? null : shown(change.before),
		set: shown(change.set),
		after: change.after === null ? null : shown(change.after)
	}));
	const event = input.event.kind === 'write' ? input.event : {
		...input.event,
		records: input.event.records.map((record) => ({
			id: record.id,
			row: record.row === null ? null : shown(record.row)
		}))
	};
	return { changes, event };
}
/** Row `s` is one of `rows` at the attempt this generation runs. */
const attemptOf = (c: Chain, rows: readonly Row[]): string =>
	`EXISTS (SELECT 1 FROM jsonb_to_recordset(${c.p(rows.map((row) => ({ id: row.id, attempts: row.attempts })))}::jsonb)
	AS x(id text, attempts int) WHERE x.id = s.id AND x.attempts = s.attempts)`;
/** How long a running attempt holds its row (`started_at` is its stamp), and how often it renews it while it runs. */
export const RUN_LEASE_MS = 30 * 60_000;
const HEARTBEAT_MS = RUN_LEASE_MS / 3;
const SettledWithNext = Schema.Struct({
	...CapturedResult.fields,
	next_queued: Schema.NullOr(Schema.String)
});
const SuspendResult = Schema.Struct({
	...CapturedResult.fields,
	due: Schema.NullOr(Schema.String)
});
export const makeRunExecutor = Effect.fn('Runs.executor')(function* (
	parking: ReturnType<typeof makeParking>,
	halts: Map<string, Deferred.Deferred<void>>,
	stopping: Set<string>,
	prune: Effect.Success<ReturnType<typeof makePruner>>['prune']
) {
	const m = yield* Manifest, db = yield* TenantDb, audit = yield* Audit, live = yield* Live, deadlines = yield* Deadlines;
	const identity = yield* Identity, automations = yield* Automations, registry = yield* RunHandlers, ends = yield* RunEnds, logs = yield* Logs;
	const alerts = yield* Effect.serviceOption(WorkspaceAlertsService);
	/** Per-key rapid-wake timestamps for the spin-loop breaker (`LIMITS.wakeSpin`). */
	const wakeSpins = new Map<string, number[]>();
	const interrupted = Effect.fn('Runs.interrupted')(function* (rows: readonly Row[], message: string) {
			const c = new Chain();
			runPiece(c, 'interrupted', `UPDATE sys_run s SET error = ${c.p({ code: 'interrupted', message })}::jsonb
				WHERE s.state = 'running' AND ${attemptOf(c, rows)}`);
			yield* nativeCommit(db.write, live.publish, c, CapturedResult);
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
								text: `UPDATE sys_run s SET started_at = ${c.p(iso(yield* Clock.currentTimeMillis))}::timestamptz WHERE s.state = 'running' AND ${attemptOf(c, rows)}`,
								params: c.params
							})
							.pipe(Effect.catch((cause) => Effect.logWarning('A run lease did not renew.', cause)));
					}).pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_MS)), Effect.delay(HEARTBEAT_MS))
				),
				work
			)
		);
	const settle = Effect.fn('Runs.settle')(function* (
		rows: readonly Row[], head: Row, spec: ExecutionSpec | undefined,
		outcome: GuestOutcome, now: number, warnings: readonly string[], job?: AutomationJob
	) {
		const platformRetry = yield* registry.retry(head.automation),
			policy = spec?.retry ?? Option.getOrUndefined(platformRetry);
		const retry = retriable(outcome) && head.attempts < (policy?.attempts ?? 1);
		const at = yield* Clock.currentTimeMillis,
			jitter = 0.5 + (yield* Random.next);
		const wait = retryDelay(head.attempts, duration(policy?.backoff ?? '10s'), 3_600_000, jitter),
			due = retry ? due_at(at, at + wait) : null;
		const state = retry ? 'queued' : outcome.kind === 'ok' ? 'succeeded' : 'failed';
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
								...(outcome.error.cause.outcome_unknown === true ? { outcome_unknown: true as const } : {})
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
		runPiece(c,
			'done',
			`UPDATE sys_run s SET state = ${c.p(state)}, output = ${c.p(outcome.kind === 'ok' ? JSON.stringify(outcome.output) : null)}::jsonb, error = ${c.p(error)}::jsonb, finished_at = ${state === 'queued' ? 'NULL' : `${c.p(iso(at))}::timestamptz`}, due_at = coalesce(${c.p(due === null ? null : iso(due))}::timestamptz, s.due_at), results = s.results || jsonb_build_array(${c.p(result)}::jsonb) WHERE s.state = 'running' AND ${attemptOf(c, rows)}`,
			{ returning: 's.id, s.state, s.due_at' }
		);
		let wakeMinDue: number | null = null;
		let needsSettle = job?.cancelled === true;
		let spinClamped = false;
		const cancelledCtes: string[] = [];
		const enqueuedCtes: string[] = [];
		if (state === 'succeeded' && job !== undefined && job.wakes.size > 0) {
			let idx = 0;
			for (const w of job.wakes.values()) {
				const fullKey = wakeKey(head.automation, w.key);
				if (w.at === null) {
					needsSettle = true;
					const cancelName = `wake_cancel_${idx++}`;
					cancelledCtes.push(cancelName);
					runPiece(
						c,
						cancelName,
						`DELETE FROM sys_run WHERE automation = ${c.p(head.automation)} AND key = ${c.p(fullKey)} AND state = 'queued' AND attempts = 0 AND EXISTS (SELECT 1 FROM done)`,
						{ returning: 'id' }
					);
				} else {
					let wakeDue = exact_due_at(at, w.at);
					if (head.cause === 'wake' && wakeDue - at < LIMITS.wakeSpin.gapMs) {
						const recent = (wakeSpins.get(fullKey) ?? []).filter(
							(ts) => ts >= at - LIMITS.wakeSpin.windowMs
						);
						recent.push(at);
						wakeSpins.set(fullKey, recent);
						if (recent.length >= LIMITS.wakeSpin.limit) {
							wakeDue = at + LIMITS.wakeSpin.backoffMs;
							spinClamped = true;
						}
					} else {
						wakeSpins.delete(fullKey);
					}
					enqueuedCtes.push(
						enqueue(
							c,
							[
								{
									automation: head.automation,
									input: w.input,
									due_at: iso(wakeDue),
									key: fullKey,
									cause: 'wake',
									depth: 0,
									trigger: {
										kind: 'system',
										cause: 'wake',
										key: w.key,
										scheduled_at: iso(w.at)
									}
								}
							],
							{ when: 'EXISTS (SELECT 1 FROM done)', conflict: w.conflict }
						)
					);
					wakeMinDue = wakeMinDue === null ? wakeDue : Math.min(wakeMinDue, wakeDue);
				}
			}
		}
		if (spinClamped) {
			logs.write({
				at: iso(at),
				severity: 'warn',
				event: 'wake.spin',
				invocation: head.id,
				run: head.id,
				conversation: null,
				turn: null,
				attributes: {
					automation: head.automation,
					message: `Wake spin detected; backed off to ${LIMITS.wakeSpin.backoffMs / 1000}s.`
				}
			});
		}
		const excluded = [...cancelledCtes, ...enqueuedCtes];
		const excludedSql =
			excluded.length === 0
				? ''
				: ` AND id NOT IN (${excluded.map((name) => `SELECT id FROM ${name}`).join(' UNION ALL ')})`;
		type SettleOutcome =
			| {
					readonly _tag: 'WithNext';
					readonly captured: (typeof CapturedResult.Type)['captured'];
					readonly next_queued: string | null;
			  }
			| {
					readonly _tag: 'Plain';
					readonly captured: (typeof CapturedResult.Type)['captured'];
			  };
		const rawCommit: Effect.Effect<SettleOutcome, FuselageError | DbError> = needsSettle
			? nativeCommit(
					db.write,
					live.publish,
					c,
					SettledWithNext,
					`least((SELECT min(due_at) FROM sys_run WHERE state = 'queued'${excludedSql}), (SELECT min(due_at) FROM done WHERE state = 'queued'), ${next_due(c)})::text AS next_queued`
				).pipe(
					Effect.map(
						(value): SettleOutcome => ({
							_tag: 'WithNext',
							captured: value.captured,
							next_queued: value.next_queued
						})
					)
				)
			: nativeCommit(db.write, live.publish, c, CapturedResult).pipe(
					Effect.map((value): SettleOutcome => ({ _tag: 'Plain', captured: value.captured }))
				);
		const commit = rawCommit.pipe(
			Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4, while: is_transient })
		);
		const settledEffect: Effect.Effect<SettleOutcome, FuselageError | DbError> =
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
			// the row stays running: its lease hands it to a later attempt
			Effect.catch((cause) => Effect.logError('A run did not settle; its lease will reclaim it.', { run: head.id, cause }).pipe(Effect.as(undefined)))
		);
		if (settled === undefined) return null;
		const committed = settled.captured.map((row) => row.id);
		if (settled._tag === 'WithNext') yield* deadlines.settle(settled.next_queued);
		// a failed automation is a workspace log line: the host's own reactions (and an administrator) read it there
		if (state === 'failed' && head.automation in m.automations) {
			const baseMessage = (error?.message ?? '').slice(0, 500);
			const message =
				head.cause === 'wake'
					? `[wake horizon stopped] ${baseMessage}`.slice(0, 500)
					: baseMessage;
			logs.write({
				at: new Date(yield* Clock.currentTimeMillis).toISOString(),
				severity: 'error',
				event: 'run.failed',
				invocation: head.id,
				run: head.id,
				conversation: null,
				turn: null,
				attributes: {
					automation: head.automation,
					message
				}
			});
			if (Option.isSome(alerts))
				yield* alerts.value.automationFailed({
					automation: head.automation,
					runId: head.id,
					message
				});
		}
		if (state !== 'queued')
			yield* PubSub.publish(
				ends,
				committed
			);
		return due !== null && wakeMinDue !== null
			? Math.min(due, wakeMinDue)
			: (due ?? wakeMinDue);
	});
	/**
	 * The attempt ended at `ctx.wait`: the run waits, holding no lane, until its deadline or a wake; one that was woken
	 * while the attempt ended is queued at once. Its attempts count afresh, so every resumption keeps its retries.
	 */
	const suspend = Effect.fn('Runs.suspend')(function* (
		rows: readonly Row[],
		waiting: Extract<NonNullable<AutomationJob['suspension']>, { readonly _tag: 'Waiting' }>
	) {
		const c = new Chain(),
			now = c.p(iso(yield* Clock.currentTimeMillis)),
			woken = `s.wait->'woke' IS NOT NULL`;
		runPiece(c,
			'waited',
			`UPDATE sys_run s SET state = CASE WHEN ${woken} THEN 'queued' ELSE 'waiting' END, attempts = 0, started_at = NULL,
			due_at = CASE WHEN ${woken} THEN ${now}::timestamptz ELSE ${waiting.due === null ? `'infinity'::timestamptz` : `${c.p(iso(waiting.due))}::timestamptz`} END,
			wait = ${c.p(waitJson(waiting.state))}::jsonb || CASE WHEN ${woken} THEN jsonb_build_object('woke', s.wait->'woke') ELSE '{}'::jsonb END
			WHERE s.state = 'running' AND ${attemptOf(c, rows)}`,
			{ returning: "s.id, CASE WHEN s.state = 'queued' THEN s.due_at ELSE NULL END AS due_at" }
		);
		const answer = yield* nativeCommit(db.write, live.publish, c,
			SuspendResult,
			`(SELECT min(due_at)::text FROM waited) AS due`
		).pipe(
			Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4, while: is_transient }),
			// the row stays running: its lease hands it to a later attempt, which waits again
			Effect.catch((cause) => Effect.logError('A run did not start waiting; its lease will reclaim it.', { run: rows[0]?.id, cause }).pipe(Effect.as(undefined)))
		);
		return answer === undefined ? null : answer.due !== null ? Date.parse(answer.due) : waiting.due;
	});
	/**
	 * A long 2-arg `ctx.query(req, onBatch)` yielded a durable continuation slice: requeue immediately with
	 * `progress -> '$scan'` preserved and attempts reset so the next slice starts with a fresh crossing/CPU budget.
	 */
	const requeueContinuation = Effect.fn('Runs.requeueContinuation')(function* (rows: readonly Row[]) {
		const at = yield* Clock.currentTimeMillis;
		const c = new Chain();
		runPiece(
			c,
			'continued',
			`UPDATE sys_run s SET state = 'queued', attempts = 0, started_at = NULL, due_at = ${c.p(iso(at))}::timestamptz WHERE s.state = 'running' AND ${attemptOf(c, rows)}`,
			{ returning: 's.id' }
		);
		const answer = yield* nativeCommit(db.write, live.publish, c, CapturedResult).pipe(
			Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4, while: is_transient }),
			Effect.catch((cause) =>
				Effect.logError('A continued scan run did not requeue; its lease will reclaim it.', {
					run: rows[0]?.id,
					cause
				}).pipe(Effect.as(undefined))
			)
		);
		return answer === undefined ? null : at;
	});
	const execute = Effect.fn('Runs.execute')(function* (rows: readonly Row[], ledger: Ledger = QUEUED) {
			const head = rows[0];
			if (head === undefined) return [];
			yield* (yield* RunUnits).next();
			const now = yield* Clock.currentTimeMillis,
				effect = effectOf(m, head.automation),
				spec = m.automations[head.automation] ?? (effect === undefined ? undefined : EFFECT),
				dues: number[] = [],
				warnings: string[] = [];
			let activeJob: AutomationJob | undefined;
			if (spec !== undefined) parking.enter(head.id);
			let input: Json = head.input;
			const decoded = spec?.input === undefined ? undefined : decodeAutomationInput(spec.input, input);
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
									: FuselageError.make(is_transient(error) ? 'upstream' : 'internal', 'guest', error.message, error)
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
				else if (writer !== undefined && Result.isFailure(writer)) outcome = { kind: 'failed', error: writer.failure };
				else {
					let event: EffectEvent | undefined;
					// an effect's images as its writer reads them, handed over as the body's first argument
					if (effect !== undefined && images !== undefined && Option.isSome(images) && writer !== undefined && Result.isSuccess(writer)) {
						const shown = writerInput(m, writer.success, effect.model, images.value);
						input = shown.changes;
						event = shown.event;
					}
					const halt = yield* Deferred.make<void>();
					halts.set(head.id, halt);
					const job: AutomationJob = {
						...(event === undefined ? {} : { event }),
						ids: rows.map((row) => row.id), record: ledger.record, halt,
						stopped: () => stopping.has(head.id), stop: () => stopping.add(head.id), dues, warnings,
						wakes: new Map()
					};
					activeJob = job;
					outcome = yield* automations.invoke(head, holder, input, job).pipe(Effect.ensuring(Effect.sync(() => halts.delete(head.id))));
					if (job.suspension !== undefined) {
						if (job.suspension._tag === 'Waiting') {
							const due = yield* suspend(rows, job.suspension);
							if (due !== null) dues.push(due);
							return dues;
						}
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
				yield* interrupted(rows, outcome.error.message);
				return dues;
			}
			if (!ledger.written()) {
				// An authored cron that only read (and staged no wakeups) writes nothing, nor an idempotent handler's slot that wrote nothing.
				const hasWakeWork = activeJob !== undefined && (activeJob.wakes.size > 0 || activeJob.cancelled === true);
				const idle =
					outcome.kind === 'ok' &&
					!hasWakeWork &&
					(spec !== undefined ||
						(Predicate.isObject(outcome.output) && outcome.output['pages'] === 0));
				if (idle || !(yield* ledger.record)) return dues;
			}
			const due = yield* settle(rows, head, spec, outcome, now, warnings, activeJob);
			if (due !== null) dues.push(due);
			return dues;
		}, (effect, rows, _ledger?: Ledger) => effect.pipe(
			Effect.onInterrupt(() =>
				interrupted(rows, 'The run was interrupted while its generation was draining.')
			),
			Effect.ensuring(
				Effect.sync(() => {
					for (const row of rows) stopping.delete(row.id);
					const head = rows[0];
					if (head !== undefined) parking.leave(head.id);
				})
			)
		));
	return { execute, leased };
});
