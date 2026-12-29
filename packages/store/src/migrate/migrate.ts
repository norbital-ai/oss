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
import { Effect, Predicate, Result, Schema } from 'effect';
import { q as ident, literal as lit } from '../sql.ts';
import * as Base64 from 'effect/encoding/Base64';
import { deflateSync, inflateSync } from 'fflate';
import { StoreError } from '../errors.ts';
import { canonical, sha256_hex } from '../hash.ts';
import { equal_json } from '../lang/kind.ts';
import type { SchemaSpec } from '../schema/spec.ts';
import { schema_snapshot, type SchemaSnapshot } from '../schema/snapshot.ts';
import { INTROSPECT } from './introspect.ts';
import type { Sql } from '../read/sql.ts';
import {
	STEP_CLASSES,
	classifyPhysicalState,
	parseMigrationBlocks,
	parseMigrationNumber,
	resolveAppliedPrefix,
	validateLockDigests,
	validateMigrationSequence,
	validateStepBlocks,
	type MigrationBlock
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
/** A verified alternative for one exact, immutable prefix. Originals remain available for databases partway through it. */
export const SquashReceipt = /*#__PURE__*/ (() =>
	Schema.Struct({
		file: Schema.String,
		checksum: Schema.String,
		archive: Schema.String,
		replaces: Schema.Array(AppliedRow),
		proof: Schema.String
	}))();
export type SquashReceipt = typeof SquashReceipt.Type;
/** `migrations.lock.json`: each file's checksum as last generated or verified, and the snapshot's. */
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
export const record_applied = (file: MigrationFile) => ({
	text: 'insert into store_migration (name, checksum) values ($1, $2)',
	params: [file.name, checksum_of(file)]
});
export const APPLIED = 'select name, checksum from store_migration order by name';

/** Restricted non-superuser Postgres role used to execute workspace migration SQL. */
export const MIGRATION_ROLE = 'fus_migrator';
const LEDGER_LIST =
	"'store_migration','fus_schema','fus_audit_receipt','fus_history','fus_approvals','fus_rate'";

/**
 * Prepares the restricted `fus_migrator` role idempotently: creates it (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`),
 * transfers ownership of non-ledger workspace objects in `current_schema()` to it so `ALTER`/`DROP` on user tables
 * works cleanly, and revokes all privileges on host-owned system ledgers from `fus_migrator` and `PUBLIC`.
 */
export const MIGRATION_ROLE_PREPARE = `do $$
declare
	obj record;
	schema_name text := current_schema();
begin
	if not (current_setting('is_superuser') = 'on' or exists (select 1 from pg_roles where rolname = current_user and rolcreaterole)) then
		return;
	end if;
	if not exists (select 1 from pg_roles where rolname = '${MIGRATION_ROLE}') then
		create role ${MIGRATION_ROLE} nologin nosuperuser nocreatedb nocreaterole noinherit;
	end if;
	if current_setting('is_superuser') <> 'on' then
		execute format('grant ${MIGRATION_ROLE} to %I', current_user);
	end if;
	execute format('grant usage, create on schema %I to ${MIGRATION_ROLE}', schema_name);
	for obj in
		select c.relname, c.relkind
		from pg_class c
		join pg_namespace n on n.oid = c.relnamespace
		join pg_roles r on r.oid = c.relowner
		where n.nspname = schema_name
			and c.relkind in ('r', 'p', 'v', 'm', 'S')
			and c.relname not in (${LEDGER_LIST})
			and r.rolname <> '${MIGRATION_ROLE}'
			and not (c.relkind = 'S' and exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i')))
			and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
	loop
		if obj.relkind = 'S' then
			execute format('alter sequence %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relkind = 'v' then
			execute format('alter view %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relkind = 'm' then
			execute format('alter materialized view %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		else
			execute format('alter table %I.%I owner to ${MIGRATION_ROLE}', schema_name, obj.relname);
		end if;
	end loop;
	for obj in
		select p.proname, pg_get_function_identity_arguments(p.oid) as args, p.prokind
		from pg_proc p
		join pg_namespace n on n.oid = p.pronamespace
		join pg_roles r on r.oid = p.proowner
		where n.nspname = schema_name
			and p.prokind in ('f', 'p')
			and r.rolname <> '${MIGRATION_ROLE}'
			and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
	loop
		if obj.prokind = 'p' then
			execute format('alter procedure %I.%I(%s) owner to ${MIGRATION_ROLE}', schema_name, obj.proname, obj.args);
		else
			execute format('alter function %I.%I(%s) owner to ${MIGRATION_ROLE}', schema_name, obj.proname, obj.args);
		end if;
	end loop;
	for obj in
		select c.relname
		from pg_class c
		join pg_namespace n on n.oid = c.relnamespace
		where n.nspname = schema_name
			and c.relkind in ('r', 'p')
			and c.relname in (${LEDGER_LIST})
	loop
		execute format('revoke all on table %I.%I from ${MIGRATION_ROLE}, public', schema_name, obj.relname);
		if obj.relname = 'fus_approvals' then
			execute format('grant select, update on table %I.%I to ${MIGRATION_ROLE}', schema_name, obj.relname);
		elsif obj.relname = 'fus_history' then
			execute format('grant select, insert on table %I.%I to ${MIGRATION_ROLE}', schema_name, obj.relname);
		end if;
	end loop;
end $$`;

/** Enters the restricted `fus_migrator` role for the current transaction when the session has permission to set it. */
export const MIGRATION_ROLE_ENTER = `do $$
begin
	if exists (select 1 from pg_roles where rolname = '${MIGRATION_ROLE}')
		and (current_setting('is_superuser') = 'on' or pg_has_role(current_user, '${MIGRATION_ROLE}', 'SET')) then
		execute 'set local role ${MIGRATION_ROLE}';
	end if;
end $$`;

/** Exits the restricted migration role back to the session user for host ledger receipts and post-guards. */
export const MIGRATION_ROLE_EXIT = 'reset role';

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
	excluded: readonly (readonly [string, string])[] = []
): Sql {
	const history = [...applied].sort((a, b) => a.name.localeCompare(b.name));
	const ledgerCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforeLedger : MIGRATION_GUARD_CODES.afterLedger;
	const physicalCode =
		stage === 'before' ? MIGRATION_GUARD_CODES.beforePhysical : MIGRATION_GUARD_CODES.afterPhysical;
	const body = `declare held jsonb; moved boolean; begin
		select coalesce(jsonb_agg(jsonb_build_object('name', name, 'checksum', checksum) order by name), '[]'::jsonb) into held from store_migration;
		if held is distinct from ${lit(JSON.stringify(history))}::jsonb then
			raise exception using errcode = '${ledgerCode}', message = 'the migration ledger moved';
		end if;
		with inspected as (${INTROSPECT}), actual as (
			select line from inspected i where not exists (
				select 1 from jsonb_array_elements(${lit(JSON.stringify(excluded))}::jsonb) x
				where (x->>0 = i.kind and x->>1 = i.owner)
					or (x->>0 = 'index_name' and i.kind = 'index' and split_part(i.line, ' ', 2) = x->>1)
			)
		), expected as (select jsonb_array_elements_text(${lit(JSON.stringify(definitions))}::jsonb) as line)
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
export const lock_of = (
	snapshot: string,
	files: readonly MigrationFile[],
	proofs: MigrationProofs = {}
): string =>
	`${JSON.stringify(
		{
			snapshot: sha256_hex(snapshot),
			files: Object.fromEntries(files.map((f) => [f.name, checksum_of(f)])),
			...proofs
		},
		null,
		'\t'
	)}\n`;

type Block = MigrationBlock;
/** A file's steps as its markers say, each with whether it carries its accept line. */
const blocksOf = (file: MigrationFile): readonly Block[] => parseMigrationBlocks(file.sql);
type SqlToken = {
	readonly kind: 'word' | 'literal' | 'body' | 'quoted' | 'symbol';
	readonly text: string;
	readonly at: number;
};
// Comments and quoted text cannot turn a description or a string value into a SQL command. Keep dollar bodies
// separate: a function definition stores one; a DO statement executes one.
function sqlTokens(sql: string): SqlToken[] {
	const tokens: SqlToken[] = [];
	let i = 0;
	while (i < sql.length) {
		const rest = sql.slice(i);
		if (/^\s/.test(rest)) {
			i++;
			continue;
		}
		if (rest.startsWith('--')) {
			const end = sql.indexOf('\n', i + 2);
			i = end < 0 ? sql.length : end + 1;
			continue;
		}
		if (rest.startsWith('/*')) {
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
			continue;
		}
		const delimiter = /^\$(?:[a-z_][a-z0-9_]*)?\$/i.exec(rest)?.[0];
		if (delimiter !== undefined) {
			const end = sql.indexOf(delimiter, i + delimiter.length);
			tokens.push({
				kind: 'body',
				text: sql.slice(i + delimiter.length, end < 0 ? sql.length : end),
				at: i
			});
			i = end < 0 ? sql.length : end + delimiter.length;
			continue;
		}
		const quote = sql[i];
		if (quote === "'" || quote === '"') {
			const start = ++i;
			while (i < sql.length) {
				if (sql[i] === quote) {
					if (sql[i + 1] === quote) {
						i += 2;
						continue;
					}
					break;
				}
				// PostgreSQL E'...' strings admit escaped quotes.
				if (sql[i] === '\\' && quote === "'" && /(?:^|[^a-z0-9_])e$/i.test(sql.slice(0, start - 1)))
					i++;
				i++;
			}
			tokens.push({
				kind: quote === "'" ? 'literal' : 'quoted',
				text: sql.slice(start, i),
				at: start - 1
			});
			i++;
			continue;
		}
		const word = /^[a-z_][a-z0-9_$]*/i.exec(rest)?.[0];
		if (word !== undefined) {
			tokens.push({ kind: 'word', text: word.toLowerCase(), at: i });
			i += word.length;
		} else {
			tokens.push({ kind: 'symbol', text: sql[i] ?? '', at: i });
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
	const out: Check[] = [];
	for (const marker of sql.matchAll(/^-- check: (\S+)[ \t]*$/gm)) {
		const from = marker.index + marker[0].length;
		const semi = sqlTokens(sql.slice(from)).find((t) => t.kind === 'symbol' && t.text === ';');
		const end = semi === undefined ? sql.length : from + semi.at;
		out.push({
			name: marker[1] ?? '',
			query: sql.slice(from, end).trim(),
			start: marker.index,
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
	'pg_execute_server_program'
]);
const PROTECTED_LEDGERS = new Set([
	'fus_audit_receipt',
	'fus_history',
	'fus_approvals',
	'fus_rate',
	'store_migration',
	'fus_schema'
]);
function changesHostBounds(tokens: readonly SqlToken[]): boolean {
	for (const [index, token] of tokens.entries()) {
		if (token.kind !== 'word' && token.kind !== 'quoted') continue;
		const name = token.text.toLowerCase();
		if (token.kind === 'word' && (name === 'set' || name === 'reset')) {
			const next = tokens[index + 1]?.text.toLowerCase();
			const setting =
				next === 'local' || next === 'session' ? tokens[index + 2]?.text.toLowerCase() : next;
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
			if (next?.kind === 'word' && ['function', 'procedure'].includes(next.text.toLowerCase()))
				continue;
			const after = tokens[index + 2]?.text.toLowerCase();
			if (next?.kind !== 'literal' || (after !== 'into' && after !== ';' && after !== undefined))
				return true;
			const inner = sqlTokens(next.text.replaceAll("''", "'"));
			if (inner[0]?.text.toLowerCase() !== 'select' || changesHostBounds(inner)) return true;
		}
	}
	return (
		tokens[0]?.text === 'do' &&
		tokens.some(
			(token) =>
				(token.kind === 'body' || token.kind === 'literal') &&
				changesHostBounds(
					sqlTokens(token.kind === 'literal' ? token.text.replaceAll("''", "'") : token.text)
				)
		)
	);
}
function unsafeMigrationReason(
	tokens: readonly SqlToken[],
	allowSecurityDefiner = false
): string | undefined {
	for (const [index, token] of tokens.entries()) {
		if (token.kind !== 'word' && token.kind !== 'quoted') continue;
		const name = token.text.toLowerCase();
		if (DANGEROUS_SQL_FUNCTIONS.has(name) && tokens[index + 1]?.text === '(')
			return `${name}() is not permitted in workspace migrations`;
		if (token.kind === 'word' && name === 'copy') {
			for (let j = index + 1; j < tokens.length; j++)
				if (tokens[j]?.kind === 'word' && tokens[j]?.text.toLowerCase() === 'program')
					return 'COPY PROGRAM is not permitted in workspace migrations';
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
			(name === 'insert' || name === 'update' || name === 'delete' || name === 'truncate')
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
			if (PROTECTED_LEDGERS.has(target))
				return `direct DML on protected system ledger '${target}' is not permitted in migrations`;
		}
	}
	if (tokens[0]?.text === 'do') {
		for (const token of tokens) {
			if (token.kind !== 'body' && token.kind !== 'literal') continue;
			const inner = unsafeMigrationReason(
				sqlTokens(token.kind === 'literal' ? token.text.replaceAll("''", "'") : token.text),
				allowSecurityDefiner
			);
			if (inner !== undefined) return inner;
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
		for (const check of checksOf(file.sql))
			if (!['select', 'with'].includes(sqlTokens(check.query)[0]?.text ?? ''))
				return yield* refuse(
					'migration_invalid',
					`${file.name}: check ${check.name} needs one SELECT whose rows are the violations`
				);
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
			if (changesHostBounds(statement))
				return yield* refuse(
					'migration_invalid',
					`${file.name}: lock_timeout, statement_timeout, idle_in_transaction_session_timeout and transaction_timeout belong to the host's bounded migration transaction`
				);
			const unsafe = unsafeMigrationReason(statement, options?.allowSecurityDefiner === true);
			if (unsafe !== undefined)
				return yield* refuse('migration_invalid', `${file.name}: ${unsafe}`);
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

const orderedFiles = /*#__PURE__*/ (() =>
	Effect.fn('Store.orderedMigrations')(function* (
		files: readonly MigrationFile[],
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		const seq = validateMigrationSequence(files.map((f) => f.name));
		const byName = new Map(files.map((f) => [f.name, f]));
		if (!seq.ok) {
			if (seq.reason === 'invalid_name')
				return yield* refuse(
					'migration_invalid',
					`'${seq.name}' is not NNNN_<name>.sql starting at 0001`
				);
			const ordered = [...files].sort((a, b) => number(a.name) - number(b.name));
			for (const [i, file] of ordered.entries()) {
				yield* check_file_with(file, options);
				if (number(file.name) !== i + 1)
					return yield* refuse(
						'migration_invalid',
						`migrations are numbered from 0001 without gaps; ${file.name} is not ${i + 1}`
					);
			}
			return yield* refuse(
				'migration_invalid',
				`migrations are numbered from 0001 without gaps; ${seq.name} is not ${seq.expected}`
			);
		}
		const ordered: MigrationFile[] = [];
		for (const name of seq.ordered) {
			const file = byName.get(name);
			if (file === undefined) continue;
			yield* check_file_with(file, options);
			ordered.push(file);
		}
		return ordered;
	}))();

const appliedOf = (files: readonly MigrationFile[]): Applied[] =>
	files.map((file) => ({ name: file.name, checksum: checksum_of(file) }));
/** Identifies the exact original prefix, including its order, filenames and immutable SQL checksums. */
export const archive_of = (files: readonly MigrationFile[]): string =>
	sha256_hex(canonical(appliedOf(files)));
/** A physical proof ignores introspection row order, but includes every distinct schema definition. */
export const physical_hash = (lines: readonly string[]): string =>
	sha256_hex(canonical([...new Set(lines)].sort()));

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

/** Decode committed proofs; hashes still cover the expanded definitions. */
export const read_physical_definitions = (text: string): Fx<PhysicalDefinitions> =>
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
		return definitions;
	});

const isToken = (token: SqlToken | undefined, kind: SqlToken['kind'], text?: string): boolean =>
	token !== undefined && token.kind === kind && (text === undefined || token.text === text);

const HISTORY_CURRENT_PREFIX: readonly (readonly [SqlToken['kind'], string])[] = [
	['word', 'update'],
	['word', 'fus_history_current'],
	['word', 'set'],
	['word', 'active'],
	['symbol', '='],
	['word', 'false'],
	['word', 'where'],
	['word', 'active'],
	['word', 'and'],
	['word', 'not'],
	['symbol', '('],
	['word', 'model'],
	['symbol', '='],
	['word', 'any'],
	['symbol', '('],
	['word', 'array'],
	['symbol', '[']
];

const HISTORY_CURRENT_SUFFIX: readonly (readonly [SqlToken['kind'], string])[] = [
	['symbol', ']'],
	['symbol', ':'],
	['symbol', ':'],
	['word', 'text'],
	['symbol', '['],
	['symbol', ']'],
	['symbol', ')'],
	['symbol', ')']
];

/** Exact token matcher for engine-generated `fus_history_register` and `fus_history_current` schema metadata steps. */
function isGeneratedHistorySchemaStatement(statement: readonly SqlToken[]): boolean {
	// `select fus_history_register('<model>','<json>'::jsonb)`
	if (
		statement.length === 10 &&
		isToken(statement[0], 'word', 'select') &&
		isToken(statement[1], 'word', 'fus_history_register') &&
		isToken(statement[2], 'symbol', '(') &&
		isToken(statement[3], 'literal') &&
		isToken(statement[4], 'symbol', ',') &&
		isToken(statement[5], 'literal') &&
		isToken(statement[6], 'symbol', ':') &&
		isToken(statement[7], 'symbol', ':') &&
		isToken(statement[8], 'word', 'jsonb') &&
		isToken(statement[9], 'symbol', ')')
	)
		return true;

	// `update fus_history_current set active=false where active and not (model=any(array[...]::text[]))`
	const minLen = HISTORY_CURRENT_PREFIX.length + HISTORY_CURRENT_SUFFIX.length;
	if (statement.length < minLen) return false;
	for (let i = 0; i < HISTORY_CURRENT_PREFIX.length; i++) {
		const expected = HISTORY_CURRENT_PREFIX[i];
		if (expected === undefined || !isToken(statement[i], expected[0], expected[1])) return false;
	}
	const suffixStart = statement.length - HISTORY_CURRENT_SUFFIX.length;
	for (let i = 0; i < HISTORY_CURRENT_SUFFIX.length; i++) {
		const expected = HISTORY_CURRENT_SUFFIX[i];
		if (expected === undefined || !isToken(statement[suffixStart + i], expected[0], expected[1]))
			return false;
	}
	const items = statement.slice(HISTORY_CURRENT_PREFIX.length, suffixStart);
	if (items.length === 0) return true;
	if (items.length % 2 === 0) return false;
	for (let i = 0; i < items.length; i++) {
		if (i % 2 === 0 ? !isToken(items[i], 'literal') : !isToken(items[i], 'symbol', ','))
			return false;
	}
	return true;
}

/** A baseline may omit DDL history, never row transformations or arbitrary executed SQL. */
export const check_squash_sources = /*#__PURE__*/ (() =>
	Effect.fn('Store.check_squash_sources')(function* (files: readonly MigrationFile[]) {
		const ordered = yield* orderedFiles(files);
		if (ordered.length === 0)
			return yield* refuse('migration_invalid', 'a squash needs a nonempty original prefix');
		for (const file of ordered) {
			if (blocksOf(file).some((block) => block.klass === 'data'))
				return yield* refuse(
					'migration_invalid',
					`${file.name}: a data step cannot be replaced by a schema baseline`
				);
			for (const statement of sqlStatements(file.sql)) {
				const words = statement.filter((token) => token.kind === 'word').map((token) => token.text);
				const head = words[0];
				if (head === 'create' && words[1] === 'extension') {
					if (
						statement.some((token) => token.kind !== 'word') ||
						words.length !== 6 ||
						words.slice(0, 5).join(' ') !== 'create extension if not exists' ||
						!['vector', 'btree_gist'].includes(words[5] ?? '')
					)
						return yield* refuse(
							'migration_invalid',
							`${file.name}: only generated vector/btree_gist extension creation can be replaced by a schema baseline`
						);
					continue;
				}
				// Generated history schema registry metadata (`history_schema_objects` in fuselage):
				// `select fus_history_register('<model>','<json>'::jsonb)` and
				// `update fus_history_current set active=false where active and not (model=any(array[...]::text[]))`
				if (isGeneratedHistorySchemaStatement(statement)) continue;
				if (head === 'do') {
					const body = statement.find((token) => token.kind === 'body')?.text.trim();
					// Only the generated, read-only row-count validation block is understood. Other DO bodies can hide DML.
					const validation =
						body === undefined
							? null
							: /^declare n bigint; begin\s+execute '((?:[^']|'')*)' into n;\s+if n > 0 then raise exception '(?:[^']|'')*', n; end if;\s+end$/.exec(
									body
								);
					const query = validation?.[1]?.replaceAll("''", "'");
					const queryTokens = query === undefined ? [] : sqlTokens(query);
					const queryWords = queryTokens
						.filter((token) => token.kind === 'word')
						.map((token) => token.text);
					if (
						query === undefined ||
						!/^select\s+(?:count\(\*\)|coalesce\(sum\((?:d\.)?n - 1\), 0\))/i.test(query) ||
						queryWords.some((word) =>
							['insert', 'update', 'delete', 'merge', 'copy', 'truncate', 'call'].includes(word)
						) ||
						queryTokens.some((token) => token.kind === 'symbol' && token.text === ';')
					)
						return yield* refuse(
							'migration_invalid',
							`${file.name}: an executed DO body cannot be replaced by a schema baseline`
						);
					continue;
				}
				const storedDefinition =
					head === 'create' &&
					(words.includes('function') || words.includes('procedure') || words.includes('trigger'));
				const allowed =
					head === 'alter' ||
					head === 'drop' ||
					head === 'comment' ||
					(head === 'create' &&
						[
							'table',
							'index',
							'unique',
							'function',
							'procedure',
							'or',
							'trigger',
							'sequence',
							'type',
							'extension'
						].includes(words[1] ?? ''));
				const data = words.some(
					(word, i) =>
						['insert', 'merge', 'copy', 'truncate', 'call'].includes(word) ||
						((word === 'update' || word === 'delete') &&
							words[i - 1] !== 'on' &&
							words[i - 1] !== 'before' &&
							words[i - 1] !== 'after') ||
						(word === 'as' &&
							['select', 'with', 'values', 'table', 'execute'].includes(words[i + 1] ?? '')) ||
						word === 'sequence' ||
						word === 'restart' ||
						(words.includes('identity') &&
							['start', 'increment', 'minvalue', 'maxvalue', 'cache', 'cycle'].includes(word))
				);
				if (!allowed || (!storedDefinition && data))
					return yield* refuse(
						'migration_invalid',
						`${file.name}: data-affecting or unclassified SQL cannot be replaced by a schema baseline`
					);
			}
		}
		return ordered;
	}))();

/** Bind an edited baseline only after the host replayed the exact archive and baseline on separate empty databases. */
export const verify_squash = /*#__PURE__*/ (() =>
	Effect.fn('Store.verify_squash')(function* (
		originals: readonly MigrationFile[],
		file: MigrationFile,
		archived: readonly string[],
		baseline: readonly string[]
	) {
		const ordered = yield* check_squash_sources(originals);
		yield* check_file(file);
		yield* checkSquashBaseline(file);
		if (
			number(file.name) !== ordered.length ||
			ordered.some((original) => original.name === file.name)
		)
			return yield* refuse(
				'migration_invalid',
				'a squash needs a distinct filename numbered at the end of its original prefix'
			);
		if (physical_hash(archived) !== physical_hash(baseline))
			return yield* refuse(
				'migration_invalid',
				'the squash baseline does not reproduce the archived schema'
			);
		return {
			file: file.name,
			checksum: checksum_of(file),
			archive: archive_of(ordered),
			replaces: appliedOf(ordered),
			proof: physical_hash(baseline)
		};
	}))();

// Baselines are numbered at their cutoff, so their single-file check does not require numbering from 0001.
const checkSquashBaseline = (file: MigrationFile) =>
	check_squash_sources([{ ...file, name: '0001_baseline.sql' }]);

const migrationHistory = /*#__PURE__*/ (() =>
	Effect.fn('Store.migrationHistory')(function* (
		files: readonly MigrationFile[],
		lock: MigrationLock,
		applied: readonly Applied[],
		snapshot: string | undefined,
		squashes: readonly MigrationFile[],
		options?: { readonly allowSecurityDefiner?: boolean }
	) {
		const ordered = yield* orderedFiles(files, options);
		const lockCheck = validateLockDigests({
			snapshotHash: snapshot === undefined ? undefined : sha256_hex(snapshot),
			lockSnapshot: lock.snapshot,
			files: appliedOf(ordered),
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
		const known = new Map(ordered.map((f) => [f.name, f]));
		const baselines = new Map<string, { file: MigrationFile; receipt: SquashReceipt }>();
		const loaded = new Map<string, MigrationFile>();
		for (const file of squashes) {
			if (loaded.has(file.name))
				return yield* refuse('migration_invalid', `duplicate squash file ${file.name}`);
			loaded.set(file.name, file);
		}
		for (const receipt of lock.squashes ?? []) {
			if (baselines.has(receipt.file) || known.has(receipt.file))
				return yield* refuse('migration_invalid', `duplicate migration identity ${receipt.file}`);
			const file = loaded.get(receipt.file);
			if (file === undefined)
				return yield* refuse('migration_changed', `the verified squash ${receipt.file} is gone`);
			yield* check_file(file);
			yield* checkSquashBaseline(file);
			const prefix = ordered.slice(0, receipt.replaces.length);
			if (
				receipt.replaces.length === 0 ||
				number(receipt.file) !== receipt.replaces.length ||
				canonical(receipt.replaces) !== canonical(appliedOf(prefix)) ||
				receipt.archive !== archive_of(prefix)
			)
				return yield* refuse(
					'migration_invalid',
					`${receipt.file} does not replace an exact original prefix`
				);
			yield* check_squash_sources(prefix);
			if (receipt.checksum !== checksum_of(file))
				return yield* refuse(
					'migration_changed',
					`${receipt.file} changed since its baseline was verified`
				);
			if (
				!/^[a-f0-9]{64}$/.test(receipt.proof) ||
				(lock.physical?.[receipt.file] !== undefined &&
					lock.physical[receipt.file] !== receipt.proof)
			)
				return yield* refuse(
					'migration_invalid',
					`${receipt.file} has no consistent physical replay proof`
				);
			baselines.set(receipt.file, { file, receipt });
		}
		for (const file of squashes)
			if (!baselines.has(file.name))
				return yield* refuse('migration_changed', `${file.name} has no verified squash receipt`);
		const resolved = resolveAppliedPrefix({
			ordered: appliedOf(ordered),
			baselines: [...baselines.values()].map(({ file, receipt }) => ({
				file: file.name,
				checksum: receipt.checksum,
				replacesCount: receipt.replaces.length
			})),
			applied
		});
		if (!resolved.ok) {
			switch (resolved.reason) {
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
			}
		}
		const pendingFiles: MigrationFile[] = [];
		for (const name of resolved.pendingNames) {
			const file = known.get(name) ?? baselines.get(name)?.file;
			if (file !== undefined) pendingFiles.push(file);
		}
		return {
			ordered,
			covered: resolved.covered,
			strategy: resolved.strategy,
			pending: pendingFiles
		};
	}))();

/**
 * SQL still to execute. Originals are the full immutable chain, reconstructed by the host from archives and the
 * current directory. Only an empty ledger selects a baseline; a partially applied prefix always finishes originals.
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
 * (`declared`). Any difference is an error naming it; the lock to write when they agree.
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
		const ordered = yield* orderedFiles(files);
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
		return lock_of(snapshot, ordered, proofs);
	}))();
