/// <reference types="node" />
import { createHash } from 'node:crypto';
import { access, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { Effect, Exit, FiberSet, Option, Ref, Result, Schema, Scope } from 'effect';
import {
	AuditEvent,
	AuditPendingQuery,
	type AuditPort,
	AuditQuery,
	db_error,
	FacilityFailure,
	Unavailable
} from '@norbital-ai/host-api';
import type { Sql, StoreError } from '@norbital-ai/store';
import { log_statements } from './log/statements.ts';
import { apply_audit_migrations, read_audit_migrations } from './migrations.ts';
import { PgliteDb, Pristine } from '@norbital-ai/host-api/node';
import {
	guardAuditLifecyclePhase,
	sliceAuditPage,
	validateAuditCursor,
	type AuditOperation
} from './chain.kernel.ts';
import {
	StoredAuditSummary,
	StoredAuditRecord,
	StoredAuditPreparedRecord,
	storedAuditEvent,
	auditSummary,
	auditRecord,
	auditPreparedRecord
} from './storage.ts';

const Cursor = Schema.Struct({
	fingerprint: Schema.String,
	at: Schema.String,
	id: Schema.NonEmptyString
});
const PageRows = Schema.Array(
	Schema.Struct({ summary: StoredAuditSummary, position: Schema.String })
);
const PendingRows = Schema.Array(
	Schema.Struct({ record: StoredAuditPreparedRecord, position: Schema.String })
);
const DetailRows = Schema.Array(Schema.Struct({ record: StoredAuditRecord }));
const RecordedRows = Schema.Array(Schema.Struct({ id: Schema.String, recorded_at: Schema.String }));
const instant = (value: string) => Number.isFinite(Date.parse(value));
/** One native statement; the fiber waits for it before an interruption lands, so `close` never races it. */
const native = <A>(work: () => Promise<A>) =>
	Effect.uninterruptible(Effect.tryPromise({ try: work, catch: db_error }));
const execute = (pg: PGlite, statement: Effect.Effect<Sql, StoreError>) =>
	Effect.flatMap(statement, (sql) =>
		native(() =>
			pg.query<unknown>(
				sql.text,
				sql.params.map((value) =>
					value !== null && typeof value === 'object' ? JSON.stringify(value) : value
				)
			)
		)
	);
const decodeAs =
	<A, I>(schema: Schema.Codec<A, I>, kind: 'invalid' | 'upstream') =>
	(input: unknown) =>
		Schema.decodeUnknownEffect(schema)(input).pipe(
			Effect.mapError((error) => new FacilityFailure({ kind, message: error.message }))
		);
const fingerprintOf = (scope: string, filter: unknown) =>
	createHash('sha256')
		.update(JSON.stringify([scope, filter]))
		.digest('hex');
const cursorOf = (fingerprint: string, at: string, id: string) =>
	Buffer.from(JSON.stringify({ fingerprint, at, id })).toString('base64url');
const readCursor = (after: string, fingerprint: string) => {
	const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor))(
		Buffer.from(after, 'base64url').toString('utf8')
	);
	return Option.isNone(decoded) || !validateAuditCursor(decoded.value, fingerprint)
		? Effect.fail(
				FacilityFailure.invalid(
					'The audit cursor is invalid or belongs to another query or workspace.'
				)
			)
		: Effect.succeed(decoded.value);
};

type Opened = {
	readonly pg: PGlite;
	readonly scope: string;
	readonly commands: Effect.Success<ReturnType<typeof log_statements>>;
};
/** The audit database at `directory`, migrated; a database holding anything else is refused and closed. */
const open_audit = (directory: string) =>
	Effect.gen(function* () {
		yield* native(() => mkdir(directory, { recursive: true }));
		const scope = yield* native(() => realpath(directory));
		// a new directory starts from the machine's initdb dump (~13× cheaper than initdb)
		const fresh = yield* native(() =>
			access(join(scope, 'PG_VERSION')).then(
				() => false,
				(error: unknown) => {
					if (
						typeof error === 'object' &&
						error !== null &&
						'code' in error &&
						error.code === 'ENOENT'
					)
						return true;
					throw error;
				}
			)
		);
		const loadDataDir = fresh
			? Option.some(yield* Pristine.pipe(Effect.flatten, Effect.provide(Pristine.layer)))
			: Option.none<Blob>();
		const pg = yield* native(() =>
			PGlite.create({
				dataDir: scope,
				...(Option.isSome(loadDataDir) ? { loadDataDir: loadDataDir.value } : {}),
				extensions: { pg_trgm },
				relaxedDurability: false
			})
		);
		return yield* Effect.gen(function* () {
			const existing = yield* native(() =>
				pg.query<unknown>(`SELECT c.relname FROM pg_class c
            JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','fus_audit')
              AND NOT (n.nspname='public' AND c.relname='store_migration')
              AND c.relkind IN ('r','p','v','m','f','S') LIMIT 1`)
			);
			if (existing.rows.length !== 0)
				return yield* Effect.fail(
					FacilityFailure.invalid(
						'The local audit database must be separate from tenant and system databases.'
					)
				);
			yield* native(() =>
				pg.exec("SET TIME ZONE 'UTC'; SET statement_timeout='15s'; SET lock_timeout='5s';")
			);
			const migrations = yield* read_audit_migrations(false);
			yield* apply_audit_migrations(PgliteDb.make(pg), migrations);
			const commands = yield* log_statements(migrations.spec);
			const opened: Opened = { pg, scope, commands };
			return opened;
		}).pipe(
			Effect.onError(() =>
				Effect.tryPromise(() => pg.close()).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
			)
		);
	});

/** A separate, scope-owned local audit database. No tenant adapter or ambient transaction enters this driver. */
export const local_audit = Effect.fn('server.local_audit')(function* (dataDir: string) {
	// Acquire the DB child scope before FiberSet so LIFO teardown drains active queries before PGlite closes,
	// while still opening the audit directory lazily on first use.
	const dbScope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
	const runtime = yield* FiberSet.makeRuntimePromise();
	const closed = yield* Ref.make(false);
	yield* Effect.addFinalizer(() => Ref.set(closed, true));
	const open = yield* Effect.cached(
		Effect.acquireRelease(open_audit(resolve(dataDir)), ({ pg }) =>
			native(() => pg.close()).pipe(Effect.orDie)
		).pipe(Effect.provideService(Scope.Scope, dbScope))
	);
	/** The port's one adapter: a call runs once, failing with its own typed error. */
	const use = <A, E>(
		op: AuditOperation,
		signal: AbortSignal,
		body: (opened: Opened) => Effect.Effect<A, E>
	): Promise<A> => {
		if (!guardAuditLifecyclePhase(Ref.getUnsafe(closed) ? 'closed' : 'open', op))
			return Promise.reject(
				new Unavailable({ facility: 'audit', reason: 'The local audit database is closed.' })
			);
		return runtime(
			Effect.result(
				Effect.gen(function* () {
					if (!guardAuditLifecyclePhase((yield* Ref.get(closed)) ? 'closed' : 'open', op))
						return yield* Effect.fail(
							new Unavailable({ facility: 'audit', reason: 'The local audit database is closed.' })
						);
					const at = yield* open;
					// Each native statement is bounded; expired rows never enter query/detail/recovery answers.
					yield* execute(at.pg, at.commands.expire());
					return yield* body(at);
				})
			),
			{ signal }
		).then(Result.getOrThrow);
	};
	const port: AuditPort = {
		mode: 'durable',
		append: (input, signal) =>
			use('append', signal, ({ pg, commands }) =>
				Effect.gen(function* () {
					const events = yield* decodeAs(Schema.Array(AuditEvent), 'invalid')(input);
					if (events.some((event) => !instant(event.at)))
						return yield* Effect.fail(
							FacilityFailure.invalid('Audit occurrence time must be a valid timestamp.')
						);
					if (events.length === 0) return [];
					yield* execute(pg, commands.append([], events.map(storedAuditEvent)));
					// each event's recording time, so the caller needs no `detail` call for it
					const recorded = yield* execute(
						pg,
						commands.recorded(
							[],
							events.map((event) => event.id)
						)
					).pipe(Effect.flatMap((result) => decodeAs(RecordedRows, 'upstream')(result.rows)));
					const at = new Map(recorded.map((row) => [row.id, row.recorded_at]));
					return yield* Effect.forEach(events, (event) => {
						const time = at.get(event.id);
						return time === undefined
							? Effect.fail(
									new FacilityFailure({
										kind: 'upstream',
										message: 'An appended audit event was not recorded.'
									})
								)
							: Effect.succeed(time);
					});
				})
			),
		query: (input, signal) =>
			use('query', signal, ({ pg, scope, commands }) =>
				Effect.gen(function* () {
					const x = yield* decodeAs(AuditQuery, 'invalid')(input),
						order = x.order ?? 'newest',
						limit = x.limit ?? 100;
					// Cursor fingerprints retain the private format:1 filter names.
					const fingerprint = fingerprintOf(scope, {
						order,
						since: x.since ?? null,
						until: x.until ?? null,
						text: x.text ?? null,
						actorKind: x.actor_kind ?? null,
						actorId: x.actor_id ?? null,
						category: x.category ?? null,
						action: x.action ?? null,
						status: x.status ?? null,
						model: x.model ?? null,
						record: x.record ?? null,
						invocation: x.invocation ?? null,
						run: x.run ?? null
					});
					const after = x.after === undefined ? undefined : yield* readCursor(x.after, fingerprint);
					const filters: ReadonlyArray<readonly [readonly string[], string | undefined]> = [
						[['actor', 'kind'], x.actor_kind],
						[['actor', 'id'], x.actor_id],
						[['category'], x.category],
						[['action'], x.action],
						[['status'], x.status],
						[['subject', 'model'], x.model],
						[['subject', 'id'], x.record],
						[['invocation'], x.invocation],
						[['run'], x.run]
					];
					const result = yield* execute(
						pg,
						commands.query([], {
							order,
							limit,
							...(after === undefined ? {} : { after }),
							...(x.since === undefined ? {} : { since: x.since }),
							...(x.until === undefined ? {} : { until: x.until }),
							...(x.text === undefined ? {} : { text: x.text }),
							exact: filters.flatMap(([path, value]) =>
								value === undefined ? [] : [{ path, value }]
							)
						})
					);
					const rows = yield* decodeAs(PageRows, 'upstream')(result.rows);
					const { page, hasMore } = sliceAuditPage(rows, limit);
					const last = page.at(-1);
					return {
						rows: page.map((row) => auditSummary(row.summary)),
						next:
							!hasMore || last === undefined
								? null
								: cursorOf(fingerprint, last.position, last.summary.id)
					};
				})
			),
		detail: (id, signal) =>
			use('detail', signal, ({ pg, commands }) =>
				execute(pg, commands.detail([], id)).pipe(
					Effect.flatMap((result) => decodeAs(DetailRows, 'upstream')(result.rows)),
					Effect.map(([row]) => (row === undefined ? null : auditRecord(row.record)))
				)
			),
		pending: (input, signal) =>
			use('pending', signal, ({ pg, scope, commands }) =>
				Effect.gen(function* () {
					const x = yield* decodeAs(AuditPendingQuery, 'invalid')(input),
						limit = x.limit ?? 100;
					const fingerprint = fingerprintOf(scope, 'pending');
					const after = x.after === undefined ? undefined : yield* readCursor(x.after, fingerprint);
					const result = yield* execute(
						pg,
						commands.pending([], { limit, ...(after === undefined ? {} : { after }) })
					);
					const rows = yield* decodeAs(PendingRows, 'upstream')(result.rows);
					const { page, hasMore } = sliceAuditPage(rows, limit);
					const last = page.at(-1);
					return {
						rows: page.map((row) => auditPreparedRecord(row.record)),
						next:
							!hasMore || last === undefined
								? null
								: cursorOf(fingerprint, last.position, last.record.id)
					};
				})
			)
	};
	return port;
});
