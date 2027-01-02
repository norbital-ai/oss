// Migrations as files a person or an agent can read and edit: `NNNN_<name>.sql`, the schema they arrive at
// (`snapshot.json`) and the checksum of each file as last verified (`migrations.lock.json`). All pure: the host reads the
// files and what its database applied, and executes what comes back — one transaction per file.
//
// A file is SQL with step markers. `-- step <id> (<class>)` opens each step; a hazard comment says what it risks; a
// destructive step runs only under an explicit `-- accept: <id>` line; a validating step is a `DO` block that refuses,
// naming the constraint and the row count, before the constraint is added. A changed inline-value shape becomes a data
// step (the place to transform rows) and a check that counts the rows the new shape cannot decode.
//
// Verify makes an edited file safe: replay every file on a scratch database, build the schema itself on another, and
// compare what the two hold (`introspect`); and the snapshot must be the schema the code declares.
//
// A squash retires files: one baseline's SQL stands for them, and the lock keeps each one's name and checksum, so a
// database that ran them is still known by its ledger and never asked to run anything again.
// sql-inline: migration statements; every build replays them on its scratch database
import { Effect, Predicate, Result, Schema } from 'effect';
import { q as ident, literal as lit } from '../sql.ts';
import * as Base64 from 'effect/encoding/Base64';
import { deflateSync, inflateSync } from 'fflate';
import { StoreError } from '../errors.ts';
import { canonical, sha256_hex } from '../hash.ts';
import { equal_json } from '../lang/kind.ts';
import type { SchemaSpec } from '../schema/spec.ts';
import { LABEL_FOLLOW, STATEMENT_RULES } from '../schema/rules.ts';
import { schema_snapshot, type SchemaSnapshot } from '../schema/snapshot.ts';
import { INTROSPECT } from './introspect.ts';
import type { Sql } from '../read/sql.ts';
import {
	STEP_CLASSES,
	classifyPhysicalState,
	parseMigrationBlocks,
	parseMigrationNumber,
	provedPrefixes,
	resolveAppliedPrefix,
	validateLockDigests,
	validateMigrationSequence,
	validateStepBlocks,
	type MigrationBlock,
	type SquashBaselineEntry
} from './migrate.kernel.ts';

type Fx<A> = Effect.Effect<A, StoreError>;
const refuse = (
	code: 'migration_invalid' | 'migration_changed' | 'schema_moved',
	message: string
) => Effect.fail(StoreError.of(code, 'admission', message));

/** A migration file: its name (`0007_lease_until.sql`) and text. */
export type MigrationFile = { readonly name: string; readonly sql: string };
/** What a database applied: each file's name and the checksum it ran with. */
export type Applied = { readonly name: string; readonly checksum: string };
export const AppliedRow = /*#__PURE__*/ Schema.Struct({
	name: Schema.String,
	checksum: Schema.String
});
/**
 * One squash: `file` is the baseline whose SQL stands for `replaces`, the whole history up to it, retired by name and
 * checksum. `archive` is the digest of that list, and `proof` the definitions both replays made. A lock lists its
 * receipts oldest first; only the last one's SQL, and the files after it, are still needed.
 */
export const SquashReceipt = /*#__PURE__*/ (() =>
	Schema.Struct({
		file: Schema.String,
		checksum: Schema.String,
		archive: Schema.String,
		replaces: Schema.Array(AppliedRow),
		proof: Schema.String
	}))();
export type SquashReceipt = typeof SquashReceipt.Type;
/**
 * `migrations.lock.json`: the snapshot's checksum, and each file's as last generated or verified, retired ones included;
 * `physical` is the hash of the definitions each prefix leaves, by the name its ledger ends at.
 */
export const MigrationLock = /*#__PURE__*/ (() =>
	Schema.Struct({
		snapshot: Schema.String,
		files: Schema.Record(Schema.String, Schema.String),
		squashes: Schema.optionalKey(Schema.Array(SquashReceipt)),
		physical: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
	}))();
export type MigrationLock = typeof MigrationLock.Type;

/** The table a database records its applied files in, and each record. */
export const MIGRATIONS_TABLE = `create table if not exists store_migration (name text primary key, checksum text not null, applied_at timestamptz not null default now())`;
export const record_applied = (file: MigrationFile, schema = 'public') => ({
	text: `insert into ${ident(schema)}.store_migration (name, checksum) values ($1, $2)`,
	params: [file.name, checksum_of(file)]
});
export const APPLIED = 'select name, checksum from store_migration order by name';

/** Restricted non-superuser Postgres role used to execute workspace migration SQL. */
export const MIGRATION_ROLE = 'fus_migrator';
const LEDGER_LIST =
	"'store_migration','fus_schema','fus_audit_receipt','fus_history','fus_approvals','fus_rate'";

/**
 * Prepares the restricted `fus_migrator` role idempotently for `schema`: creates it (`NOLOGIN NOSUPERUSER NOCREATEDB
 * NOCREATEROLE`), transfers ownership of non-ledger workspace objects in `schema` to it, and revokes all privileges on
 * host-owned system ledgers from `fus_migrator` and `PUBLIC`. All catalog/built-in references are `pg_catalog.`-qualified
 * so tenant functions in `schema` cannot shadow variadic built-ins (CVE-2018-1058).
 */
export const migration_role_prepare = (schema = 'public'): string => `do $$
declare
	obj record;
	schema_name text := ${lit(schema)};
begin
	if not (pg_catalog.current_setting('is_superuser') = 'on' or exists (select 1 from pg_catalog.pg_roles where rolname = current_user and rolcreaterole)) then
		return;
	end if;
	if not exists (select 1 from pg_catalog.pg_roles where rolname = '${MIGRATION_ROLE}') then
		create role ${MIGRATION_ROLE} nologin nosuperuser nocreatedb nocreaterole noinherit;
	end if;
	if pg_catalog.current_setting('is_superuser') <> 'on' then
		execute pg_catalog.format('grant ${MIGRATION_ROLE} to %I', current_user);
	end if;
	execute pg_catalog.format('grant usage, create on schema %I to ${MIGRATION_ROLE}', schema_name);
	for obj in
		select c.relname, c.relkind
		from pg_catalog.pg_class c
		join pg_catalog.pg_namespace n on n.oid = c.relnamespace
		join pg_catalog.pg_roles r on r.oid = c.relowner
		where n.nspname = schema_name
			and c.relkind in ('r', 'p', 'v', 'm', 'S')
			and c.relname not in (${LEDGER_LIST})
			and r.rolname <> '${MIGRATION_ROLE}'
			and not (c.relkind = 'S' and exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = c.oid and d.deptype in ('a', 'i')))
			and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = c.oid and d.deptype = 'e')
	loop
		if obj.relkind = 'S' then
			execute pg_catalog.format('alter sequence %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relkind = 'v' then
			execute pg_catalog.format('alter view %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relkind = 'm' then
			execute pg_catalog.format('alter materialized view %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		else
			execute pg_catalog.format('alter table %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		end if;
	end loop;
	for obj in
		select p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) as args, p.prokind
		from pg_catalog.pg_proc p
		join pg_catalog.pg_namespace n on n.oid = p.pronamespace
		join pg_catalog.pg_roles r on r.oid = p.proowner
		where n.nspname = schema_name
			and p.prokind in ('f', 'p')
			and r.rolname <> '${MIGRATION_ROLE}'
			and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and d.objid = p.oid and d.deptype = 'e')
	loop
		if obj.prokind = 'p' then
			execute pg_catalog.format('alter procedure %I.%I(%s) owner to ${MIGRATION_ROLE}', schema_name, obj.proname, obj.args);
		else
			execute pg_catalog.format('alter function %I.%I(%s) owner to ${MIGRATION_ROLE}', schema_name, obj.proname, obj.args);
		end if;
	end loop;
	for obj in
		select c.relname
		from pg_catalog.pg_class c
		join pg_catalog.pg_namespace n on n.oid = c.relnamespace
		where n.nspname = schema_name
			and c.relkind in ('r', 'p')
			and c.relname in (${LEDGER_LIST})
	loop
		execute pg_catalog.format('revoke all on table %I.%I from ${MIGRATION_ROLE}, public', schema_name, obj.relname);
		if obj.relname = 'fus_approvals' then
			execute pg_catalog.format('grant select, update on table %I.%I to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relname = 'fus_history' then
			execute pg_catalog.format('grant select, insert on table %I.%I to ${MIGRATION_ROLE}', schema_name, obj.relname);
		end if;
	end loop;
end $$`;

export const MIGRATION_ROLE_PREPARE = migration_role_prepare('public');

/** Enters the restricted `fus_migrator` role for the current transaction when the session has permission to set it. */
export const MIGRATION_ROLE_ENTER = `do $$
begin
	if exists (select 1 from pg_catalog.pg_roles where rolname = '${MIGRATION_ROLE}')
		and (pg_catalog.current_setting('is_superuser') = 'on' or pg_catalog.pg_has_role(current_user, '${MIGRATION_ROLE}', 'SET')) then
		execute 'set local role ${MIGRATION_ROLE}';
	end if;
end $$`;

/** Exits the restricted migration role back to the session user for host ledger receipts and post-guards. */
export const MIGRATION_ROLE_EXIT = 'reset role';

/** Pins `search_path` to `pg_catalog`, then tenant `schema` (for `INTROSPECT` type/expr formatting parity), with `pg_temp` explicitly last (PostgreSQL §5.9.3). All host built-ins are `pg_catalog.`-qualified against CVE-2018-1058. */
export const migration_search_path = (schema = 'public'): string =>
	`set local search_path = pg_catalog, ${ident(schema)}, pg_temp`;

/** Returns true when `text` is a single allowlisted `CREATE EXTENSION` statement requiring host role privileges. */
export function is_extension_statement(text: string): boolean {
	const statements = sqlStatements(text);
	if (statements.length !== 1) return false;
	const tokens = statements[0] ?? [];
	const words = tokens
		.filter((token) => token.kind === 'word' || token.kind === 'quoted')
		.map((token) => token.text.toLowerCase());
	if (words[0] !== 'create' || words[1] !== 'extension') return false;
	let at = 2;
	if (words[at] === 'if' && words[at + 1] === 'not' && words[at + 2] === 'exists') at += 3;
	const ext = words[at] ?? '';
	return ALLOWED_EXTENSIONS.has(ext);
}

/** SQLSTATEs let a host retry moved observations while refusing a failed migration endstate. */
export const MIGRATION_GUARD_CODES = {
	beforeLedger: 'BM001',
	beforePhysical: 'BM002',
	afterPhysical: 'BM003',
	afterLedger: 'BM004',
	check: 'BM005'
} as const;

/** Exact ledger and native definition sets, checked inside the host's atomic migration batch. */
export function migration_guard(
	applied: readonly Applied[],
	definitions: readonly string[],
	stage: 'before' | 'after',
	excluded: readonly (readonly [string, string])[] = [],
	schema = 'public'
): Sql {
	const history = [...applied].sort((a, b) => a.name.localeCompare(b.name));
	const ledgerCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforeLedger : MIGRATION_GUARD_CODES.afterLedger;
	const physicalCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforePhysical : MIGRATION_GUARD_CODES.afterPhysical;
	const inspected = INTROSPECT.replaceAll('current_schema()', lit(schema));
	const body = `declare held jsonb; moved boolean; begin
		select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('name', name, 'checksum', checksum) order by name), '[]'::jsonb) into held from ${ident(schema)}.store_migration;
		if held is distinct from ${lit(JSON.stringify(history))}::jsonb then
			raise exception using errcode = '${ledgerCode}', message = 'the migration ledger moved';
		end if;
		with inspected as (${inspected}), actual as (
			select line from inspected i where not exists (
				select 1 from pg_catalog.jsonb_array_elements(${lit(JSON.stringify(excluded))}::jsonb) x
				where (x->>0 = i.kind and x->>1 = i.owner)
					or (x->>0 = 'index_name' and i.kind = 'index' and pg_catalog.split_part(i.line, ' ', 2) = x->>1)
			)
		), expected as (select pg_catalog.jsonb_array_elements_text(${lit(JSON.stringify(definitions))}::jsonb) as line)
		select exists ((select line from actual except select line from expected) union all (select line from expected except select line from actual)) into moved;
		if moved then raise exception using errcode = '${physicalCode}', message = 'the physical migration prefix moved'; end if;
	end`;
	return { text: `do ${lit(body)}`, params: [] };
}

export const checksum_of = (file: MigrationFile): string => sha256_hex(file.sql);
const number = (name: string): number => parseMigrationNumber(name) ?? Number.NaN;
const decodeSnapshot = /*#__PURE__*/ (() =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json)))();
const decodeLock = /*#__PURE__*/ (() =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(MigrationLock)))();
/** A schema as its snapshot file holds it: canonical JSON. */
export const snapshot_of = (s: SchemaSpec): string =>
	`${JSON.stringify(JSON.parse(canonical(s)), null, '\t')}\n`;
/** A snapshot file's schema, decoded (an edited snapshot that is no schema is refused). */
export const read_snapshot = (text: string): Fx<SchemaSnapshot> =>
	decodeSnapshot(text).pipe(
		Effect.flatMap(schema_snapshot),
		Effect.mapError((e) =>
			StoreError.of('migration_invalid', 'decode', `snapshot.json is no schema: ${e.message}`)
		)
	);
export const read_lock = (text: string): Fx<MigrationLock> =>
	decodeLock(text).pipe(
		Effect.mapError((e) =>
			StoreError.of('migration_invalid', 'decode', `migrations.lock.json: ${e.message}`)
		)
	);
export type MigrationProofs = Pick<MigrationLock, 'squashes' | 'physical'>;
const lockText = (snapshot: string, history: readonly Applied[], proofs: MigrationProofs): string =>
	`${JSON.stringify(
		{
			snapshot: sha256_hex(snapshot),
			files: Object.fromEntries(history.map(({ name, checksum }) => [name, checksum])),
			...proofs
		},
		null,
		'\t'
	)}\n`;
export const lock_of = (
	snapshot: string,
	files: readonly MigrationFile[],
	proofs: MigrationProofs = {}
): string => lockText(snapshot, appliedOf(files), proofs);

type Block = MigrationBlock;
/** A file's steps as its markers say, each with whether it carries its accept line. */
const blocksOf = (file: MigrationFile): readonly Block[] => parseMigrationBlocks(file.sql);
type SqlToken = {
	readonly kind: 'word' | 'literal' | 'body' | 'quoted' | 'symbol' | 'comment';
	readonly text: string;
	readonly at: number;
};
function decodePgEscape(raw: string): string {
	let out = '';
	for (let j = 0; j < raw.length;) {
		const ch = raw[j] ?? '';
		if (ch === "'" && raw[j + 1] === "'") {
			out += "'";
			j += 2;
			continue;
		}
		if (ch === '\\' && j + 1 < raw.length) {
			j++;
			const next = raw[j] ?? '';
			if (next === 'b') {
				out += '\b';
				j++;
			} else if (next === 'f') {
				out += '\f';
				j++;
			} else if (next === 'n') {
				out += '\n';
				j++;
			} else if (next === 'r') {
				out += '\r';
				j++;
			} else if (next === 't') {
				out += '\t';
				j++;
			} else if (next === 'x') {
				const hex = /^[0-9a-f]{1,2}/i.exec(raw.slice(j + 1))?.[0];
				if (hex !== undefined) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					j += 1 + hex.length;
				} else {
					out += next;
					j++;
				}
			} else if (next === 'u') {
				const hex = /^[0-9a-f]{4}/i.exec(raw.slice(j + 1))?.[0];
				if (hex !== undefined) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					j += 5;
				} else {
					out += next;
					j++;
				}
			} else if (next === 'U') {
				const hex = /^[0-9a-f]{8}/i.exec(raw.slice(j + 1))?.[0];
				if (hex !== undefined) {
					const cp = Number.parseInt(hex, 16);
					if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
					j += 9;
				} else {
					out += next;
					j++;
				}
			} else if (next >= '0' && next <= '7') {
				const oct = /^[0-7]{1,3}/.exec(raw.slice(j))?.[0] ?? next;
				out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
				j += oct.length;
			} else {
				out += next;
				j++;
			}
			continue;
		}
		out += ch;
		j++;
	}
	return out;
}
function decodeUnicodeEscape(raw: string, escapeChar: string): string {
	let out = '';
	for (let j = 0; j < raw.length;) {
		if (raw[j] === escapeChar) {
			if (raw[j + 1] === escapeChar) {
				out += escapeChar;
				j += 2;
				continue;
			}
			if (raw[j + 1] === '+') {
				const hex = /^[0-9a-f]{6}/i.exec(raw.slice(j + 2))?.[0];
				if (hex !== undefined) {
					const cp = Number.parseInt(hex, 16);
					if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
					j += 8;
					continue;
				}
			} else {
				const hex = /^[0-9a-f]{4}/i.exec(raw.slice(j + 1))?.[0];
				if (hex !== undefined) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					j += 5;
					continue;
				}
			}
		}
		out += raw[j] ?? '';
		j++;
	}
	return out;
}
function skipWsAndComments(sql: string, pos: number): number {
	let i = pos;
	while (i < sql.length) {
		if (/\s/.test(sql[i] ?? '')) {
			i++;
		} else if (sql.startsWith('--', i)) {
			const end = sql.indexOf('\n', i + 2);
			i = end < 0 ? sql.length : end + 1;
		} else if (sql.startsWith('/*', i)) {
			i += 2;
			let depth = 1;
			while (i < sql.length && depth > 0) {
				if (sql.startsWith('/*', i)) {
					depth++;
					i += 2;
				} else if (sql.startsWith('*/', i)) {
					depth--;
					i += 2;
				} else i++;
			}
		} else break;
	}
	return i;
}
// Comments and quoted text cannot turn a description or a string value into a SQL command. Keep dollar bodies
// separate: a function definition stores one; a DO statement executes one.
function sqlTokens(sql: string, includeComments = false): SqlToken[] {
	const tokens: SqlToken[] = [];
	let i = 0;
	let lastLiteralEnd = -1;
	const pushLiteral = (text: string, at: number, end: number) => {
		const prev = tokens.at(-1);
		if (
			prev?.kind === 'literal' &&
			lastLiteralEnd >= 0 &&
			/[\r\n]/.test(sql.slice(lastLiteralEnd, at))
		) {
			tokens[tokens.length - 1] = { kind: 'literal', text: prev.text + text, at: prev.at };
		} else {
			tokens.push({ kind: 'literal', text, at });
		}
		lastLiteralEnd = end;
	};
	while (i < sql.length) {
		const rest = sql.slice(i);
		if (/^\s/.test(rest)) {
			i++;
			continue;
		}
		if (rest.startsWith('--')) {
			const end = sql.indexOf('\n', i + 2);
			const stop = end < 0 ? sql.length : end;
			if (includeComments) tokens.push({ kind: 'comment', text: sql.slice(i, stop), at: i });
			i = end < 0 ? sql.length : end + 1;
			continue;
		}
		if (rest.startsWith('/*')) {
			i = skipWsAndComments(sql, i);
			continue;
		}
		const delimiter = /^\$(?:[a-z_\u0080-\u{10ffff}][a-z0-9_\u0080-\u{10ffff}]*)?\$/iu.exec(
			rest
		)?.[0];
		if (delimiter !== undefined) {
			const end = sql.indexOf(delimiter, i + delimiter.length);
			tokens.push({
				kind: 'body',
				text: sql.slice(i + delimiter.length, end < 0 ? sql.length : end),
				at: i
			});
			lastLiteralEnd = -1;
			i = end < 0 ? sql.length : end + delimiter.length;
			continue;
		}
		const unicodePrefix = /^u&(['"])/i.exec(rest);
		if (unicodePrefix !== null) {
			const quote = unicodePrefix[1] === "'" ? "'" : '"';
			const tokenAt = i;
			const start = (i += 3);
			while (i < sql.length) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					break;
				}
				i++;
			}
			const raw = sql.slice(start, i).replaceAll(quote + quote, quote);
			i++;
			let escapeChar = '\\';
			const afterQuote = skipWsAndComments(sql, i);
			if (/^uescape(?![a-z0-9_$])/i.test(sql.slice(afterQuote))) {
				const afterKw = skipWsAndComments(sql, afterQuote + 7);
				const escLit = /^'([^'])'/.exec(sql.slice(afterKw));
				if (escLit !== null) {
					escapeChar = escLit[1] ?? '\\';
					i = afterKw + escLit[0].length;
				}
			}
			const decoded = decodeUnicodeEscape(raw, escapeChar);
			if (quote === "'") pushLiteral(decoded, tokenAt, i);
			else {
				tokens.push({ kind: 'quoted', text: decoded, at: tokenAt });
				lastLiteralEnd = -1;
			}
			continue;
		}
		if (/^e'/i.test(rest)) {
			const tokenAt = i;
			const start = (i += 2);
			while (i < sql.length) {
				if (sql[i] === "'") {
					if (sql[i + 1] === "'") {
						i += 2;
						continue;
					}
					break;
				}
				if (sql[i] === '\\') i++;
				i++;
			}
			const raw = sql.slice(start, i);
			i++;
			pushLiteral(decodePgEscape(raw), tokenAt, i);
			continue;
		}
		const quote = sql[i];
		if (quote === "'" || quote === '"') {
			const tokenAt = i;
			const start = ++i;
			while (i < sql.length) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					break;
				}
				i++;
			}
			const text = sql.slice(start, i).replaceAll(quote + quote, quote);
			i++;
			if (quote === "'") pushLiteral(text, tokenAt, i);
			else {
				tokens.push({ kind: 'quoted', text, at: tokenAt });
				lastLiteralEnd = -1;
			}
			continue;
		}
		const word = /^[a-z_][a-z0-9_$]*/i.exec(rest)?.[0];
		if (word !== undefined) {
			tokens.push({ kind: 'word', text: word.toLowerCase(), at: i });
			lastLiteralEnd = -1;
			i += word.length;
		} else {
			tokens.push({ kind: 'symbol', text: sql[i] ?? '', at: i });
			lastLiteralEnd = -1;
			i++;
		}
	}
	return tokens;
}
function sqlStatements(sql: string): SqlToken[][] {
	const statements: SqlToken[][] = [[]];
	for (const token of sqlTokens(sql)) {
		if (token.kind === 'symbol' && token.text === ';') statements.push([]);
		else statements.at(-1)?.push(token);
	}
	return statements.filter((statement) => statement.length > 0);
}
type Check = {
	readonly name: string;
	readonly query: string;
	readonly start: number;
	readonly end: number;
};
/** `-- check: <name>` and the one statement after it: a query whose rows are what must not exist. */
function checksOf(sql: string): Check[] {
	const tokens = sqlTokens(sql, true);
	const out: Check[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token?.kind !== 'comment') continue;
		if (token.at > 0 && sql[token.at - 1] !== '\n') continue;
		const marker = /^-- check: (\S+)[ \t]*\r?$/.exec(token.text);
		if (marker === null) continue;
		const from = token.at + token.text.length;
		let semi: SqlToken | undefined;
		for (let j = i + 1; j < tokens.length; j++) {
			if (tokens[j]?.kind === 'symbol' && tokens[j]?.text === ';') {
				semi = tokens[j];
				break;
			}
		}
		const end = semi === undefined ? sql.length : semi.at;
		out.push({
			name: marker[1] ?? '',
			query: sql.slice(from, end).trim(),
			start: token.at,
			end: semi === undefined ? end : end + 1
		});
	}
	return out;
}
/**
 * The SQL a host executes: each check becomes a block that counts its rows and raises `BM005`, naming it, when any
 * remain, so the file, its data changes and its ledger record roll back together. The checksum stays the file's own.
 */
export function executable(file: MigrationFile): string {
	let out = '';
	let from = 0;
	for (const check of checksOf(file.sql)) {
		if (check.start < from)
			throw StoreError.of(
				'migration_invalid',
				'admission',
				`${file.name}: overlapping -- check: ${check.name}`
			);
		const body = `declare n bigint; begin\n\texecute ${lit(`select count(*) from (${check.query}\n) store_check`)} into n;\n\tif n > 0 then raise exception using errcode = '${MIGRATION_GUARD_CODES.check}', message = format('check %s failed: %s row(s) returned', ${lit(check.name)}, n); end if;\nend`;
		let delimiter = '$store_check$';
		while (body.includes(delimiter)) delimiter = `${delimiter.slice(0, -1)}_$`;
		out += `${file.sql.slice(from, check.start)}do ${delimiter} ${body} ${delimiter};`;
		from = check.end;
	}
	return out + file.sql.slice(from);
}
/** One statement of `executable(file)`, under the step marker before it; SQL before any marker is the file's own `data` step. */
export type MigrationStatement = {
	readonly step: string;
	readonly hazard: string;
	readonly text: string;
	/** An INSERT, UPDATE, DELETE or MERGE: its command's row count is the rows it wrote. */
	readonly writes: boolean;
};
const WRITES = /*#__PURE__*/ new Set(['insert', 'update', 'delete', 'merge']);
/** `executable(file)` statement by statement, in order: the same SQL, so a host can answer each step's rows. */
export function migration_statements(file: MigrationFile): readonly MigrationStatement[] {
	const sql = executable(file);
	const markers = [...sql.matchAll(/^-- step (\S+) \((\w+)\)[ \t]*$/gm)];
	const out: MigrationStatement[] = [];
	let words: SqlToken[] = [];
	let start: number | undefined;
	const close = (end: number) => {
		if (start === undefined) return;
		const at = start;
		const marker = markers.findLast((m) => m.index < at);
		const first = words[0]?.text;
		out.push({
			step: marker?.[1] ?? file.name.replace(/\.sql$/, ''),
			hazard: marker?.[2] ?? 'data',
			text: sql.slice(at, end),
			writes:
				WRITES.has(first ?? '') || (first === 'with' && words.some((word) => WRITES.has(word.text)))
		});
		start = undefined;
		words = [];
	};
	for (const token of sqlTokens(sql)) {
		if (token.kind === 'symbol' && token.text === ';') close(token.at);
		else {
			start ??= token.at;
			if (token.kind === 'word') words.push(token);
		}
	}
	close(sql.length);
	return out;
}
/**
 * Two statements that answer `n`: the rows of `table`, or with `column` the rows holding a value there, counted inside
 * the migration's own transaction; `0` when the table is already gone.
 */
export function impact_count(table: string, column?: string): readonly [string, string] {
	const count =
		column === undefined
			? 'count(*)'
			: `count(*) filter (where to_jsonb(x) -> ${lit(column)} <> 'null'::jsonb)`;
	return [
		`do $store_impact$ declare n bigint := 0; begin if to_regclass(${lit(ident(table))}) is not null then execute ${lit(`select ${count} from ${ident(table)} x`)} into n; end if; perform set_config('store.impact', n::text, true); end $store_impact$`,
		`select current_setting('store.impact')::float8 as n`
	];
}
const HOST_BOUNDS = [
	'lock_timeout',
	'statement_timeout',
	'idle_in_transaction_session_timeout',
	'transaction_timeout',
	'role',
	'session_authorization'
];
const ALLOWED_EXTENSIONS = new Set([
	'vector',
	'pg_trgm',
	'citext',
	'btree_gist',
	'unaccent',
	'uuid-ossp',
	'pgcrypto'
]);
const DANGEROUS_SQL_FUNCTIONS = new Set([
	'pg_read_file',
	'pg_read_binary_file',
	'pg_ls_dir',
	'pg_stat_file',
	'lo_import',
	'lo_export',
	'dblink',
	'dblink_exec',
	'dblink_connect',
	'pg_execute_server_program',
	'query_to_xml',
	'query_to_xml_and_xmlschema',
	'query_to_xmlschema'
]);
const PROTECTED_LEDGERS = new Set([
	'fus_audit_receipt',
	'fus_history',
	'fus_approvals',
	'fus_rate',
	'store_migration',
	'fus_schema'
]);
const isPlatformSchema = (schema: string | undefined): boolean =>
	schema === undefined || schema === 'public';
const isCreateTrigger = (tokens: readonly SqlToken[]): boolean => {
	if (tokens[0]?.kind !== 'word' || tokens[0]?.text !== 'create') return false;
	let at = 1;
	if (tokens[at]?.text === 'or' && tokens[at + 1]?.text === 'replace') at += 2;
	if (tokens[at]?.text === 'constraint' || tokens[at]?.text === 'event') at++;
	return tokens[at]?.kind === 'word' && tokens[at]?.text === 'trigger';
};
function routineBodies(tokens: readonly SqlToken[]):
	| {
			readonly schema: string | undefined;
			readonly name: string;
			readonly bodies: readonly string[];
	  }
	| undefined {
	if (tokens[0]?.kind !== 'word' || tokens[0]?.text !== 'create') return undefined;
	let at = 1;
	if (
		tokens[at]?.kind === 'word' &&
		tokens[at]?.text === 'or' &&
		tokens[at + 1]?.kind === 'word' &&
		tokens[at + 1]?.text === 'replace'
	)
		at += 2;
	if (
		tokens[at]?.kind !== 'word' ||
		(tokens[at]?.text !== 'function' && tokens[at]?.text !== 'procedure')
	)
		return undefined;
	at++;
	let schema: string | undefined;
	let name = tokens[at]?.text.toLowerCase() ?? '';
	if (tokens[at + 1]?.text === '.') {
		schema = name;
		name = tokens[at + 2]?.text.toLowerCase() ?? '';
	}
	const bodies: string[] = [];
	for (let i = at; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) continue;
		if (token.kind === 'body') {
			bodies.push(token.text);
		} else {
			const nextToken = tokens[i + 1];
			if (token.kind === 'word' && token.text === 'as' && nextToken?.kind === 'literal') {
				bodies.push(nextToken.text);
			}
		}
	}
	return { schema, name, bodies };
}
const tokenSignature = (tokens: readonly SqlToken[]): string =>
	tokens.map((token) => `${token.kind}:${token.text}`).join('\0');
let platformBodiesCache: Readonly<Record<string, string>> | undefined;
const platformRoutineBodies = (): Readonly<Record<string, string>> => {
	if (platformBodiesCache !== undefined) return platformBodiesCache;
	const bodyOf = (sql: string) => {
		const body = routineBodies(sqlTokens(sql))?.bodies[0];
		return body === undefined ? '' : tokenSignature(sqlTokens(body));
	};
	platformBodiesCache = {
		store_statement_rules: bodyOf(STATEMENT_RULES),
		store_label_follow: bodyOf(LABEL_FOLLOW)
	};
	return platformBodiesCache;
};
function changesHostBounds(
	tokens: readonly SqlToken[],
	inFunctionBody = false,
	allowAuditFormatSelect = false
): boolean {
	for (const [index, token] of tokens.entries()) {
		if (token.kind !== 'word' && token.kind !== 'quoted') continue;
		const name = token.text.toLowerCase();
		if (token.kind === 'word' && (name === 'set' || name === 'reset')) {
			const next = tokens[index + 1]?.text.toLowerCase();
			const third = tokens[index + 2]?.text.toLowerCase();
			if (
				(next === 'session' && third === 'authorization') ||
				((next === 'local' || next === 'session') &&
					third === 'session' &&
					tokens[index + 3]?.text.toLowerCase() === 'authorization')
			)
				return true;
			const setting = next === 'local' || next === 'session' ? third : next;
			if (HOST_BOUNDS.includes(setting ?? '') || (name === 'reset' && setting === 'all'))
				return true;
		}
		if (name === 'set_config' && tokens[index + 1]?.text === '(') {
			const arg = tokens[index + 2];
			const sep = tokens[index + 3]?.text;
			const allowedStoreSetting =
				arg?.kind === 'literal' && sep === ',' && arg.text.toLowerCase().startsWith('store.');
			if (!allowedStoreSetting) return true;
		}
		if (token.kind === 'word' && name === 'execute') {
			const next = tokens[index + 1];
			if (
				!inFunctionBody &&
				isCreateTrigger(tokens) &&
				next?.kind === 'word' &&
				(next.text === 'function' || next.text === 'procedure')
			)
				continue;
			if (
				allowAuditFormatSelect &&
				next?.kind === 'word' &&
				next.text === 'format' &&
				tokens[index + 2]?.text === '(' &&
				tokens[index + 3]?.kind === 'literal'
			) {
				const fmt = tokens[index + 3]?.text ?? '';
				if (/%(?:\d+\$)?[-0-9]*s/i.test(fmt)) return true;
				const inner = sqlTokens(fmt);
				if (
					inner[0]?.text.toLowerCase() !== 'select' ||
					changesHostBounds(inner) ||
					unsafeMigrationReason(inner) !== undefined
				)
					return true;
				continue;
			}
			const after = tokens[index + 2]?.text.toLowerCase();
			if (next?.kind !== 'literal' || (after !== 'into' && after !== ';' && after !== undefined))
				return true;
			const inner = sqlTokens(next.text);
			if (
				inner[0]?.text.toLowerCase() !== 'select' ||
				changesHostBounds(inner) ||
				unsafeMigrationReason(inner) !== undefined
			)
				return true;
		}
	}
	if (
		tokens[0]?.text === 'do' &&
		tokens.some(
			(token) =>
				(token.kind === 'body' || token.kind === 'literal') &&
				changesHostBounds(sqlTokens(token.text), inFunctionBody, allowAuditFormatSelect)
		)
	)
		return true;
	if (!inFunctionBody) {
		const routine = routineBodies(tokens);
		if (routine !== undefined) {
			const platform = isPlatformSchema(routine.schema);
			const known = platform ? platformRoutineBodies()[routine.name] : undefined;
			for (const body of routine.bodies) {
				const bodyTokens = sqlTokens(body);
				if (known !== undefined && tokenSignature(bodyTokens) === known) continue;
				if (changesHostBounds(bodyTokens, true, platform && routine.name === 'fus_audit'))
					return true;
			}
		}
	}
	return false;
}
function unsafeMigrationReason(
	tokens: readonly SqlToken[],
	allowSecurityDefiner = false,
	inFunctionBody = false,
	allowFusHistory = false
): string | undefined {
	for (const [index, token] of tokens.entries()) {
		if (token.kind !== 'word' && token.kind !== 'quoted') continue;
		const name = token.text.toLowerCase();
		if (DANGEROUS_SQL_FUNCTIONS.has(name) && tokens[index + 1]?.text === '(')
			return `${name}() is not permitted in workspace migrations`;
		if (token.kind === 'word' && name === 'execute') {
			const next = tokens[index + 1];
			if (next?.kind === 'literal') {
				const inner = unsafeMigrationReason(
					sqlTokens(next.text),
					allowSecurityDefiner,
					inFunctionBody,
					allowFusHistory
				);
				if (inner !== undefined) return inner;
			}
		}
		if (token.kind === 'word' && name === 'copy') {
			for (let j = index + 1; j < tokens.length; j++) {
				const kw = tokens[j]?.kind === 'word' ? tokens[j]?.text.toLowerCase() : '';
				if (kw === 'program') return 'COPY PROGRAM is not permitted in workspace migrations';
				if ((kw === 'from' || kw === 'to') && tokens[j + 1]?.kind === 'literal')
					return 'COPY TO/FROM file paths is not permitted in workspace migrations';
			}
			let at = index + 1;
			let target = tokens[at]?.text.toLowerCase() ?? '';
			if (tokens[at + 1]?.text === '.') {
				target = tokens[at + 2]?.text.toLowerCase() ?? '';
				at += 2;
			}
			if (PROTECTED_LEDGERS.has(target)) {
				for (let j = at + 1; j < tokens.length; j++)
					if (tokens[j]?.kind === 'word' && tokens[j]?.text.toLowerCase() === 'from')
						return `direct DML on protected system ledger '${target}' is not permitted in migrations`;
			}
		}
		if (
			!allowSecurityDefiner &&
			token.kind === 'word' &&
			name === 'security' &&
			tokens[index + 1]?.kind === 'word' &&
			tokens[index + 1]?.text.toLowerCase() === 'definer'
		)
			return 'SECURITY DEFINER is not permitted in workspace migrations';
		if (
			token.kind === 'word' &&
			name === 'create' &&
			tokens[index + 1]?.kind === 'word' &&
			tokens[index + 1]?.text.toLowerCase() === 'extension'
		) {
			let at = index + 2;
			if (
				tokens[at]?.text.toLowerCase() === 'if' &&
				tokens[at + 1]?.text.toLowerCase() === 'not' &&
				tokens[at + 2]?.text.toLowerCase() === 'exists'
			)
				at += 3;
			const ext = tokens[at]?.text.toLowerCase() ?? '';
			if (!ALLOWED_EXTENSIONS.has(ext))
				return `extension '${ext}' is not on the migration allowlist`;
		}
		if (
			token.kind === 'word' &&
			(name === 'insert' ||
				name === 'update' ||
				name === 'delete' ||
				name === 'truncate' ||
				name === 'merge')
		) {
			let at = index + 1;
			while (
				at < tokens.length &&
				tokens[at]?.kind === 'word' &&
				['into', 'from', 'only', 'table'].includes(tokens[at]?.text.toLowerCase() ?? '')
			)
				at++;
			let target = tokens[at]?.text.toLowerCase() ?? '';
			if (tokens[at + 1]?.text === '.') target = tokens[at + 2]?.text.toLowerCase() ?? '';
			if (
				PROTECTED_LEDGERS.has(target) &&
				!(inFunctionBody && allowFusHistory && target === 'fus_history')
			)
				return `direct DML on protected system ledger '${target}' is not permitted in migrations`;
		}
	}
	if (tokens[0]?.text === 'do') {
		for (const token of tokens) {
			if (token.kind !== 'body' && token.kind !== 'literal') continue;
			const inner = unsafeMigrationReason(
				sqlTokens(token.text),
				allowSecurityDefiner,
				inFunctionBody,
				allowFusHistory
			);
			if (inner !== undefined) return inner;
		}
	}
	if (!inFunctionBody) {
		const routine = routineBodies(tokens);
		if (routine !== undefined) {
			const allowHistory = isPlatformSchema(routine.schema) && routine.name === 'fus_audit';
			for (const body of routine.bodies) {
				const inner = unsafeMigrationReason(
					sqlTokens(body),
					allowSecurityDefiner,
					true,
					allowHistory
				);
				if (inner !== undefined) return inner;
			}
		}
	}
	return undefined;
}
/** Internal file check with optional host-log privilege allowance. */
export const check_file_with = /*#__PURE__*/ (() =>
	Effect.fn('Store.check_file')(function* (
		file: MigrationFile,
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		if (parseMigrationNumber(file.name) === undefined)
			return yield* refuse(
				'migration_invalid',
				`'${file.name}' is not NNNN_<name>.sql starting at 0001`
			);
		const blocks = blocksOf(file);
		const blockCheck = validateStepBlocks(blocks);
		if (!blockCheck.ok && blockCheck.reason === 'unknown_class')
			return yield* refuse(
				'migration_invalid',
				`${file.name}: unknown step class '${blockCheck.klass}': it is one of ${STEP_CLASSES.join(', ')}`
			);
		let checkFrom = 0;
		for (const check of checksOf(file.sql)) {
			if (check.start < checkFrom)
				return yield* refuse(
					'migration_invalid',
					`${file.name}: overlapping -- check: ${check.name}`
				);
			checkFrom = check.end;
			if (!['select', 'with'].includes(sqlTokens(check.query)[0]?.text ?? ''))
				return yield* refuse(
					'migration_invalid',
					`${file.name}: check ${check.name} needs one SELECT whose rows are the violations`
				);
		}
		if (!blockCheck.ok && blockCheck.reason === 'unaccepted_destructive')
			return yield* refuse(
				'migration_invalid',
				`${file.name}: destructive steps need an accept line: ${blockCheck.ids.map((id) => `-- accept: ${id}`).join(', ')}`
			);
		for (const statement of sqlStatements(file.sql)) {
			const words = statement.filter((token) => token.kind === 'word').map((token) => token.text);
			if (
				['begin', 'commit', 'end', 'rollback', 'abort', 'savepoint', 'release'].includes(
					words[0] ?? ''
				) ||
				((words[0] === 'start' || words[0] === 'prepare') && words[1] === 'transaction')
			)
				return yield* refuse(
					'migration_invalid',
					`${file.name}: transaction control cannot run inside an atomic migration`
				);
			const unsafe = unsafeMigrationReason(statement, options?.allowSecurityDefiner === true);
			if (unsafe !== undefined)
				return yield* refuse('migration_invalid', `${file.name}: ${unsafe}`);
			if (changesHostBounds(statement))
				return yield* refuse(
					'migration_invalid',
					`${file.name}: lock_timeout, statement_timeout, idle_in_transaction_session_timeout and transaction_timeout belong to the host's bounded migration transaction`
				);
			if (
				words.includes('concurrently') &&
				(words[0] === 'reindex' ||
					((words[0] === 'create' || words[0] === 'drop') && words.includes('index')))
			)
				return yield* refuse(
					'migration_invalid',
					`${file.name}: CONCURRENTLY cannot run in an atomic migration; use an ordinary index statement`
				);
		}
		return file;
	}))();

/** A file a database may run: named in order, and every destructive step accepted. */
export const check_file = (file: MigrationFile) => check_file_with(file);

const appliedOf = (files: readonly MigrationFile[]): Applied[] =>
	files.map((file) => ({ name: file.name, checksum: checksum_of(file) }));
/** The whole history in order: the files whose SQL is here, checked, and those `retired` stands in for. */
const orderedHistory = /*#__PURE__*/ (() =>
	Effect.fn('Store.orderedMigrations')(function* (
		files: readonly MigrationFile[],
		retired: readonly Applied[],
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		for (const file of files) yield* check_file_with(file, options);
		const held = new Set(files.map(({ name }) => name));
		const history = [...retired.filter(({ name }) => !held.has(name)), ...appliedOf(files)];
		const seq = validateMigrationSequence(history.map(({ name }) => name));
		if (!seq.ok)
			return yield* refuse(
				'migration_invalid',
				seq.reason === 'invalid_name'
					? `'${seq.name}' is not NNNN_<name>.sql starting at 0001`
					: `migrations are numbered from 0001 without gaps; ${seq.name} is not ${seq.expected}`
			);
		const byName = new Map(history.map((entry) => [entry.name, entry]));
		return seq.ordered.flatMap((name) => byName.get(name) ?? []);
	}))();

/** Identifies the exact files a squash replaces, including their order, filenames and immutable SQL checksums. */
export const archive_of = (replaces: readonly Applied[]): string => sha256_hex(canonical(replaces));
/** A physical proof ignores introspection row order, but includes every distinct schema definition. */
export const physical_hash = (lines: readonly string[]): string =>
	sha256_hex(canonical([...new Set(lines)].sort()));

const baselinesOf = (receipts: readonly SquashReceipt[]): readonly SquashBaselineEntry[] =>
	receipts.map(({ file, checksum, replaces }) => ({
		file,
		checksum,
		replacesCount: replaces.length
	}));

export type PhysicalDefinitions = Readonly<Record<string, readonly string[]>>;
const IndexedDefinitions = /*#__PURE__*/ (() =>
	Schema.Struct({
		format: Schema.Literal(1),
		lines: Schema.Array(Schema.String),
		prefixes: Schema.Record(Schema.String, Schema.Array(Schema.Int))
	}))();
const PackedDefinitions = /*#__PURE__*/ (() =>
	Schema.Struct({
		format: Schema.Literal(2),
		lines: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ deflate: Schema.String })])),
		prefixes: Schema.Record(Schema.String, Schema.Array(Schema.Int))
	}))();
const decodeDefinitions = /*#__PURE__*/ (() =>
	Schema.decodeUnknownEffect(
		Schema.fromJsonString(Schema.Union([IndexedDefinitions, PackedDefinitions]))
	))();

/** Every exact native definition is stored once, even when many historical prefixes share it. */
export function physical_definitions_of(definitions: PhysicalDefinitions): string {
	const lines: string[] = [];
	const indexes = new Map<string, number>();
	const prefixes = Object.fromEntries(
		Object.entries(definitions)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, values]) => [
				name,
				values.map((line) => {
					let index = indexes.get(line);
					if (index === undefined) {
						index = lines.length;
						lines.push(line);
						indexes.set(line, index);
					}
					return index;
				})
			])
	);
	// Keep ordinary definitions readable; large lookup/function bodies otherwise dominate every proof file.
	const packed = lines.map((line) => {
		if (line.length < 4096) return line;
		const deflate = Base64.encode(deflateSync(new TextEncoder().encode(line)));
		return deflate.length < line.length ? { deflate } : line;
	});
	const format = packed.some((line) => typeof line !== 'string') ? 2 : 1;
	return `${JSON.stringify({ format, lines: packed, prefixes }, null, '\t')}\n`;
}

/**
 * Decode derived definitions; hashes still cover the expanded ones. Given their `lock`, they are refused unless they
 * hold exactly the prefixes a database it accepts can be at, each as the lock proves it.
 */
export const read_physical_definitions = (
	text: string,
	lock?: MigrationLock
): Fx<PhysicalDefinitions> =>
	Effect.gen(function* () {
		const file = yield* decodeDefinitions(text).pipe(
			Effect.mapError((cause) => StoreError.of('migration_changed', 'decode', cause.message))
		);
		const expanded = yield* Effect.forEach(file.lines, (line) =>
			typeof line === 'string'
				? Effect.succeed(line)
				: Effect.try({
						try: () =>
							new TextDecoder('utf-8', { fatal: true }).decode(
								inflateSync(Result.getOrThrow(Base64.decode(line.deflate)))
							),
						catch: () =>
							StoreError.of('migration_changed', 'decode', 'invalid compressed physical definition')
					})
		);
		const definitions: Record<string, string[]> = {};
		for (const [name, indexes] of Object.entries(file.prefixes)) {
			const lines: string[] = [];
			for (const index of indexes) {
				const line = expanded[index];
				if (line === undefined)
					return yield* refuse(
						'migration_changed',
						`${name}: physical definition ${index} is missing`
					);
				lines.push(line);
			}
			definitions[name] = lines;
		}
		if (lock === undefined) return definitions;
		const proved = provedPrefixes({
			ordered: Object.keys(lock.files).sort(),
			baselines: baselinesOf(lock.squashes ?? [])
		});
		if (canonical([...proved].sort()) !== canonical(Object.keys(definitions).sort()))
			return yield* refuse(
				'migration_changed',
				'physical.json does not cover exactly the verified migration prefixes'
			);
		for (const [name, lines] of Object.entries(definitions))
			if (physical_hash(lines) !== lock.physical?.[name])
				return yield* refuse(
					'migration_changed',
					`${name || 'empty history'}: physical definitions differ from the verified lock`
				);
		return definitions;
	});

/** What a squash replaces: the whole history from `0001`, in order and without a gap. */
export const check_squash_sources = /*#__PURE__*/ (() =>
	Effect.fn('Store.check_squash_sources')(function* (replaces: readonly Applied[]) {
		const ordered = yield* orderedHistory([], replaces);
		if (ordered.length === 0)
			return yield* refuse('migration_invalid', 'a squash needs a nonempty history to replace');
		return ordered;
	}))();

/**
 * The receipt of a baseline, once the host has replayed the history it replaces and the baseline on separate empty
 * databases: `archived` and `baseline` are what each left. A data step in that history may retire with it, since a
 * database that holds rows has already run it; that replaying it leaves no rows is the host's to check.
 */
export const verify_squash = /*#__PURE__*/ (() =>
	Effect.fn('Store.verify_squash')(function* (
		replaces: readonly Applied[],
		file: MigrationFile,
		archived: readonly string[],
		baseline: readonly string[]
	) {
		const ordered = yield* check_squash_sources(replaces);
		yield* check_file(file);
		if (number(file.name) !== ordered.length || ordered.some(({ name }) => name === file.name))
			return yield* refuse(
				'migration_invalid',
				'a squash needs a distinct filename numbered at the end of the history it replaces'
			);
		if (physical_hash(archived) !== physical_hash(baseline))
			return yield* refuse(
				'migration_invalid',
				'the squash baseline does not reproduce the schema of the history it replaces'
			);
		return {
			file: file.name,
			checksum: checksum_of(file),
			archive: archive_of(ordered),
			replaces: ordered,
			proof: physical_hash(baseline)
		};
	}))();

const migrationHistory = /*#__PURE__*/ (() =>
	Effect.fn('Store.migrationHistory')(function* (
		files: readonly MigrationFile[],
		lock: MigrationLock,
		applied: readonly Applied[],
		snapshot: string | undefined,
		squashes: readonly MigrationFile[],
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		const receipts = lock.squashes ?? [];
		const newest = receipts.at(-1);
		const ordered = yield* orderedHistory(files, newest?.replaces ?? [], options);
		const lockCheck = validateLockDigests({
			snapshotHash: snapshot === undefined ? undefined : sha256_hex(snapshot),
			lockSnapshot: lock.snapshot,
			files: ordered,
			lockFiles: lock.files
		});
		if (!lockCheck.ok) {
			if (lockCheck.reason === 'snapshot_changed')
				return yield* refuse(
					'migration_changed',
					'snapshot.json changed since the migrations were verified'
				);
			if (lockCheck.reason === 'file_changed')
				return yield* refuse(
					'migration_changed',
					`${lockCheck.name} changed since it was last verified; verify the migrations before applying them`
				);
			return yield* refuse('migration_changed', `the verified migration ${lockCheck.name} is gone`);
		}
		const held = new Map(files.map((file) => [file.name, file]));
		for (const file of squashes) {
			if (held.has(file.name))
				return yield* refuse('migration_invalid', `duplicate migration identity ${file.name}`);
			if (!receipts.some((receipt) => receipt.file === file.name))
				return yield* refuse('migration_changed', `${file.name} has no verified squash receipt`);
			held.set(file.name, file);
		}
		const identities = new Set(ordered.map(({ name }) => name));
		for (const receipt of receipts) {
			if (identities.has(receipt.file))
				return yield* refuse('migration_invalid', `duplicate migration identity ${receipt.file}`);
			identities.add(receipt.file);
			const prefix = ordered.slice(0, receipt.replaces.length);
			const last = prefix.at(-1);
			if (
				last === undefined ||
				number(receipt.file) !== receipt.replaces.length ||
				canonical(receipt.replaces) !== canonical(prefix) ||
				receipt.archive !== archive_of(prefix)
			)
				return yield* refuse(
					'migration_invalid',
					`${receipt.file} does not replace an exact original prefix`
				);
			const file = held.get(receipt.file);
			if (file === undefined) {
				if (receipt === newest)
					return yield* refuse('migration_changed', `the verified squash ${receipt.file} is gone`);
			} else {
				yield* check_file(file);
				if (receipt.checksum !== checksum_of(file))
					return yield* refuse(
						'migration_changed',
						`${receipt.file} changed since its baseline was verified`
					);
			}
			if (
				!/^[a-f0-9]{64}$/.test(receipt.proof) ||
				[receipt.file, last.name].some(
					(name) => (lock.physical?.[name] ?? receipt.proof) !== receipt.proof
				)
			)
				return yield* refuse(
					'migration_invalid',
					`${receipt.file} has no consistent physical replay proof`
				);
		}
		const resolved = resolveAppliedPrefix({ ordered, baselines: baselinesOf(receipts), applied });
		if (!resolved.ok) {
			switch (resolved.reason) {
				case 'baseline_order':
					return yield* refuse(
						'migration_invalid',
						`${resolved.name} replaces fewer files than the squash before it`
					);
				case 'multiple_baselines':
					return yield* refuse(
						'migration_invalid',
						'a database cannot apply multiple squash baselines'
					);
				case 'applied_missing':
					return yield* refuse(
						'migration_changed',
						`the database applied ${resolved.name}, which is gone`
					);
				case 'applied_checksum_mismatch':
					return yield* refuse(
						'migration_changed',
						`${resolved.name} was applied with other text; an applied file never changes`
					);
				case 'prefix_mismatch':
					return yield* refuse(
						'migration_invalid',
						`the database migration history is not a prefix of the committed files at ${resolved.name}`
					);
				case 'retired':
					return yield* refuse(
						'migration_changed',
						`the database has not applied ${resolved.name}, whose SQL this release has retired; migrate it first with an earlier release that still carries that file`
					);
			}
		}
		const pendingFiles: MigrationFile[] = [];
		for (const name of resolved.pendingNames) {
			const file = held.get(name);
			if (file === undefined)
				return yield* refuse('migration_changed', `${name} is still to run and its SQL is gone`);
			pendingFiles.push(file);
		}
		return {
			ordered,
			covered: resolved.covered,
			strategy: resolved.strategy,
			pending: pendingFiles
		};
	}))();

/**
 * SQL still to execute, given the newest baseline's (`squashes`) and that of every file after it. Only an empty ledger
 * runs a baseline. A ledger at or past the newest one's cutoff runs the files it lacks; one short of it is refused,
 * naming the first retired file it needs.
 */
export const pending = /*#__PURE__*/ (() =>
	Effect.fn('Store.pending')(function* (
		files: readonly MigrationFile[],
		lock: MigrationLock,
		applied: readonly Applied[],
		snapshot?: string,
		squashes: readonly MigrationFile[] = [],
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		return (yield* migrationHistory(files, lock, applied, snapshot, squashes, options)).pending;
	}))();

/** Read-only source, ledger and physical planning state. A physical drift is reported, never adopted or repaired. */
export const migration_status = /*#__PURE__*/ (() =>
	Effect.fn('Store.migration_status')(function* (
		files: readonly MigrationFile[],
		lock: MigrationLock,
		applied: readonly Applied[],
		options: {
			readonly snapshot?: string;
			readonly squashes?: readonly MigrationFile[];
			readonly physical?: readonly string[];
			readonly allowSecurityDefiner?: boolean;
		} = {}
	) {
		const history = yield* migrationHistory(
			files,
			lock,
			applied,
			options.snapshot,
			options.squashes ?? [],
			options.allowSecurityDefiner === true ? { allowSecurityDefiner: true } : undefined
		);
		const last = [...applied].sort((a, b) => number(a.name) - number(b.name)).at(-1)?.name ?? '';
		const expectedPhysical =
			lock.physical?.[last] ??
			(last === ''
				? physical_hash([])
				: lock.squashes?.find((receipt) => receipt.file === last)?.proof);
		const actualPhysical =
			options.physical === undefined ? undefined : physical_hash(options.physical);
		const physical = classifyPhysicalState({
			actualPhysical,
			expectedPhysical,
			covered: history.covered,
			total: history.ordered.length
		});
		return {
			source: 'verified',
			ledger:
				applied.length === 0
					? 'empty'
					: history.covered === history.ordered.length
						? 'current'
						: 'prefix',
			strategy: history.strategy,
			covered: history.covered,
			applied: [...applied],
			pending: history.pending,
			physical,
			...(expectedPhysical === undefined ? {} : { expectedPhysical }),
			...(actualPhysical === undefined ? {} : { actualPhysical })
		};
	}))();

/** The first path where two canonical schemas differ. */
const firstDifference = (held: unknown, declared: unknown, at: string): string => {
	if (!Predicate.isObject(held) || !Predicate.isObject(declared)) return at;
	for (const key of new Set([...Object.keys(held), ...Object.keys(declared)]))
		if (!equal_json(held[key], declared[key]))
			return firstDifference(held[key], declared[key], at === '' ? key : `${at}.${key}`);
	return at;
};
/** Whether the snapshot is the schema the code declares: else a migration is missing. */
export const current = (snapshot: SchemaSpec, schema: SchemaSpec): Fx<void> =>
	Effect.gen(function* () {
		const [held, declared] = [canonical(snapshot), canonical(schema)];
		if (held === declared) return;
		const [parsedHeld, parsedDeclared] = yield* Effect.all([
			decodeSnapshot(held),
			decodeSnapshot(declared)
		]).pipe(Effect.orDie);
		const at = firstDifference(parsedHeld, parsedDeclared, '');
		return yield* refuse(
			'schema_moved',
			`the schema changed since the last migration at ${at}; generate the next one, or remove it if the build cannot store it`
		);
	});

// ── verify ──
/** What a database holds of a schema: its tables' columns, constraints and indexes, as comparable lines. */
export { INTROSPECT } from './introspect.ts';
export const IntrospectRow = /*#__PURE__*/ (() =>
	Schema.Struct({
		line: Schema.String,
		kind: Schema.optionalKey(Schema.String),
		owner: Schema.optionalKey(Schema.String)
	}))();
/**
 * Verify: the lines a replay of every file left (`replayed`), against the lines the schema built directly left
 * (`declared`). Any difference is an error naming it; the lock to write when they agree, which holds the files the
 * last squash in `proofs` retired beside `files`.
 */
export const verify = /*#__PURE__*/ (() =>
	Effect.fn('Store.verify')(function* (
		files: readonly MigrationFile[],
		snapshot: string,
		schema: SchemaSpec,
		replayed: readonly string[],
		declared: readonly string[],
		proofs: MigrationProofs = {}
	) {
		yield* current((yield* read_snapshot(snapshot)).schema, schema);
		const ordered = yield* orderedHistory(files, proofs.squashes?.at(-1)?.replaces ?? []);
		const [a, b] = [new Set(replayed), new Set(declared)];
		const missing = declared.filter((l) => !a.has(l));
		const extra = replayed.filter((l) => !b.has(l));
		if (missing.length > 0 || extra.length > 0)
			return yield* refuse(
				'migration_invalid',
				[
					'the migrations do not arrive at the schema the models declare; an edit may move data, never the schema:',
					...missing.map((l) => `  missing ${l}`),
					...extra.map((l) => `  extra   ${l}`)
				].join('\n')
			);
		const head = ordered.at(-1)?.name ?? '';
		if (proofs.physical?.[head] !== undefined && proofs.physical[head] !== physical_hash(replayed))
			return yield* refuse(
				'migration_invalid',
				'the final prefix proof differs from the verified replay'
			);
		return lockText(snapshot, ordered, proofs);
	}))();
