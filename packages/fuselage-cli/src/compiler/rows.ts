// The rows a build's certificates read and write: a few a table on the scratch database the migration replay leaves,
// each column by its type, a relationship's by the row it points at. Loaded in the certificate's own transaction, which
// is rolled back.
// sql-inline: a certificate's own statements; every build runs them on its scratch database
import { Effect } from 'effect';
import { q, type Catalog, type FieldInfo, type Json } from '@norbital-ai/store';
import type { TenantDbShape } from '@norbital-ai/fuselage/engine';
import type { Sql } from '@norbital-ai/host-api';

/**
 * Rows loaded a table: enough for a relationship to have none, one and several, a condition to be true, false and unknown
 * (of a row itself, and of one of several children), and a page to have rows past its limit.
 */
export const ROWS = 5;
/** The row that keeps its parent and holds nothing else it may leave out: an unknown among the first parent's children. */
export const SPARSE = 3;
const uuid = (a: number, b: number) =>
	`00000000-0000-4000-8${String(a).padStart(3, '0')}-${String(b).padStart(12, '0')}`;
/** The reader every policy is read as: the first row of `sys_user`, on the first row of `sys_team`. */
export const ACTOR = uuid(1, 0),
	TEAM = uuid(2, 0);
type Column = {
	readonly name: string;
	readonly type: string;
	readonly required: boolean;
	/** The database fills it: a default, or a generated column. */
	readonly filled: boolean;
	readonly generated: boolean;
};
const COLUMNS: Sql = {
	text: `SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, (a.atthasdef OR a.attgenerated <> '') AS filled, a.attgenerated <> '' AS generated FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`,
	params: []
};

/** A value of a column's type that differs row to row; `undefined` leaves the column to the database. */
export function sample(
	type: string,
	field: FieldInfo | undefined,
	i: number,
	policies: readonly string[]
): Json | undefined {
	if (type.endsWith('[]')) {
		// two a list: holding one value is not being held by it
		const of = sample(type.slice(0, -2), field, i, policies),
			next = sample(type.slice(0, -2), field, i + 1, policies);
		return of === undefined || next === undefined ? undefined : [of, next];
	}
	switch (type) {
		case 'uuid':
			return uuid(9, i);
		case 'text':
		case 'character varying':
			return field?.kind === 'enum' || field?.kind === 'state'
				? (field.values?.[i % Math.max(1, field.values.length)] ?? `v${i}`)
				: field?.kind === 'currency'
					? (['SGD', 'MYR', 'USD'][i % 3] ?? 'SGD')
					: field?.email === true
						? `u${i}@example.invalid`
						: field?.phone === true
							? `+6590000${i}0${i}`
							: field?.policy === true
								? (policies[i % Math.max(1, policies.length)] ?? `v${i}`)
								: `v${i}`;
		case 'smallint':
		case 'integer':
		case 'bigint':
			return i + 1;
		case 'numeric':
			return `${i + 1}.50`;
		case 'real':
		case 'double precision':
			return i + 1.5;
		case 'boolean':
			return i % 2 === 0;
		case 'date':
			return `2026-01-0${i + 1}`;
		case 'timestamp with time zone':
			return `2026-01-0${i + 1}T03:04:05.000Z`;
		case 'time without time zone':
			return `0${i + 1}:00:00`;
		case 'daterange':
			return `[2026-01-0${i + 1},2026-03-01)`;
		case 'tstzrange':
			return `["2026-01-0${i + 1} 00:00:00+00","2026-03-01 00:00:00+00")`;
		case 'point':
			return `(103.${i + 1},1.${i + 1})`;
		case 'jsonb':
			return {};
		default: {
			const dim = /^vector\((\d+)\)$/.exec(type)?.[1];
			return dim === undefined
				? undefined
				: `[${Array.from({ length: Number(dim) }, () => i + 1).join(',')}]`;
		}
	}
}

/** The engine's own columns of a row: any update moves them by its rules, whatever it sets. */
export const STAMPED: ReadonlySet<string> = new Set(['revision', 'updated_at', 'updated_by']);

/** The key of a model's row by its place: the reader is the first user, on the first team. */
export const keyOf = (cat: Catalog, model: string, i: number): string =>
	model === 'sys_user' && i === 0
		? ACTOR
		: model === 'sys_team' && i === 0
			? TEAM
			: uuid(100 + [...cat.models.keys()].indexOf(model), i);

/**
 * What opens a certificate's transaction, before its rows. The rows are of their columns' types and no more: no trigger,
 * foreign key or check holds one back (a statement answers whatever rows are stored, and a workspace's own checks would
 * leave most tables of a certificate empty).
 */
export const SETUP: readonly Sql[] = [
	{ text: 'SET LOCAL session_replication_role = replica', params: [] },
	{
		text: `DO $checks$ DECLARE c record; BEGIN FOR c IN SELECT conrelid::regclass AS held, conname FROM pg_constraint WHERE contype = 'c' AND connamespace = current_schema()::regnamespace LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.held, c.conname); END LOOP; END $checks$`,
		params: []
	}
];
/** After the rows, where a certificate's statements are to run as any session's do, triggers and all (its reads). */
export const LOADED: Sql = { text: 'SET LOCAL session_replication_role = origin', params: [] };

/** One generated row, by column. */
export type Made = { readonly [column: string]: Json };
/**
 * The rows of every table a model declares, as statements that load them. `wanted` gives, by `<model>.<field>`, values
 * the first two rows of a model hold (what a reader's arms compare the field with, so that some row meets each arm).
 * The first two rows share a parent; the third holds other values under another parent; the fourth (`SPARSE`) is the
 * first parent's too and holds nothing else it may leave out; the last holds nothing it may leave out, its parents
 * neither: an unknown for every condition on it.
 */
export const generate = Effect.fn('fuselage.certificateRows')(function* (
	db: TenantDbShape,
	cat: Catalog,
	policies: readonly string[],
	wanted: ReadonlyMap<string, readonly Json[]>
) {
	const [described] = yield* db.read([COLUMNS]);
	const columns = new Map<string, Column[]>();
	for (const row of described?.rows ?? []) {
		const table = String(row['table']);
		columns.set(table, [
			...(columns.get(table) ?? []),
			{
				name: String(row['name']),
				type: String(row['type']),
				required: row['required'] === true,
				filled: row['filled'] === true,
				generated: row['generated'] === true
			}
		]);
	}
	const loads: Sql[] = [];
	/** Each model's first row as a plain insert: what PostgreSQL says of it when none of its rows loads. */
	const first = new Map<string, Sql>();
	const made = new Map<string, Made[]>();
	for (const [model, info] of cat.models) {
		const of = columns.get(model);
		if (of === undefined) continue;
		const byColumn = new Map<string, FieldInfo>();
		for (const field of info.fields.values()) byColumn.set(field.column, field);
		for (let i = 0; i < ROWS; i++) {
			const row: { [column: string]: Json } = {};
			const meets = i < 2,
				parent = meets || i === SPARSE ? 0 : i;
			for (const column of of) {
				if (column.generated) continue;
				const field = byColumn.get(column.name);
				const orphan = i === ROWS - 1 && !column.required,
					empty = i >= SPARSE && !column.required;
				const arm = /^(.*)__([a-z0-9_]+)$/.exec(column.name);
				const polymorphic = arm === null ? undefined : info.one.get(arm[1] ?? '');
				const one = info.one.get(column.name);
				let value: Json | undefined;
				if (info.key.includes(column.name))
					// an `id` is what other rows point at, whatever its column's type
					value =
						column.name === 'id' || column.type === 'uuid' ? keyOf(cat, model, i) : `${model}-${i}`;
				else if (polymorphic !== undefined && arm !== null) {
					// one arm a row: the first target's for the first parent's rows, the next target's for the third
					const held = parent === 0 ? 0 : Math.min(1, polymorphic.targets.length - 1);
					const target = arm[2] ?? '';
					value =
						!orphan && polymorphic.targets.indexOf(target) === held
							? keyOf(cat, target, parent)
							: null;
				} else if (one !== undefined && one.targets.length === 1)
					value = orphan ? null : keyOf(cat, one.targets[0] ?? '', parent);
				else if (field !== undefined || (column.required && !column.filled)) {
					const hints = field === undefined ? undefined : wanted.get(`${model}.${field.name}`);
					value = empty
						? null
						: ((meets ? (hints?.[i] ?? hints?.[0]) : undefined) ??
							sample(column.type, field, i, policies));
				}
				if (value !== undefined) row[column.name] = value;
			}
			made.set(model, [...(made.get(model) ?? []), row]);
			const names = Object.keys(row).map(q).join(', ');
			if (names === '') continue;
			const insert = `INSERT INTO ${q(model)} (${names}) SELECT ${names} FROM jsonb_populate_record(NULL::${q(model)}, $row$${JSON.stringify(row)}$row$::jsonb)`;
			if (i === 0) first.set(model, { text: insert, params: [] });
			// a row PostgreSQL refuses is left out: the certificate reads the rows that stand, and refuses a model none
			// of whose rows does
			loads.push({
				text: `DO $load$ BEGIN ${insert}; EXCEPTION WHEN others THEN NULL; END $load$`,
				params: []
			});
		}
	}
	return {
		loads,
		first,
		made,
		loaded: [...cat.models.keys()].filter((model) => columns.has(model))
	};
});
