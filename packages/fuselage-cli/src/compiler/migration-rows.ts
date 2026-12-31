// The build's migration certificate: a migration file, run over tables that hold rows, keeps what it does not name.
// Before the file the scratch database is given rows for the schema as it then stands; after it, no table that remains
// has lost a row unless the file says so (an accepted `data` step that names the table, or one that names a table its
// rows go with: a delete the schema cascades), and no column that remains holds another value unless a step that is not
// a rename names the table and the column (a renamed column and a widened one are the same column: PostgreSQL keeps its
// number; the engine's own stamps move with any update). All in one transaction that is rolled back; the replay then
// runs the file as before. Of the rollback only what PostgreSQL keeps outside a transaction stays: sequence values, and
// the row counts an index built over the rows leaves; neither is part of a definition.
//
// The rows are made up from each column's type, so what PostgreSQL says of them is not what it says of a workspace's: a
// file that fails on them is certified without the table its failure names, and one that still fails is left to the
// rehearsal, which runs it on the workspace's own rows. A failure of the certificate's own statements is refused.
// sql-inline: the certificate's own statements, run on the scratch database of each build that adds a migration
import { Effect, Result } from 'effect';
import { executable, q, type Json, type MigrationFile } from '@norbital-ai/store';
import type { TenantDbShape } from '@norbital-ai/fuselage/engine';
import type { CheckDiagnostic, Sql } from '@norbital-ai/host-api';
import { STAMPED, sample } from './rows.ts';

const sql = (text: string): Sql => ({ text, params: [] });
/**
 * Every table of the schema but the engine's own (`fus_*`: its bookkeeping is its migrations' to change): its key's
 * columns in order, and each stored column.
 */
const TABLES = sql(
	`SELECT c.oid::int AS rel, c.relname AS name, (SELECT string_agg(a.attname, ',' ORDER BY x.ord) FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY x(n, ord) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.n WHERE i.indrelid = c.oid AND i.indisprimary) AS key, (SELECT string_agg(a.attnum || ':' || (CASE WHEN a.attnotnull THEN 'r' ELSE 'o' END) || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attname, E'\\n' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = '') AS columns FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND c.relname NOT LIKE 'fus\\_%' ORDER BY c.relname`
);
/**
 * Each table written once, every column to itself, as a migration's own UPDATE of any of them would: what a trigger
 * works out from a row (a label, a search document) already stands before the file runs. A table whose rows its rules
 * refuse is emptied (nothing is certified of it).
 */
const SETTLE = sql(
	`DO $settle$ DECLARE r record; BEGIN FOR r IN SELECT c.oid::regclass AS held, (SELECT string_agg(format('%I = %I', a.attname, a.attname), ', ') FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a') AS cols FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' LOOP CONTINUE WHEN r.cols IS NULL; BEGIN EXECUTE format('UPDATE %s SET %s', r.held, r.cols); EXCEPTION WHEN others THEN PERFORM set_config('session_replication_role', 'replica', true); EXECUTE format('DELETE FROM %s', r.held); PERFORM set_config('session_replication_role', 'origin', true); END; END LOOP; END $settle$`
);
/**
 * A made-up row meets a column's type, not a workspace's checks: they are set aside while the rows load, and stand again
 * only on a table that holds none (a file that drops or changes a check of a table with rows fails on the missing check,
 * and is certified without that table).
 */
const UNCHECK = sql(
	`CREATE TEMP TABLE "$checks" ON COMMIT DROP AS SELECT conrelid::regclass::text AS held, conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND connamespace = current_schema()::regnamespace; DO $uncheck$ DECLARE c record; BEGIN FOR c IN SELECT * FROM "$checks" LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.held, c.name); END LOOP; END $uncheck$`
);
const RECHECK = sql(
	`DO $recheck$ DECLARE c record; held boolean; BEGIN FOR c IN SELECT * FROM "$checks" LOOP EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', c.held) INTO held; IF NOT held THEN EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', c.held, c.name, c.def); END IF; END LOOP; END $recheck$`
);
const HOLD = sql(
	`CREATE TEMP TABLE "$before" (rel oid, k text, v jsonb) ON COMMIT DROP; CREATE TEMP TABLE "$columns" ON COMMIT DROP AS SELECT a.attrelid AS rel, a.attnum AS n, a.attname AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`
);
/** What the file left of the rows held before it: rows gone from a table that remains, and values other than they were. */
const COMPARE = sql(
	`DO $compare$ DECLARE r record; c record; k text; n bigint; one text; BEGIN CREATE TEMP TABLE "$found" (kind text, held text, was text, now text, n bigint, one text) ON COMMIT DROP; FOR r IN SELECT DISTINCT b.rel FROM "$before" b LOOP CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = r.rel); SELECT string_agg(format('t.%I::text', a.attname), ' || ''/'' || ' ORDER BY x.ord) INTO k FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY x(n, ord) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = x.n WHERE i.indrelid = r.rel AND i.indisprimary; CONTINUE WHEN k IS NULL; EXECUTE format('SELECT count(*) FROM "$before" b WHERE b.rel = %s AND NOT EXISTS (SELECT 1 FROM %s t WHERE %s = b.k)', r.rel::int, r.rel::regclass, k) INTO n; IF n > 0 THEN INSERT INTO "$found" VALUES ('rows', r.rel::regclass::text, NULL, NULL, n, NULL); END IF; FOR c IN SELECT a.attname AS now, h.name AS was FROM pg_attribute a JOIN "$columns" h ON h.rel = a.attrelid AND h.n = a.attnum WHERE a.attrelid = r.rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' LOOP EXECUTE format('SELECT count(*), min(coalesce((b.v -> %L)::text, ''null'') || '' became '' || coalesce(to_jsonb(t.%I)::text, ''null'')) FROM "$before" b JOIN %s t ON %s = b.k WHERE b.rel = %s AND b.v -> %L IS DISTINCT FROM coalesce(to_jsonb(t.%I), ''null''::jsonb)', c.was, c.now, r.rel::regclass, k, r.rel::int, c.was, c.now) INTO n, one; IF n > 0 THEN INSERT INTO "$found" VALUES ('column', r.rel::regclass::text, c.was, c.now, n, one); END IF; END LOOP; END LOOP; END $compare$`
);
const FOUND = sql(`SELECT kind, held, was, now, n::int AS n, one FROM "$found" ORDER BY held, now`);

/** Each relationship a delete follows: the rows of `child` go with the row of `parent` they point at. */
const CASCADES = sql(
	`SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c' AND connamespace = current_schema()::regnamespace`
);

type Table = {
	readonly rel: number;
	readonly name: string;
	readonly key: readonly string[];
	readonly columns: readonly {
		readonly name: string;
		readonly type: string;
		readonly required: boolean;
	}[];
};
/** A step of a file: its id, its class, whether it is accepted, and its SQL. */
type Step = {
	readonly id: string;
	readonly kind: string;
	readonly accepted: boolean;
	readonly body: string;
};
function stepsOf(text: string): Step[] {
	const steps: { id: string; kind: string; accepted: boolean; body: string[] }[] = [
		// SQL before any marker is the file's own data step
		{ id: '', kind: 'data', accepted: false, body: [] }
	];
	for (const line of text.split('\n')) {
		const step = /^-- step (\S+) \((\w+)\)\s*$/.exec(line);
		const current = steps.at(-1);
		if (step !== null)
			steps.push({ id: step[1] ?? '', kind: step[2] ?? '', accepted: false, body: [] });
		else if (current !== undefined) {
			if (/^-- accept: (\S+)\s*$/.exec(line)?.[1] === current.id) current.accepted = true;
			current.body.push(line);
		}
	}
	return steps.map((step) => ({ ...step, body: step.body.join('\n') }));
}
/** Whether a step's SQL says `name` as a word of its own, quoted or not; a line that is a comment says nothing. */
const says = (body: string, name: string) =>
	new RegExp(
		`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`
	).test(
		body
			.split('\n')
			.filter((line) => !/^\s*--/.test(line))
			.join('\n')
	);
/** Whether a step's id names `table`: `data:<table>`, `data:<table>.<field>`. */
const names = (id: string, table: string) =>
	new RegExp(`:${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.|$)`).test(id);

/** What a file left of the rows held before it: rows gone from a table, or a column's values other than they were. */
export type Found =
	| { readonly kind: 'rows'; readonly table: string; readonly n: number }
	| {
			readonly kind: 'column';
			readonly table: string;
			/** The column's name before the file, and after it. */
			readonly was: string;
			readonly now: string;
			readonly n: number;
			/** One value, before and after. */
			readonly one: string;
	  };
/**
 * Which of `found` the build refuses. Rows may go from a table an accepted step names, or from one whose rows go with
 * such a table's (`cascades`: the schema's own `on delete cascade`). A column may change where a step that is not a rename
 * names it, and the engine's own stamps with any update.
 */
export function refusals(
	file: MigrationFile,
	found: readonly Found[],
	cascades: readonly { readonly child: string; readonly parent: string }[]
): CheckDiagnostic[] {
	const steps = stepsOf(file.sql);
	const accepted = (table: string, seen: ReadonlySet<string> = new Set()): boolean =>
		steps.some((step) => step.accepted && step.kind === 'data' && names(step.id, table)) ||
		cascades.some(
			(edge) =>
				edge.child === table && !seen.has(table) && accepted(edge.parent, new Set([...seen, table]))
		);
	const path = `migrations/${file.name}`;
	return found.flatMap((one): CheckDiagnostic[] => {
		if (one.kind === 'rows')
			return accepted(one.table)
				? []
				: [
						{
							code: 'proof/migration-rows',
							path,
							message: `${file.name} removes ${one.n} row(s) of '${one.table}' that held rows before it.`,
							help: `If that is meant, say so: put the statement in its own step, '-- step data:${one.table} (data)', and accept it on the next line, '-- accept: data:${one.table}'.`
						}
					];
		const named =
			STAMPED.has(one.now) ||
			steps.some(
				(step) =>
					step.kind !== 'rename' &&
					says(step.body, one.table) &&
					(says(step.body, one.now) || says(step.body, one.was))
			);
		return named
			? []
			: [
					{
						code: 'proof/migration-rows',
						path,
						message: `${file.name} changes '${one.table}.${one.now}'${one.was === one.now ? '' : ` (was '${one.was}')`} in ${one.n} row(s) that held a value before it (${one.one.slice(0, 160)}); no step but a rename names the column.`
					}
				];
	});
}

/** The rows of a table: one that holds every column, one that holds only what it must. */
function rows(table: Table): Sql[] {
	const loads: Sql[] = [];
	for (const i of [0, 1]) {
		const row: { [column: string]: unknown } = {};
		for (const column of table.columns) {
			const value = i === 1 && !column.required ? null : sample(column.type, undefined, i, []);
			if (value !== undefined) row[column.name] = value;
		}
		const columns = Object.keys(row).map(q).join(', ');
		if (columns === '') continue;
		// a row a rule of the schema refuses is left out: the certificate reads the rows that stand
		loads.push(
			sql(
				`DO $load$ BEGIN INSERT INTO ${q(table.name)} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${q(table.name)}, $row$${JSON.stringify(row)}$row$::jsonb); EXCEPTION WHEN others THEN NULL; END $load$`
			)
		);
	}
	return loads;
}

/** What `file` does to rows it does not name, as the build refuses it. The scratch database is left as it was. */
export const proveMigrationRows = Effect.fn('fuselage.proveMigrationRows')(function* (
	db: TenantDbShape,
	file: MigrationFile
) {
	const [described, cascades] = yield* db.read([TABLES, CASCADES]);
	const tables = (described?.rows ?? []).flatMap((row): Table[] =>
		typeof row['key'] !== 'string' || typeof row['columns'] !== 'string'
			? []
			: [
					{
						rel: Number(row['rel']),
						name: String(row['name']),
						key: row['key'].split(','),
						columns: row['columns'].split('\n').map((line) => {
							const [, required = '', type = '', ...name] = line.split(':');
							return { name: name.join(':'), type, required: required === 'r' };
						})
					}
				]
	);
	const steps = stepsOf(file.sql);
	const without = new Set<string>();
	// each failure names at most one more table to leave out
	for (let attempt = 0; attempt <= tables.length; attempt++) {
		const held = tables.filter((table) => !without.has(table.name));
		const prepared = [
			sql('SET LOCAL session_replication_role = replica'),
			UNCHECK,
			...held.flatMap(rows),
			sql('SET LOCAL session_replication_role = origin'),
			SETTLE,
			RECHECK,
			HOLD,
			...held.map((table) =>
				sql(
					`INSERT INTO "$before" SELECT ${table.rel}::oid, ${table.key.map((column) => `t.${q(column)}::text`).join(` || '/' || `)}, to_jsonb(t) FROM ${q(table.name)} t`
				)
			)
		];
		const run = (statements: readonly Sql[]) =>
			Effect.result(db.transaction({ statements, rollback: true }));
		const migrated = [...prepared, sql(executable(file))];
		const ran = yield* run([...migrated, COMPARE, FOUND]);
		if (Result.isFailure(ran)) {
			// whose failure: the certificate's own statements before the file or after it, or the file's on these rows
			const own = Result.isSuccess(yield* run(migrated))
				? 'compare what the file left'
				: Result.isFailure(yield* run(prepared))
					? 'load its rows'
					: undefined;
			if (own !== undefined)
				return [
					{
						code: 'proof/migration-rows',
						path: `migrations/${file.name}`,
						message: `The migration certificate could not ${own} for ${file.name}: ${ran.failure.message}`
					}
				];
			// its own check counted the certificate's rows, or PostgreSQL named a table of theirs
			const message = ran.failure.message;
			const refused = /^(?:the shape of )?(.+) refuses \d+ existing row/.exec(message)?.[1];
			const step =
				refused === undefined
					? undefined
					: steps.find(
							(one) =>
								one.id.endsWith(`:${refused}`) ||
								one.id.endsWith(`.${refused}`) ||
								one.id === refused
						);
			const table =
				step === undefined
					? /(?:relation|table) "([^"]+)"/.exec(message)?.[1]
					: step.id.slice(step.id.lastIndexOf(':') + 1).split('.')[0];
			// (nothing more to leave out: the rehearsal's to say)
			if (table === undefined || without.has(table) || !tables.some((one) => one.name === table))
				return [];
			without.add(table);
			continue;
		}
		const unquoted = (name: Json | undefined) => String(name).replace(/^"|"$/g, '');
		return refusals(
			file,
			(ran.success.at(-1)?.rows ?? []).map((row): Found =>
				row['kind'] === 'rows'
					? { kind: 'rows', table: unquoted(row['held']), n: Number(row['n']) }
					: {
							kind: 'column',
							table: unquoted(row['held']),
							was: String(row['was']),
							now: String(row['now']),
							n: Number(row['n']),
							one: String(row['one'])
						}
			),
			(cascades?.rows ?? []).map((edge) => ({
				child: unquoted(edge['child']),
				parent: unquoted(edge['parent'])
			}))
		);
	}
	return [];
});
