// The tenant database (per activation): complete, bounded SQL work, failing with the
// driver's `DbError` (the SQLSTATE the write compiler maps to a refusal) and, for a typed read, `FuselageError`
// naming the table of a row that does not decode. Batches release their connection before answering.
import { Clock, Context, Deferred, Effect, Semaphore, type Option, type Schema } from 'effect';
import { DbError, type Lock, type RawDb, type Rows, type Sql } from '@norbital-ai/host-api';
import type { FuselageError } from '../../protocol/errors.ts';
import { decodeOne, decodeRows, decodeValue } from './rows.ts';
import { AuditMutation, auditedBatch } from '../audit-context.ts';
import {
	cancelBackgroundWaiter,
	createDbLaneState,
	drainBackgroundWaiters,
	enterInteractiveLane,
	leaveBackgroundLane,
	leaveInteractiveLane,
	requestBackgroundLane,
	type DbLane,
	type DbLaneState
} from './lanes.kernel.ts';

/** Priority lane of the current fiber's leaf SQL calls (`interactive` never waits on `background`). */
export const DbLaneContext = Context.Reference<DbLane>('fuselage/DbLane', {
	defaultValue: () => 'interactive'
});

export type SqlReadCaptureService = {
	readonly read: (
		statements: readonly Sql[],
		execute: RawDb['read']
	) => Effect.Effect<readonly Rows[], DbError>;
};
/** Set on the work a generation owes its database, so its own statements do not wait for it. */
const SqlOwed = Context.Reference<boolean>('fuselage/SqlOwed', { defaultValue: () => false });
/** The people, sessions, connections, teams, settings and approvals a statement writes; one that only reads them (a notice's recipients) names none. */
const WRITTEN =
	/\b(?:INTO|UPDATE|DELETE FROM)\s+"?(?:sys|fus)_(user|session|integration|team|config|approvals)\b/gi;
/** A database touched this recently is taken as still awake, so one more read costs no wake. */
const AWAKE_MILLIS = 5 * 60_000;
export const SqlReadCapture = Context.Reference<SqlReadCaptureService | undefined>(
	'fuselage/SqlReadCapture',
	{ defaultValue: () => undefined }
);
/** One tenant database as the engine uses it: the adapter's raw calls plus deferred setup, wake tracking and decoding reads. */
export type TenantDbShape = RawDb & {
	/**
	 * Work this generation owes its database, run once just before its first statement. A cold start owes it rather
	 * than doing it, so a request or a cron slot that needs no data leaves a database billed by the second asleep.
	 */
	readonly owe: (work: Effect.Effect<void, DbError>) => void;
	/** Settles what is owed, for work that must know its outcome before it composes a statement. */
	readonly ready: Effect.Effect<void, DbError>;
	/** Whether this generation used the database so lately that it is still awake. */
	readonly awake: Effect.Effect<boolean>;
	/**
	 * How many statements on people or sessions have finished: what a memo of either keeps beside its answer, read
	 * before the read, so a write that lands at any point after makes the answer stale at once.
	 */
	readonly identityWrites: () => number;
	/** How many writing statements on `sys_integration` have finished, so resting syncs wake on connection changes. */
	readonly integrationWrites: () => number;
	/** How many writing statements on `sys_team` have finished, so the team graph is read again. */
	readonly teamWrites: () => number;
	/** How many writing statements on `sys_config` have finished, so cached runtime settings refresh. */
	readonly configWrites: () => number;
	/** How many writing statements on `fus_approvals` have finished, so the records a person may decide are read again. */
	readonly approvalWrites: () => number;
	/**
	 * How many writing statements have finished, as `identityWrites` counts them: read before a read, it tells whether
	 * anything this generation wrote could have changed what that read saw.
	 */
	readonly writes: () => number;
	/** Work that only checks for work: unless it writes, it does not count as the database being in use. */
	readonly quietly: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	/** Runs leaf SQL statements in the throttled background lane so interactive traffic never starves. */
	readonly background: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	/** Number of interactive leaf SQL statements currently in flight on this database. */
	readonly interactiveActive: () => number;
	/** One read's rows, each decoded by `schema`. */
	readonly rows: <A>(
		schema: Schema.Decoder<A>,
		statement: Sql
	) => Effect.Effect<readonly A[], DbError | FuselageError>;
	/** The row of a read that answers at most one. */
	readonly one: <A>(
		schema: Schema.Decoder<A>,
		statement: Sql
	) => Effect.Effect<Option.Option<A>, DbError | FuselageError>;
	/** The one column of the one row a read answers. */
	readonly value: <A>(
		schema: Schema.Decoder<A>,
		statement: Sql
	) => Effect.Effect<A, DbError | FuselageError>;
	/** A write's `RETURNING` rows, each decoded by `schema`. */
	readonly returning: <A>(
		schema: Schema.Decoder<A>,
		statement: Sql,
		lock?: Lock
	) => Effect.Effect<readonly A[], DbError | FuselageError>;
};

const protocolFailure = (operation: string, detail: string) => {
	const fields = {
		sqlstate: 'XX000',
		message: `The database ${operation} returned ${detail}.${operation === 'transaction' ? ' Its commit or rollback outcome is unverified.' : ''}`
	};
	return operation === 'transaction'
		? DbError.make({ ...fields, outcome_unknown: true })
		: DbError.make(fields);
};
const complete = (
	rows: readonly Rows[],
	expected: number,
	operation: string
): Effect.Effect<readonly Rows[], DbError> => {
	if (rows.length !== expected)
		return Effect.fail(
			protocolFailure(operation, `${rows.length} statement results; expected ${expected}`)
		);
	for (let index = 0; index < expected; index++)
		if (rows[index] === undefined)
			return Effect.fail(protocolFailure(operation, `no result for statement ${index + 1}`));
	return Effect.succeed(rows);
};
/** The activation's tenant database service; `TenantDb.typed` wraps a host adapter into its shape. */
export class TenantDb extends Context.Service<TenantDb, TenantDbShape>()('fuselage/TenantDb') {
	/** An adapter's calls with the decoding reads over them. */
	static readonly typed = (adapter: RawDb): TenantDbShape => {
		let owed: Effect.Effect<void, DbError> | undefined,
			touched = Number.NEGATIVE_INFINITY,
			writes = 0,
			identity = 0,
			integrations = 0,
			teams = 0,
			configs = 0,
			approvals = 0;
		const turn = Semaphore.makeUnsafe(1);
		let laneState: DbLaneState = createDbLaneState();
		const bgQueue: Deferred.Deferred<void>[] = [];
		const wakeWaiters = () => {
			const drained = drainBackgroundWaiters(laneState);
			laneState = drained.state;
			for (let i = 0; i < drained.granted; i++) {
				const waiter = bgQueue.shift();
				if (waiter !== undefined) Deferred.doneUnsafe(waiter, Effect.void);
			}
		};
		const withLane = <A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
			Effect.gen(function* () {
				if (yield* SqlOwed) return yield* work;
				const lane = yield* DbLaneContext;
				if (lane === 'interactive') {
					return yield* Effect.acquireUseRelease(
						Effect.sync(() => {
							laneState = enterInteractiveLane(laneState);
						}),
						() => work,
						() =>
							Effect.sync(() => {
								laneState = leaveInteractiveLane(laneState);
								wakeWaiters();
							})
					);
				}
				return yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const attempt = requestBackgroundLane(laneState);
						laneState = attempt.state;
						if (!attempt.granted) {
							const waiter = Deferred.makeUnsafe<void>();
							bgQueue.push(waiter);
							yield* restore(Deferred.await(waiter)).pipe(
								Effect.onInterrupt(() =>
									Effect.sync(() => {
										const index = bgQueue.indexOf(waiter);
										if (index !== -1) {
											bgQueue.splice(index, 1);
											laneState = cancelBackgroundWaiter(laneState);
										} else {
											laneState = leaveBackgroundLane(laneState);
										}
										wakeWaiters();
									})
								)
							);
						}
						return yield* restore(work).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									laneState = leaveBackgroundLane(laneState);
									wakeWaiters();
								})
							)
						);
					})
				);
			});
		const pay = Effect.gen(function* () {
			if (owed === undefined || (yield* SqlOwed)) return;
			yield* turn.withPermit(
				Effect.suspend(() =>
					owed === undefined
						? Effect.void
						: owed.pipe(
								Effect.provideService(SqlOwed, true),
								Effect.provideService(SqlReadCapture, undefined),
								Effect.provideService(AuditMutation, undefined),
								Effect.tap(() =>
									Effect.sync(() => {
										owed = undefined;
									})
								)
							)
				)
			);
		});
		const settled = Effect.gen(function* () {
			if (yield* SqlOwed) return;
			touched = yield* Clock.currentTimeMillis;
			yield* pay;
		});
		/** Counted once the statements end, so a read that overlapped them can never be kept as current. Owed init never poisons `quietly`. */
		const wrote = (texts: readonly string[]) =>
			Effect.gen(function* () {
				if (yield* SqlOwed) return;
				writes++;
				const written = new Set(
					texts.flatMap((text) =>
						Array.from(text.matchAll(WRITTEN), ([, name]) => name?.toLowerCase())
					)
				);
				if (written.has('user') || written.has('session')) identity++;
				if (written.has('integration')) integrations++;
				if (written.has('team')) teams++;
				if (written.has('config')) configs++;
				if (written.has('approvals')) approvals++;
			});
		const raw: RawDb = {
			read: (statements) =>
				Effect.andThen(settled, withLane(adapter.read(statements))).pipe(
					Effect.flatMap((rows) => complete(rows, statements.length, 'read'))
				),
			write: (statement, lock) =>
				Effect.andThen(settled, withLane(adapter.write(statement, lock))).pipe(
					Effect.ensuring(wrote([statement.text]))
				),
			transaction: (batch) =>
				Effect.andThen(settled, withLane(adapter.transaction(batch))).pipe(
					Effect.flatMap((rows) => complete(rows, batch.statements.length, 'transaction')),
					Effect.ensuring(wrote(batch.statements.map((statement) => statement.text)))
				)
		};
		const read = Effect.fn('Fuselage.tenantRead')(function* (statements: readonly Sql[]) {
			const capture = yield* SqlReadCapture;
			if (capture === undefined) return yield* raw.read(statements);
			return yield* capture.read(statements, raw.read).pipe(
				Effect.provideService(SqlReadCapture, undefined),
				Effect.flatMap((rows) => complete(rows, statements.length, 'captured read'))
			);
		});
		const read_one = (statement: Sql) =>
			Effect.flatMap(read([statement]), ([row]) =>
				row === undefined
					? Effect.fail(protocolFailure('read', 'no result for its statement'))
					: Effect.succeed(row)
			);
		const write: RawDb['write'] = Effect.fn('Fuselage.tenantWrite')(function* (statement, lock) {
			const audit = yield* AuditMutation;
			if (audit === undefined) return yield* raw.write(statement, lock);
			const rows = yield* raw
				.transaction(
					auditedBatch({ statements: [statement], ...(lock === undefined ? {} : { lock }) }, audit)
				)
				.pipe(Effect.provideService(AuditMutation, undefined));
			const answer = rows[1];
			if (answer === undefined)
				return yield* Effect.fail(
					protocolFailure('transaction', 'no result for the audited write')
				);
			return answer;
		});
		const transaction: RawDb['transaction'] = Effect.fn('Fuselage.tenantBatch')(function* (batch) {
			const audit = yield* AuditMutation;
			if (audit === undefined) return yield* raw.transaction(batch);
			const answers = yield* raw
				.transaction(auditedBatch(batch, audit))
				.pipe(Effect.provideService(AuditMutation, undefined));
			return answers.slice(1, -1);
		});
		return {
			...raw,
			owe: (work) => {
				owed = owed === undefined ? work : Effect.andThen(owed, work);
			},
			ready: pay,
			awake: Effect.map(Clock.currentTimeMillis, (now) => now - touched < AWAKE_MILLIS),
			identityWrites: () => identity,
			integrationWrites: () => integrations,
			teamWrites: () => teams,
			configWrites: () => configs,
			approvalWrites: () => approvals,
			writes: () => writes,
			quietly: (work) =>
				Effect.suspend(() => {
					const before = touched,
						written = writes;
					return Effect.ensuring(
						work,
						Effect.sync(() => {
							if (writes === written) touched = before;
						})
					);
				}),
			background: (work) => Effect.provideService(work, DbLaneContext, 'background'),
			interactiveActive: () => laneState.activeInteractive,
			read,
			write,
			transaction,
			rows: (schema, statement) =>
				Effect.flatMap(read_one(statement), (row) => decodeRows(schema, row)),
			one: (schema, statement) =>
				Effect.flatMap(read_one(statement), (row) => decodeOne(schema, row)),
			value: (schema, statement) =>
				Effect.flatMap(read_one(statement), (row) => decodeValue(schema, row)),
			returning: (schema, statement, lock) =>
				Effect.flatMap(write(statement, lock), (r) => decodeRows(schema, r))
		};
	};
}
