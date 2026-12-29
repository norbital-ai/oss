// Native Bun 1.5 Zig PostgreSQL adapter (`RawDb`) over `Bun.SQL`, matching `@norbital-ai/host-api`'s
// OID normalization (`wire.ts`), lock/timeout discipline, and physical connection teardown on cancellation or uncertain rollback.
import { Duration, Effect, Exit, Option, Predicate, Schema } from 'effect';
import type { Json } from '@norbital-ai/store';
import {
	type DbBatch,
	DbError,
	HOST_LIMITS,
	type RawDb,
	type Rows,
	type Sql
} from '../../index.ts';
import { cancelled, copiedBatch, DATABASE_SETTINGS, lockStatements, PG_OID } from '../../wire.ts';

const PREPARED_PER_CONNECTION = 1_000;
const preparedOn = new WeakMap<object, Set<string>>();

type ColumnMeta = Readonly<{ name: string; type: number }>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isColumnMeta = (v: unknown): v is ColumnMeta =>
	isRecord(v) && typeof v.name === 'string' && typeof v.type === 'number';
const readColumnMeta = (target: unknown): readonly ColumnMeta[] =>
	!isRecord(target) || !Array.isArray(target.columns) ? [] : target.columns.filter(isColumnMeta);
const readCount = (target: unknown): number | undefined =>
	isRecord(target) && typeof target.count === 'number' ? target.count : undefined;

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const normalizeBigInt = (v: bigint): Json =>
	v >= SAFE_MIN && v <= SAFE_MAX ? Number(v) : v.toString();

const normalizeCell = (value: unknown, oid: number): Json => {
	if (value === null || value === undefined) return null;
	if (typeof value === 'bigint') return normalizeBigInt(value);
	if (value instanceof Date) {
		if (oid === PG_OID.DATE) return value.toISOString().slice(0, 10);
		if (oid === PG_OID.TIMESTAMP) return value.toISOString().slice(0, -1);
		return value.toISOString();
	}
	if (Array.isArray(value)) {
		if (oid === PG_OID.DATE_ARRAY)
			return value.map((item) =>
				item instanceof Date ? item.toISOString().slice(0, 10) : normalizeCell(item, PG_OID.DATE)
			);
		if (oid === PG_OID.TIMESTAMPTZ_ARRAY)
			return value.map((item) =>
				item instanceof Date ? item.toISOString() : normalizeCell(item, PG_OID.TIMESTAMPTZ)
			);
		if (oid === PG_OID.INT8_ARRAY)
			return value.map((item) =>
				typeof item === 'bigint' ? normalizeBigInt(item) : normalizeCell(item, PG_OID.INT8)
			);
		return value.map((item) => normalizeCell(item, 0));
	}
	if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string')
		return value;
	if (typeof value === 'object') {
		const out: Record<string, Json> = {};
		for (const [k, v] of Object.entries(value)) out[k] = normalizeCell(v, 0);
		return out;
	}
	return String(value);
};

/** Normalizes a `Bun.SQL` result array into `{ rows, affected }` matching `host-api/src/wire.ts` OID shapes. */
export const normalizeBunRows = (raw: unknown): Rows => {
	const list: readonly unknown[] = Array.isArray(raw) ? raw : [];
	const last = list.length > 0 ? list[list.length - 1] : undefined;
	const target: readonly unknown[] = Array.isArray(last) ? last : list;
	const oids = new Map<string, number>();
	for (const col of readColumnMeta(target)) oids.set(col.name, col.type);
	const rows: Record<string, Json>[] = [];
	for (const row of target) {
		if (!isRecord(row)) continue;
		const out: Record<string, Json> = {};
		for (const [key, value] of Object.entries(row)) {
			out[key] = normalizeCell(value, oids.get(key) ?? 0);
		}
		rows.push(out);
	}
	const count = readCount(target);
	return { rows, affected: count !== undefined ? count : rows.length };
};

/** Maps `Bun.SQL` `PostgresError` (SQLSTATE on `errno`) or connection failures into `DbError`. */
export const bunDbError = (e: unknown): DbError => {
	if (e instanceof DbError) return e;
	const field = (key: string): unknown => (Predicate.isObject(e) ? e[key] : undefined);
	const message = field('message'),
		code = field('sqlstate') ?? field('errno') ?? field('code'),
		constraint = field('constraint'),
		column = field('column');
	const fields = {
		sqlstate: Predicate.isString(code) && /^[0-9A-Z]{5}$/.test(code) ? code : '08006',
		message: Predicate.isString(message) ? message : String(e),
		constraint: Predicate.isString(constraint) ? constraint : undefined,
		column: Predicate.isString(column) ? column : undefined
	};
	return field('outcome_unknown') === true
		? DbError.make({ ...fields, outcome_unknown: true })
		: DbError.make(fields);
};

const JSONB_PARAM_CAST = /\$(\d+)\s*::\s*jsonb?\b/gi;

const decodeJsonParam = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** Adapts parameters for Bun.SQL's typed wire encoder so pre-stringified JSON `$n::jsonb` values are not double-encoded. */
export const bunParams = (text: string, params: readonly unknown[]): unknown[] => {
	if (params.length === 0) return [];
	let jsonIndices: Set<number> | undefined;
	JSONB_PARAM_CAST.lastIndex = 0;
	for (
		let match = JSONB_PARAM_CAST.exec(text);
		match !== null;
		match = JSONB_PARAM_CAST.exec(text)
	) {
		const idx = Number(match[1]) - 1;
		if (idx >= 0 && idx < params.length) {
			jsonIndices ??= new Set();
			jsonIndices.add(idx);
		}
	}
	return params.map((value, idx) => {
		if (jsonIndices?.has(idx) && typeof value === 'string') {
			return Option.getOrElse(decodeJsonParam(value), () => value);
		}
		return value;
	});
};

/** A pending `Bun.SQL` query handle supporting simple-protocol execution. */
export type BunSqlQueryHandle = PromiseLike<unknown> & {
	simple(): PromiseLike<unknown>;
};
/** Signature of `Bun.SQL`'s parameterized `unsafe(text, params)` method. */
export type BunSqlUnsafe = (text: string, params?: unknown[]) => BunSqlQueryHandle;
/** A reserved dedicated `Bun.SQL` connection checked out for a transaction or batch. */
export type BunSqlReserved = {
	readonly unsafe: BunSqlUnsafe;
	release(): void;
	close(): Promise<void>;
};
/** Minimal `Bun.SQL` pool executor interface consumed by `BunSqlDb`. */
export type BunSqlExecutor = {
	readonly unsafe: BunSqlUnsafe;
	reserve(): Promise<BunSqlReserved>;
};
/** Configuration options for `BunSqlDb` (e.g. `sessionConfigured` for 1-RTT single statements). */
export type BunSqlDbOptions = Readonly<{
	readonly sessionConfigured?: boolean | undefined;
}>;

const executeOn = (
	conn: Pick<BunSqlExecutor, 'unsafe'>,
	statement: Sql
): Effect.Effect<Rows, DbError> =>
	Effect.tryPromise({
		try: async () => {
			const res =
				statement.params.length === 0
					? await conn.unsafe(statement.text).simple()
					: await conn.unsafe(statement.text, bunParams(statement.text, statement.params));
			return normalizeBunRows(res);
		},
		catch: bunDbError
	});

const executeSimple = (
	conn: Pick<BunSqlExecutor, 'unsafe'>,
	text: string
): Effect.Effect<Rows, DbError> =>
	Effect.tryPromise({
		try: async () => normalizeBunRows(await conn.unsafe(text).simple()),
		catch: bunDbError
	});

/** Native `Bun.SQL` `RawDb` implementation for hosts running on Bun 1.5. */
export const BunSqlDb = {
	make: (pool: BunSqlExecutor, options?: BunSqlDbOptions): RawDb => {
		const sessionConfigured = options?.sessionConfigured === true;
		const run = (batch: DbBatch, readOnly = false): Effect.Effect<readonly Rows[], DbError> =>
			Effect.try({
				try: () => {
					const prepared = copiedBatch(batch);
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
						statements: prepared.statements,
						begin,
						end: autoCommit ? undefined : prepared.rollback === true ? 'rollback' : 'commit'
					};
				},
				catch: bunDbError
			}).pipe(
				Effect.flatMap((prepared) =>
					Effect.scoped(
						Effect.gen(function* () {
							const beginSql = prepared.begin;
							if (beginSql === undefined) {
								const stmt = prepared.statements[0];
								if (stmt === undefined) return [];
								return [yield* executeOn(pool, stmt)];
							}
							let uncertain = false;
							const closeQuietly = (reserved: BunSqlReserved, label: string) =>
								Effect.tryPromise({
									try: () => reserved.close(),
									catch: (cause) => cause
								}).pipe(
									Effect.tapError((cause) => Effect.logDebug(`${label}: ${String(cause)}`)),
									Effect.ignore
								);
							const conn = yield* Effect.acquireRelease(
								Effect.tryPromise({
									try: async (signal) => {
										const reserved = await pool.reserve();
										if (signal.aborted) {
											await reserved.close();
											throw cancelled();
										}
										return reserved;
									},
									catch: bunDbError
								}),
								(reserved, exit) => {
									const destroy =
										uncertain ||
										Exit.hasInterrupts(exit) ||
										(preparedOn.get(reserved)?.size ?? 0) >= PREPARED_PER_CONNECTION;
									return destroy
										? closeQuietly(reserved, 'bun-sql destroy close')
										: Effect.sync(() => reserved.release());
								},
								{ interruptible: true }
							);
							const held = preparedOn.get(conn) ?? new Set<string>();
							preparedOn.set(conn, held);
							for (const stmt of prepared.statements) {
								if (stmt.params.length > 0) held.add(stmt.text);
							}
							const rollback = executeSimple(conn, 'rollback').pipe(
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
								yield* executeSimple(conn, beginSql);
								const results = yield* Effect.forEach(prepared.statements, (statement) =>
									executeOn(conn, statement)
								);
								if (prepared.end !== undefined) yield* executeSimple(conn, prepared.end);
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
};
