// What the query compiler knows of a schema: per model (table), its columns by kind and its relations; per model,
// its read exposure (a plain schema exposes each table whole). Built once per schema from pure data; browser-safe.
//
// Physical naming, shared with the DDL: a model's table is its name, a field's column is its name, a relation's FK
// column is its field name, and each arm of a polymorphic relation is its own column `<fk>__<arm>`. A `period` is a
// `daterange` (`[from, to+1)`) or `tstzrange`; a `point` is a Postgres `point` (x = lng, y = lat); a list field is
// `text[]`; the lexical search document is the generated `fus_search` tsvector ('simple').
import { Effect, Schema } from 'effect';
import * as ReadonlyArray from 'effect/Array';
import { StoreError } from './errors.ts';
import { label_expression } from './lang/label.ts';

export type StateSpec = {
	readonly initial: string;
	readonly states: {
		readonly [name: string]: {
			readonly to?: readonly string[];
			readonly stamp?: string;
		};
	};
};
type FieldProvenance =
	| { readonly computed?: never; readonly derived?: never }
	| { readonly computed: true; readonly derived?: never }
	| { readonly derived: true; readonly computed?: never };
type FieldBase = {
	readonly name: string;
	readonly column: string;
	readonly pg: string;
} & FieldProvenance;
type TextFormat =
	| { readonly email: true; readonly phone?: never; readonly policy?: never }
	| { readonly phone: true; readonly email?: never; readonly policy?: never }
	| { readonly policy: true; readonly email?: never; readonly phone?: never }
	| { readonly email?: never; readonly phone?: never; readonly policy?: never };
type FieldKindInfo =
	| ({
			readonly kind: 'text';
			readonly many?: true;
			/** Its translations are kept in `fus_i18n`. */
			readonly translate?: true;
			readonly of?: string;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly arms?: never;
			readonly shape?: never;
	  } & TextFormat)
	| {
			readonly kind: 'enum';
			readonly many?: true;
			readonly values?: readonly string[];
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly state?: never;
			readonly of?: never;
			readonly arms?: never;
			readonly shape?: never;
	  }
	| {
			readonly kind: 'state';
			readonly values?: readonly string[];
			/** A standalone writer enforces these state transitions and entry stamps over the stored pre-image. */
			readonly state?: StateSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly of?: never;
			readonly arms?: never;
			readonly shape?: never;
	  }
	| {
			readonly kind: 'period';
			readonly period_of: 'date' | 'instant';
			readonly shape?: KindSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
			readonly arms?: never;
	  }
	| {
			readonly kind: 'vector';
			readonly metric: 'l2' | 'cosine' | 'ip';
			readonly dim?: number;
			readonly shape?: KindSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
			readonly arms?: never;
	  }
	| {
			readonly kind: 'id';
			readonly of?: string;
			readonly shape?: KindSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly arms?: never;
	  }
	| {
			readonly kind: 'ref';
			/** An exclusive arc: the arm models; its value is a `RecordRef`. */
			readonly arms: readonly string[];
			readonly shape?: never;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
	  }
	| {
			readonly kind: 'ref';
			/** An inline value's declared shape (`many: true` ref list). */
			readonly shape?: KindSpec;
			readonly arms?: never;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
	  }
	// fuselage-check:allow flat-optional-bag -- discriminated union arm using optional never exclusions for strict variant separation
	| {
			readonly kind: 'json' | 'object' | 'record' | 'union';
			/** An inline value's declared shape (`json`, `list`, `object`, `record`): what its path predicates walk. */
			readonly shape: KindSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
			readonly arms?: never;
	  }
	// fuselage-check:allow flat-optional-bag -- discriminated union arm using optional never exclusions for strict variant separation
	| {
			readonly kind:
				| 'int'
				| 'count'
				| 'number'
				| 'decimal'
				| 'money'
				| 'sum'
				| 'currency'
				| 'bool'
				| 'date'
				| 'instant'
				| 'time'
				| 'file'
				| 'custom'
				| 'point';
			readonly shape?: KindSpec;
			readonly many?: never;
			readonly email?: never;
			readonly phone?: never;
			readonly policy?: never;
			readonly period_of?: never;
			readonly metric?: never;
			readonly dim?: never;
			readonly values?: never;
			readonly state?: never;
			readonly of?: never;
			readonly arms?: never;
	  };
export type FieldInfo = FieldBase & FieldKindInfo;
export type OneRel = { name: string; targets: readonly string[] };
/**
 * A many-relation: rows of `child` whose `column` holds this row's key, or with `through`, the rows of `child` a join
 * table pairs with this one (`through.from` holds this row's key, `through.to` the child's).
 */
export type ManyRel = {
	name: string;
	child: string;
	column: string;
	through?: { readonly table: string; readonly from: string; readonly to: string };
};
export type ModelInfo = {
	name: string;
	audit?: true;
	fields: ReadonlyMap<string, FieldInfo>;
	one: ReadonlyMap<string, OneRel>;
	many: ReadonlyMap<string, ManyRel>;
	/** The primary key's columns: `id`, or the declared key fields. */
	key: readonly string[];
	search: readonly string[];
	/** The text fields kept in every language of the workspace (`translate`): their translations are in `fus_i18n`. */
	translated: readonly string[];
	record_label?: {
		readonly expression: string;
		readonly paths: readonly string[];
		readonly fields: readonly string[];
		readonly stored: boolean;
	};
	/** A live polymorphic reference to another row's indexed identifier; never a copied label. */
	label_link?: LabelLink;
	/** `search.semantic`: the platform embedding `fus_embedding`, the model class that fills it, and its width. */
	semantic?: { model: string; dim: number; fields: readonly string[] };
	indexes: { readonly [name: string]: IndexInfo };
	/** Its write syncs, each by the `sys_outbox.sync` its deliveries carry. */
	syncs: { readonly [name: string]: string };
};
/** A polymorphic model/id link whose target supplies the current label and its existing text index. */
export type LabelLink = {
	readonly model: string;
	readonly record: string;
	readonly targets: readonly string[];
};
export type IndexInfo = {
	readonly dim: number;
	readonly metric: 'l2' | 'cosine' | 'ip';
	readonly field?: string | undefined;
	readonly candidates?: number | undefined;
	readonly rerank?: true | undefined;
};
/**
 * One read level: a root (`path` = `name`) or one of its declared layers (`'orders.party'`), with the model behind it, the
 * fields it exposes and the sub-layers declared under it (`'all'`: a plain schema's whole table, every relation).
 */
export type ExposureInfo = {
	name: string;
	path: string;
	model: ModelInfo;
	fields: 'all' | ReadonlySet<string>;
	relations: 'all' | ReadonlySet<string>;
};
/** One named query of a root: its root level and its layers by full path. */
export type QueryInfo = {
	readonly root: ExposureInfo;
	readonly layers: ReadonlyMap<string, ExposureInfo>;
};
export type Catalog = {
	models: ReadonlyMap<string, ModelInfo>;
	/** The read roots by model name, as their `default` query declares them. */
	exposures: ReadonlyMap<string, ExposureInfo>;
	/** Every declared layer below a root, by its full path, in the root's `default` query. */
	layers: ReadonlyMap<string, ExposureInfo>;
	/** Each root's named queries (never `default`). */
	queries: ReadonlyMap<string, ReadonlyMap<string, QueryInfo>>;
};

export const SEARCH_COLUMN = 'fus_search';
export const RECORD_LABEL_COLUMN = 'fus_record_label';
/** The hidden translations of a model's `translate` fields: `{ "<field>": { "of": "zh", "en": "…" } }`. */
export const I18N_COLUMN = 'fus_i18n';
/** The platform embedding `search.semantic` keeps, and the probe name that reads it. */
export const EMBEDDING_COLUMN = 'fus_embedding',
	SEMANTIC = '$semantic';
/** The hidden vector column maintained by a host's custom search index. */
export const index_column = (index: string): string => `$idx_${index}`;
/** The audit columns (`audit: true`), every write's revision first. */
const AUDIT_COLUMNS = ['revision', 'created_at', 'created_by', 'updated_at', 'updated_by'] as const;
/** The columns a reader always names: the key `id` and the audit columns. */
export const SYSTEM_COLUMNS = ['id', ...AUDIT_COLUMNS] as const;
export const SYSTEM_COLUMN_SET: ReadonlySet<string> = new Set(SYSTEM_COLUMNS);
type KindSpecBase = {
	readonly optional?: boolean;
	readonly many?: boolean;
};
/** A field kind literal as the catalog reads it: a table's `FieldSpec` and the browser exposure's alike. */
export type KindSpec = KindSpecBase &
	(
		| { readonly kind: 'text'; readonly format?: string; readonly translate?: true }
		| {
				readonly kind:
					| 'int'
					| 'number'
					| 'decimal'
					| 'money'
					| 'currency'
					| 'bool'
					| 'point'
					| 'date'
					| 'instant'
					| 'time'
					| 'file';
		  }
		| { readonly kind: 'period'; readonly of?: 'date' | 'instant' }
		| { readonly kind: 'enum'; readonly values?: readonly string[] }
		| {
				readonly kind: 'state';
				readonly initial?: string;
				readonly states?: {
					readonly [s: string]: {
						readonly to?: readonly string[];
						readonly stamp?: string;
					};
				};
				readonly values?: readonly string[];
		  }
		| { readonly kind: 'seq'; readonly pattern?: string }
		| { readonly kind: 'sum' | 'count' | 'custom' | 'id'; readonly of?: string }
		| { readonly kind: 'json'; readonly shape?: KindSpec }
		| { readonly kind: 'vector'; readonly dim?: number; readonly metric?: 'l2' | 'cosine' | 'ip' }
		| {
				readonly kind: 'ref';
				/** A ref's target, or several (polymorphic). */
				readonly to?: string | readonly string[];
				/** A ref's many side on each target. */
				readonly inverse?: string;
		  }
		| {
				readonly kind: 'object';
				readonly fields?: { readonly [name: string]: KindSpec };
				readonly rest?: KindSpec;
		  }
		| {
				readonly kind: 'union';
				readonly by: string;
				readonly arms: { readonly [arm: string]: { readonly [name: string]: KindSpec } };
				readonly of?: never;
		  }
		| {
				readonly kind: 'union';
				readonly of: readonly KindSpec[];
				readonly by?: never;
				readonly arms?: never;
		  }
		| { readonly kind: 'record'; readonly of: KindSpec }
	);
/** The exact projection the catalog consumes; other declaration metadata is intentionally not retained here. */
export const KindSpec: Schema.Codec<KindSpec> = /* @__PURE__ */ (() => {
	const Nested = Schema.suspend((): Schema.Codec<KindSpec> => KindSpec);
	const Strings = Schema.Array(Schema.String);
	const Bool = Schema.optionalKey(Schema.Boolean);
	const Str = Schema.optionalKey(Schema.String);
	const base = { optional: Bool, many: Bool };
	return Schema.Union([
		Schema.Struct({
			kind: Schema.Literal('text'),
			...base,
			format: Str,
			translate: Schema.optionalKey(Schema.Literal(true))
		}),
		Schema.Struct({
			kind: Schema.Literals([
				'int',
				'number',
				'decimal',
				'money',
				'currency',
				'bool',
				'point',
				'date',
				'instant',
				'time',
				'file'
			]),
			...base
		}),
		Schema.Struct({
			kind: Schema.Literal('period'),
			...base,
			of: Schema.optionalKey(Schema.Literals(['date', 'instant']))
		}),
		Schema.Struct({ kind: Schema.Literal('enum'), ...base, values: Schema.optionalKey(Strings) }),
		Schema.Struct({
			kind: Schema.Literal('state'),
			...base,
			initial: Str,
			states: Schema.optionalKey(
				Schema.Record(Schema.String, Schema.Struct({ to: Schema.optionalKey(Strings), stamp: Str }))
			),
			values: Schema.optionalKey(Strings)
		}),
		Schema.Struct({ kind: Schema.Literal('seq'), ...base, pattern: Str }),
		Schema.Struct({
			kind: Schema.Literals(['sum', 'count', 'custom', 'id']),
			...base,
			of: Str
		}),
		Schema.Struct({ kind: Schema.Literal('json'), ...base, shape: Schema.optionalKey(Nested) }),
		Schema.Struct({
			kind: Schema.Literal('vector'),
			...base,
			dim: Schema.optionalKey(Schema.Number),
			metric: Schema.optionalKey(Schema.Literals(['l2', 'cosine', 'ip']))
		}),
		Schema.Struct({
			kind: Schema.Literal('ref'),
			...base,
			to: Schema.optionalKey(Schema.Union([Schema.String, Strings])),
			inverse: Str
		}),
		Schema.Struct({
			kind: Schema.Literal('object'),
			...base,
			fields: Schema.optionalKey(Schema.Record(Schema.String, Nested)),
			rest: Schema.optionalKey(Nested)
		}),
		Schema.Struct({
			kind: Schema.Literal('union'),
			...base,
			by: Schema.String,
			arms: Schema.Record(Schema.String, Schema.Record(Schema.String, Nested))
		}),
		Schema.Struct({
			kind: Schema.Literal('union'),
			...base,
			of: Schema.Array(Nested)
		}),
		Schema.Struct({ kind: Schema.Literal('record'), ...base, of: Nested })
	]);
})();
/**
 * A computed field: the kind its expression answers (an `enum` with the words it may be), and `how`, the expression as its
 * author wrote it or as it compiled.
 */
export const computed_field = <How extends Schema.Struct.Fields>(how: How) =>
	Schema.Union([
		Schema.Struct({ kind: Schema.Literal('enum'), values: Schema.Array(Schema.String), ...how }),
		Schema.Struct({
			kind: Schema.Literals(['text', 'int', 'decimal', 'money', 'bool', 'date', 'instant']),
			scale: Schema.optionalKey(Schema.Number),
			...how
		})
	]);
/** What the catalog reads of a table: its fields and computed fields, its key and audit columns, and its search. */
const CatalogStrings = Schema.Array(Schema.String);
const CatalogIndex = Schema.Struct({
	dim: Schema.Number,
	metric: Schema.Literals(['l2', 'cosine', 'ip']),
	field: Schema.optional(Schema.String),
	candidates: Schema.optional(Schema.Number),
	rerank: Schema.optional(Schema.Literal(true))
});
/** What the catalog reads, independently of the rest of a native table declaration. */
export const CatalogTable = Schema.Struct({
	fields: Schema.Record(Schema.String, KindSpec),
	record_label: Schema.optional(Schema.String),
	label_link: Schema.optional(
		Schema.Struct({ model: Schema.String, record: Schema.String, targets: CatalogStrings })
	),
	computed: Schema.optional(Schema.Record(Schema.String, computed_field({}))),
	key: Schema.optional(
		Schema.Union([
			Schema.Literals(['uuid', 'text', 'identity']),
			Schema.NonEmptyArray(Schema.String)
		])
	),
	audit: Schema.optional(Schema.Literal(true)),
	through: Schema.optional(
		Schema.Record(
			Schema.String,
			Schema.Struct({ table: Schema.String, from: Schema.String, to: Schema.String })
		)
	),
	search: Schema.optional(
		Schema.Struct({
			text: Schema.optional(CatalogStrings),
			indexes: Schema.optional(Schema.Record(Schema.String, CatalogIndex)),
			semantic: Schema.optional(
				Schema.Struct({
					model: Schema.String,
					dim: Schema.Number,
					fields: Schema.optional(CatalogStrings)
				})
			)
		})
	),
	/** Its write syncs, each by the `sys_outbox.sync` its deliveries carry. */
	syncs: Schema.optional(Schema.Record(Schema.String, Schema.String))
});
export type CatalogTable = typeof CatalogTable.Type;
/** The data the catalog consumes of a schema; unrelated storage metadata remains with its owner. */
export const CatalogSchema = Schema.Struct({ tables: Schema.Record(Schema.String, CatalogTable) });
export type CatalogSchema = typeof CatalogSchema.Type;
/** What the catalog reads of a query: its layers by path (the root's key is its model's name). */
const LayerFields = Schema.Record(
	Schema.String,
	Schema.Struct({ fields: Schema.Union([Schema.Literal('all'), CatalogStrings]) })
);
type LayerFields = typeof LayerFields.Type;
/** A model's queries, each a layer map with the model name at its root. */
export const CatalogExposure = Schema.Struct({
	queries: Schema.StructWithRest(Schema.Struct({ default: LayerFields }), [
		Schema.Record(Schema.String, LayerFields)
	])
});
export type CatalogExposure = typeof CatalogExposure.Type;
/** The query a read names when it names none. */
export const DEFAULT_QUERY = 'default';

const PG: { readonly [kind: string]: string } = {
	text: 'text',
	enum: 'text',
	state: 'text',
	currency: 'text',
	int: 'int8',
	count: 'int8',
	number: 'float8',
	decimal: 'numeric',
	money: 'numeric',
	sum: 'numeric',
	bool: 'bool',
	date: 'date',
	instant: 'timestamptz',
	time: 'time',
	id: 'uuid',
	json: 'jsonb',
	object: 'jsonb',
	file: 'jsonb',
	custom: 'jsonb',
	point: 'point',
	vector: 'vector'
};

type FieldInfoOverrides = {
	readonly computed?: true;
	readonly of?: string;
	readonly pg?: string;
	readonly column?: string;
};
/** A field of kind `k` as the compilers read it: its column, Postgres type and options. */
export function field_info(name: string, k: KindSpec, extra: FieldInfoOverrides = {}): FieldInfo {
	const column = extra.column ?? name;
	const nativeMany = k.many === true && (k.kind === 'text' || k.kind === 'enum');
	const jsonMany = k.many === true && !nativeMany;
	const provenance: FieldProvenance =
		k.kind === 'seq' || k.kind === 'sum' || k.kind === 'count'
			? { derived: true }
			: extra.computed === true
				? { computed: true }
				: {};
	const base = (pg: string): FieldBase => ({ name, column, pg: extra.pg ?? pg, ...provenance });
	switch (k.kind) {
		case 'seq':
			return k.pattern === undefined
				? { ...base(jsonMany ? 'jsonb' : 'int8'), kind: 'int', ...(jsonMany ? { shape: k } : {}) }
				: {
						...base(k.many === true ? 'text[]' : 'text'),
						kind: 'text',
						...(k.many === true ? { many: true } : {})
					};
		case 'text': {
			const fmt: TextFormat =
				k.format === 'email'
					? { email: true }
					: k.format === 'phone'
						? { phone: true }
						: k.format === 'policy'
							? { policy: true }
							: {};
			return {
				...base(nativeMany ? 'text[]' : 'text'),
				kind: 'text',
				...(nativeMany ? { many: true } : {}),
				...(k.translate === true ? { translate: true } : {}),
				...(extra.of === undefined ? {} : { of: extra.of }),
				...fmt
			};
		}
		case 'enum':
			return {
				...base(nativeMany ? 'text[]' : 'text'),
				kind: 'enum',
				...(nativeMany ? { many: true } : {}),
				...(k.values === undefined ? {} : { values: k.values })
			};
		case 'state':
			return {
				...base('text'),
				kind: 'state',
				...(k.values !== undefined
					? { values: k.values }
					: k.states !== undefined
						? { values: Object.keys(k.states) }
						: {}),
				...(k.initial !== undefined && k.states !== undefined
					? { state: { initial: k.initial, states: k.states } }
					: {})
			};
		case 'period': {
			const period_of = k.of === 'date' ? 'date' : 'instant';
			return {
				...base(jsonMany ? 'jsonb' : period_of === 'date' ? 'daterange' : 'tstzrange'),
				kind: 'period',
				period_of,
				...(jsonMany ? { shape: k } : {})
			};
		}
		case 'vector':
			return {
				...base(jsonMany ? 'jsonb' : 'vector'),
				kind: 'vector',
				metric: k.metric ?? 'l2',
				...(k.dim === undefined ? {} : { dim: k.dim }),
				...(jsonMany ? { shape: k } : {})
			};
		case 'id': {
			const of = extra.of ?? k.of;
			return {
				...base(jsonMany ? 'jsonb' : 'uuid'),
				kind: 'id',
				...(of === undefined ? {} : { of }),
				...(jsonMany ? { shape: k } : {})
			};
		}
		case 'ref':
			return {
				...base(jsonMany ? 'jsonb' : 'text'),
				kind: 'ref',
				...(jsonMany ? { shape: k } : {})
			};
		case 'json':
		case 'object':
		case 'record':
		case 'union':
			return { ...base('jsonb'), kind: k.kind, shape: k };
		default:
			return {
				...base(jsonMany ? 'jsonb' : (PG[k.kind] ?? 'text')),
				kind: k.kind,
				...(jsonMany ? { shape: k } : {})
			};
	}
}

/** The Postgres type of a table's single key column, as an FK to it is typed. */
export const key_pg = (spec: CatalogTable | undefined): string => {
	const k = spec?.key;
	if (spec === undefined || k === 'text') return 'text';
	if (k === undefined || k === 'uuid') return 'uuid';
	if (k === 'identity') return 'int8';
	const f = spec.fields[k[0]];
	return f === undefined ? 'text' : field_info(k[0], f).pg;
};

/**
 * The query model of a schema. Pure: a `SchemaSpec` has every reference resolved, so a name here always names a table.
 * Without `exposures`, every table is exposed whole.
 */
export function catalog_of(
	schema: CatalogSchema,
	exposures?: { readonly [model: string]: CatalogExposure }
): Catalog {
	const specs = schema.tables;
	const fields = new Map<string, Map<string, FieldInfo>>();
	const one = new Map<string, Map<string, OneRel>>();
	const many = new Map<string, Map<string, ManyRel>>();
	for (const [name, spec] of Object.entries(specs)) {
		const f = new Map<string, FieldInfo>();
		// a declared key is fields of its own; else the key is an `id` column of the declared type
		if (!ReadonlyArray.isArray<CatalogTable['key']>(spec.key))
			f.set('id', field_info('id', { kind: 'id', of: name }, { pg: key_pg(spec) }));
		if (spec.audit === true)
			for (const s of AUDIT_COLUMNS)
				f.set(
					s,
					field_info(
						s,
						s === 'revision'
							? { kind: 'int' }
							: s.endsWith('_by')
								? { kind: 'text' }
								: { kind: 'instant' },
						s.endsWith('_by') ? { of: 'sys_user' } : {}
					)
				);
		for (const [n, k] of Object.entries(spec.fields))
			if (k.kind !== 'ref' || k.many === true) f.set(n, field_info(n, k));
		for (const [n, c] of Object.entries(spec.computed ?? {}))
			f.set(n, field_info(n, c, { computed: true }));
		fields.set(name, f);
		one.set(name, new Map());
		many.set(name, new Map());
	}
	for (const [from, spec] of Object.entries(specs))
		for (const [fk, rel] of Object.entries(spec.fields)) {
			if (rel.kind !== 'ref' || rel.many === true || rel.to === undefined) continue;
			const own = fields.get(from);
			if (own === undefined) continue;
			const targets = typeof rel.to === 'string' ? [rel.to] : [...rel.to];
			own.set(
				fk,
				targets.length > 1
					? { name: fk, kind: 'ref', column: fk, pg: 'uuid', arms: targets }
					: field_info(
							fk,
							targets[0] === undefined ? { kind: 'id' } : { kind: 'id', of: targets[0] },
							{ pg: key_pg(specs[targets[0] ?? '']) }
						)
			);
			if (targets.length > 1)
				for (const t of targets)
					own.set(
						`${fk}.${t}`,
						field_info(
							`${fk}.${t}`,
							{ kind: 'id', of: t },
							{ pg: key_pg(specs[t]), column: `${fk}__${t}` }
						)
					);
			one.get(from)?.set(fk, { name: fk, targets });
			if (rel.inverse !== undefined)
				for (const t of targets)
					many.get(t)?.set(rel.inverse, {
						name: rel.inverse,
						child: from,
						column: targets.length > 1 ? `${fk}__${t}` : fk
					});
		}
	for (const [from, spec] of Object.entries(specs))
		for (const [name, m] of Object.entries(spec.through ?? {})) {
			const toField = specs[m.table]?.fields[m.to];
			const target = toField?.kind === 'ref' ? toField.to : undefined;
			if (typeof target === 'string')
				many.get(from)?.set(name, { name, child: target, column: m.to, through: m });
		}
	const byName = new Map<string, ModelInfo>(
		[...fields].map(([name, f]) => {
			const spec = specs[name];
			const semantic = spec?.search?.semantic;
			const expression = spec?.record_label;
			let record_label: ModelInfo['record_label'];
			if (expression !== undefined) {
				const compiled = label_expression(expression);
				if ('error' in compiled)
					throw StoreError.of(
						'schema_invalid',
						'decode',
						`${name}.record_label: ${compiled.error}`
					);
				const paths = compiled.paths;
				const label_fields = [...new Set(paths.map((path) => path.split('.')[0] ?? path))];
				const stored = !paths.some(
					(path) => path.includes('.') && one.get(name)?.has(path.split('.')[0] ?? path)
				);
				record_label = { expression, paths, fields: label_fields, stored };
			}
			return [
				name,
				{
					name,
					...(spec?.audit === true ? { audit: true as const } : {}),
					fields: f,
					one: one.get(name) ?? new Map(),
					many: many.get(name) ?? new Map(),
					key: ReadonlyArray.isArray<CatalogTable['key']>(spec?.key) ? spec.key : ['id'],
					search: [
						...(spec?.search?.text ?? []),
						...(expression === undefined ? [] : [RECORD_LABEL_COLUMN])
					],
					translated: [...f.values()].flatMap((field) =>
						field.kind === 'text' && field.translate === true ? [field.name] : []
					),
					...(spec?.label_link === undefined ? {} : { label_link: spec.label_link }),
					...(record_label === undefined ? {} : { record_label }),
					indexes: spec?.search?.indexes ?? {},
					syncs: spec?.syncs ?? {},
					...(semantic === undefined
						? {}
						: {
								semantic: {
									model: semantic.model,
									dim: semantic.dim,
									fields: semantic.fields ?? []
								}
							})
				}
			];
		})
	);
	const exposed = new Map<string, ExposureInfo>(),
		layers = new Map<string, ExposureInfo>(),
		queries = new Map<string, Map<string, QueryInfo>>();
	if (exposures === undefined) {
		for (const [name, model] of byName)
			exposed.set(name, { name, path: name, model, fields: 'all', relations: 'all' });
		return { models: byName, exposures: exposed, layers, queries };
	}
	for (const [root, spec] of Object.entries(exposures)) {
		if (!byName.has(root)) continue;
		const { default: defaultQuery, ...named } = spec.queries;
		const declared = levels(byName, root, defaultQuery);
		if (declared === undefined)
			throw StoreError.of(
				'schema_invalid',
				'decode',
				`exposure '${root}' default query must declare its root layer '${root}'`
			);
		exposed.set(root, declared.root);
		for (const [path, info] of declared.layers) layers.set(path, info);
		for (const [name, read] of Object.entries(named)) {
			const query = levels(byName, root, read);
			if (query === undefined)
				throw StoreError.of(
					'schema_invalid',
					'decode',
					`exposure '${root}' query '${name}' must declare its root layer '${root}'`
				);
			queries.set(root, (queries.get(root) ?? new Map()).set(name, query));
		}
	}
	return { models: byName, exposures: exposed, layers, queries };
}
/** One layer map's levels: its root and each layer whose parent resolves, shortest path first. */
function levels(
	byName: ReadonlyMap<string, ModelInfo>,
	root: string,
	read: LayerFields
): QueryInfo | undefined {
	const out = new Map<string, ExposureInfo>();
	const declarations = Object.entries(read).sort(
		([a], [b]) => a.split('.').length - b.split('.').length
	);
	const paths = declarations.map(([path]) => path);
	// shortest first: a layer's model is its parent's relation target
	for (const [path, layer] of declarations) {
		const at = path.lastIndexOf('.');
		const parent = at < 0 ? undefined : out.get(path.slice(0, at));
		const rel = path.slice(at + 1);
		const name =
			at < 0
				? path
				: parent?.model.one.get(rel)?.targets.length === 1
					? parent.model.one.get(rel)?.targets[0]
					: parent?.model.many.get(rel)?.child;
		const model = name === undefined ? undefined : byName.get(name);
		if (model === undefined || name === undefined || (at < 0 && path !== root)) continue;
		const f = layer.fields;
		out.set(path, {
			name,
			path,
			model,
			fields: f === 'all' ? 'all' : new Set(f),
			relations: new Set(
				paths
					.filter((p) => p.includes('.') && p.slice(0, p.lastIndexOf('.')) === path)
					.map((p) => p.slice(p.lastIndexOf('.') + 1))
			)
		});
	}
	const top = out.get(root);
	if (top === undefined) return undefined;
	out.delete(root);
	return { root: top, layers: out };
}
const viewed = new WeakMap<Catalog, Map<string, Catalog>>();
/**
 * The catalog a read of `root`'s `query` compiles against: that query's root level and layers in place of the
 * `default` ones (every other root unchanged); a query `root` does not declare is `invalid`.
 */
export function catalog_for(
	cat: Catalog,
	root: string,
	query: string | undefined
): Effect.Effect<Catalog, StoreError> {
	if (query === undefined || query === DEFAULT_QUERY) return Effect.succeed(cat);
	const key = `${root}\u0000${query}`;
	const seen = viewed.get(cat)?.get(key);
	if (seen !== undefined) return Effect.succeed(seen);
	const info = cat.queries.get(root)?.get(query);
	if (info === undefined)
		return Effect.fail(
			StoreError.of(
				'invalid',
				'decode',
				`'${root}' declares no query '${query}'; it declares: ${[DEFAULT_QUERY, ...(cat.queries.get(root)?.keys() ?? [])].join(', ')}`
			)
		);
	const layers = new Map([...cat.layers].filter(([path]) => !path.startsWith(`${root}.`)));
	for (const [path, level] of info.layers) layers.set(path, level);
	const view: Catalog = {
		...cat,
		exposures: new Map(cat.exposures).set(root, info.root),
		layers
	};
	let views = viewed.get(cat);
	if (views === undefined) {
		views = new Map();
		viewed.set(cat, views);
	}
	views.set(key, view);
	return Effect.succeed(view);
}

/** Kinds that compare with each other through a `{ field }` operand (`Family` in `decl/where.ts`). */
export function family(f: FieldInfo): string {
	if (['int', 'decimal', 'money', 'sum', 'count', 'number'].includes(f.kind)) return 'num';
	if (['text', 'enum', 'state', 'currency'].includes(f.kind)) return 'text';
	return f.kind === 'id' ? `id:${f.of ?? ''}` : f.kind;
}

/** The model a read names; an unknown name is `invalid`. */
export const exposure_of = (
	cat: Catalog,
	name: string
): Effect.Effect<ExposureInfo, StoreError> => {
	const c = cat.exposures.get(name);
	return c === undefined
		? Effect.fail(StoreError.of('invalid', 'decode', `unknown model '${name}'`))
		: Effect.succeed(c);
};

/** Whether a reader may name `field` of model `c`: the key and audit columns always, else the read exposure. */
export function exposed_field(c: ExposureInfo, name: string): boolean {
	if (SYSTEM_COLUMN_SET.has(name)) return true;
	const base = name.includes('.') ? name.slice(0, name.indexOf('.')) : name;
	return c.fields === 'all' ? c.model.fields.has(base) : c.fields.has(base);
}
export function exposed_relation(c: ExposureInfo, rel: string): boolean {
	return c.relations === 'all'
		? c.model.one.has(rel) || c.model.many.has(rel)
		: c.relations.has(rel);
}
/** Kinds a list leaves out unless a read names them. */
export const HEAVY: ReadonlySet<string> = new Set(['json', 'custom', 'file']);
/** A scoped reader's default projection: a list leaves out `json`, `custom`, `file` values; a single record keeps them; no polymorphic arm pseudo-fields. */
export function default_fields(c: ExposureInfo, heavy = false): string[] {
	return [...c.model.fields.values()]
		.filter(
			(f) => !f.name.includes('.') && (heavy || !HEAVY.has(f.kind)) && exposed_field(c, f.name)
		)
		.map((f) => f.name);
}
/** What a named query's row carries at one level: the fields it declares (`'all'`: every one), always the key and the revision a write names. */
export function query_fields(c: ExposureInfo): string[] {
	const { fields } = c;
	if (fields === 'all') return default_fields(c, true);
	return [...c.model.fields.values()]
		.filter(
			(f) =>
				!f.name.includes('.') && (fields.has(f.name) || f.name === 'id' || f.name === 'revision')
		)
		.map((f) => f.name);
}
/** One root's named query as levels: its root under the model's own name, then each layer by path; `undefined` for a name the model does not declare. */
export function query_of(cat: Catalog, root: string, name: string): QueryInfo | undefined {
	if (name !== DEFAULT_QUERY) return cat.queries.get(root)?.get(name);
	const at = cat.exposures.get(root);
	return at === undefined
		? undefined
		: {
				root: at,
				layers: new Map([...cat.layers].filter(([path]) => path.startsWith(`${root}.`)))
			};
}
/** An unscoped default row: stored fields, computed (generated stored) fields and FKs plus the key and audit columns; no seq or roll-up. */
export function stored_fields(m: ModelInfo): string[] {
	return [...m.fields.values()]
		.filter((f) => !f.name.includes('.') && !f.derived)
		.map((f) => f.name);
}
