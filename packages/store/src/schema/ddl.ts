// The schema is its tables: each table, relation and many-to-many relation rendered as schema objects, each with its
// create and drop SQL, the columns it reads, and a count of the rows that would refuse it. `plan.ts` diffs two object
// lists; the migration files are rendered from that diff.
//
// One enforcing place per declared constraint: kind / NOT NULL / CHECK, FK, UNIQUE / EXCLUDE, GENERATED STORED
// (`computed`, the search document). An audited table's uniques, checks and exclusions are DEFERRABLE INITIALLY
// IMMEDIATE (a natural key is not: it is an `on conflict` arbiter). Every table carries the native row rules.
import { Effect, Predicate, Schema } from 'effect';
import * as ReadonlyArray from 'effect/Array';
import { sha256, to_hex, canonical } from '../hash.ts';
import type { Json } from '../values.ts';
import type { Catalog } from '../catalog.ts';
import {
	catalog_of,
	field_info,
	I18N_COLUMN,
	index_column,
	RECORD_LABEL_COLUMN
} from '../catalog.ts';
import { where } from '../decode.ts';
import { own_pred_sql } from '../write/predicate.ts';
import { json_path } from '../read/values.ts';
import { StoreError } from '../errors.ts';
import { clock_default } from '../lang/vars.ts';
import { LABEL_FOLLOW, maintained, ROW_RULES, STATEMENT_RULES } from './rules.ts';
import { I18N_TEXT, i18n_trigger, untranslated } from './i18n.ts';
import { JSON_VALID } from './json.ts';
import { search_functions } from './search.ts';
import type { FieldSpec } from '../lang/kind.ts';
import {
	SchemaSpec as SchemaSpecSchema,
	type SchemaSpec,
	type Expr,
	type RefSpec,
	type TableSpec
} from './spec.ts';
import { label_expression, label_text_sql } from '../lang/label.ts';
import { q, literal as lit } from '../sql.ts';
import { wire } from '../read/sql.ts';

type Fx<A> = Effect.Effect<A, StoreError>;
/** How a constraint name maps back to its declaration, for a writer's SQLSTATE → refusal map. */
export type ConstraintMeta = {
	model: string;
	kind: 'unique' | 'check' | 'overlap' | 'fk' | 'locked';
	fields: readonly string[];
	rule?: string;
	/** A check's authored refusal message (`check: { <rule>: { where, message } }`). */
	message?: string;
};
/** A check is a bare where literal or `{ where, message }` (the message is the refusal a reader is shown). */
export const check_of = (c: object): { where: object; message?: string } =>
	'where' in c && Predicate.isObject(c.where) && 'message' in c && typeof c.message === 'string'
		? { where: c.where, message: c.message }
		: { where: c };
/** Create order: a later rank may depend on an earlier one; drops run in reverse. */
export const RANK = {
	extension: 0,
	function: 1,
	table: 2,
	column: 3,
	backfill: 4,
	default: 5,
	notNull: 6,
	constraint: 7,
	fk: 8,
	index: 9
} as const;
type SchemaObjectBase = {
	readonly id: string;
	readonly table: string;
	/** Own columns this object reads: a replaced column replaces its dependants. */
	readonly deps: readonly string[];
	readonly create: readonly string[];
	/** What a change of rebuilds the object, when not all of `create` (a column's default is its own object). */
	readonly shape?: string;
	/** `null`: never dropped (extensions, a host's own objects). */
	readonly drop: string | null;
};
type SchemaObjectKind =
	| {
			readonly rank: 'extension' | 'function' | 'default' | 'index' | 'table';
			readonly stored?: never;
			readonly derived?: never;
			readonly violations?: never;
			readonly meta?: never;
	  }
	| {
			readonly rank: 'table' | 'column';
			/** Dropping it loses data (a table, a stored column): the destructive class. */
			readonly stored: true;
			readonly derived?: never;
			readonly violations?: never;
			readonly meta?: never;
	  }
	| {
			readonly rank: 'column' | 'backfill';
			/** Derived on create (a generated or roll-up column): the backfill class on a populated table. */
			readonly derived: true;
			readonly stored?: never;
			readonly violations?: never;
			readonly meta?: never;
	  }
	| {
			readonly rank: 'column' | 'backfill';
			readonly stored?: never;
			readonly derived?: never;
			readonly violations?: never;
			readonly meta?: never;
	  }
	| {
			readonly rank: 'notNull';
			readonly stored?: never;
			readonly derived?: never;
			/** `select count(*)::int as n …`: rows the new object would refuse (the validating class). */
			readonly violations?: string;
			readonly meta?: never;
	  }
	| {
			readonly rank: 'constraint' | 'fk';
			readonly stored?: never;
			readonly derived?: never;
			/** `select count(*)::int as n …`: rows the new object would refuse (the validating class). */
			readonly violations?: string;
			readonly meta?: ConstraintMeta & { readonly name: string };
	  };
export type SchemaObject = SchemaObjectBase & SchemaObjectKind;

const fail = (message: string) => Effect.fail(StoreError.of('schema', 'derive', message));
const hash8 = (s: string): string => to_hex(sha256(s)).slice(0, 8);
/** `<table≤40>__<kind>__<hash8>`: at most 63 bytes for any table name `ident` admits. */
const cname = (table: string, kind: string, def: string): string =>
	`${table.slice(0, 40)}__${kind}__${hash8(def)}`;
const ident = (name: string): Fx<string> =>
	new TextEncoder().encode(name).length > 63
		? fail(`identifier '${name}' is over 63 bytes; shorten the table or field name`)
		: Effect.succeed(name);

// ISO 4217 exponents that are not 2 (the minor-unit CHECK on money).
const MINOR: Record<number, readonly string[]> = {
	0: [
		'BIF',
		'CLP',
		'DJF',
		'GNF',
		'ISK',
		'JPY',
		'KMF',
		'KRW',
		'PYG',
		'RWF',
		'UGX',
		'UYI',
		'VND',
		'VUV',
		'XAF',
		'XOF',
		'XPF'
	],
	3: ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'],
	4: ['CLF', 'UYW']
};
const minorUnits = (code: string): number =>
	Number(Object.entries(MINOR).find(([, cs]) => cs.includes(code))?.[0] ?? 2);
/** The money minor-unit CHECK's helper; a schema with a field-named currency creates it. */
export const MINOR_FN = `create or replace function fus_minor_units(c text) returns int language sql immutable parallel safe as $$ select case ${Object.entries(
	MINOR
)
	.map(([n, cs]) => `when c in (${cs.map(lit).join(', ')}) then ${n}`)
	.join(' ')} else 2 end $$`;

const AUDIT =
	'revision int not null default 1, created_at timestamptz not null default now(), ' +
	'created_by text, updated_at timestamptz not null default now(), updated_by text';

// ── columns ──
type Col = { name: string; type: string; kind: string; optional: boolean };
const PG: Record<string, string> = {
	text: 'text',
	int: 'int',
	number: 'double precision',
	decimal: 'numeric',
	money: 'numeric',
	currency: 'text',
	bool: 'boolean',
	date: 'date',
	instant: 'timestamptz',
	time: 'time',
	enum: 'text',
	state: 'text',
	sum: 'numeric',
	count: 'int',
	json: 'jsonb',
	object: 'jsonb',
	file: 'jsonb',
	point: 'point',
	custom: 'jsonb',
	ref: 'uuid'
};
/** A stored field's column type; inline unions and records live inside a shaped json value. */
function col_type(k: FieldSpec): string | undefined {
	if (k.many === true && k.kind !== 'text' && k.kind !== 'enum') return 'jsonb';
	if (k.kind === 'int' && k.storage === 'int64') return 'bigint';
	if (k.kind === 'period') return k.of === 'date' ? 'daterange' : 'tstzrange';
	if (k.kind === 'vector') return `vector(${k.dim})`;
	if (k.kind === 'seq') return k.pattern === undefined ? 'int' : 'text';
	const t = PG[k.kind];
	if (t === undefined) return undefined;
	return (k.kind === 'text' || k.kind === 'enum') && k.many === true ? `${t}[]` : t;
}
const typeOf = (k: FieldSpec, where: string): Fx<string> => {
	const t = col_type(k);
	return t === undefined
		? fail(`${where}: a '${k.kind}' is an input kind, not a stored one`)
		: Effect.succeed(t);
};

type Rel = {
	key: string;
	model: string;
	field: string;
	to: readonly string[];
	spec: RefSpec;
	cols: readonly string[];
};
/** A table's single key column: its name and type (an FK to it has that type). */
type KeyCol = { name: string; type: string };
const keyOf = (spec: TableSpec): Fx<readonly KeyCol[]> =>
	ReadonlyArray.isArray<TableSpec['key']>(spec.key)
		? Effect.forEach(spec.key, (f) => {
				const k = spec.fields[f];
				return k === undefined
					? fail(`key names unknown field '${f}'`)
					: Effect.map(typeOf(k, f), (type) => ({ name: f, type }));
			})
		: Effect.succeed([
				{
					name: 'id',
					type: spec.key === 'identity' ? 'bigint' : spec.key === 'text' ? 'text' : 'uuid'
				}
			]);
/** An FK column takes its target's key type; a composite key is no FK target. */
const fkType = Effect.fnUntraced(function* (s: SchemaSpec, target: string, key: string) {
	const spec = s.tables[target];
	if (spec === undefined)
		return yield* fail(`relation '${key}' points at undeclared table '${target}'`);
	const k = yield* keyOf(spec);
	const [only] = k;
	if (k.length !== 1 || only === undefined)
		return yield* fail(
			`relation '${key}': '${target}' has a composite key, which no FK may point at`
		);
	return only;
});
function relations(s: SchemaSpec): Effect.Effect<Rel[], StoreError> {
	const refs = Object.entries(s.tables).flatMap(([model, t]) =>
		Object.entries(t.fields).flatMap(([field, k]) =>
			k.kind === 'ref' && k.many !== true ? [{ model, field, spec: k }] : []
		)
	);
	return Effect.forEach(refs, ({ model, field, spec }) =>
		Effect.gen(function* () {
			const key = `${model}.${field}`;
			if (spec.on_delete === 'set_null' && spec.optional !== true)
				return yield* fail(`relation '${key}': on_delete 'set_null' needs an optional ref`);
			const to = typeof spec.to === 'string' ? [spec.to] : spec.to;
			const cols =
				to.length === 1 ? [field] : yield* Effect.forEach(to, (t) => ident(`${field}__${t}`));
			const rel: Rel = { key, model, field, to, spec, cols };
			return rel;
		})
	);
}

/** Table → its columns by field name (a polymorphic field names several). */
type Table = {
	catalog: Catalog;
	model: string;
	spec: TableSpec;
	cols: Map<string, Col>;
	fieldCols: Map<string, readonly string[]>;
};
const tables = Effect.fnUntraced(function* (s: SchemaSpec, rels: readonly Rel[]) {
	const out = new Map<string, Table>();
	const catalogue = catalog_of(s);
	for (const [model, spec] of Object.entries(s.tables)) {
		yield* ident(model);
		const cols = new Map<string, Col>();
		const fieldCols = new Map<string, readonly string[]>();
		for (const [name, kind] of Object.entries(spec.fields)) {
			if (kind.kind === 'ref' && kind.many !== true) continue;
			cols.set(name, {
				name: yield* ident(name),
				type: yield* typeOf(kind, `${model}.${name}`),
				kind: kind.kind,
				optional: kind.optional === true
			});
			fieldCols.set(name, [name]);
		}
		for (const r of rels.filter((x) => x.model === model)) {
			for (const [i, c] of r.cols.entries()) {
				const target = r.to[i] ?? '';
				cols.set(c, {
					name: c,
					type: (yield* fkType(s, target, r.key)).type,
					kind: 'ref',
					optional: r.spec.optional === true || r.cols.length > 1
				});
			}
			fieldCols.set(r.field, r.cols);
		}
		for (const [name, c] of Object.entries(spec.computed ?? {})) {
			fieldCols.set(name, [name]);
			cols.set(name, { name, type: PG[c.kind] ?? 'text', kind: c.kind, optional: true });
		}
		if (!ReadonlyArray.isArray<TableSpec['key']>(spec.key)) {
			const [id] = yield* keyOf(spec);
			fieldCols.set('id', ['id']);
			cols.set('id', { name: 'id', type: id?.type ?? 'uuid', kind: 'ref', optional: false });
		}
		if (spec.audit === true)
			for (const a of ['revision', 'created_at', 'created_by', 'updated_at', 'updated_by']) {
				fieldCols.set(a, [a]);
				cols.set(a, {
					name: a,
					type: a === 'revision' ? 'int' : a.endsWith('_at') ? 'timestamptz' : 'text',
					kind: 'text',
					optional: true
				});
			}
		out.set(model, { catalog: catalogue, model, spec, cols, fieldCols });
	}
	return out;
});

// ── literals by column type ──
function sqlValue(v: unknown, type: string): Fx<string> {
	if (type === 'jsonb' && v !== undefined) return Effect.succeed(`${lit(canonical(v))}::jsonb`);
	if (v === null || v === undefined) return Effect.succeed('null');
	if (typeof v === 'boolean') return Effect.succeed(v ? 'true' : 'false');
	if (type.endsWith('[]'))
		return ReadonlyArray.isArray(v)
			? Effect.succeed(
					`${lit(`{${v.map((x) => `"${String(x).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`)}::${type}`
				)
			: fail('an array default takes a list');
	if (typeof v === 'object') return Effect.succeed(`${lit(canonical(v))}::${type}`);
	return Effect.succeed(`${lit(String(v))}::${type}`);
}
/** A literal default, or a clock variable (`{ var: 'now' }`, `{ var: 'today + days(7)' }` in the schema's zone); a writer
 * fills the rest (`{ var: 'actor.id' }`). */
const defaultSql = Effect.fnUntraced(function* (k: FieldSpec, type: string, tz: string) {
	if (k.kind === 'state') return lit(k.initial);
	const d = k.default;
	if (d === undefined) return null;
	if (
		Predicate.isReadonlyObject(d) &&
		Object.keys(d).length === 1 &&
		typeof d['var'] === 'string'
	) {
		const text = d['var'],
			clock = clock_default(text);
		if (clock?.base === 'now' && k.kind === 'instant') return `(now()${clock.interval})`;
		if (clock?.base === 'today' && k.kind === 'date')
			return `((now()${clock.interval}) at time zone ${lit(tz)})::date`;
		if ((text === 'actor.id' || text === 'actor.party') && (k.kind === 'ref' || k.kind === 'text'))
			return null;
	}
	return yield* sqlValue(d, type);
});

// ── static predicates (check, unique/no_overlap `where`) → SQL, two-valued: a null never passes a comparison ──
/** Static declarations normalize through the same Pred as reads and grants. */
const staticSql = Effect.fnUntraced(function* (
	w: object,
	t: Table,
	col: (field: string) => string = q,
	plain: boolean = false
) {
	const pred = yield* where(t.catalog, t.model, sortedKeys(w));
	const sample = col('__fuselage_column__');
	const row =
		sample === q('__fuselage_column__')
			? ''
			: sample.slice(0, sample.indexOf(q('__fuselage_column__')));
	const fields = new Map(
		[...(t.catalog.models.get(t.model)?.fields ?? [])].map(([name, field]) => [
			name,
			{ ...field, pg: t.cols.get(name)?.type ?? field.pg }
		])
	);
	const sql = yield* own_pred_sql(pred, row, { mode: 'ddl', fields, twoValued: !plain });
	return pred.t === 'const' || pred.t === 'and' || pred.t === 'or' || pred.t === 'not'
		? sql
		: `(${sql})`;
});

/** A where literal with every object's keys sorted, at every depth: one predicate renders one way. */
function sortedKeys(v: unknown): unknown {
	if (ReadonlyArray.isArray(v)) return v.map(sortedKeys);
	if (!Predicate.isReadonlyObject(v)) return v;
	return Object.fromEntries(
		Object.entries(v)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, x]): [string, unknown] => [k, sortedKeys(x)])
	);
}

// ── computed expressions → immutable SQL ──
type Kind = 'text' | 'int' | 'decimal' | 'bool' | 'date' | 'instant';
const KIND_OF: Record<string, Kind> = {
	text: 'text',
	enum: 'text',
	state: 'text',
	currency: 'text',
	int: 'int',
	count: 'int',
	decimal: 'decimal',
	money: 'decimal',
	sum: 'decimal',
	bool: 'bool',
	date: 'date',
	instant: 'instant'
};
const SQL_OF: Record<Kind, string> = {
	text: 'text',
	int: 'int',
	decimal: 'numeric',
	bool: 'boolean',
	date: 'date',
	instant: 'timestamptz'
};
type Typed = { sql: string; kind: Kind };
const exprSql: (e: Expr, t: Table, tz: string, depth?: number) => Fx<Typed> = Effect.fnUntraced(
	function* (e: Expr, t: Table, tz: string, depth = 0) {
		if (depth > 32) return yield* fail(`${t.model}: a computed expression refers to itself`);
		const x = (a: Expr) => exprSql(a, t, tz, depth + 1);
		if (typeof e === 'number')
			return Number.isInteger(e)
				? { sql: `(${e})`, kind: 'int' }
				: { sql: `${lit(String(e))}::numeric`, kind: 'decimal' };
		if (typeof e === 'string') return { sql: `${lit(e)}::text`, kind: 'text' };
		if (typeof e === 'boolean') return { sql: String(e), kind: 'bool' };
		const num = (value: Typed, kind: Kind) =>
			kind === 'decimal' ? `(${value.sql})::numeric` : value.sql;
		const arith = Effect.fnUntraced(function* (sym: string, args: readonly [Expr, Expr]) {
			const [left, right] = [yield* x(args[0]), yield* x(args[1])];
			const kind: Kind = left.kind === 'int' && right.kind === 'int' ? 'int' : 'decimal';
			const out: Typed = { sql: `(${num(left, kind)} ${sym} ${num(right, kind)})`, kind };
			return out;
		});
		const cmp = Effect.fnUntraced(function* (sym: string, args: readonly [Expr, Expr]) {
			const out: Typed = {
				sql: `(${(yield* x(args[0])).sql} ${sym} ${(yield* x(args[1])).sql})`,
				kind: 'bool'
			};
			return out;
		});
		if ('field' in e) {
			const computed = t.spec.computed?.[e.field];
			if (computed !== undefined) {
				const kind = KIND_OF[computed.kind] ?? 'text';
				return { sql: `(${(yield* x(computed.expr)).sql})::${SQL_OF[kind]}`, kind };
			}
			const column = t.cols.get(e.field);
			if (column === undefined)
				return yield* fail(`${t.model}: computed reads unknown field '${e.field}'`);
			const kind =
				column.kind === 'seq' ? (column.type === 'int' ? 'int' : 'text') : KIND_OF[column.kind];
			if (kind === undefined)
				return yield* fail(`${t.model}.${e.field}: a ${column.kind} field cannot be computed over`);
			return { sql: q(e.field), kind };
		}
		if ('plus' in e) return yield* arith('+', e.plus);
		if ('minus' in e) return yield* arith('-', e.minus);
		if ('times' in e) return yield* arith('*', e.times);
		if ('div' in e) {
			const [left, right] = [yield* x(e.div[0]), yield* x(e.div[1])];
			return {
				sql: `((${left.sql})::numeric / nullif((${right.sql})::numeric, 0))`,
				kind: 'decimal'
			};
		}
		if ('round' in e)
			return {
				sql: `round((${(yield* x(e.round[0])).sql})::numeric, ${e.round[1]})`,
				kind: 'decimal'
			};
		if ('pad' in e) {
			const value = `(${(yield* x(e.pad[0])).sql})::bigint::text`;
			return { sql: `lpad(${value}, greatest(${e.pad[1]}, length(${value})), '0')`, kind: 'text' };
		}
		if ('concat' in e) {
			const parts = yield* Effect.forEach(e.concat, x);
			return {
				sql: `(${parts.map((value) => `coalesce(${text(value)}, '')`).join(' || ')})`,
				kind: 'text'
			};
		}
		if ('plus_days' in e)
			return {
				sql: `(${(yield* x(e.plus_days[0])).sql} + (${(yield* x(e.plus_days[1])).sql})::int)`,
				kind: 'date'
			};
		if ('start_of' in e) {
			const value = yield* x(e.start_of[0]),
				unit = lit(e.start_of[1]);
			return value.kind === 'date'
				? { sql: `date_trunc(${unit}, (${value.sql})::timestamp)::date`, kind: 'date' }
				: {
						sql: `(date_trunc(${unit}, (${value.sql}) at time zone ${lit(tz)}) at time zone ${lit(tz)})`,
						kind: 'instant'
					};
		}
		if ('text' in e) return { sql: text(yield* x(e.text)), kind: 'text' };
		if ('lower' in e) return { sql: `lower(${(yield* x(e.lower)).sql})`, kind: 'text' };
		if ('upper' in e) return { sql: `upper(${(yield* x(e.upper)).sql})`, kind: 'text' };
		if ('trim' in e) return { sql: `btrim(${(yield* x(e.trim)).sql})`, kind: 'text' };
		if ('substring' in e) {
			const parts = yield* Effect.forEach(e.substring, x);
			return { sql: `substr(${parts.map((value) => value.sql).join(', ')})`, kind: 'text' };
		}
		if ('regex_replace' in e)
			return {
				sql: `regexp_replace(${(yield* x(e.regex_replace[0])).sql}, ${lit(e.regex_replace[1])}, ${lit(e.regex_replace[2])}, 'g')`,
				kind: 'text'
			};
		if ('json_text' in e) {
			const from = e.json_text[0];
			const name = typeof from === 'object' && 'field' in from ? from.field : undefined;
			if (name === undefined || t.cols.get(name)?.type !== 'jsonb')
				return yield* fail(
					`${t.model}: json_text reads a json field, not '${name ?? JSON.stringify(from)}'`
				);
			return { sql: `(${q(name)} ->> ${lit(e.json_text[1])})`, kind: 'text' };
		}
		if ('json_length' in e) {
			const from = e.json_length;
			const name = typeof from === 'object' && 'field' in from ? from.field : undefined;
			if (name === undefined || t.cols.get(name)?.type !== 'jsonb')
				return yield* fail(`${t.model}: json_length reads a JSON array column`);
			return { sql: `jsonb_array_length(${q(name)})`, kind: 'int' };
		}
		if ('eq' in e) return yield* cmp('=', e.eq);
		if ('ne' in e) return yield* cmp('<>', e.ne);
		if ('gt' in e) return yield* cmp('>', e.gt);
		if ('gte' in e) return yield* cmp('>=', e.gte);
		if ('lt' in e) return yield* cmp('<', e.lt);
		if ('lte' in e) return yield* cmp('<=', e.lte);
		if ('and' in e)
			return {
				sql: `(${(yield* Effect.forEach(e.and, x)).map((v) => v.sql).join(' and ')})`,
				kind: 'bool'
			};
		if ('or' in e)
			return {
				sql: `(${(yield* Effect.forEach(e.or, x)).map((v) => v.sql).join(' or ')})`,
				kind: 'bool'
			};
		if ('not' in e) return { sql: `(not ${(yield* x(e.not)).sql})`, kind: 'bool' };
		if ('when' in e) {
			const [condition, left, right] = [
				yield* x(e.when[0]),
				yield* x(e.when[1]),
				yield* x(e.when[2])
			];
			const kind: Kind =
				left.kind === right.kind
					? left.kind
					: left.kind === 'text' || right.kind === 'text'
						? 'text'
						: 'decimal';
			return {
				sql: `(case when ${condition.sql} then ${num(left, kind)} else ${num(right, kind)} end)`,
				kind
			};
		}
		const values = yield* Effect.forEach(e.coalesce, x);
		const kind: Kind = values.every((value) => value.kind === values[0]?.kind)
			? (values[0]?.kind ?? 'text')
			: values.some((value) => value.kind === 'text')
				? 'text'
				: 'decimal';
		return { sql: `coalesce(${values.map((value) => num(value, kind)).join(', ')})`, kind };
	}
);
/** `::text` is immutable for numbers and text; a date is spelled out, since `date::text` reads DateStyle. */
function text(a: Typed): string {
	if (a.kind === 'date')
		return `(lpad(extract(year from ${a.sql})::int::text, 4, '0') || '-' || lpad(extract(month from ${a.sql})::int::text, 2, '0') || '-' || lpad(extract(day from ${a.sql})::int::text, 2, '0'))`;
	return a.kind === 'text' ? a.sql : `(${a.sql})::text`;
}

// ── the objects ──
const SEARCH = 'fus_search';
const EMBEDDING = 'fus_embedding';

/**
 * Every object a schema holds, in a stable order with stable ids (each id names its definition), followed by `extra`:
 * objects a host keeps beside its tables (Fuselage's engine tables), re-asserted with every plan.
 */
export const schema_objects = Effect.fn('Store.schema_objects')(function* (
	declared: SchemaSpec,
	extra: readonly SchemaObject[] = []
) {
	// Every definition renders from sorted keys (predicates, a state's names, a JSON default): a snapshot read back
	// may have its keys reordered, and another order would hash every constraint name differently — the plan would
	// re-create a constraint the database already has.
	const s = yield* Schema.decodeUnknownEffect(SchemaSpecSchema, { onExcessProperty: 'error' })(
		declared
	).pipe(Effect.mapError((cause) => StoreError.of('schema', 'derive', cause.message, cause)));
	const rels = yield* relations(s);
	const all = yield* tables(s, rels);
	const out: SchemaObject[] = [];
	// an object's id names its definition, so a second push of one id (a declared `index` on a relation's FK column,
	// which already gets its index) is the same object and is dropped
	const ids = new Set<string>();
	const push = (o: SchemaObject) => {
		if (!ids.has(o.id)) {
			ids.add(o.id);
			out.push(o);
		}
	};
	const anyKind = (k: string) =>
		Object.values(s.tables).some((m) => Object.values(m.fields).some((f) => f.kind === k));
	if (
		Object.values(s.tables).some((table) =>
			Object.values(table.fields).some((field) => col_type(field) === 'jsonb')
		)
	)
		push({
			id: 'function:store_json_valid',
			rank: 'function',
			table: '',
			deps: [],
			create: [JSON_VALID],
			drop: 'drop function if exists store_json_valid(jsonb,jsonb)'
		});
	if (Object.keys(s.tables).length > 0)
		push({
			id: 'function:store_row_rules',
			rank: 'function',
			table: '',
			deps: [],
			create: [ROW_RULES],
			drop: 'drop function if exists store_row_rules()'
		});
	if (Object.keys(s.tables).length > 0)
		push({
			id: 'function:store_statement_rules',
			rank: 'function',
			table: '',
			deps: [],
			create: [STATEMENT_RULES],
			drop: 'drop function if exists store_statement_rules()'
		});
	if (Object.values(s.tables).some((m) => (m.no_overlap ?? []).length > 0))
		push({
			id: 'extension:btree_gist',
			rank: 'extension',
			table: '',
			deps: [],
			create: ['create extension if not exists btree_gist'],
			drop: null
		});
	if (
		anyKind('vector') ||
		Object.values(s.tables).some(
			(m) =>
				m.search?.semantic !== undefined ||
				Object.values(m.search?.indexes ?? {}).some((index) => index.field === undefined)
		)
	)
		push({
			id: 'extension:vector',
			rank: 'extension',
			table: '',
			deps: [],
			create: ['create extension if not exists vector'],
			drop: null
		});

	for (const t of all.values()) {
		const T = q(t.model);
		const workspace = t.spec.audit === true;
		const deferrable = workspace ? ' deferrable initially immediate' : '';
		const constraint = (
			kind: 'uq' | 'key' | 'ck' | 'ex',
			def: string,
			deps: readonly string[],
			violations: string,
			meta: ConstraintMeta
		) => {
			const name = cname(t.model, kind, def);
			push({
				id: `constraint:${t.model}.${name}`,
				rank: 'constraint',
				table: t.model,
				deps,
				violations,
				meta: { ...meta, name },
				create: [`alter table ${T} add constraint ${q(name)} ${def}`],
				drop: `alter table ${T} drop constraint if exists ${q(name)}`
			});
		};
		const check = (expr: string, deps: readonly string[], meta: ConstraintMeta) =>
			constraint(
				'ck',
				`check (${expr})`,
				deps,
				`select count(*)::int as n from ${T} where (${expr}) is false`,
				meta
			);
		const index = (kind: string, def: string, deps: readonly string[], unique = false) => {
			const name = cname(t.model, kind, def);
			push({
				id: `index:${t.model}.${name}`,
				rank: 'index',
				table: t.model,
				deps,
				create: [`create ${unique ? 'unique ' : ''}index ${q(name)} on ${T} ${def}`],
				drop: `drop index if exists ${q(name)}`
			});
		};
		const colsOf = (fields: readonly string[]) =>
			Effect.map(
				Effect.forEach(fields, (f) => {
					const cols = t.fieldCols.get(f);
					return cols === undefined
						? fail(`${t.model}: unknown field '${f}'`)
						: Effect.succeed(cols);
				}),
				(cs) => cs.flat()
			);

		const key = yield* keyOf(t.spec);
		const keyNames = key.map((k) => k.name);
		const keyDef =
			key.length > 1
				? `${key.map((k) => `${q(k.name)} ${k.type} not null`).join(', ')}, primary key (${keyNames.map(q).join(', ')})`
				: `${q(key[0]?.name ?? 'id')} ${key[0]?.type ?? 'uuid'}${t.spec.key === 'identity' ? ' generated always as identity' : ''} primary key`;
		push({
			id: `table:${t.model}`,
			rank: 'table',
			table: t.model,
			deps: [],
			stored: true,
			create: [`create table ${T} (${keyDef}${workspace ? `, ${AUDIT}` : ''})`],
			drop: `drop table if exists ${T} cascade`
		});
		type State = Extract<FieldSpec, { kind: 'state' }>;
		const statesOf = (spec: TableSpec) =>
			Object.fromEntries(
				Object.entries(spec.fields).flatMap(
					([name, kind]): [string, Pick<State, 'initial' | 'states'>][] =>
						kind.kind === 'state' ? [[name, { initial: kind.initial, states: kind.states }]] : []
				)
			);
		const locksOf = (table: Table) =>
			Effect.forEach(
				Object.entries(table.spec.locks ?? {}).sort(([a], [b]) => a.localeCompare(b)),
				([name, rule]) =>
					Effect.map(
						staticSql(rule.where, table, (field) => `t.${q(field)}`),
						(sql) => ({
							name,
							constraint: cname(table.model, 'lock', name),
							sql,
							except: rule.except ?? []
						})
					)
			);

		const parents: {
			column: string;
			table: string;
			key: string;
			type: string;
			relation: string;
			locks: readonly {
				name: string;
				constraint: string;
				sql: string;
				except: readonly string[];
			}[];
		}[] = [];
		for (const rel of rels.filter(
			(rel) => rel.model === t.model && rel.spec.owned === true && rel.spec.inverse !== undefined
		))
			for (const [i, target] of rel.to.entries()) {
				const parent = all.get(target);
				if (parent === undefined) continue;
				const key = yield* fkType(s, target, rel.key);
				parents.push({
					column: rel.cols[i] ?? rel.field,
					table: target,
					key: key.name,
					type: key.type,
					relation: rel.spec.inverse ?? '',
					locks: yield* locksOf(parent)
				});
			}
		for (const parent of all.values())
			for (const [name, through] of Object.entries(parent.spec.through ?? {})) {
				if (through.table !== t.model) continue;
				const rel = rels.find((rel) => rel.model === t.model && rel.field === through.from);
				if (rel === undefined) continue;
				const i = rel.to.indexOf(parent.model);
				if (i < 0) continue;
				const key = yield* fkType(s, parent.model, rel.key);
				parents.push({
					column: rel.cols[i] ?? through.from,
					table: parent.model,
					key: key.name,
					type: key.type,
					relation: name,
					locks: yield* locksOf(parent)
				});
			}
		const fields = Object.fromEntries(
			Object.entries(t.spec.fields)
				.filter(([, kind]) => !['seq', 'sum', 'count'].includes(kind.kind))
				.map(([name]): [string, readonly string[]] => [name, t.fieldCols.get(name) ?? [name]])
		);
		const locks = yield* locksOf(t);
		const states = statesOf(t.spec);
		push({
			id: `trigger:${t.model}.store_row_rules`,
			rank: 'index',
			table: t.model,
			deps: [
				...new Set([
					...keyNames,
					...Object.values(fields).flat(),
					...(workspace ? ['revision', 'created_at', 'created_by', 'updated_at', 'updated_by'] : [])
				])
			],
			create: [
				`create trigger store_row_rules before insert or update or delete on ${T} for each row execute function store_row_rules(${lit(canonical({ key: keyNames, audit: workspace, states }))})`
			],
			drop: `drop trigger if exists store_row_rules on ${T}`
		});
		// a parent is read only for a lock that holds this relation
		const guarded = parents
			.map((parent) => ({
				...parent,
				locks: parent.locks.filter((lock) => !lock.except.includes(parent.relation))
			}))
			.filter((parent) => parent.locks.length > 0)
			.sort(
				(a, b) =>
					a.table.localeCompare(b.table) ||
					a.column.localeCompare(b.column) ||
					a.relation.localeCompare(b.relation)
			);
		const statement = canonical({ locks, key: keyNames, states, fields, parents: guarded });
		const deps = [
			...new Set([...keyNames, ...Object.values(fields).flat(), ...guarded.map((p) => p.column)])
		];
		// one trigger per event: transition tables refuse a trigger on several events
		for (const [event, tables] of [
			['insert', 'new table as store_new'],
			['update', 'old table as store_old new table as store_new'],
			['delete', 'old table as store_old']
		] as const)
			if (guarded.length > 0 || (event !== 'insert' && locks.length > 0))
				push({
					id: `trigger:${t.model}.store_statement_rules_${event}`,
					rank: 'index',
					table: t.model,
					deps,
					create: [
						`create trigger store_statement_rules_${event} after ${event} on ${T} referencing ${tables} for each statement execute function store_statement_rules(${lit(statement)})`
					],
					drop: `drop trigger if exists store_statement_rules_${event} on ${T}`
				});

		// Primary and identity columns already exist, but their declared value constraints still apply.
		for (const name of [
			...new Set([...keyNames, ...(t.spec.identity === undefined ? [] : [t.spec.identity])])
		]) {
			const kind = t.spec.fields[name];
			if (kind === undefined) continue;
			const checkSql = yield* kindCheck(q(name), kind, s.currency, t);
			if (checkSql !== null)
				check(checkSql, [name], { model: t.model, kind: 'check', fields: [name] });
			if (name === t.spec.identity) continue;
			const type = yield* typeOf(kind, `${t.model}.${name}`);
			const def = yield* defaultSql(kind, type, s.tz);
			if (def !== null)
				push({
					id: `default:${t.model}.${name}`,
					rank: 'default',
					table: t.model,
					deps: [name],
					create: [`alter table ${T} alter column ${q(name)} set default ${def}`],
					drop: `alter table ${T} alter column ${q(name)} drop default`
				});
		}

		// stored fields
		for (const [name, k] of Object.entries(t.spec.fields)) {
			if (keyNames.includes(name) || (k.kind === 'ref' && k.many !== true)) continue;
			const c = t.cols.get(name);
			if (c === undefined) return yield* fail(`${t.model}: unknown field '${name}'`);
			const C = q(name);
			if (name === t.spec.identity) {
				push({
					id: `column:${t.model}.${name}`,
					rank: 'column',
					table: t.model,
					deps: [name],
					shape: 'identity',
					stored: true,
					create: [`alter table ${T} add column ${C} bigint generated by default as identity`],
					drop: `alter table ${T} drop column if exists ${C} cascade`
				});
				continue;
			}
			const rollup = k.kind === 'sum' || k.kind === 'count';
			const def = (yield* defaultSql(k, c.type, s.tz)) ?? (rollup ? '0' : null);
			push({
				id: `column:${t.model}.${name}`,
				rank: 'column',
				table: t.model,
				deps: [name],
				shape: c.type,
				create: [
					`alter table ${T} add column ${C} ${c.type}${def === null ? '' : ` default ${def}`}`
				],
				drop: `alter table ${T} drop column if exists ${C} cascade`,
				...(rollup ? { derived: true as const } : { stored: true as const })
			});
			if (def !== null && !rollup)
				push({
					id: `default:${t.model}.${name}`,
					rank: 'default',
					table: t.model,
					deps: [name],
					create: [`alter table ${T} alter column ${C} set default ${def}`],
					drop: `alter table ${T} alter column ${C} drop default`
				});
			if (!c.optional || rollup)
				push({
					id: `notNull:${t.model}.${name}`,
					rank: 'notNull',
					table: t.model,
					deps: [name],
					create: [`alter table ${T} alter column ${C} set not null`],
					drop: `alter table ${T} alter column ${C} drop not null`,
					violations: `select count(*)::int as n from ${T} where ${C} is null`
				});
			if (k.kind === 'sum' || k.kind === 'count')
				push(yield* rollupBackfill(t, name, k, rels, all));
			const kc = yield* kindCheck(C, k, s.currency, t);
			if (kc !== null)
				check(
					kc,
					k.kind === 'money' && typeof k.currency === 'string' && !/^[A-Z]{3}$/.test(k.currency)
						? [name, k.currency]
						: [name],
					{ model: t.model, kind: 'check', fields: [name] }
				);
			if ((k.kind === 'text' || k.kind === 'enum') && k.many === true)
				index('gin', `using gin (${C})`, [name]);
			if (k.kind === 'point') index('gist', `using gist (${C})`, [name]);
			if (k.kind === 'vector') index('hnsw', `using hnsw (${C} vector_${k.metric}_ops)`, [name]);
			if (k.kind === 'seq') {
				const scope = yield* colsOf(k.per ?? []);
				const cols = [...scope.map(q), C];
				// an optional seq is null while a `per` value is: those rows hold no number to clash
				constraint(
					'uq',
					`unique${k.optional === true ? '' : ' nulls not distinct'} (${cols.join(', ')})${deferrable}`,
					[...scope, name],
					dupes(T, cols),
					{ model: t.model, kind: 'unique', fields: [...(k.per ?? []), name] }
				);
			}
		}

		// computed and the search documents: generated stored columns
		for (const [name, c] of Object.entries(t.spec.computed ?? {})) {
			const e = yield* exprSql(c.expr, t, s.tz);
			const type = SQL_OF[KIND_OF[c.kind] ?? 'text'];
			push({
				id: `column:${t.model}.${name}`,
				rank: 'column',
				table: t.model,
				deps: [name, ...(yield* exprDeps(c.expr, t))],
				derived: true,
				create: [
					`alter table ${T} add column ${q(name)} ${type} generated always as ((${e.sql})::${type}) stored`
				],
				drop: `alter table ${T} drop column if exists ${q(name)} cascade`
			});
		}
		const identifier = yield* record_labelObjects(t, s.tz, all);
		if (identifier !== undefined) {
			push(identifier.function);
			if (identifier.follows.length === 0)
				push({
					id: `column:${t.model}.${RECORD_LABEL_COLUMN}`,
					rank: 'column',
					table: t.model,
					deps: [RECORD_LABEL_COLUMN, ...identifier.deps],
					derived: true,
					create: [
						`alter table ${T} add column ${q(RECORD_LABEL_COLUMN)} text generated always as (${identifier.call}) stored`
					],
					drop: `alter table ${T} drop column if exists ${q(RECORD_LABEL_COLUMN)} cascade`
				});
			else {
				// a label across a relation is kept by the database (unscoped, for the search document only): written with
				// its row, and again whenever a record it follows changes what it reads there (`store_label_follow`)
				const L = q(RECORD_LABEL_COLUMN);
				const set = (row: string) =>
					`${q(identifier.name)}(${identifier.deps.map((d) => `${row}.${q(d)}`).join(', ')})`;
				push({
					id: `column:${t.model}.${RECORD_LABEL_COLUMN}`,
					rank: 'column',
					table: t.model,
					deps: [RECORD_LABEL_COLUMN, ...identifier.deps],
					derived: true,
					create: [`alter table ${T} add column ${L} text`],
					drop: `alter table ${T} drop column if exists ${L} cascade`
				});
				push({
					id: `backfill:${t.model}.${RECORD_LABEL_COLUMN}`,
					rank: 'backfill',
					table: t.model,
					deps: [RECORD_LABEL_COLUMN, ...identifier.deps],
					derived: true,
					drop: null,
					create: [maintained(`update ${T} m set ${L} = ${set('m')}`)]
				});
				const own = q(`${identifier.name}_row`);
				push({
					id: `function:${t.model}.${RECORD_LABEL_COLUMN}`,
					rank: 'function',
					table: t.model,
					deps: identifier.deps,
					create: [
						`create or replace function ${own}() returns trigger language plpgsql as $store_label$ begin new.${L} := ${set('new')}; return new; end $store_label$`
					],
					drop: `drop function if exists ${own}() cascade`
				});
				push({
					id: `trigger:${t.model}.store_search`,
					rank: 'index',
					table: t.model,
					deps: identifier.deps,
					create: [
						`create trigger store_search before insert or update of ${identifier.deps.map(q).join(', ')} on ${T} for each row execute function ${own}()`
					],
					drop: `drop trigger if exists store_search on ${T}`
				});
				push({
					id: 'function:store_label_follow',
					rank: 'function',
					table: '',
					deps: [],
					create: [LABEL_FOLLOW],
					drop: 'drop function if exists store_label_follow()'
				});
				for (const hop of identifier.follows) {
					const name = `fus_label_${hash8(`${t.model}.${hop.fk}`)}`;
					const spec = lit(canonical({ table: t.model, fk: hop.fk, key: hop.key, set: set('m') }));
					const R = q(hop.table);
					// inserts once a statement; an update only on the rows whose read fields it changes
					for (const [event, create] of [
						[
							'insert',
							`create trigger ${name}_insert after insert on ${R} referencing new table as store_new for each statement execute function store_label_follow(${spec})`
						],
						[
							'update',
							`create trigger ${name}_update after update of ${hop.columns.map(q).join(', ')} on ${R} for each row when (${hop.columns.map((c) => `old.${q(c)} is distinct from new.${q(c)}`).join(' or ')}) execute function store_label_follow(${spec})`
						]
					] as const)
						push({
							id: `trigger:${hop.table}.${name}_${event}`,
							rank: 'index',
							table: hop.table,
							deps: [hop.key, ...hop.columns],
							create: [create],
							drop: `drop trigger if exists ${name}_${event} on ${R}`
						});
				}
			}
		}
		// by name: a snapshot does not keep the order its fields were declared in
		const translated = Object.entries(t.spec.fields)
			.flatMap(([name, k]) => ('translate' in k ? [name] : []))
			.toSorted();
		if (translated.length > 0) {
			// platform-managed: a host fills it after commit; the database removes a field's translations with its text
			const I18N = q(I18N_COLUMN);
			push({
				id: `column:${t.model}.${I18N_COLUMN}`,
				rank: 'column',
				table: t.model,
				deps: [I18N_COLUMN],
				derived: true,
				create: [`alter table ${T} add column ${I18N} jsonb`],
				drop: `alter table ${T} drop column if exists ${I18N} cascade`
			});
			const clear = q(cname(t.model, 'i18n', t.model));
			push({
				id: `function:${t.model}.${I18N_COLUMN}`,
				rank: 'function',
				table: t.model,
				deps: [I18N_COLUMN, ...translated],
				create: [i18n_trigger(clear, translated)],
				drop: `drop function if exists ${clear}() cascade`
			});
			push({
				id: `trigger:${t.model}.store_i18n`,
				rank: 'index',
				table: t.model,
				deps: [I18N_COLUMN, ...translated],
				create: [
					`create trigger store_i18n before update of ${translated.map(q).join(', ')} on ${T} for each row execute function ${clear}()`
				],
				drop: `drop trigger if exists store_i18n on ${T}`
			});
			index('ix', `(${keyNames.map(q).join(', ')}) where ${untranslated(translated)}`, [
				I18N_COLUMN,
				...keyNames,
				...translated
			]);
			push({
				id: 'function:store_i18n_text',
				rank: 'function',
				table: '',
				deps: [],
				create: [I18N_TEXT],
				drop: 'drop function if exists store_i18n_text(jsonb, text)'
			});
		}
		const search: TableSpec['search'] =
			t.spec.search ?? (identifier === undefined ? undefined : { text: [] });
		if (search !== undefined || t.spec.record_label !== undefined)
			for (const fn of search_functions())
				push({
					id: `function:${fn.id}`,
					rank: 'function',
					table: '',
					deps: [],
					create: [fn.sql],
					drop: null
				});
		if (search !== undefined) {
			// the multilingual document: folded, tokenized and romanized when the row is written. A link in `text` is
			// matched through the linked row's own document when read, never copied into this one.
			const own = search.text.filter((f) => t.spec.fields[f]?.kind !== 'ref');
			const doc = yield* Effect.forEach(own, (f) =>
				Effect.gen(function* () {
					const computed = t.spec.computed?.[f];
					if (computed !== undefined) return text(yield* exprSql(computed.expr, t, s.tz));
					const col = t.cols.get(f);
					if (col === undefined)
						return yield* fail(`${t.model}: search names unknown field '${f}'`);
					return col.type.endsWith('[]') ? `fus_search_join(${q(f)}::text[])` : `${q(f)}::text`;
				})
			);
			const deps = (yield* Effect.forEach(own, (f) => {
				const computed = t.spec.computed?.[f];
				return computed === undefined ? Effect.succeed([f]) : exprDeps(computed.expr, t);
			})).flat();
			if (identifier !== undefined) {
				doc.unshift(identifier.follows.length === 0 ? identifier.call : q(RECORD_LABEL_COLUMN));
				deps.push(...(identifier.follows.length === 0 ? identifier.deps : [RECORD_LABEL_COLUMN]));
			}
			// a translated text is found in every language it is kept in
			const spoken = own.filter((f) => translated.includes(f));
			if (spoken.length > 0) {
				doc.push(...spoken.map((f) => `store_i18n_text(${q(I18N_COLUMN)}, ${lit(f)})`));
				deps.push(I18N_COLUMN);
			}
			push({
				id: `column:${t.model}.${SEARCH}`,
				rank: 'column',
				table: t.model,
				deps: [SEARCH, ...deps],
				derived: true,
				create: [
					`alter table ${T} add column ${SEARCH} tsvector generated always as (${doc.length === 0 ? "''::tsvector" : `fus_search_document(${doc.map((d) => `coalesce(${d}, '')`).join(" || ' ' || ")})`}) stored`
				],
				drop: `alter table ${T} drop column if exists ${SEARCH} cascade`
			});
			index('gin', `using gin (${SEARCH})`, [SEARCH]);
			const sem = search.semantic;
			if (sem !== undefined) {
				// platform-managed: a host fills it after commit
				push({
					id: `column:${t.model}.${EMBEDDING}`,
					rank: 'column',
					table: t.model,
					deps: [EMBEDDING],
					derived: true,
					create: [`alter table ${T} add column ${EMBEDDING} vector(${sem.dim})`],
					drop: `alter table ${T} drop column if exists ${EMBEDDING} cascade`
				});
				index('hnsw', `using hnsw (${EMBEDDING} vector_cosine_ops)`, [EMBEDDING]);
			}
			for (const [name, declaration] of Object.entries(search.indexes ?? {})) {
				if (declaration.field !== undefined) {
					const field = t.spec.fields[declaration.field];
					if (
						field?.kind !== 'vector' ||
						field.dim !== declaration.dim ||
						field.metric !== declaration.metric
					)
						return yield* fail(
							`${t.model}: search index '${name}' must match its vector field '${declaration.field}'`
						);
					continue;
				}
				const column = yield* ident(index_column(name));
				const C = q(column);
				push({
					id: `column:${t.model}.${column}`,
					rank: 'column',
					table: t.model,
					deps: [column],
					derived: true,
					create: [`alter table ${T} add column ${C} vector(${declaration.dim})`],
					drop: `alter table ${T} drop column if exists ${C} cascade`
				});
				index('hnsw', `using hnsw (${C} vector_${declaration.metric}_ops)`, [column]);
			}
		}

		// declared identity and invariants
		const notNull = (cols: readonly string[]) => {
			for (const column of cols)
				push({
					id: `notNull:${t.model}.${column}`,
					rank: 'notNull',
					table: t.model,
					deps: [column],
					create: [`alter table ${T} alter column ${q(column)} set not null`],
					drop: `alter table ${T} alter column ${q(column)} drop not null`,
					violations: `select count(*)::int as n from ${T} where ${q(column)} is null`
				});
		};
		if (t.spec.natural !== undefined) {
			const cols = yield* colsOf(t.spec.natural);
			notNull(cols);
			constraint('key', `unique (${cols.map(q).join(', ')})`, cols, dupes(T, cols.map(q)), {
				model: t.model,
				kind: 'unique',
				fields: t.spec.natural
			});
		}
		for (const u of t.spec.unique ?? []) {
			const cols = yield* colsOf(u.fields);
			if (u.import_key === true) {
				if (u.where !== undefined)
					return yield* fail(
						`${t.model}: import_key '${u.name ?? u.fields.join(',')}' cannot be partial`
					);
				notNull(cols);
			}
			const meta: ConstraintMeta = {
				model: t.model,
				kind: 'unique',
				fields: u.fields,
				...(u.name === undefined ? {} : { rule: u.name })
			};
			const [first] = cols;
			if (first === undefined) return yield* fail(`${t.model}: a unique names no field`);
			if (u.where === undefined) {
				const nulls = cols.length > 1 ? ' nulls not distinct' : '';
				constraint(
					'uq',
					`unique${nulls} (${cols.map(q).join(', ')})${u.import_key === true ? '' : deferrable}`,
					cols,
					dupes(T, cols.map(q), cols.length > 1 ? undefined : `${q(first)} is not null`),
					meta
				);
			} else if (!workspace) {
				// a plain table's partial uniqueness is a unique index: never swapped mid-statement, and an arbiter
				index(
					'ux',
					`(${cols.map(q).join(', ')}) where ${yield* staticSql(u.where, t, q, true)}`,
					[...cols, ...whereDeps(u.where)],
					true
				);
			} else {
				// a partial UNIQUE index cannot be deferred; an EXCLUDE with `=` can
				const pred = yield* staticSql(u.where, t);
				const keys =
					cols.length > 1 ? yield* nullAsValue(cols, t) : cols.map((c) => `${q(c)} with =`);
				constraint(
					'ex',
					`exclude using btree (${keys.join(', ')}) where ${pred} deferrable initially immediate`,
					[...cols, ...whereDeps(u.where)],
					dupes(T, cols.map(q), cols.length > 1 ? pred : `${q(first)} is not null and ${pred}`),
					meta
				);
			}
		}
		for (const [rule, c] of Object.entries(t.spec.check ?? {})) {
			const { where: w, message } = check_of(c);
			check(yield* staticSql(w, t), whereDeps(w), {
				model: t.model,
				kind: 'check',
				fields: whereDeps(w),
				rule,
				...(message === undefined ? {} : { message })
			});
		}
		for (const o of t.spec.no_overlap ?? []) {
			const cols = yield* colsOf(o.key);
			const pred = o.where === undefined ? null : yield* staticSql(o.where, t);
			const alias = (a: string) => (c: string) => `${a}.${q(c)}`;
			const pairs = [
				...cols.map((c) => `a.${q(c)} is not distinct from b.${q(c)}`),
				`a.${q(o.period)} && b.${q(o.period)}`,
				...(o.where === undefined
					? []
					: [yield* staticSql(o.where, t, alias('a')), yield* staticSql(o.where, t, alias('b'))])
			];
			constraint(
				'ex',
				`exclude using gist (${[...(yield* nullAsValue(cols, t)), `${q(o.period)} with &&`].join(', ')})${pred === null ? '' : ` where ${pred}`} deferrable initially immediate`,
				[...cols, o.period, ...(o.where === undefined ? [] : whereDeps(o.where))],
				`select count(*)::int as n from ${T} a join ${T} b on (${keyNames.map((k) => `a.${q(k)}`).join(', ')}) < (${keyNames.map((k) => `b.${q(k)}`).join(', ')}) and ${pairs.join(' and ')}`,
				{
					model: t.model,
					kind: 'overlap',
					fields: [...o.key, o.period],
					...(o.name === undefined ? {} : { rule: o.name })
				}
			);
		}
		for (const i of t.spec.index ?? []) {
			const cols = yield* colsOf(typeof i === 'string' ? [i] : i);
			index('ix', `(${cols.map(q).join(', ')})`, cols);
		}
		for (const i of t.spec.indexes ?? []) {
			const on = yield* Effect.forEach(i.on, (x) =>
				typeof x === 'object' && 'expr' in x
					? Effect.gen(function* () {
							const expr = yield* exprSql(x.expr, t, s.tz);
							return { deps: yield* exprDeps(x.expr, t), sql: `(${expr.sql})` };
						})
					: Effect.map(colsOf([typeof x === 'string' ? x : x.lower]), ([c]) =>
							typeof x === 'string'
								? { deps: [x], sql: q(c ?? x) }
								: { deps: [x.lower], sql: `lower(${q(c ?? x.lower)})` }
						)
			);
			const wh = i.where === undefined ? '' : ` where ${yield* staticSql(i.where, t, q, true)}`;
			index(
				i.unique === true ? 'ux' : 'ix',
				`(${on.map((x) => x.sql).join(', ')})${wh}`,
				[...on.flatMap((x) => x.deps), ...(i.where === undefined ? [] : whereDeps(i.where))],
				i.unique === true
			);
		}
		for (const p of t.spec.paths ?? []) {
			const col = t.cols.get(p.field);
			if (col?.type !== 'jsonb')
				return yield* fail(`${t.model}: a path index reads a json field, not '${p.field}'`);
			if ('gin' in p) index('gin', `using gin (${q(p.field)} jsonb_path_ops)`, [p.field]);
			else
				index(
					'px',
					`((${yield* path_text(t.spec.fields[p.field], q(p.field), p.path, `${t.model}.${p.field}`)}))`,
					[p.field]
				);
		}
	}

	// relations: FK columns, FKs (checked at end of statement), an index each, the polymorphic CHECK
	for (const r of rels) {
		if (!all.has(r.model))
			return yield* fail(`relation '${r.key}' names unknown table '${r.model}'`);
		const T = q(r.model);
		for (const [i, c] of r.cols.entries()) {
			const target = r.to[i] ?? '';
			const key = yield* fkType(s, target, r.key);
			push({
				id: `column:${r.model}.${c}`,
				rank: 'column',
				table: r.model,
				deps: [c],
				stored: true,
				create: [`alter table ${T} add column ${q(c)} ${key.type}`],
				drop: `alter table ${T} drop column if exists ${q(c)} cascade`
			});
			const action = r.spec.on_delete ?? (r.spec.owned === true ? 'cascade' : 'restrict');
			const on_delete = ` on delete ${action === 'set_null' ? 'set null' : action} on update restrict`;
			const def = `foreign key (${q(c)}) references ${q(target)} (${q(key.name)})${on_delete}`;
			const name = cname(r.model, 'fk', def);
			push({
				id: `fk:${r.model}.${name}`,
				rank: 'fk',
				table: r.model,
				deps: [c],
				meta: { name, model: r.model, kind: 'fk', fields: [r.field] },
				create: [`alter table ${T} add constraint ${q(name)} ${def}`],
				drop: `alter table ${T} drop constraint if exists ${q(name)}`,
				violations: `select count(*)::int as n from ${T} c where c.${q(c)} is not null and not exists (select 1 from ${q(target)} p where p.${q(key.name)} = c.${q(c)})`
			});
			const ix = cname(r.model, 'ix', `(${q(c)})`);
			push({
				id: `index:${r.model}.${ix}`,
				rank: 'index',
				table: r.model,
				deps: [c],
				create: [`create index ${q(ix)} on ${T} (${q(c)})`],
				drop: `drop index if exists ${q(ix)}`
			});
		}
		if (r.cols.length === 1 && r.spec.optional !== true)
			push({
				id: `notNull:${r.model}.${r.field}`,
				rank: 'notNull',
				table: r.model,
				deps: [r.field],
				create: [`alter table ${T} alter column ${q(r.field)} set not null`],
				drop: `alter table ${T} alter column ${q(r.field)} drop not null`,
				violations: `select count(*)::int as n from ${T} where ${q(r.field)} is null`
			});
		if (r.cols.length > 1) {
			const expr = `num_nonnulls(${r.cols.map(q).join(', ')}) ${r.spec.optional === true ? '<=' : '='} 1`;
			const name = cname(r.model, 'ck', expr);
			push({
				id: `constraint:${r.model}.${name}`,
				rank: 'constraint',
				table: r.model,
				deps: r.cols,
				meta: { name, model: r.model, kind: 'check', fields: [r.field] },
				create: [`alter table ${T} add constraint ${q(name)} check (${expr})`],
				drop: `alter table ${T} drop constraint if exists ${q(name)}`,
				violations: `select count(*)::int as n from ${T} where (${expr}) is false`
			});
		}
	}
	// many-to-many: the join table's pair is unique, and indexed the other way round for the inverse walk
	for (const t of Object.values(s.tables))
		for (const m of Object.values(t.through ?? {})) {
			const T = q(m.table);
			const [a, b] = [q(m.from), q(m.to)];
			const ux = cname(m.table, 'ux', `(${a}, ${b})`);
			push({
				id: `index:${m.table}.${ux}`,
				rank: 'index',
				table: m.table,
				deps: [m.from, m.to],
				create: [`create unique index ${q(ux)} on ${T} (${a}, ${b})`],
				drop: `drop index if exists ${q(ux)}`
			});
			const back = cname(m.table, 'ix', `(${b}, ${a})`);
			push({
				id: `index:${m.table}.${back}`,
				rank: 'index',
				table: m.table,
				deps: [m.from, m.to],
				create: [`create index ${q(back)} on ${T} (${b}, ${a})`],
				drop: `drop index if exists ${q(back)}`
			});
		}
	if (out.some((o) => o.create.some((c) => c.includes('fus_minor_units('))))
		push({
			id: 'function:fus_minor_units',
			rank: 'function',
			table: '',
			deps: [],
			create: [MINOR_FN],
			drop: null
		});
	for (const o of extra) push(o);
	return out;
});

/** A json value's text at `path` (`#>> '{a,b}'`), cast to the kind the field's shape declares there. */
const path_text = Effect.fn('Store.path_text')(function* (
	field: FieldSpec | undefined,
	column: string,
	path: readonly string[],
	at: string
) {
	let k: FieldSpec | undefined = field;
	for (const step of path) {
		k = k?.kind === 'json' ? k.shape : k;
		k = k?.kind === 'object' ? (k.fields[step] ?? k.rest) : k?.kind === 'record' ? k.of : undefined;
		if (k === undefined)
			return yield* fail(`${at}: '${path.join('.')}' is no scalar path of its shape`);
	}
	const type = k === undefined ? undefined : col_type(k);
	if (k === undefined || type === undefined || type === 'jsonb')
		return yield* fail(`${at}: '${path.join('.')}' ends at no scalar`);
	const text = `${column} #>> ${json_path(path)}`;
	return type === 'text' ? `(${text})` : `(${text})::${type}`;
});

/** Composite identity treats null as a value: `coalesce(x, <sentinel>)` plus `x is null`, exact for any sentinel. */
const nullAsValue = (cols: readonly string[], t: Table): Fx<string[]> =>
	Effect.map(
		Effect.forEach(cols, (c) => {
			const col = t.cols.get(c);
			if (col === undefined) return fail(`${t.model}: unknown column '${c}'`);
			if (!col.optional) return Effect.succeed([`${q(c)} with =`]);
			const sentinel =
				col.type === 'boolean'
					? 'false'
					: col.type === 'uuid'
						? `'00000000-0000-0000-0000-000000000000'::uuid`
						: ['int', 'bigint', 'numeric', 'double precision'].includes(col.type)
							? '0'
							: ['date', 'timestamptz'].includes(col.type)
								? `'-infinity'::${col.type}`
								: `''::${col.type}`;
			return Effect.succeed([
				`(coalesce(${q(c)}, ${sentinel})) with =`,
				`(${q(c)} is null) with =`
			]);
		}),
		(xs) => xs.flat()
	);
/** Rows beyond the first of each duplicate group (`group by` treats nulls as equal, as NULLS NOT DISTINCT does). */
const dupes = (T: string, cols: readonly string[], where?: string) =>
	`select coalesce(sum(n - 1), 0)::int as n from (select count(*) as n from ${T}${where === undefined ? '' : ` where ${where}`} group by ${cols.join(', ')} having count(*) > 1) d`;
function whereDeps(w: object): string[] {
	const record: Readonly<Record<string, unknown>> = { ...w };
	return Object.entries(record).flatMap(([key, value]) =>
		key === 'and' || key === 'or'
			? ReadonlyArray.isArray(value)
				? value.flatMap((part) => (Predicate.isObject(part) ? whereDeps(part) : []))
				: []
			: key === 'not'
				? Predicate.isObject(value)
					? whereDeps(value)
					: []
				: [key]
	);
}
/** The fields an expression reads, through computed fields. */
const exprDeps = (e: Expr, t: Table): Fx<string[]> => {
	const seen = new Set<string>();
	const visit = (x: Expr, depth: number): Fx<string[]> => {
		if (typeof x !== 'object') return Effect.succeed([]);
		if (depth > 32) return fail(`${t.model}: a computed expression refers to itself`);
		if ('field' in x) {
			const computed = t.spec.computed?.[x.field];
			if (computed === undefined || seen.has(x.field)) return Effect.succeed([x.field]);
			seen.add(x.field);
			return visit(computed.expr, depth + 1);
		}
		return Effect.map(
			Effect.forEach(children(x), (c) => visit(c, depth + 1)),
			(xs) => xs.flat()
		);
	};
	return visit(e, 0);
};
/** An operator node's operands. */
function children(
	e: Exclude<Expr, number | string | boolean | { readonly field: string }>
): readonly Expr[] {
	if ('round' in e) return [e.round[0]];
	if ('pad' in e) return [e.pad[0]];
	if ('start_of' in e) return [e.start_of[0]];
	if ('regex_replace' in e) return [e.regex_replace[0]];
	if ('json_text' in e) return [e.json_text[0]];
	if ('json_length' in e) return [e.json_length];
	if ('text' in e) return [e.text];
	if ('lower' in e) return [e.lower];
	if ('upper' in e) return [e.upper];
	if ('trim' in e) return [e.trim];
	if ('not' in e) return [e.not];
	if ('plus' in e) return e.plus;
	if ('minus' in e) return e.minus;
	if ('times' in e) return e.times;
	if ('div' in e) return e.div;
	if ('concat' in e) return e.concat;
	if ('plus_days' in e) return e.plus_days;
	if ('substring' in e) return e.substring;
	if ('eq' in e) return e.eq;
	if ('ne' in e) return e.ne;
	if ('gt' in e) return e.gt;
	if ('gte' in e) return e.gte;
	if ('lt' in e) return e.lt;
	if ('lte' in e) return e.lte;
	if ('and' in e) return e.and;
	if ('or' in e) return e.or;
	if ('when' in e) return e.when;
	return e.coalesce;
}

/** The CHECK a kind implies: formats, bounds, membership, minor units, valid periods, point range. */
const kindCheck = (
	C: string,
	k: FieldSpec,
	wsCurrency: string | null,
	t: Table
): Fx<string | null> => {
	if (col_type(k) === 'jsonb')
		return Effect.succeed(
			`(${C} is null or store_json_valid(${C}, ${lit(canonical(k))}::jsonb) is true)`
		);
	if (k.many === true && k.kind !== 'text' && k.kind !== 'enum')
		return Effect.succeed(
			`jsonb_typeof(${C}) = 'array'${k.kind === 'file' ? ` and jsonb_array_length(${C}) <= 20` : ''}`
		);
	const parts: string[] = [];
	switch (k.kind) {
		case 'text':
			if (k.many === true) {
				const invalid = ['@.type() != "string"'];
				if (k.max !== undefined && Number.isFinite(k.max)) {
					const overflow = Math.floor(k.max) + 1;
					// PostgreSQL bounds each regex repetition at 255; fixed groups retain larger text limits.
					const repeat = (n: number): string =>
						n <= 255
							? `.{${n}}`
							: `(?:${repeat(Math.floor(n / 255))}){255}${n % 255 === 0 ? '' : `.{${n % 255}}`}`;
					invalid.push(
						overflow <= 0
							? '@.type() == "string"'
							: `@ like_regex ${canonical(`^${repeat(overflow)}`)} flag "s"`
					);
				}
				const formats: Record<string, string> = {
					email: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
					phone: '^\\+?[0-9][0-9 ()\\-.]{2,}$',
					url: '^https?://\\S+$',
					zone: '^[A-Za-z_]+(/[A-Za-z0-9_+\\-]+)*$'
				};
				const format = k.format === undefined ? undefined : formats[k.format];
				if (format !== undefined) invalid.push(`!(@ like_regex ${canonical(format)})`);
				parts.push(
					`not jsonb_path_exists(to_jsonb(${C}), ${lit(`strict $[*] ? (${invalid.join(' || ')})`)})`
				);
				break;
			}
			if (k.max !== undefined) parts.push(`char_length(${C}) <= ${k.max}`);
			if (k.format === 'email') parts.push(`${C} ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$'`);
			if (k.format === 'phone') parts.push(`${C} ~ '^\\+?[0-9][0-9 ()\\-.]{2,}$'`);
			if (k.format === 'url') parts.push(`${C} ~ '^https?://\\S+$'`);
			if (k.format === 'zone') parts.push(`${C} ~ '^[A-Za-z_]+(/[A-Za-z0-9_+\\-]+)*$'`);
			break;
		case 'int':
		case 'decimal':
			if (k.kind === 'decimal')
				parts.push(`${C} not in ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)`);
			if (k.kind === 'decimal') parts.push(`round(${C}, ${k.scale}) = ${C}`);
			if (k.kind === 'decimal' && k.precision !== undefined)
				parts.push(`abs(${C}) < 1e${k.precision - k.scale}`);
			if (k.min !== undefined) parts.push(`${C} >= ${k.min}`);
			if (k.max !== undefined) parts.push(`${C} <= ${k.max}`);
			break;
		case 'number':
			parts.push(
				`${C} not in ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision)`
			);
			if (k.min !== undefined) parts.push(`${C} >= ${k.min}`);
			if (k.max !== undefined) parts.push(`${C} <= ${k.max}`);
			break;
		case 'money': {
			parts.push(`${C} not in ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)`);
			// a declared scale (a unit price) replaces the minor-unit check
			if (k.scale !== undefined) {
				parts.push(`round(${C}, ${k.scale}) = ${C}`);
				break;
			}
			const cur = k.currency ?? wsCurrency;
			if (cur === null) break;
			if (/^[A-Z]{3}$/.test(cur)) parts.push(`round(${C}, ${minorUnits(cur)}) = ${C}`);
			else if (t.cols.has(cur)) parts.push(`round(${C}, fus_minor_units(${q(cur)})) = ${C}`);
			else return fail(`${t.model}: money currency '${cur}' is neither a code nor a field`);
			break;
		}
		case 'currency':
			parts.push(`${C} ~ '^[A-Z]{3}$'`);
			break;
		case 'date':
		case 'instant':
			parts.push(`isfinite(${C})`);
			break;
		case 'time':
			parts.push(`${C} < time '24:00'`);
			break;
		case 'period':
			parts.push(`not isempty(${C}) and not lower_inf(${C})`);
			break;
		case 'enum':
			if (k.many === true)
				parts.push(`not jsonb_path_exists(to_jsonb(${C}), 'strict $[*] ? (@.type() != "string")')`);
			parts.push(
				k.many === true
					? `${C} <@ array[${k.values.map(lit).join(', ')}]::text[]`
					: `${C} in (${k.values.map(lit).join(', ')})`
			);
			break;
		case 'state':
			parts.push(`${C} in (${Object.keys(k.states).sort().map(lit).join(', ')})`);
			break;
		case 'seq':
			if (k.pattern === undefined) parts.push(`${C} >= 1`);
			break;
		case 'object':
			parts.push(`jsonb_typeof(${C}) = 'object'`);
			break;
		case 'file':
			parts.push(
				k.many === true
					? `jsonb_typeof(${C}) = 'array' and jsonb_array_length(${C}) <= 20`
					: `jsonb_typeof(${C}) = 'object'`
			);
			break;
		case 'point':
			parts.push(`${C}[1] between -90 and 90 and ${C}[0] between -180 and 180`);
			break;
		default:
			break;
	}
	return Effect.succeed(parts.length === 0 ? null : parts.join(' and '));
};

/** A new roll-up column's values from its children (the backfill class). */
const rollupBackfill = Effect.fnUntraced(function* (
	t: Table,
	name: string,
	k: Extract<FieldSpec, { kind: 'sum' | 'count' }>,
	rels: readonly Rel[],
	all: Map<string, Table>
) {
	const [inverse = '', field] = k.of.split('.');
	const r = rels.find((x) => x.to.includes(t.model) && (x.spec.inverse ?? x.model) === inverse);
	if (r === undefined)
		return yield* fail(
			`${t.model}.${name}: no relationship to ${t.model} has the inverse '${inverse}'`
		);
	const child = all.get(r.model);
	const fk = r.cols[r.to.indexOf(t.model)];
	if (child === undefined || fk === undefined)
		return yield* fail(`${r.model}: missing rollup child`);
	const where =
		k.where === undefined ? '' : ` and ${yield* staticSql(k.where, child, (c) => `c.${q(c)}`)}`;
	if (k.kind === 'sum' && field === undefined)
		return yield* fail(`${t.model}.${name}: a sum names '<inverse>.<field>'`);
	const agg = k.kind === 'count' ? 'count(*)::int' : `coalesce(sum(c.${q(field ?? '')}), 0)`;
	const o: SchemaObject = {
		id: `backfill:${t.model}.${name}`,
		rank: 'backfill',
		table: t.model,
		deps: [name],
		derived: true,
		drop: null,
		create: [
			`update ${q(t.model)} p set ${q(name)} = (select ${agg} from ${q(r.model)} c where c.${q(fk)} = p.id${where})`
		]
	};
	return o;
});

/**
 * A pure SQL wrapper keeps CEL subqueries legal inside a generated column; its versioned name rebuilds stored values on
 * edits, and `create or replace` lets a Fuselage release's runtime-functions migration re-plan an unchanged label. A
 * label across a relation (`follows`) reads each record it follows by its key, as an unscoped read does, and is no label
 * where one is missing; it reads other tables, so it is kept in a column the database writes, never generated.
 */
const record_labelObjects = Effect.fnUntraced(function* (
	t: Table,
	tz: string,
	all: ReadonlyMap<string, Table>
) {
	if (t.spec.record_label === undefined) return undefined;
	const program = label_expression(t.spec.record_label);
	if ('error' in program) return yield* fail(`${t.model}.record_label: ${program.error}`);
	const dependencies: string[] = [];
	/** Each relation the label follows: its column, the record's table and key, and the fields read there. */
	const follows = new Map<string, { fk: string; table: Table; key: string; fields: Set<string> }>();
	for (const path of program.paths) {
		const [field = path, next] = path.split('.');
		// A to-one label resolves under the query's related layer when read; its search text reads the record itself.
		const related = t.spec.fields[field];
		if (next !== undefined && related?.kind === 'ref') {
			if (related.many === true)
				return yield* fail(`${t.model}.record_label: '${path}' must follow a to-one relation`);
			const [to] = typeof related.to === 'string' ? [related.to] : related.to;
			if ((typeof related.to !== 'string' && related.to.length !== 1) || to === undefined)
				return yield* fail(`${t.model}.record_label: '${path}' must name one target`);
			const table = all.get(to);
			const [fk] = t.fieldCols.get(field) ?? [];
			if (table === undefined || fk === undefined)
				return yield* fail(`${t.model}.record_label: '${path}' follows no table`);
			if (!table.cols.has(next))
				return yield* fail(`${t.model}.record_label: unknown field '${path}'`);
			const [key] = yield* keyOf(table.spec);
			const hop = follows.get(field) ?? {
				fk,
				table,
				key: key?.name ?? 'id',
				fields: new Set<string>()
			};
			hop.fields.add(next);
			follows.set(field, hop);
			dependencies.push(fk);
			continue;
		}
		const computed = t.spec.computed?.[field];
		if (computed !== undefined) dependencies.push(...(yield* exprDeps(computed.expr, t)));
		else if (t.cols.has(field)) dependencies.push(...(t.fieldCols.get(field) ?? [field]));
		else return yield* fail(`${t.model}.record_label: unknown field '${field}'`);
	}
	// a reference the label also names itself (`record.title != null`) is its key, one of the row's own values
	const roots = [...new Set(program.paths.map((path) => path.split('.')[0] ?? path))].filter(
		(f) => !follows.has(f) || program.paths.includes(f)
	);
	const deps = [...new Set(dependencies)].sort();
	const args = deps.map((field, index) => `$${index + 1} AS ${q(field)}`);
	const types = deps.map((field) => t.cols.get(field)?.type ?? 'text');
	/** A value as the label reads it: an exact decimal as its text, every other field in its wire form. */
	const encoded = (table: Table, field: string, value: string, alias: string) => {
		const column = table.cols.get(field);
		const info =
			table.catalog.models.get(table.model)?.fields.get(field) ??
			field_info(field, { kind: 'text' }, { pg: column?.type ?? 'text' });
		return column?.type === 'numeric' ? `to_jsonb((${value})::text)` : wire(info, value, alias);
	};
	const values = yield* Effect.forEach(roots, (field) =>
		Effect.gen(function* () {
			const computed = t.spec.computed?.[field];
			if (!t.cols.has(field))
				return yield* fail(`${t.model}.record_label: unknown field '${field}'`);
			const value = computed === undefined ? q(field) : (yield* exprSql(computed.expr, t, tz)).sql;
			return `${lit(field)}, ${encoded(t, field, value, 'label_inputs')}`;
		})
	);
	const hops = [...follows].map(([field, hop], i) => ({ field, hop, as: `r${i}` }));
	const related = hops.map(
		({ hop, as }) =>
			`, (SELECT jsonb_build_object(${[...hop.fields]
				.sort()
				.map((f) => `${lit(f)}, ${encoded(hop.table, f, `x.${q(f)}`, 'x')}`)
				.join(
					', '
				)}) FROM ${q(hop.table.model)} x WHERE x.${q(hop.key)} = label_inputs.${q(hop.fk)}) AS ${as}`
	);
	const input = `SELECT jsonb_build_object(${values.join(', ')}) AS j${related.join('')} FROM (SELECT ${args.length === 0 ? '1 AS unused' : args.join(', ')}) label_inputs`;
	const read = (path: string) => {
		const [field = path, ...tail] = path.split('.');
		const hop = hops.find((h) => h.field === field);
		return hop === undefined || tail.length === 0
			? `(label_row.j #> ARRAY[${path.split('.').map(lit).join(', ')}])`
			: `(label_row.${hop.as} #> ARRAY[${tail.map(lit).join(', ')}])`;
	};
	const expression = program.sql(read, true);
	// a label across a record that is missing is no label, as a read has it; an optional reference may be empty: null
	const present = hops.map(({ hop, as }) =>
		t.cols.get(hop.fk)?.optional === true
			? `($${deps.indexOf(hop.fk) + 1} IS NULL OR label_row.${as} IS NOT NULL)`
			: `label_row.${as} IS NOT NULL`
	);
	const guarded =
		present.length === 0
			? expression
			: `(CASE WHEN ${present.join(' AND ')} THEN ${expression} END)`;
	const body = label_text_sql(guarded, `(${input}) label_row`, true);
	const name = `fus_record_label_${t.model.slice(0, 22)}_${hash8(canonical([body, types]))}`;
	let delimiter = '$record_label$';
	while (body.includes(delimiter)) delimiter = `${delimiter.slice(0, -1)}_$`;
	const definition: SchemaObject = {
		id: `function:${name}`,
		rank: 'function',
		table: t.model,
		deps,
		create: [
			// one reading other tables is PL/pgSQL, whose body is not bound to them before they exist
			hops.length === 0
				? `create or replace function ${q(name)}(${types.join(', ')}) returns text language sql immutable parallel safe set timezone = 'UTC' as ${delimiter}${body}${delimiter}`
				: `create or replace function ${q(name)}(${types.join(', ')}) returns text language plpgsql stable parallel safe set timezone = 'UTC' as ${delimiter} begin return (${body}); end ${delimiter}`
		],
		drop: `drop function if exists ${q(name)}(${types.join(', ')}) cascade`
	};
	return {
		function: definition,
		name,
		deps,
		call: `${q(name)}(${deps.map(q).join(', ')})`,
		follows: hops.map(({ hop }) => ({
			fk: hop.fk,
			table: hop.table.model,
			key: hop.key,
			columns: [...hop.fields].sort()
		}))
	};
});

/** Constraint name → its declaration, for a writer's SQLSTATE map. */
export const constraint_index = Effect.fn('Store.constraint_index')(function* (s: SchemaSpec) {
	const objects = yield* schema_objects(s);
	const indexed = new Map(
		objects.flatMap((object) =>
			object.meta === undefined ? [] : [[object.meta.name, object.meta] as const]
		)
	);
	for (const [table, spec] of Object.entries(s.tables))
		for (const rule of Object.keys(spec.locks ?? {})) {
			const name = cname(table, 'lock', rule);
			indexed.set(name, { name, model: table, kind: 'locked', fields: [], rule });
		}
	return indexed;
});
