// What both database adapters share: values cross as JSON, so every row
// value is parsed from Postgres text the same way on PGlite and Bun.SQL, and every parameter is sent as text.
import { Predicate, Schema } from 'effect';
import { q, literal as quote_literal, type Json } from '@norbital-ai/store';
import * as EffectArray from 'effect/Array';
import type { DbBatch, Lock, Sql } from './db.ts';
import { DbError } from './errors.ts';

const int = (s: string): Json => (Number.isSafeInteger(Number(s)) ? Number(s) : s);
/** Canonical UTC text preserves sub-millisecond digits from either database adapter. */
export const storedInstant = (value: string): string => {
	if (!/^\d{4}-\d\d-\d\d[ T]/.test(value)) return value;
	const at = Date.parse(value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
	if (!Number.isFinite(at)) return value;
	const tail = (/\.(\d+)/.exec(value)?.[1] ?? '').slice(3).replace(/0+$/, '');
	return `${new Date(at).toISOString().slice(0, -1)}${tail}Z`;
};

/** A one-dimensional array literal (`{a,"b c",NULL}`), the only arrays the schema declares. */
function array(s: string, each: (x: string) => Json): Json {
	const out: Json[] = [];
	let i = 1;
	while (i < s.length - 1) {
		let v = '';
		let quoted = false;
		if (s[i] === '"') {
			quoted = true;
			for (i++; s[i] !== '"'; i++) v += s[i] === '\\' ? s[++i] : s[i];
			i++;
		} else for (; s[i] !== ',' && i < s.length - 1; i++) v += s[i];
		out.push(!quoted && v === 'NULL' ? null : each(v));
		i++;
	}
	return out;
}
const text = (s: string): Json => s;
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
/** The server's json text: decoded through Schema.Json at the driver boundary. */
const json = (s: string): Json => decodeJson(s);
/** PostgreSQL wire OIDs shared by PGlite text parsing and Bun.SQL typed cell normalization. */
export const PG_OID = {
	BOOL: 16,
	INT8: 20,
	INT2: 21,
	INT4: 23,
	TEXT: 25,
	JSON: 114,
	FLOAT4: 700,
	FLOAT8: 701,
	BOOL_ARRAY: 1000,
	INT2_ARRAY: 1005,
	INT4_ARRAY: 1007,
	TEXT_ARRAY: 1009,
	VARCHAR_ARRAY: 1015,
	INT8_ARRAY: 1016,
	VARCHAR: 1043,
	DATE: 1082,
	TIME: 1083,
	TIMESTAMP: 1114,
	DATE_ARRAY: 1182,
	TIMESTAMPTZ: 1184,
	TIMESTAMPTZ_ARRAY: 1185,
	NUMERIC: 1700,
	UUID: 2950,
	UUID_ARRAY: 2951,
	JSONB: 3802,
	JSONB_ARRAY: 3807
} as const;

const SCALAR: { readonly [oid: number]: (s: string) => Json } = {
	[PG_OID.BOOL]: (s) => s === 't',
	[PG_OID.INT8]: int,
	[PG_OID.INT2]: int,
	[PG_OID.INT4]: int,
	[PG_OID.FLOAT4]: Number,
	[PG_OID.FLOAT8]: Number,
	[PG_OID.JSON]: json,
	[PG_OID.JSONB]: json,
	[PG_OID.TIMESTAMP]: (s) => s.replace(' ', 'T'),
	[PG_OID.TIMESTAMPTZ]: storedInstant
};
const ARRAY: { readonly [oid: number]: number } = {
	[PG_OID.BOOL_ARRAY]: PG_OID.BOOL,
	[PG_OID.INT2_ARRAY]: PG_OID.INT2,
	[PG_OID.INT4_ARRAY]: PG_OID.INT4,
	[PG_OID.INT8_ARRAY]: PG_OID.INT8,
	[PG_OID.TEXT_ARRAY]: PG_OID.TEXT,
	[PG_OID.VARCHAR_ARRAY]: PG_OID.VARCHAR,
	[PG_OID.UUID_ARRAY]: PG_OID.UUID,
	[PG_OID.DATE_ARRAY]: PG_OID.DATE,
	[PG_OID.TIMESTAMPTZ_ARRAY]: PG_OID.TIMESTAMPTZ,
	[PG_OID.JSONB_ARRAY]: PG_OID.JSONB
};
/** Postgres text → JSON: numbers and booleans as JSON, json as itself, everything else (numeric, date, uuid, ranges) as text. */
export function parse(oid: number, s: string): Json {
	const el = ARRAY[oid];
	if (el !== undefined) return array(s, SCALAR[el] ?? text);
	return (SCALAR[oid] ?? text)(s);
}
/** The OIDs whose parse is not identity (PGlite takes these as its `parsers`; its default for the rest is text). */
export const PARSED_OIDS: readonly number[] = [
	...Object.keys(SCALAR),
	...Object.keys(ARRAY),
	PG_OID.DATE,
	PG_OID.TIME,
	PG_OID.NUMERIC
].map(Number);

/** A JSON parameter as Postgres text: objects and arrays as JSON text (the statement casts). */
export const param = (v: Json): string | null =>
	v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);

/** Server-side bounds stay below the adapter's 20-second whole-call wall. */
// one statement, so each batch pays one round trip for its transaction-local limits
export const DATABASE_SETTINGS: readonly string[] = Object.freeze([
	"select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '15s', true), set_config('idle_in_transaction_session_timeout', '5s', true)"
]);

const copiedJson = (value: Json): Json => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (EffectArray.isArray<typeof value>(value)) return Array.from(value, copiedJson);
	if (typeof value === 'object')
		return Object.fromEntries(
			Object.entries<Json>(value).map(([key, item]) => [key, copiedJson(item)])
		);
	throw DbError.make('22023', 'a database parameter must be JSON');
};
/** Snapshot all caller-owned values before acquiring a connection, including nested parameter getters. */
export const copiedSql = (statement: Sql): Sql => {
	const text = statement.text;
	if (typeof text !== 'string') throw DbError.make('22023', 'a database statement needs SQL text');
	return { text, params: Array.from(statement.params, copiedJson) };
};
/** Snapshot a batch before acquiring a connection (`copiedSql` per statement), refusing one past the batch bounds. */
export const copiedBatch = (batch: DbBatch): DbBatch => {
	const statements = Array.from(batch.statements, copiedSql);
	// A schema plan is one batch of DDL (native rules add several objects per table); the byte bound below is the
	// real limit on work, so the statement bound only stops an unbounded list.
	if (statements.length > 4_000)
		throw DbError.make('54000', 'a database batch exceeds 4000 statements');
	const bytes = statements.reduce(
		(total, statement) =>
			total +
			new TextEncoder().encode(statement.text).byteLength +
			new TextEncoder().encode(JSON.stringify(statement.params)).byteLength,
		0
	);
	if (bytes > 64 * 1024 * 1024) throw DbError.make('54000', 'a database batch exceeds 64 MiB');
	const lock = batch.lock;
	const tables = lock?.tables;
	const advisory = lock?.advisory;
	const mode = lock?.mode;
	const rollback = batch.rollback;
	if (mode !== undefined && mode !== 'SHARE ROW EXCLUSIVE')
		throw DbError.make('22023', 'an unsupported database lock mode was requested');
	if (mode !== undefined && tables === undefined)
		throw DbError.make('22023', 'a database lock mode requires tables');
	if (rollback !== undefined && rollback !== true)
		throw DbError.make('22023', 'a database dry-run uses rollback: true');
	const copiedName = (name: string): string => {
		if (typeof name !== 'string') throw DbError.make('22023', 'a database lock needs string names');
		return name;
	};
	const copiedLock: Lock | undefined =
		lock === undefined
			? undefined
			: tables !== undefined
				? {
						tables: Array.from(tables, copiedName),
						...(mode === undefined ? {} : { mode }),
						...(advisory === undefined ? {} : { advisory: Array.from(advisory, copiedName) })
					}
				: advisory === undefined
					? {}
					: { advisory: Array.from(advisory, copiedName) };
	return {
		statements,
		...(copiedLock === undefined ? {} : { lock: copiedLock }),
		...(rollback === true ? { rollback: true } : {})
	};
};

/** `lock table … ; select pg_advisory_xact_lock(…)`, sorted (one global order, no deadlock). */
export function lockStatements(lock: Lock | undefined): string[] {
	if (lock === undefined) return [];
	const tables = [...(lock.tables ?? [])].sort();
	return [
		...(tables.length === 0
			? []
			: [`lock table ${tables.map(q).join(', ')} in ${lock.mode ?? 'SHARE ROW EXCLUSIVE'} mode`]),
		...[...(lock.advisory ?? [])]
			.sort()
			.map((k) => `select pg_advisory_xact_lock(hashtext(${quote_literal(k)}))`)
	];
}

/** A driver failure as a `DbError`: a SQLSTATE when the server gave one, else a connection failure. Call it only on
 * what the driver threw, never on an error the caller's own code raised inside a transaction. */
export function db_error(e: unknown): DbError {
	if (e instanceof DbError) return e;
	const field = (key: string): unknown => (Predicate.isObject(e) ? e[key] : undefined);
	// a driver's error names its SQLSTATE `code`; a DbError of another copy (another module graph) keeps its own `sqlstate`
	const message = field('message'),
		code = field('sqlstate') ?? field('code'),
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
}
/** What a call the database wall (or its caller) cancelled fails with: `refusalOf` answers it `timeout`. */
export const cancelled = (): DbError =>
	DbError.make('57014', 'the database call was cancelled at its wall');
