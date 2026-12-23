// Native Postgres executes completed SQL batches. Inputs are copied before acquisition. Interruption or
// uncertain cleanup destroys the connection.
// Setup and settlement add control round trips, except `{ sessionConfigured: true }` executes a single statement
// without a lock or rollback (a read, or a write: one statement is atomic on its own) directly in 1 RTT when pool
// connections pre-configure session timeouts and UTC timezone; every supplied Sql keeps its own prepared execution and
// result. A connection is retired once it holds `PREPARED_PER_CONNECTION` prepared statements, which the server frees
// with it.
import { createHash } from 'node:crypto';
import { Duration, Effect, Exit } from 'effect';
import type { Json } from '@norbital-ai/store';
import { type DbBatch, type DbError, HOST_LIMITS, type RawDb, type Rows } from '../../index.ts';
import {
	cancelled,
	copiedBatch,
	DATABASE_SETTINGS,
	db_error,
	lockStatements,
	param,
	parse
} from '../../wire.ts';

type PgResult = { rows: { [column: string]: Json }[]; rowCount: number | null };
type PgQuery = {
	text: string;
	name?: string;
	values?: (string | null)[];
	types: { getTypeParser: (oid: number) => (s: string) => Json };
};
/** The part of a `pg` pool client the native database uses. */
export type PgClient = {
	query(q: PgQuery): Promise<PgResult | PgResult[]>;
	release(destroy?: boolean): void;
	end?(): Promise<void>;
	connection?: { readonly stream: { destroy(): void } };
	on?(event: 'error' | 'end', listener: (error?: unknown) => void): unknown;
	removeListener?(event: 'error' | 'end', listener: (error?: unknown) => void): unknown;
};
type PgPool = { connect(): Promise<PgClient> };

const types = { getTypeParser: (oid: number) => (s: string) => parse(oid, s) };
const NONE: PgResult = { rows: [], rowCount: 0 };
const last = (r: PgResult | PgResult[]): PgResult =>
	Array.isArray(r) ? (r[r.length - 1] ?? NONE) : r;
const rowsOf = (r: PgResult): Rows => ({ rows: r.rows, affected: r.rowCount ?? r.rows.length });

/** Distinct prepared statements a connection may hold before it is destroyed on release, so server memory stays bounded. */
const PREPARED_PER_CONNECTION = 1_000;
/** The statement names each connection has prepared: the server keeps each one until the connection closes. */
const preparedOn = new WeakMap<PgClient, Set<string>>();
const dropped = (error: unknown) => {
	Effect.runSync(Effect.logWarning('postgres client error while checked out', error));
};
/**
 * pg-pool listens to a client only while it idles: a connection dropped under a checkout would be an uncaught 'error',
 * stopping the host and every workspace on it. The call in flight already fails with it.
 */
const checkout = async (pool: PgPool) => {
	const client = await pool.connect();
	client.on?.('error', dropped);
	return client;
};
const give_back = (client: PgClient, destroy: boolean) => {
	client.release(destroy);
	client.removeListener?.('error', dropped);
};

export type PostgresDbOptions = {
	/**
	 * When true, the pool already configures `statement_timeout`, `lock_timeout`, and
	 * `idle_in_transaction_session_timeout` via startup parameters, so a single statement without a lock or rollback,
	 * read or write, runs in 1 auto-commit RTT instead of a 3-RTT `BEGIN / statement / COMMIT` wrapper.
	 */
	readonly sessionConfigured?: boolean;
};

/** The adapter's calls over `pool`; its statement names live as long as it does. */
function raw(pool: PgPool, options?: PostgresDbOptions): RawDb {
	const sessionConfigured = options?.sessionConfigured === true;
	const names = new Map<string, string>();
	const named = (text: string): string => {
		let name = names.get(text);
		if (name === undefined) {
			name = `b${createHash('sha1').update(text).digest('base64url')}`;
			if (names.size >= 10_000) names.clear(); // ponytail: shapes are finite per artifact; an LRU if this churns
			names.set(text, name);
		}
		return name;
	};
	const query = (client: PgClient, q: PgQuery) =>
		Effect.tryPromise({ try: () => client.query(q), catch: db_error });
	const send = (client: PgClient, text: string) => query(client, { text, types });
	const single = (client: PgClient, statement: PgQuery) =>
		Effect.map(query(client, statement), (result) => rowsOf(last(result)));
	/** Interruptible pool acquisition disposes a connection even if the pool answers after cancellation. */
	const acquire = Effect.tryPromise({
		try: async (signal) => {
			const client = await checkout(pool);
			if (signal.aborted) {
				give_back(client, true);
				throw cancelled();
			}
			return client;
		},
		catch: db_error
	});
	const run = (
		batch: DbBatch,
		readOnly: boolean = false
	): Effect.Effect<readonly Rows[], DbError> =>
		Effect.try({
			try: () => {
				const prepared = copiedBatch(batch);
				const statements: PgQuery[] = prepared.statements.map((statement) => ({
					text: statement.text,
					...(statement.params.length === 0
						? {}
						: { name: named(statement.text), values: statement.params.map(param) }),
					types
				}));
				const autoCommit =
					sessionConfigured &&
					prepared.statements.length === 1 &&
					prepared.lock === undefined &&
					prepared.rollback !== true;
				const begin = autoCommit
					? undefined
					: [
							readOnly ? 'begin isolation level repeatable read read only' : 'begin',
							...(sessionConfigured ? [] : DATABASE_SETTINGS),
							...lockStatements(prepared.lock)
						].join(';\n');
				return {
					statements,
					begin,
					end: autoCommit ? undefined : prepared.rollback === true ? 'rollback' : 'commit'
				};
			},
			catch: db_error
		}).pipe(
			Effect.flatMap((prepared) =>
				Effect.scoped(
					Effect.gen(function* () {
						let uncertain = false;
						const client = yield* Effect.acquireRelease(
							acquire,
							(client, exit) =>
								Effect.sync(() =>
									give_back(
										client,
										uncertain ||
											Exit.hasInterrupts(exit) ||
											(preparedOn.get(client)?.size ?? 0) >= PREPARED_PER_CONNECTION
									)
								),
							{ interruptible: true }
						);
						const held = preparedOn.get(client) ?? new Set<string>();
						preparedOn.set(client, held);
						for (const { name } of prepared.statements) if (name !== undefined) held.add(name);
						const begin = prepared.begin;
						if (begin === undefined) {
							const stmt = prepared.statements[0];
							if (stmt === undefined) return [];
							return [yield* single(client, stmt)];
						}
						const rollback = send(client, 'rollback').pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									uncertain = false;
								})
							),
							Effect.tapCause(Effect.logWarning),
							Effect.ignore
						);
						return yield* Effect.gen(function* () {
							uncertain = true;
							yield* send(client, begin);
							const results = yield* Effect.forEach(prepared.statements, (statement) =>
								single(client, statement)
							);
							if (prepared.end !== undefined) yield* send(client, prepared.end);
							uncertain = false;
							return results;
						}).pipe(Effect.tapError(() => rollback));
					})
				).pipe(
					Effect.timeoutOrElse({
						duration: Duration.millis(HOST_LIMITS.callMs.database),
						orElse: () => Effect.fail(cancelled())
					})
				)
			)
		);
	return {
		read: (statements) => run({ statements }, true),
		write: (statement, lock) =>
			run({ statements: [statement], ...(lock === undefined ? {} : { lock }) }).pipe(
				Effect.map((rows) => rows[0] ?? { rows: [], affected: 0 })
			),
		transaction: (batch) => run(batch)
	};
}

/** The tenant database adapter over a host-owned `pg` pool, as deployed hosts use. */
export const PostgresDb = {
	/** The adapter over a pool the host keeps (a multi-workspace host shares its pool across a generation's work); each batch
	 * owns a connection until settlement. */
	make: raw
};
