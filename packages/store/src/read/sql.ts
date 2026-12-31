// The read IR → one SQL statement per read, relations included, so a read at any depth is one statement and one row per
// root. A level with layers names its rows first (their keys and links), and each layer reads its rows for all of them
// at once, through the relationship's index, bounded per parent by its own order and limit: a layer is read once a
// statement, never once a row. A scoped read (`Scope`) is conjoined with the reader's row filters at every level of
// the query it reads; an unscoped read is not. Rows come back as one JSON text each (`j`), in wire form and in the
// form `jsonb` prints: written as text, never built as `jsonb` and printed again. The store never runs a statement:
// the caller executes it and parses its rows.
import { Array as EffectArray, Effect, Result, Schema } from 'effect';
import { KIND } from '../lang/kind.ts';
import { STORE_LIMITS } from '../limits.ts';
import { StoreError } from '../errors.ts';
import { CursorPayload } from '../cursor.ts';
import type { Json } from '../values.ts';
import type {
	Arg,
	Measures,
	Operand,
	Order,
	PageIR,
	Pred,
	ReadIR,
	RelSelectIR,
	SelectIR,
	Var
} from '../ir.ts';
import type { Catalog, ExposureInfo, FieldInfo } from '../catalog.ts';
import {
	EMBEDDING_COLUMN,
	I18N_COLUMN,
	SEARCH_COLUMN,
	RECORD_LABEL_COLUMN,
	SEMANTIC,
	exposure_of,
	default_fields,
	exposed_field,
	exposed_relation,
	field_info,
	index_column,
	stored_fields,
	catalog_for,
	DEFAULT_QUERY
} from '../catalog.ts';
import { argument_list, inline_leaf, UNSORTABLE } from '../decode.ts';
import { ELEMENT, OUTBOX_STATUS, SYNC_STATUS, type PathTest, type SyncStatus } from '../ir.ts';
import { comparable, inverted, json_path, period_end, period_test } from './values.ts';
import { label_expression, label_text_sql } from '../lang/label.ts';
import { literal as lit, q } from '../sql.ts';
import { UUID_PATTERN } from '../lang/kind.ts';
import {
	intersectScopePredicates,
	isScopeUnrestricted,
	normalizePredicate,
	resolveScopeArms,
	type ResolvedScope
} from './predicate.kernel.ts';
import {
	BOUNDS,
	CAP,
	COUNTED,
	FORCED,
	PAGE_RUNS,
	SET_RUNS,
	SET_WAYS,
	choosePage,
	chooseTest,
	cond_sql,
	fewRows,
	formula_sql,
	gatedHop,
	pinned,
	valueOf,
	within_sql,
	type Crossing,
	type PagePlan,
	type Way
} from './plan.kernel.ts';

/** One statement with positional parameters (`$1…`): its text is its shape, whatever its parameters are. */
export type Sql = { readonly text: string; readonly params: readonly Json[] };
type Fx<A> = Effect.Effect<A, StoreError>;
const invalid = (message: string) => Effect.fail(StoreError.of('invalid', 'decode', message));
const forbidden = (message: string) =>
	Effect.fail(StoreError.of('forbidden', 'admission', message));
/** `$similar`: how much farther than the nearest row a row may be and still be about the same thing (cosine distance). */
const SIMILAR_BAND = 0.1;
/** What stands for the first row past a read's byte budget; no stored row has a `$over` field. */
export const OVER = '$over';
/** The row after a counted read's rows (`ListRead.total`): `{"$total": n}`, every row the read matches. */
export const TOTAL = '$total';
/** `rows` followed by its total row, in the same statement: every row the read matches, counted `FROM …` or summed. */
const counted = (
	rows: string,
	total: { readonly from: string } | { readonly sum: readonly string[] } | null
) =>
	total === null
		? rows
		: 'from' in total
			? `${rows} UNION ALL SELECT '{"${TOTAL}": ' || count(*) || '}' AS j FROM ${total.from}`
			: `${rows} UNION ALL SELECT '{"${TOTAL}": ' || (${total.sum.join(' + ')}) || '}' AS j`;
const utf8 = new TextEncoder();
/** jsonb's own order of an object's keys: the shorter first, then bytewise. */
const keyOrder = (x: string, y: string): number => {
	const a = utf8.encode(x),
		b = utf8.encode(y);
	if (a.length !== b.length) return a.length - b.length;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
	return 0;
};
/** One member of a row: its key and the SQL of its value's JSON text (never null). */
type Member = readonly [key: string, text: string];
/**
 * An object as JSON text in `jsonb`'s own print form (`{"a": 1, "bb": [2, 3]}`): its keys in jsonb's order, a repeated
 * key's last value. Written as text, it is the text `jsonb` would print without building one.
 */
const object_text = (members: readonly Member[]): string => {
	const kept = new Map(members);
	const keys = [...kept.keys()].sort(keyOrder);
	return keys.length === 0
		? `'{}'`
		: `'{' || ${keys.map((k, i) => `${lit(`${i === 0 ? '' : ', '}${JSON.stringify(k)}: `)} || (${kept.get(k) ?? "'null'"})`).join(' || ')} || '}'`;
};
/**
 * The columns every write moves. They say that a record changed, not what: counted, an edit of a field nobody read would
 * be a change to the read.
 */
const TOUCHED: ReadonlySet<string> = new Set(['revision', 'updated_at', 'updated_by']);
/**
 * What rows of a read hold, as the text to digest: `rows`, a `jsonb` of its statement's row, without what every write
 * moves (`TOUCHED`), on the row and its joined rows alike. A read prints those after a tab (`item`), which JSON skips
 * and no value holds (a tab inside a string is escaped), so nothing else is taken for one.
 */
export const read_content = (rows: string) =>
	`regexp_replace(${rows}::text, '": \\\\t(\\\\"[^"]*"|[a-z0-9]+)', '', 'g')`;
/** The JSON text of a `jsonb` value, `null` for SQL null. */
const jsonText = (jsonb: string) => `coalesce((${jsonb})::text, 'null')`;
/** A list of JSON texts (`'[' … ']'`), in the order `by` gives; `[]` when there is none. */
const listText = (text: string, by: string) =>
	`'[' || string_agg(${text}, ', ' ORDER BY ${by}) || ']'`;
const NARROW = '$narrow';
/**
 * A page's two bounds (`BOUNDS`): a walked page's over the tables' planner statistics (no row is read for them), a
 * sorted page's the cap.
 */
const bounds = (
	order: Exclude<PagePlan['order'], 'groups'>,
	take: string,
	table: string,
	related: string
) => {
	const size = (name: string) =>
		`(SELECT reltuples::float8 FROM pg_class WHERE oid = to_regclass(${lit(q(name))}))`;
	const names = { take: `${take}::float8`, rows: 's.n', related: 's.p' };
	const { d, m } = BOUNDS[order];
	return order === 'sort'
		? `SELECT ${formula_sql(d, names)}::int8 AS d, ${formula_sql(m, names)}::int8 AS m`
		: `SELECT ${formula_sql(d, names)} AS d, ${formula_sql(m, names)} AS m FROM (SELECT ${size(table)} AS n, ${size(related)} AS p) s`;
};
/**
 * The byte budget, kept by the database: rows leave in their order while the row text before them fits `bytes`; the
 * first row that does not becomes `{"$over": true}` and nothing follows it. A read never brings more than its budget
 * into the caller's heap, whatever its rows weigh. `OFFSET 0` fences each level, so the planner never inlines a row's
 * JSON into the size and the running sum: each row is built and measured once.
 */
export const budgeted = (rows: string, bytes: number) =>
	`SELECT CASE WHEN w."$b" > ${bytes} THEN '{"${OVER}": true}' ELSE w.j END AS j FROM (SELECT v.j, v.n, sum(v.n) OVER (ROWS UNBOUNDED PRECEDING) AS "$b" FROM (SELECT u.j, octet_length(u.j) AS n FROM (${rows} OFFSET 0) u OFFSET 0) v) w WHERE w."$b" - w.n <= ${bytes}`;

/**
 * Who reads, as the compiler needs it: present, names are held to each model's read exposure, a read without a
 * `select` takes the model's default projection, and these hooks scope it. Absent, every stored row and field.
 */
export type Scope = {
	/**
	 * The row filter of one read level of `query` by its path (a root `'orders'`, a layer `'orders.lines'`), its arms
	 * OR-ed: `undefined` reads every row, `[]` none. A layer is scoped by its root's arms for that query and path.
	 */
	readonly rows: (path: string, query: string) => readonly Pred[] | undefined;
};
/** Parameter binding specification recorded when compiling a reusable SQL plan template. */
export type ParamSpec =
	| { readonly kind: 'fixed'; readonly value: Json }
	| { readonly kind: 'get_id'; readonly pg: string }
	| { readonly kind: 'gets_ids'; readonly pg: string }
	| { readonly kind: 'take' }
	| { readonly kind: 'search' }
	| { readonly kind: 'cursor'; readonly index: number; readonly pg: string }
	| {
			readonly kind: 'var';
			readonly operand: Var;
			readonly transform:
				| {
						readonly mode: 'field';
						readonly name: string;
						readonly pg: string;
						readonly email: boolean;
				  }
				| {
						readonly mode: 'in';
						readonly name: string;
						readonly pg: string;
						readonly email: boolean;
				  }
				| { readonly mode: 'period'; readonly pg: 'date' | 'timestamptz' };
			readonly arrayExpr: boolean;
	  }
	| {
			readonly kind: 'ir';
			readonly slot: number;
			readonly transform:
				| { readonly mode: 'raw' }
				| {
						readonly mode: 'field';
						readonly name: string;
						readonly pg: string;
						readonly email: boolean;
				  }
				| {
						readonly mode: 'in';
						readonly name: string;
						readonly pg: string;
						readonly email: boolean;
				  }
				| { readonly mode: 'has' };
			readonly arrayExpr: boolean;
	  };
/** Hook passed to `compile` / `compile_gets` to record parameter slots for plan template caching. */
export type CompileTemplate = {
	readonly slotOf: (pred: Pred) => number | undefined;
	readonly record: (spec: ParamSpec) => void;
	readonly unusable: () => void;
};
/** Inputs needed to re-bind a cached `ParamSpec[]` into concrete SQL parameters. */
export type RebindInput = {
	readonly getId?: string | undefined;
	readonly getsIds?: readonly string[] | undefined;
	readonly take?: number | undefined;
	readonly search?: string | undefined;
	readonly cursor?: readonly (string | null)[] | undefined;
	readonly irValues?: readonly Json[] | undefined;
	readonly resolve?: ((o: Operand) => Fx<Json>) | undefined;
};
/** How one statement compiles: who reads, how operands resolve, which tables it reads, and its byte budget. */
export type CompileOptions = {
	readonly scope?: Scope | undefined;
	/** More members of a root row, each its name and the SQL of its JSON text (never null), over the row at `alias`, scoped or not. */
	readonly root?:
		((model: string, alias: string) => readonly (readonly [string, string])[]) | undefined;
	/** A non-literal operand (`{ var }` …) to its value; without it they are `invalid`. */
	readonly resolve?: ((o: Operand) => Fx<Json>) | undefined;
	/** The zone a date bucket of an instant is cut in; UTC when unset. */
	readonly tz?: string | undefined;
	/** A model read from another relation (a prospective write's staged rows); names are quoted identifiers. */
	readonly sources?: ReadonlyMap<string, string> | undefined;
	/** Each row of a model with `translate` fields carries `$i18n`: the kept translations of those it reads. */
	readonly i18n?: true | undefined;
	/** The byte budget of an `all` read; a page's is `STORE_LIMITS.pageBytes`. */
	readonly allBytes?: number | undefined;
	/** Optional template collector for caching compiled SQL shapes across parameters and actors. */
	readonly template?: CompileTemplate | undefined;
	/**
	 * Print the statement as though every set's count had said this way reads (`FORCED`), where the statement holds that
	 * way (`Compiled.ways`): a build's certificate runs each way in turn, on rows few enough that every way is right. A set
	 * beside the page's gate is tested by key under `drive` and `member`, through the relationship under `walk`.
	 */
	readonly way?: Way | undefined;
};

/** One statement being built: its parameters and alias counter. */
export class Build {
	params: Json[] = [];
	private n = 0;
	/** The elements enclosing `each` predicates bind, innermost last. */
	readonly elements: string[] = [];
	/** Active search parameter spec propagated into `searchLinks` and recursive search predicates. */
	activeSearchSpec: ParamSpec | undefined = undefined;
	/**
	 * How one branch of a set or page crosses its gating hop (`hop`, `compile`): finding its rows through the
	 * relationship's index (`drive`), testing each by key against the hop's set (`member`), or through the relationship
	 * (`walk`, a join the plan chooses).
	 */
	gate: { readonly p: Pred; readonly as: Way } | undefined = undefined;
	/**
	 * The rows the statement tests are few (named by id): a hop it crosses is tested on each through the relationship,
	 * never resolved as a set; the hops inside that test are.
	 */
	few = false;
	/** Each hop's set (`hop`), by its predicate and the level it leaves. */
	readonly hops = new Map<Pred, Map<string, Hop>>();
	/** Whether a set beside the page's own gate is held: each row is tested against it, or past its bound through the relationship. */
	tested = false;
	/** The statement's named sets (`WITH`), each before any that reads it. */
	private readonly named: string[] = [];
	/**
	 * A set the statement reads by `name` (`$r<n>` when unnamed): computed once, however often it is read, unless `inline`
	 * leaves the planner to fold it into the one query that reads it.
	 */
	cte(body: string, name = `$r${this.named.length}`, inline = false): string {
		this.named.push(`${q(name)} AS ${inline ? '' : 'MATERIALIZED '}(${body})`);
		return q(name);
	}
	readonly cat: Catalog;
	readonly scope: Scope | undefined;
	readonly root: CompileOptions['root'];
	readonly tz: string;
	/** The root whose named query this statement reads, and that query; every other root reads its `default`. */
	readonly readRoot: string | undefined;
	readonly query: string;
	private readonly options: CompileOptions;
	constructor(
		cat: Catalog,
		options: CompileOptions = {},
		read?: { readonly root: string; readonly query: string }
	) {
		this.cat = cat;
		this.readRoot = read?.root;
		this.query = read?.query ?? DEFAULT_QUERY;
		this.scope = options.scope;
		this.root = options.root;
		this.tz = options.tz ?? 'UTC';
		this.options = options;
	}
	private readonly reads = new Map<string, Set<string>>();
	private readonly deciding = new Map<string, Set<string>>();
	/**
	 * Inside a level's selected fields and layers: what is read there rides on the statement's rows and decides none of
	 * them (`Compiled.dependencies.rows`).
	 */
	selecting = 0;
	/** Conservative native dependencies, including fields used only to filter, sort or label. */
	touch(model: string, field?: string): void {
		const into = (reads: Map<string, Set<string>>) => {
			let fields = reads.get(model);
			if (fields === undefined) reads.set(model, (fields = new Set()));
			if (field !== undefined) fields.add(field);
		};
		into(this.reads);
		if (this.selecting === 0) into(this.deciding);
		for (const log of this.resolving) log.push([model, field]);
	}
	/** What each set being resolved (`hop`) has touched so far, innermost last. */
	readonly resolving: (readonly [model: string, field: string | undefined])[][] = [];
	/** The models read by condition (`Compiled.dependencies.scanned`). */
	readonly scanned = new Set<string>();
	dependencies(): Compiled['dependencies'] {
		// A caller-supplied SQL extension cannot be proven by this compiler.
		return {
			models: this.reads,
			rows: this.deciding,
			scanned: this.scanned,
			complete: this.root === undefined
		};
	}
	/** Reads rows a write has yet to commit. */
	get staged(): boolean {
		return this.options.sources !== undefined;
	}
	get i18n(): boolean {
		return this.options.i18n === true;
	}
	/** The way a certificate has every count answer (`CompileOptions.way`). */
	get forced(): Way | undefined {
		return this.options.way;
	}
	from(model: string): string {
		this.touch(model);
		return q(this.options.sources?.get(model) ?? model);
	}
	/** The query a level at `path` reads: the statement's own for its root, else `default`. */
	queryOf(path: string): string {
		return path.split('.', 1)[0] === this.readRoot ? this.query : DEFAULT_QUERY;
	}
	operand(o: Operand): Fx<Json> {
		if (o._tag === 'Field') return invalid('a field operand has no value of its own');
		const resolve = this.options.resolve;
		return resolve === undefined
			? invalid(`this read resolves no '${o._tag}' operand`)
			: resolve(o);
	}
	slotOf(p: Pred): number | undefined {
		return this.options.template?.slotOf(p);
	}
	unusable(): void {
		this.options.template?.unusable();
	}
	alias(): string {
		return `a${this.n++}`;
	}
	bind(v: Json, pg?: string, spec?: ParamSpec): string {
		// Drivers disagree on JavaScript arrays (node-pg encodes a PostgreSQL array). This compiler's composite
		// parameters travel as JSON text; callers that already encoded a JSON scalar or document remain unchanged.
		const encoded: Json = v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
		this.params.push(encoded);
		// a list travels as JSON text (parameters are sent as text), so an array type is built from it
		const arrayExpr = pg?.endsWith('[]') === true && EffectArray.isArray(v);
		if (this.options.template !== undefined) {
			if (spec === undefined) this.options.template.record({ kind: 'fixed', value: encoded });
			else if (spec.kind === 'var' || spec.kind === 'ir')
				this.options.template.record({ ...spec, arrayExpr });
			else this.options.template.record(spec);
		}
		// each element cast inside the initplan: a cast of the whole array would run again for every row a filter tests
		if (arrayExpr && pg !== undefined)
			return `ARRAY(SELECT jsonb_array_elements_text($${this.params.length}::jsonb)::${pg.slice(0, -2)})`;
		return pg === undefined ? `$${this.params.length}` : `$${this.params.length}::${pg}`;
	}
	/** An expression of parameters alone, computed once per statement (an initplan): a generic plan never repeats it per row. */
	once(expression: string): string {
		return `(SELECT ${expression})`;
	}
	sql(text: string): Fx<Sql> {
		return this.params.length > STORE_LIMITS.statement.params
			? Effect.fail(
					StoreError.of(
						'too_large',
						'decode',
						`a read binds more than ${STORE_LIMITS.statement.params} parameters`
					)
				)
			: Effect.succeed({
					text: this.named.length === 0 ? text : `WITH ${this.named.join(', ')} ${text}`,
					params: this.params
				});
	}
}
/** How a level compiles: `'scoped'` conjoins the reader's scope and holds names to the query's exposure; `'raw'` bypasses both. */
type Level = 'raw' | 'scoped';
export const RAW = 'raw' as const;

/** Whether a caller reads a field: one its query declares, or a link its query joins, whose row carries that id. */
const reads = (b: Build, c: ExposureInfo, name: string, lv: Level): boolean =>
	lv !== 'scoped' ||
	exposed_field(c, name) ||
	(c.model.one.get(name)?.targets.some((target) => joins(b, c, name, target, lv)) ?? false);
/** What a layer exposes, named in a refusal so a caller (often a model) can correct the read in one step. */
const readableFields = (b: Build, c: ExposureInfo, lv: Level) =>
	[...c.model.fields.keys()].filter((k) => reads(b, c, k, lv));
const fieldOf = (b: Build, c: ExposureInfo, name: string, lv: Level): Fx<FieldInfo> => {
	const f = c.model.fields.get(name);
	if (f !== undefined && reads(b, c, name, lv)) {
		b.touch(c.model.name, name);
		return Effect.succeed(f);
	}
	const readable = readableFields(b, c, lv);
	return invalid(
		`'${c.path}' has no readable field '${name}'${/\p{Cf}/u.test(name) ? ' (the name holds invisible characters)' : ''}; it exposes: ${readable.join(', ')}`
	);
};
/** A row's key column at alias `a` (a single-column key: an FK points at it). */
const keyAt = (b: Build, c: ExposureInfo, a: string) => {
	const key = c.model.key[0] ?? 'id';
	b.touch(c.model.name, key);
	return `${a}.${q(key)}`;
};
/** A field as a query touches it: its column. */
const col = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	name: string,
	lv: Level
) {
	const f = yield* fieldOf(b, c, name, lv);
	return `${a}.${q(f.column)}`;
});
/** The reader's row filter on `c` at alias `a`, or null when unscoped; a reader with no arm sees nothing. */
const scope = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	lv: Level,
	query = b.queryOf(c.path)
) {
	const arms = lv === 'scoped' ? b.scope?.rows(c.path, query) : undefined;
	const resolved = resolveScopeArms(lv, arms);
	if (resolved.kind === 'unscoped') return null;
	if (resolved.kind === 'deny') return 'false';
	return `(${yield* pred(b, c, a, resolved.pred, RAW)})`;
});
const conj = (...parts: (string | null)[]) =>
	parts.filter((x): x is string => x !== null).join(' AND ') || 'true';

/** How a value binds as a field's parameter: what a fresh statement and a cached plan's rebinding (`rebind_params`) share. */
type Bound = { readonly name: string; readonly pg: string; readonly email: boolean };
/** A value as a field's parameter: an id checked, a document as its text, an email folded. */
const fieldParam = (raw: Json, t: Bound): Fx<Json> => {
	const p = comparable(raw);
	if (p !== null && t.pg === 'uuid' && (typeof p !== 'string' || !UUID_PATTERN.test(p)))
		return invalid(`'${t.name}' takes an id`);
	return Effect.succeed(
		t.pg === 'jsonb' && p !== null
			? JSON.stringify(p)
			: t.email && typeof p === 'string'
				? p.toLowerCase()
				: p
	);
};
/** A value as a field's list parameter (`= ANY`): one value is a list of it, null none. */
const listParam = (raw: Json, t: Bound): Fx<readonly Json[]> => {
	const list = (EffectArray.isArray<typeof raw>(raw) ? raw : raw === null ? [] : [raw]).map((x) =>
		comparable(x)
	);
	if (t.pg === 'uuid' && list.some((x) => typeof x !== 'string' || !UUID_PATTERN.test(x)))
		return invalid(`'${t.name}' takes ids`);
	return Effect.succeed(t.email ? list.map((v) => String(v).toLowerCase()) : list);
};
const value = (b: Build, f: FieldInfo, v: Json, spec?: ParamSpec): Fx<string> =>
	Effect.map(fieldParam(v, { name: f.name, pg: f.pg, email: f.email === true }), (bound) =>
		b.bind(bound, f.pg, spec)
	);
const rhs = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	f: FieldInfo,
	arg: Arg,
	lv: Level,
	predNode?: Pred
) {
	if (arg._tag === 'Lit') {
		const slot = predNode === undefined ? undefined : b.slotOf(predNode);
		return yield* value(
			b,
			f,
			arg.value,
			slot === undefined
				? undefined
				: {
						kind: 'ir',
						slot,
						transform: { mode: 'field', name: f.name, pg: f.pg, email: f.email === true },
						arrayExpr: false
					}
		);
	}
	if (arg._tag === 'Field') return yield* col(b, c, a, arg.field, lv);
	return yield* value(b, f, yield* b.operand(arg), {
		kind: 'var',
		operand: arg,
		transform: { mode: 'field', name: f.name, pg: f.pg, email: f.email === true },
		arrayExpr: false
	});
});
type Link = { t: ExposureInfo; link: (a: string, x: string) => Fx<string> };
/** Whether a reader at `c` may cross `rel` into `target`: a scoped one only across what its query joins. */
const joins = (b: Build, c: ExposureInfo, rel: string, target: string, lv: Level): boolean =>
	lv !== 'scoped' ||
	b.cat.layers.get(`${c.path}.${rel}`)?.name === target ||
	exposed_relation(c, rel);
/**
 * The level a hop from `c` through `rel` into `target` reaches: the layer `c`'s root query declares at that path (its
 * exposure, the root's arms for that path; the target model's own policies never apply), else the target's own root,
 * else, for a model no model exposes, the model whole. What the statement and the meaning of a read (`world_of`) both
 * resolve a hop by.
 */
export const reached = (
	cat: Catalog,
	c: ExposureInfo,
	rel: string,
	target: string
): ExposureInfo | undefined => {
	const layer = cat.layers.get(`${c.path}.${rel}`);
	if (layer !== undefined && layer.name === target) return layer;
	const root = cat.exposures.get(target);
	if (root !== undefined) return root;
	const model = cat.models.get(target);
	return model === undefined
		? undefined
		: { name: target, path: target, model, fields: 'all', relations: 'all' };
};
/**
 * How a relationship of `c` links a row to the rows it reaches in `target`: by the row's own column (one an arm of a
 * polymorphic one), by the child's column, or by a pair a join table holds.
 */
export type Relationship =
	| { readonly kind: 'one'; readonly fk: string }
	| { readonly kind: 'many'; readonly column: string }
	| {
			readonly kind: 'through';
			readonly table: string;
			readonly from: string;
			readonly to: string;
	  };
export const relationship_of = (
	c: ExposureInfo,
	rel: string,
	target: string
): Relationship | undefined => {
	const one = c.model.one.get(rel);
	if (one !== undefined)
		return { kind: 'one', fk: one.targets.length > 1 ? `${rel}__${target}` : rel };
	const many = c.model.many.get(rel);
	return many === undefined
		? undefined
		: many.through === undefined
			? { kind: 'many', column: many.column }
			: { kind: 'through', ...many.through };
};
/**
 * The level a reader's hop reads (`reached`). A scoped reader selects, filters and sorts only across declared layers;
 * an unscoped reader may reach a model no model exposes.
 */
const level = (
	b: Build,
	c: ExposureInfo,
	rel: string,
	target: string,
	lv: Level
): Fx<ExposureInfo> => {
	const t = reached(b.cat, c, rel, target);
	if (t !== undefined && t.path === `${c.path}.${rel}`) return Effect.succeed(t);
	if (!joins(b, c, rel, target, lv))
		return invalid(
			`'${c.path}' joins no '${rel}': a read filters and sorts on its own fields and those of the relations its query joins`
		);
	return t !== undefined && (lv !== 'scoped' || b.cat.exposures.has(target))
		? Effect.succeed(t)
		: exposure_of(b.cat, target);
};
const relation = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	rel: string,
	target: string,
	lv: Level
) {
	const t = yield* level(b, c, rel, target, lv);
	const how = relationship_of(c, rel, target);
	if (how === undefined) return yield* invalid(`'${c.name}' has no relation '${rel}'`);
	if (how.kind === 'one') {
		b.touch(c.model.name, rel);
		const { fk } = how;
		const link: Link['link'] = (a, x) => Effect.succeed(`${keyAt(b, t, x)} = ${a}.${q(fk)}`);
		return { t, link, fk };
	}
	if (how.kind === 'through') {
		b.touch(how.table, how.from);
		b.touch(how.table, how.to);
		const link: Link['link'] = (a, x) =>
			Effect.succeed(
				`EXISTS (SELECT 1 FROM ${b.from(how.table)} j WHERE j.${q(how.from)} = ${keyAt(b, c, a)} AND j.${q(how.to)} = ${keyAt(b, t, x)})`
			);
		return { t, link, fk: undefined };
	}
	const fk = how.column;
	b.touch(t.model.name, fk);
	const link: Link['link'] = (a, x) => Effect.succeed(`${x}.${q(fk)} = ${keyAt(b, c, a)}`);
	return { t, link, fk: undefined };
});
/** A hop's set (`hop`) and how a row is tested against it. */
type Hop = {
	/** The column of the side the hop leaves that the set holds values of: an `is` its own, a `some` the key. */
	readonly column: string;
	/** The set (`k`), its bound and one more row at most. */
	readonly set: string;
	/** Whether the set is whole and few enough to test rows against by key. */
	readonly narrow: string;
	/** What resolving it touched: a statement resolves a set once, and every level that reads it reads those. */
	readonly touched: readonly (readonly [model: string, field: string | undefined])[];
};
/**
 * The rows a hop reaches (an `is`, or a quantifier through the child's own column: the children matching, or for `every`
 * those that do not) as a set of the values the side it leaves holds: resolved once a statement from the narrow end of
 * its chain, each hop inside it resolved the same way and the set found through the first one its filter takes whole
 * (`Build.gate`), kept to its bound and one more (`COUNTED`). While the set is within its bound, a row is tested by key against it
 * (hashed, never a lookup a row), and a set or page the hop drives finds its rows through the relationship's index; past
 * it, each row is tested through the relationship, which costs less than holding the set. The statement decides when it
 * runs: a generic plan cannot know how many rows a reader reaches. `root` gives a page's own bound and decision
 * (`bounds`). `undefined` for a hop no set can hold.
 */
const hop = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	p: Pred,
	lv: Level,
	root?: { readonly limit: string; readonly narrow: string }
): Effect.fn.Return<Hop | undefined, StoreError> {
	if ((p.t !== 'one' && p.t !== 'many') || b.elements.length > 0) return undefined;
	const at = `${c.path}\u0000${lv}`;
	const known = b.hops.get(p)?.get(at);
	if (known !== undefined) {
		// read again (a layer's scope first, then the row's own label): what resolving it read, this reader reads too
		for (const [model, field] of known.touched) b.touch(model, field);
		return known;
	}
	const many = p.t === 'many' ? c.model.many.get(p.rel) : undefined;
	const [key, ...more] = c.model.key;
	if (
		p.t === 'many' &&
		(many === undefined || many.through !== undefined || key === undefined || more.length > 0)
	)
		return undefined;
	const touched: Hop['touched'][number][] = [];
	b.resolving.push(touched);
	const r = yield* relation(b, c, p.rel, p.target, lv);
	const column = p.t === 'one' ? r.fk : key;
	if (column === undefined) {
		b.resolving.pop();
		return undefined;
	}
	b.touch(c.model.name, column);
	const value = (x: string) => (many === undefined ? keyAt(b, r.t, x) : `${x}.${q(many.column)}`);
	if (many !== undefined) b.touch(r.t.model.name, many.column);
	const filter: Pred = p.t === 'many' && p.q === 'every' ? { t: 'not', of: p.pred } : p.pred;
	const inner = gatedHop(filter);
	const via = inner === undefined ? undefined : yield* hop(b, r.t, inner, lv);
	const [gate, few] = [b.gate, b.few];
	b.few = false;
	// the set's rows: through the first hop its filter takes whole while that hop's own set is narrow, else by its filter
	const side = (when: string | null, through: Build['gate']) =>
		Effect.gen(function* () {
			const x = b.alias();
			b.gate = through;
			const where = conj(
				when,
				yield* scope(b, r.t, x, lv),
				yield* pred(b, r.t, x, filter, lv),
				`${value(x)} IS NOT NULL`
			);
			b.scanned.add(r.t.model.name);
			return `SELECT ${value(x)} AS k FROM ${b.from(r.t.model.name)} ${x} WHERE ${where}`;
		});
	const body =
		via === undefined || inner === undefined
			? yield* side(null, undefined)
			: (yield* Effect.forEach(SET_WAYS, (as) =>
					side(cond_sql(SET_RUNS[as], { v: via.narrow, m: via.narrow }), { p: inner, as })
				)).join(' UNION ALL ');
	[b.gate, b.few] = [gate, few];
	b.resolving.pop();
	const set = b.cte(
		`SELECT k FROM (${body}) s LIMIT ${root?.limit ?? valueOf(COUNTED, CAP)}`,
		`$h${b.alias()}`
	);
	if (root === undefined) b.tested = true;
	const made: Hop = {
		column,
		set,
		narrow:
			root?.narrow ??
			(b.forced === undefined
				? `(SELECT ${within_sql('m', { n: 'count(*)', d: String(CAP.d), m: String(CAP.m) })} FROM ${set})`
				: String(FORCED[b.forced].m)),
		touched
	};
	b.hops.set(p, new Map([...(b.hops.get(p) ?? []), [at, made]]));
	return made;
});
/**
 * The links `search.text` names: a row matches when a row it links to matches that model's own `$search`. Scoped
 * as any `is` through the link; a model already on the way is not searched again.
 */
const searchLinks = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	text: string,
	via: readonly string[],
	lv: Level
) {
	const relations = yield* Effect.forEach(
		c.model.search.flatMap((f) => {
			const rel = c.model.one.get(f);
			// a link outside the reader's query is in no document it matches, as a field outside it is
			return (rel?.targets ?? [])
				.filter((target) => joins(b, c, f, target, lv))
				.map((target) => ({ rel: f, target }));
		}),
		({ rel, target }) =>
			via.includes(target) || b.cat.models.get(target)?.search.length === 0
				? Effect.succeed('false')
				: pred(
						b,
						c,
						a,
						{ t: 'one', rel, target, pred: { t: 'search', text, via: [...via, c.model.name] } },
						lv
					)
	);
	const references = yield* labelReferences(b, c, a, lv);
	const query =
		references.length === 0
			? ''
			: b.once(`fus_search_filter(${b.bind(text, 'text', b.activeSearchSpec)})`);
	return [
		...relations.filter((x) => x !== 'false'),
		...references.map(
			(ref) =>
				`EXISTS (SELECT 1 FROM ${ref.from} WHERE ${ref.where} AND ${ref.document} @@ ${query} AND fus_search_document(${ref.label}) @@ ${query})`
		)
	];
});

/** The label interpreter takes exact decimals as text and every other field in the same JSON form as materialization. */
const labelValue = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	path: string,
	lv: Level
) {
	const [field = path, ...tail] = path.split('.');
	if (!c.model.fields.has(field))
		return yield* invalid(`${c.name}.record_label: unknown field '${path}'`);
	if (lv === 'scoped' && !exposed_field(c, field)) return undefined;
	const f = yield* fieldOf(b, c, field, lv);
	const column = `${a}.${q(f.column)}`;
	const value = f.pg === 'numeric' ? `to_jsonb((${column})::text)` : wire(f, column, a);
	return tail.length === 0 ? value : `(${value} #> ${json_path(tail)})`;
});
/**
 * One-hop labels use their declaring query's related layers and scopes, never an unrelated target grant. Given the
 * rows of the level the row belongs to (`rows`, `rowsOf`), each related record is read for all of them at once and
 * looked up by key; else (a filter, which tests rows one at a time) it is a keyed lookup of its own.
 */
const recordLabel = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	lv: Level,
	query = b.queryOf(c.path),
	layers: ReadonlyMap<string, ExposureInfo> = b.cat.layers,
	rows?: string
) {
	const label = c.model.record_label;
	if (label === undefined) return undefined;
	if (label.stored) {
		if (lv === 'scoped' && !label.fields.every((field) => exposed_field(c, field)))
			return undefined;
		b.touch(c.model.name, RECORD_LABEL_COLUMN);
		return `${a}.${q(RECORD_LABEL_COLUMN)}`;
	}
	const program = label_expression(label.expression);
	if ('error' in program) return yield* invalid(`${c.name}.record_label: ${program.error}`);
	const inputs = b.alias();
	const own: string[] = [];
	/** Each related record the label names: one lookup of every value it reads there, null when the reader sees no row. */
	const related = new Map<
		string,
		{ readonly t: ExposureInfo; readonly x: string; readonly k: number; readonly values: string[] }
	>();
	const position = new Map<string, string>();
	for (const path of label.paths) {
		const [field = path, ...tail] = path.split('.');
		const rel = c.model.one.get(field);
		if (tail.length === 0 || rel === undefined) {
			const value = yield* labelValue(b, c, a, path, lv);
			if (value === undefined) return undefined;
			position.set(path, `${inputs}.p${own.length}`);
			own.push(value);
			continue;
		}
		const target = rel.targets[0];
		if (rel.targets.length !== 1 || target === undefined)
			return yield* invalid(`${c.name}.record_label: '${field}' must name one target`);
		if (lv === 'scoped' && !exposed_relation(c, field)) return undefined;
		let hop = related.get(field);
		if (hop === undefined) {
			const declared = layers.get(`${c.path}.${field}`);
			const model = b.cat.models.get(target);
			if (model === undefined)
				return yield* invalid(`${c.name}.record_label: unknown target '${target}'`);
			if (lv === 'scoped' && declared === undefined) return undefined;
			hop = {
				t: declared ?? { name: target, path: target, model, fields: 'all', relations: 'all' },
				x: b.alias(),
				k: related.size,
				values: []
			};
			related.set(field, hop);
		}
		if (hop.t.model.one.has(tail[0] ?? '') && tail.length > 1)
			return yield* invalid(`${c.name}.record_label: '${path}' crosses more than one relation`);
		const value = yield* labelValue(b, hop.t, hop.x, tail.join('.'), lv);
		if (value === undefined) return undefined;
		position.set(path, `(${inputs}.r${hop.k} -> ${hop.values.length})`);
		hop.values.push(value);
	}
	// every value once, in a fenced row: a related record is one keyed lookup however often the expression names it
	const columns = own.map((value, i) => `${value} AS p${i}`);
	const present: string[] = [];
	for (const [field, { t, x, k, values }] of related) {
		b.touch(c.model.name, field);
		const key = keyAt(b, t, x),
			own = yield* scope(b, t, x, lv, query);
		columns.push(
			rows === undefined
				? `(SELECT jsonb_build_array(${values.join(', ')}) FROM ${b.from(t.model.name)} ${x} WHERE ${conj(`${key} = ${a}.${q(field)}`, own)}) AS r${k}`
				: `((SELECT jsonb_object_agg(${key}::text, jsonb_build_array(${values.join(', ')})) FROM ${b.from(t.model.name)} ${x} WHERE ${conj(`${key} = ANY(ARRAY(SELECT ${q(field)} FROM ${rows}))`, own)}) -> ${a}.${q(field)}::text) AS r${k}`
		);
		present.push(`(${a}.${q(field)} IS NULL OR ${inputs}.r${k} IS NOT NULL)`);
	}
	const expression = program.sql((path) => position.get(path) ?? "'null'::jsonb", true);
	// a label across a record the reader does not see is no label; an empty reference reads as null
	const guarded =
		present.length === 0
			? expression
			: `(CASE WHEN ${present.join(' AND ')} THEN ${expression} END)`;
	return `(${label_text_sql(guarded, `(SELECT ${columns.join(', ') || '1 AS unused'} OFFSET 0) ${inputs}`, true)})`;
});
/** Resolve live label references under the target's own readable queries and row grants, including named-only queries. */
const labelReferences = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	lv: Level
) {
	const link = c.model.label_link;
	const out: { from: string; where: string; label: string; document: string }[] = [];
	if (
		link === undefined ||
		(lv === 'scoped' && ![link.model, link.record].every((f) => exposed_field(c, f)))
	)
		return out;
	for (const target of link.targets) {
		const model = b.cat.models.get(target);
		const primary = model?.key[0];
		if (model?.record_label === undefined || model.key.length !== 1 || primary === undefined)
			continue;
		const queries = [
			[DEFAULT_QUERY, b.cat.exposures.get(target)] as const,
			...[...(b.cat.queries.get(target) ?? [])].map(([name, query]) => [name, query.root] as const)
		];
		for (const [query, t] of queries) {
			if (t === undefined) continue;
			const arms = lv === 'scoped' ? b.scope?.rows(target, query) : undefined;
			if (arms?.length === 0) continue;
			const x = b.alias();
			const label = yield* recordLabel(
				b,
				t,
				x,
				lv,
				query,
				query === DEFAULT_QUERY
					? b.cat.layers
					: (b.cat.queries.get(target)?.get(query)?.layers ?? b.cat.layers)
			);
			if (label === undefined) continue;
			const rowScope =
				arms === undefined
					? null
					: `(${(yield* Effect.forEach(arms, (p) => pred(b, t, x, p, RAW))).join(' OR ')})`;
			const pg = model.fields.get(primary)?.pg ?? 'text';
			const id = `${a}.${q(link.record)}`;
			const key =
				pg === 'text'
					? id
					: `(CASE WHEN pg_input_is_valid(${id}, ${lit(pg)}) THEN ${id}::${pg} END)`;
			b.touch(c.model.name, link.model);
			b.touch(c.model.name, link.record);
			const kept = model.record_label.stored || !b.staged;
			if (kept) b.touch(target, SEARCH_COLUMN);
			out.push({
				from: `${b.from(target)} ${x}`,
				where: conj(
					`${a}.${q(link.model)} = ${lit(target)}`,
					`${keyAt(b, t, x)} = ${key}`,
					rowScope
				),
				label,
				document: kept ? `${x}.${q(SEARCH_COLUMN)}` : `fus_search_document(${label})`
			});
		}
	}
	return out;
});
/** A reader may search only fields its read exposure names. */
const exposedAll = (
	c: ExposureInfo,
	fields: readonly string[],
	lv: Level,
	what: string
): Fx<void> => {
	const hidden = fields.find((f) => lv === 'scoped' && !exposed_field(c, f));
	return hidden === undefined
		? Effect.void
		: forbidden(`${what} on '${c.name}' covers '${hidden}', which this caller does not read`);
};
/**
 * The search document a reader matches (`doc`), and the stored one its rows are found by (`index`, GIN). The stored
 * document holds every field the model searches and its unscoped label (a label across a relation kept by the database:
 * `record_labelObjects`). A reader whose query reads all of it, its label crossing to records it reads unscoped,
 * matches the stored one; any other reader's is built from only the values it reads, so a match never reveals a field
 * or record outside its query. Built from a part of what the stored one holds, it matches only rows the stored one
 * matches: the index finds the candidates, and only they are built and matched again (`matches`). A prospective read's
 * staged rows hold no label kept across a relation: its document is built.
 */
type Doc = { readonly index: string | undefined; readonly doc: string };
const searchDoc = Effect.fnUntraced(function* (b: Build, c: ExposureInfo, a: string, lv: Level) {
	const own = c.model.search.filter((f) => f !== RECORD_LABEL_COLUMN && !c.model.one.has(f)),
		// a field outside the reader's exposure is in no document it matches, on any row
		hidden = own.filter((f) => lv === 'scoped' && !exposed_field(c, f)),
		readable = own.filter((f) => !hidden.includes(f));
	const label = c.model.record_label;
	const index = label?.stored === false && b.staged ? undefined : `${a}.${q(SEARCH_COLUMN)}`;
	if (index !== undefined) b.touch(c.model.name, SEARCH_COLUMN);
	const readableLabel = yield* recordLabel(b, c, a, lv);
	// a label across relations the reader reads unscoped (an arm keeping every row) is the one kept
	const combinedLabelScope = (label?.stored === false ? label.paths : []).reduce<ResolvedScope>(
		(acc, path) => {
			const [field = path, ...tail] = path.split('.');
			const arms =
				tail.length === 0 || !c.model.one.has(field)
					? undefined
					: b.scope?.rows(`${c.path}.${field}`, b.queryOf(c.path));
			return intersectScopePredicates(acc, resolveScopeArms('scoped', arms));
		},
		{ kind: 'unscoped' }
	);
	const unscoped = label?.stored !== false || isScopeUnrestricted(combinedLabelScope);
	if (
		index !== undefined &&
		hidden.length === 0 &&
		(label === undefined || (readableLabel !== undefined && unscoped))
	)
		return { index, doc: index } satisfies Doc;
	const parts: string[] = [];
	if (readableLabel !== undefined) {
		parts.push(`coalesce(${readableLabel}, '')`);
	}
	for (const f of readable) {
		const value = yield* col(b, c, a, f, lv);
		parts.push(
			`coalesce(${c.model.fields.get(f)?.pg.endsWith('[]') === true ? `fus_search_join((${value})::text[])` : `(${value})::text`}, '')`
		);
	}
	const spoken = readable.filter((f) => c.model.translated.includes(f));
	if (spoken.length > 0) b.touch(c.model.name, I18N_COLUMN);
	for (const f of spoken)
		parts.push(`coalesce(store_i18n_text(${a}.${q(I18N_COLUMN)}, ${lit(f)}), '')`);
	const doc: Doc = {
		index,
		doc: parts.length === 0 ? "''::tsvector" : `fus_search_document(${parts.join(" || ' ' || ")})`
	};
	return doc;
});
/** Whether a reader's document `doc` (its own, or one built from it once a row) matches `query`: found by the stored one first. */
const matches = (d: Doc, query: string, doc = d.doc) =>
	d.index === undefined || d.index === doc
		? `coalesce(${doc} @@ ${query}, false)`
		: `(coalesce(${d.index} @@ ${query}, false) AND coalesce(${doc} @@ ${query}, false))`;
const OPS = { eq: '=', ne: 'IS DISTINCT FROM', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
// An operator retirement releases just that attempt. Other skips still signal a failure.
// Apply this before choosing the newest attempt, so earlier unresolved writes remain visible.
export const sync_visible = (status: string, error: string): string =>
	`(${status} <> 'skipped' OR ${error} -> 'retired' IS NULL)`;
/** SQL: the write-sync state (`SYNC_STATUS`) an outbox entry of status `s` gives its row. */
export const sync_state = (s: string): string =>
	`(CASE WHEN ${s} IN (${OUTBOX_STATUS.ok.map(lit).join(', ')}) THEN 'ok' WHEN ${s} IN (${OUTBOX_STATUS.pending.map(lit).join(', ')}) THEN 'pending' ELSE 'failed' END)`;
/** `Pred` → a boolean SQL expression over alias `a` of model `c`. */
export const pred: (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: Pred,
	lv: 'raw' | 'scoped'
) => Fx<string> = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: Pred,
	lv: 'raw' | 'scoped'
) {
	switch (p.t) {
		case 'const':
			return p.value ? 'true' : 'false';
		case 'and':
		case 'or': {
			if (p.of.length === 0) return p.t === 'and' ? 'true' : 'false';
			const parts = yield* Effect.forEach(p.of, (x) => pred(b, c, a, x, lv));
			return `(${parts.join(p.t === 'and' ? ' AND ' : ' OR ')})`;
		}
		// unknown collapses to false before negation, as in the JS evaluator
		case 'not':
			return `(NOT COALESCE(${yield* pred(b, c, a, p.of, lv)}, false))`;
		case 'null':
			return `(${yield* col(b, c, a, p.field, lv)} IS ${p.is ? '' : 'NOT '}NULL)`;
		case 'cmp': {
			const f = yield* fieldOf(b, c, p.field, lv);
			const fold = (x: string) => (f.email === true ? `lower(${x})` : x);
			return `(${fold(yield* col(b, c, a, p.field, lv))} ${OPS[p.op]} ${fold(yield* rhs(b, c, a, f, p.arg, lv, p))})`;
		}
		case 'like': {
			const slot = b.slotOf(p);
			return `(${yield* col(b, c, a, p.field, lv)} ILIKE ${b.bind(
				p.pattern,
				'text',
				slot === undefined
					? undefined
					: { kind: 'ir', slot, transform: { mode: 'raw' }, arrayExpr: false }
			)})`;
		}
		case 'text': {
			const slot = b.slotOf(p);
			const normalize = (value: string) =>
				p.mode === 'folded' ? `lower(${value})` : `regexp_replace(${value}, '\\D', '', 'g')`;
			return `(${normalize(yield* col(b, c, a, p.field, lv))} = ${normalize(
				b.bind(
					p.value,
					'text',
					slot === undefined
						? undefined
						: { kind: 'ir', slot, transform: { mode: 'raw' }, arrayExpr: false }
				)
			)})`;
		}
		case 'age':
			return `(${yield* col(b, c, a, p.field, lv)} < ${b.once(`now() - ${b.bind(p.seconds, 'float8')} * interval '1 second'`)})`;
		case 'in': {
			const f = yield* fieldOf(b, c, p.field, lv);
			const args = p.args;
			if (!argument_list(args) && args._tag === 'Member') {
				// the earlier member's rows are the composed statement's CTE `"m:<member>"`, already under its own scope;
				// `field` may be a path through the member's relation arms (`employment_id.company_id`); a many arm's rows
				// each give theirs (a lax jsonpath walks into the arrays)
				const x = yield* col(b, c, a, p.field, lv),
					m = b.alias(),
					v = b.alias();
				const path = lit(
					`$${args.field
						.split('.')
						.map((part) => `."${part}"`)
						.join('')}`
				);
				const hit = `(${x} = ANY(ARRAY(SELECT (${v} #>> '{}')::${f.pg} FROM ${q(args.member)} ${m}, jsonb_path_query(${m}.j::jsonb, ${path}) ${v} WHERE jsonb_typeof(${v}) <> 'null')))`;
				return p.negated ? `(NOT COALESCE(${hit}, false))` : hit;
			}
			const raw = argument_list(args) ? args : yield* b.operand(args);
			const list = yield* listParam(raw, { name: f.name, pg: f.pg, email: f.email === true });
			const column = yield* col(b, c, a, p.field, lv);
			const x = f.email === true ? `lower(${column})` : column;
			const inSpec: ParamSpec | undefined = argument_list(args)
				? (() => {
						const slot = b.slotOf(p);
						return slot === undefined
							? undefined
							: {
									kind: 'ir',
									slot,
									transform: { mode: 'in', name: f.name, pg: f.pg, email: f.email === true },
									arrayExpr: true
								};
					})()
				: args._tag === 'Var'
					? {
							kind: 'var',
							operand: args,
							transform: { mode: 'in', name: f.name, pg: f.pg, email: f.email === true },
							arrayExpr: true
						}
					: undefined;
			const hit = `(${x} = ANY(${b.bind(list, `${f.pg}[]`, inSpec)}))`;
			return p.negated ? `(NOT COALESCE(${hit}, false))` : hit;
		}
		case 'has': {
			const x = yield* col(b, c, a, p.field, lv);
			const slot = b.slotOf(p);
			return `(${x} @> ${b.bind(
				[p.arg],
				'text[]',
				slot === undefined
					? undefined
					: { kind: 'ir', slot, transform: { mode: 'has' }, arrayExpr: true }
			)})`;
		}
		case 'period': {
			const f = yield* fieldOf(b, c, p.field, lv);
			const x = yield* col(b, c, a, p.field, lv);
			const date = f.period_of === 'date';
			if (p.op === 'contains') {
				const pg = date ? 'date' : 'timestamptz';
				const at =
					p.arg._tag === 'Field'
						? yield* col(b, c, a, p.arg.field, lv)
						: b.bind(
								comparable(p.arg._tag === 'Lit' ? p.arg.value : yield* b.operand(p.arg)),
								pg,
								p.arg._tag === 'Var'
									? {
											kind: 'var',
											operand: p.arg,
											transform: { mode: 'period', pg },
											arrayExpr: false
										}
									: undefined
							);
				return `(${x} @> ${at})`;
			}
			if (p.lo._tag !== 'Lit' || p.hi._tag !== 'Lit') b.unusable();
			const end = (e: Arg) => (e._tag === 'Lit' ? Effect.succeed(e.value) : b.operand(e));
			// an exclusive date bound is the day after `to`; compare the inclusive ends
			const [lo, hi] = [comparable(yield* end(p.lo)), comparable(yield* end(p.hi))];
			if (date ? lo !== null && hi !== null && String(lo) > String(hi) : inverted(f, lo, hi))
				return 'false';
			const other = b.once(
				date
					? `daterange(${b.bind(lo, 'date')}, ${b.bind(hi, 'date')}, '[]')`
					: `tstzrange(${b.bind(lo, 'timestamptz')}, ${b.bind(hi, 'timestamptz')}, '[)')`
			);
			return period_test(p.op, x, other, date);
		}
		case 'bound': {
			const x = period_end(p.end, yield* col(b, c, a, p.field, lv), p.of);
			return p.test.op === 'null'
				? `(${x} IS ${p.test.is ? '' : 'NOT '}NULL)`
				: `(${x} ${OPS[p.test.op]} ${b.bind(comparable(p.test.arg), p.of === 'date' ? 'date' : 'timestamptz')})`;
		}
		case 'geo': {
			const x = yield* col(b, c, a, p.field, lv);
			const [lat, lng] = [`(${x})[1]`, `(${x})[0]`];
			if (p.near !== undefined)
				return `(${metres(b, x, p.near[0])} <= ${b.bind(p.near[1], 'float8')})`;
			const s = p.within;
			if ('bbox' in s) {
				const [u, v] = s.bbox;
				return `(${lat} BETWEEN ${b.bind(Math.min(u.lat, v.lat), 'float8')} AND ${b.bind(Math.max(u.lat, v.lat), 'float8')} AND ${lng} BETWEEN ${b.bind(Math.min(u.lng, v.lng), 'float8')} AND ${b.bind(Math.max(u.lng, v.lng), 'float8')})`;
			}
			return `(${x} <@ ${b.bind(`(${s.polygon.map((pt) => `(${pt.lng},${pt.lat})`).join(',')})`, 'polygon')})`;
		}
		case 'search': {
			const prevSearch = b.activeSearchSpec;
			const slot = prevSearch === undefined ? b.slotOf(p) : undefined;
			const searchSpec: ParamSpec | undefined =
				prevSearch ??
				(slot === undefined
					? undefined
					: { kind: 'ir', slot, transform: { mode: 'raw' }, arrayExpr: false });
			b.activeSearchSpec = searchSpec;
			try {
				const own = matches(
					yield* searchDoc(b, c, a, lv),
					b.once(`fus_search_filter(${b.bind(p.text, 'text', searchSpec)})`)
				);
				const linked = yield* searchLinks(b, c, a, p.text, p.via ?? [], lv);
				return linked.length === 0 ? own : `(${[own, ...linked].join(' OR ')})`;
			} finally {
				b.activeSearchSpec = prevSearch;
			}
		}
		case 'similar': {
			b.unusable();
			if (p.vector === undefined)
				return yield* invalid('$similar was not embedded before compiling');
			// of what this reader reads: the nearest, and every row nearly as near (within SIMILAR_BAND of it), at most `top`
			// ponytail: one cosine band for every model (measured on text-embedding-3-small); per-model bands if another drifts
			const t = b.alias(),
				n = b.alias(),
				x = `${t}.${q(EMBEDDING_COLUMN)}`,
				d = `(${x} <=> ${b.bind(`[${p.vector.join(',')}]`, 'vector')})`;
			// an embedding cannot be rebuilt from what a reader sees: only rows it reads every embedded field of are near
			const semantic = c.model.semantic?.fields ?? [];
			b.touch(c.model.name, EMBEDDING_COLUMN);
			yield* exposedAll(c, semantic, lv, '$similar');
			return `(${a}."id" IN (SELECT ${n}."id" FROM (SELECT ${t}."id", ${d} AS d, min(${d}) OVER () AS best FROM ${b.from(c.model.name)} ${t} WHERE ${conj(yield* scope(b, c, t, lv), `${x} IS NOT NULL`)} ORDER BY ${d}, ${t}."id" LIMIT ${b.bind(p.top, 'int8')}) ${n} WHERE ${n}.d <= ${n}.best + ${SIMILAR_BAND}))`;
		}
		case 'path':
		case 'each':
		case 'arm': {
			const base = p.field === ELEMENT ? b.elements.at(-1) : yield* col(b, c, a, p.field, lv);
			if (base === undefined)
				return yield* invalid('an element predicate outside a list quantifier');
			const at = json_path(p.path);
			if (p.t === 'arm') {
				const inner = yield* pred(b, c, a, p.pred, lv);
				return `(CASE WHEN (${base} #>> ${at}) = ${b.bind(p.arm, 'text')} THEN COALESCE(${inner}, false) ELSE false END)`;
			}
			const value = p.path.length === 0 ? base : `(${base} #> ${at})`;
			if (p.t === 'each') {
				const e = b.alias();
				b.elements.push(`${e}.v`);
				const inner = yield* pred(b, c, a, p.pred, lv);
				b.elements.pop();
				const items = `jsonb_array_elements(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END) ${e}(v)`;
				if (p.q === 'some') return `EXISTS (SELECT 1 FROM ${items} WHERE ${inner})`;
				if (p.q === 'none') return `(NOT EXISTS (SELECT 1 FROM ${items} WHERE ${inner}))`;
				return `(NOT EXISTS (SELECT 1 FROM ${items} WHERE NOT COALESCE(${inner}, false)))`;
			}
			return pathTest(b, value, `(${base} #>> ${at})`, p.pg, p.test);
		}
		case 'json': {
			const x = yield* col(b, c, a, p.field, lv);
			return `(${x} @> ${b.bind(JSON.stringify(p.contains), 'jsonb')})`;
		}
		case 'sync': {
			const key = c.model.syncs[p.sync];
			if (key === undefined)
				return yield* invalid(`'${c.model.name}' has no write sync '${p.sync}'`);
			if (p.status.length === 0) return 'false';
			const id = keyAt(b, c, a),
				pg = c.model.fields.get(c.model.key[0] ?? 'id')?.pg ?? 'text',
				outbox = b.from('sys_outbox'),
				sync = b.bind(key, 'text');
			// the rows a connection's latest entry gives `state`: the sync's entries of those statuses (an index's), then
			// each row by its key (the entry's text cast to the key's own type, so the key's index finds it)
			const given = (state: SyncStatus) => {
				const o = b.alias(),
					newer = b.alias();
				const record = pg === 'text' ? `${o}."record"` : `${o}."record"::${pg}`;
				return `${id} IN (SELECT ${record} FROM ${outbox} ${o} WHERE ${o}."sync" = ${sync} AND ${o}."status" IN (${OUTBOX_STATUS[state].map(lit).join(', ')}) AND ${sync_visible(`${o}."status"`, `${o}."error"`)} AND NOT EXISTS (SELECT 1 FROM ${outbox} ${newer} WHERE ${newer}."sync" = ${o}."sync" AND ${newer}."instance" = ${o}."instance" AND ${newer}."record" = ${o}."record" AND ${newer}."seq" > ${o}."seq" AND ${sync_visible(`${newer}."status"`, `${newer}."error"`)}))`;
			};
			// a row's state is the first of SYNC_STATUS given: one of `status`, unless an earlier one outside it is given too
			const states = p.status.map((state) =>
				conj(
					given(state),
					...SYNC_STATUS.slice(0, SYNC_STATUS.indexOf(state))
						.filter((s) => !p.status.includes(s))
						.map((s) => `NOT (${given(s)})`)
				)
			);
			return `(${states.join(' OR ')})`;
		}
		case 'one':
		case 'many':
		case 'count':
		case 'agg': {
			// a hop the statement tests on many rows is tested against its set, resolved once (`hop`)
			const set = b.few ? undefined : yield* hop(b, c, p, lv);
			const test = chooseTest({
				held: set !== undefined,
				gate: b.gate?.p === p ? b.gate.as : undefined
			});
			const column = set === undefined ? '' : `${a}.${q(set.column)}`;
			if (set !== undefined && test === 'drive')
				return `(${column} = ANY(ARRAY(SELECT k FROM ${set.set})))`;
			// tested by key against the set, hashed once (never joined: a plan would read the rows the set points at)
			const member =
				set === undefined ? '' : `COALESCE(${column} IN (SELECT k FROM ${set.set}), false)`;
			if (set !== undefined && test === 'member') return member;
			const r = yield* relation(b, c, p.rel, p.target, lv);
			const t = b.alias();
			// …and inside the test of one row, each hop by its set
			const few = b.few;
			b.few = false;
			const from = `FROM ${b.from(r.t.model.name)} ${t} WHERE ${conj(yield* r.link(a, t), yield* scope(b, r.t, t, lv))}`;
			const inner = p.t === 'agg' || p.t === 'count' ? 'true' : yield* pred(b, r.t, t, p.pred, lv);
			b.few = few;
			if (p.t === 'agg') {
				const f = yield* fieldOf(b, r.t, p.of, lv);
				const x =
					p.fn === 'sum' ? `COALESCE(sum(${t}.${q(f.column)}), 0)` : `${p.fn}(${t}.${q(f.column)})`;
				const pg = p.fn === 'sum' || p.fn === 'avg' ? 'numeric' : f.pg;
				return `((SELECT ${x} ${from}) ${p.op === 'ne' ? '<>' : OPS[p.op]} ${b.bind(comparable(p.arg), pg)})`;
			}
			if (p.t === 'count')
				return `((SELECT count(*) ${from}) ${p.op === 'ne' ? '<>' : OPS[p.op]} ${b.bind(p.n, 'int8')})`;
			// `none` holds where no child matches, `every` where none fails: the complement of the hop's set
			const not = p.t === 'many' && p.q !== 'some' ? 'NOT ' : '';
			const cond = p.t === 'many' && p.q === 'every' ? `NOT COALESCE(${inner}, false)` : inner;
			const exists =
				not === ''
					? `EXISTS (SELECT 1 ${from} AND ${cond})`
					: `(NOT EXISTS (SELECT 1 ${from} AND ${cond}))`;
			// past its bound a row is tested through the relationship, one lookup each: fenced, so no plan hashes the
			// whole related table instead
			return set === undefined || test === 'walk'
				? exists
				: `(CASE WHEN ${set.narrow} THEN ${not}${member} ELSE ${not}EXISTS (SELECT 1 ${from} AND ${cond} OFFSET 0) END)`;
		}
	}
});

/** A test of the value at a path: `value` the jsonb there, `text` its text (`#>>`), cast to `pg` to compare. */
function pathTest(b: Build, value: string, text: string, pg: string, t: PathTest): string {
	if (pg === 'jsonb' && (t.op === 'eq' || t.op === 'ne'))
		return `(${value} ${OPS[t.op]} ${b.bind(JSON.stringify(t.arg), 'jsonb')})`;
	const typed = pg === 'text' || pg === 'jsonb' ? text : `(${text})::${pg}`;
	const at = pg === 'jsonb' ? 'text' : pg;
	switch (t.op) {
		case 'contains':
			return `(${value} @> ${b.bind(JSON.stringify(t.arg), 'jsonb')})`;
		case 'null':
			return t.is
				? `(${value} IS NULL OR ${value} = 'null'::jsonb)`
				: `(${value} IS NOT NULL AND ${value} <> 'null'::jsonb)`;
		case 'like':
			return `(${typed} ILIKE ${b.bind(t.arg, 'text')})`;
		case 'in': {
			const hit = `(${typed} = ANY(${b.bind(
				t.args.map((x) => comparable(x)),
				`${at}[]`
			)}))`;
			return t.negated ? `(NOT COALESCE(${hit}, false))` : hit;
		}
		default:
			return `(${typed} ${OPS[t.op]} ${b.bind(comparable(t.arg), at)})`;
	}
}

// ── rows ──
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const iso = (x: string) => `to_char(${x} AT TIME ZONE 'UTC', ${ISO})`;
/** A decimal as its exact text. */
const dec = (x: string) => `to_jsonb(${x}::text)`;
/** A column in wire form as jsonb: decimals, dates and instants as their text; periods as
 * `{ from, to }` / `{ start, end }` of those; a polymorphic relation as `{ model, id }`. */
export function wire(f: FieldInfo, x: string, a: string): string {
	if (f.arms !== undefined)
		return `(CASE ${f.arms.map((arm) => `WHEN ${a}.${q(`${f.column}__${arm}`)} IS NOT NULL THEN jsonb_build_object('model', ${lit(arm)}, 'id', ${a}.${q(`${f.column}__${arm}`)})`).join(' ')} END)`;
	if (f.pg === 'numeric') return dec(x);
	if (f.pg === 'timestamptz') return `to_jsonb(${iso(x)})`;
	if (f.pg === 'date' || f.pg === 'time') return `to_jsonb(${x}::text)`;
	if (f.pg === 'vector') return `(${x}::text::jsonb)`;
	if (f.pg === 'point')
		return `(CASE WHEN ${x} IS NOT NULL THEN jsonb_build_object('lat', (${x})[1], 'lng', (${x})[0]) END)`;
	if (f.pg === 'daterange')
		return `(CASE WHEN ${x} IS NOT NULL THEN jsonb_build_object('from', lower(${x})::text, 'to', CASE WHEN NOT upper_inf(${x}) THEN (upper(${x}) - 1)::text END) END)`;
	if (f.pg === 'tstzrange')
		return `(CASE WHEN ${x} IS NOT NULL THEN jsonb_build_object('start', ${iso(`lower(${x})`)}, 'end', CASE WHEN NOT upper_inf(${x}) THEN ${iso(`upper(${x})`)} END) END)`;
	return `to_jsonb(${x})`;
}
/** A JSON string of text that needs no escaping (ids, dates, decimals, formatted instants); `null` for SQL null. */
const plainString = (text: string) => `coalesce('"' || ${text} || '"', 'null')`;
/** A stored value as `jsonb` prints it, written as text (`to_jsonb(x)::text`, its common types without building one). */
const valueText = (pg: string, x: string) =>
	pg === 'uuid' || pg === 'date' || pg === 'time'
		? plainString(`(${x})::text`)
		: pg === 'text'
			? `coalesce(to_json(${x})::text, 'null')`
			: pg === 'bool' || pg === 'int8' || pg === 'int4' || pg === 'jsonb'
				? `coalesce((${x})::text, 'null')`
				: jsonText(`to_jsonb(${x})`);
/** A column in wire form (`wire`) as `jsonb` prints it, written as text: never null (`null`). */
function wire_text(f: FieldInfo, x: string, a: string): string {
	if (f.arms !== undefined) return jsonText(wire(f, x, a));
	if (f.pg === 'numeric') return plainString(`(${x})::text`);
	if (f.pg === 'timestamptz') return plainString(iso(x));
	return f.pg === 'uuid' ||
		f.pg === 'date' ||
		f.pg === 'time' ||
		f.pg === 'text' ||
		f.pg === 'bool' ||
		f.pg === 'int8' ||
		f.pg === 'int4' ||
		f.pg === 'jsonb'
		? valueText(f.pg, x)
		: jsonText(wire(f, x, a));
}
const item = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	name: string,
	lv: Level
) {
	const f = yield* fieldOf(b, c, name, lv);
	const text = wire_text(f, `${a}.${q(f.column)}`, a);
	const m: Member = [name, TOUCHED.has(name) ? `E'\\t' || ${text}` : text];
	return m;
});
/**
 * The columns a level's layers and label read its rows by: its key, each one-relation's own column (one an arm), and
 * each relation its label crosses. `undefined` for a level without either: nothing reads its rows as a set.
 */
const links = (b: Build, c: ExposureInfo, s: SelectIR): readonly string[] | undefined => {
	const rels = Object.entries(s.relations);
	// a label across a relation reads the record each row names, as a layer does
	const hops =
		c.model.record_label?.stored === false && !b.staged
			? c.model.record_label.paths.flatMap((path) => {
					const [field = path, ...tail] = path.split('.');
					return tail.length > 0 && c.model.one.has(field) ? [field] : [];
				})
			: [];
	if (rels.length === 0 && hops.length === 0) return undefined;
	const out = new Set([...c.model.key, ...hops]);
	for (const column of out) b.touch(c.model.name, column);
	// a layer's own link rides on the rows
	b.selecting++;
	for (const [rel, r] of rels) {
		const one = c.model.one.get(rel);
		if (one !== undefined)
			for (const target of r.targets ?? [r.target]) {
				const fk = one.targets.length > 1 ? `${rel}__${target}` : rel;
				out.add(fk);
				b.touch(c.model.name, fk);
			}
	}
	b.selecting--;
	return [...out];
};
/** A level's rows as a named set of their links (`links`), read by every layer below it; `undefined` without layers. */
const rowsOf = (
	b: Build,
	c: ExposureInfo,
	s: SelectIR,
	a: string,
	from: string,
	carry: readonly string[] = []
) => {
	const columns = links(b, c, s);
	return columns === undefined
		? undefined
		: b.cte(
				`SELECT ${[...columns.map((column) => `${a}.${q(column)}`), ...carry].join(', ')} FROM ${from}`
			);
};
/**
 * The members of one level's row: the key, the fields, its label, its translations, and each selected relation as its rows read for the
 * whole level at once (`arm`). `rows` names the level's rows as a set (`rowsOf`) when it has layers.
 */
export const items: (
	b: Build,
	c: ExposureInfo,
	a: string,
	s: SelectIR,
	lv: 'raw' | 'scoped',
	one?: boolean,
	rows?: string
) => Fx<Member[]> = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	s: SelectIR,
	lv: 'raw' | 'scoped',
	one: boolean = false,
	rows?: string
) {
	const key = c.model.key;
	for (const field of key) b.touch(c.model.name, field);
	const fields =
		s.fields ??
		(b.scope !== undefined ? default_fields(c, one || s.whole === true) : stored_fields(c.model));
	const readable = readableFields(b, c, lv),
		unread = (s.fields ?? []).filter(
			(f) => !key.includes(f) && !readable.includes(f) && s.relations[f] === undefined
		);
	if (unread.length > 1)
		return yield* invalid(
			`'${c.path}' has no readable fields ${unread.map((f) => `'${f}'`).join(', ')}; it exposes: ${readable.join(', ')}`
		);
	b.selecting++;
	const out: Member[] = [
		...key.map((k): Member => [k, valueText(c.model.fields.get(k)?.pg ?? 'text', `${a}.${q(k)}`)]),
		...(yield* Effect.forEach(
			fields.filter((f) => !key.includes(f) && s.relations[f] === undefined),
			(f) => item(b, c, a, f, lv)
		))
	];
	const relations = Object.entries(s.relations);
	if (relations.length > 0 && rows === undefined)
		return yield* invalid(`'${c.path}' reads its layers without its rows`);
	for (const [rel, r] of relations) out.push([rel, yield* arm(b, c, a, rel, r, lv, rows ?? '')]);
	b.selecting--;
	// a label across records reads what the commit has yet to generate on the other one, and a callback reads no label
	if (c.model.record_label?.stored === false && !b.staged) {
		const label = yield* recordLabel(b, c, a, lv, undefined, undefined, rows);
		const fallback = key.length === 1 ? `${keyAt(b, c, a)}::text` : 'NULL::text';
		out.push([
			'$label',
			`coalesce(to_json(coalesce(${label ?? 'NULL::text'}, ${fallback}))::text, 'null')`
		]);
	}
	const spoken = b.i18n ? c.model.translated.filter((f) => fields.includes(f)) : [];
	if (spoken.length > 0) {
		b.selecting++;
		b.touch(c.model.name, I18N_COLUMN);
		b.selecting--;
		const kept = spoken.map((f) => `${lit(f)}, ${a}.${q(I18N_COLUMN)} -> ${lit(f)}`);
		out.push(['$i18n', `jsonb_strip_nulls(jsonb_build_object(${kept.join(', ')}))::text`]);
	}
	return out;
});
/** The root level's members, and the scope's own root members over the same row. */
const root = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	s: SelectIR,
	lv: Level,
	one: boolean,
	rows: string | undefined
) {
	const references = yield* labelReferences(b, c, a, lv);
	const link = c.model.label_link;
	const label: Member[] =
		link === undefined ||
		(lv === 'scoped' && ![link.model, link.record].every((f) => exposed_field(c, f)))
			? []
			: [
					[
						'$label',
						`coalesce(to_json(coalesce(${[...references.map((ref) => `(SELECT ${ref.label} FROM ${ref.from} WHERE ${ref.where} LIMIT 1)`), `${a}.${q(link.record)}::text`].join(', ')}))::text, 'null')`
					]
				];
	return [...(yield* items(b, c, a, s, lv, one, rows)), ...label, ...(b.root?.(c.name, a) ?? [])];
});
/**
 * One level's rows as JSON text, in order: `from` (`FROM … WHERE …`) in `order`, `limit` rows at most, each row printed
 * once it is read, after the order and the limit (`SELECT <text> FROM (SELECT a.* …) a`). A level with layers names its
 * rows first (`rowsOf`, from `from` in its order and limit) and reads them again by key (`again`), so each layer reads
 * all of them at once. `columns` are more of the inner row's columns (`a."<name>"` outside); `tail` more members.
 */
const printed = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	s: SelectIR,
	lv: Level,
	o: {
		readonly one: boolean;
		readonly from: string;
		readonly order: string | null;
		readonly limit: string | null;
		readonly columns: readonly (readonly [string, string])[];
		readonly tail: (a: string) => readonly Member[];
		readonly again: (rows: string) => string;
		/** The rows already found as a set of their links, in order (`links`), when the source finds them so. */
		readonly found?: string | undefined;
		/** More columns its named rows carry for `again` to read (`<sql> AS <name>`). */
		readonly carry?: readonly string[] | undefined;
	}
) {
	const ordered = `${o.order === null ? '' : ` ORDER BY ${o.order}`}`;
	const rows =
		o.found !== undefined && links(b, c, s) !== undefined
			? b.cte(o.found)
			: rowsOf(
					b,
					c,
					s,
					a,
					`${o.from}${ordered}${o.limit === null ? '' : ` LIMIT ${o.limit}`}`,
					o.carry
				);
	const inner = `SELECT ${[`${a}.*`, ...o.columns.map(([name, sql]) => `${sql} AS ${q(name)}`)].join(', ')} FROM ${rows === undefined ? `${o.from}${ordered}${o.limit === null ? '' : ` LIMIT ${o.limit}`}` : `${o.again(rows)}${ordered}`}`;
	const members = [...(yield* root(b, c, a, s, lv, o.one, rows)), ...o.tail(a)];
	return `SELECT ${object_text(members)} AS j FROM (${inner}) ${a}`;
});
/** The rows of `c` at alias `a` whose key is among those of `rows`. */
const keyIn = (b: Build, c: ExposureInfo, a: string, rows: string) => {
	for (const k of c.model.key) b.touch(c.model.name, k);
	const [only, ...more] = c.model.key;
	return only !== undefined && more.length === 0
		? `${a}.${q(only)} = ANY(ARRAY(SELECT ${q(only)} FROM ${rows}))`
		: `(${c.model.key.map((k) => `${a}.${q(k)}`).join(', ')}) IN (SELECT ${c.model.key.map(q).join(', ')} FROM ${rows})`;
};
/** A map's member for the row at `a`: the JSON text kept under its key (`->>`), `fallback` when there is none. */
const lookup = (map: string, key: string, fallback: string) =>
	`coalesce(${map} ->> (${key})::text, ${fallback})`;
/**
 * A relation's value on every row of a level, read for the whole level at once (`rows`, its rows as a set): one
 * statement-level map of its rows' text, keyed by the row each belongs to, which each row looks its own up in. A
 * one-relation reads its targets by their key; a many-relation its rows through the relationship's index, numbered
 * per parent in its order and kept to its limit; an aggregate its measures, grouped by parent.
 */
const arm = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	rel: string,
	r: RelSelectIR,
	lv: Level,
	rows: string
) {
	if (!r.many) {
		// whichever target the row holds (at most one arm column is set), its row tagged with its `model`
		const arms = yield* Effect.forEach(r.targets ?? [r.target], (target) =>
			Effect.gen(function* () {
				const x = yield* relation(b, c, rel, target, lv);
				if (x.fk === undefined) return yield* invalid(`'${c.name}.${rel}' is not a one-relation`);
				const t = b.alias(),
					key = keyAt(b, x.t, t);
				// a ref layer's `where` nulls the row where it fails, as its scope does
				const from = `${b.from(x.t.model.name)} ${t} WHERE ${conj(`${key} = ANY(ARRAY(SELECT ${q(x.fk)} FROM ${rows}))`, yield* scope(b, x.t, t, lv), r.where === undefined ? null : yield* pred(b, x.t, t, r.where, lv))}`;
				const s = r.targetSelects?.[target] ?? r.select;
				const members = yield* items(b, x.t, t, s, lv, false, rowsOf(b, x.t, s, t, from));
				if (r.targets !== undefined) members.push(['model', lit(JSON.stringify(target))]);
				return `((SELECT jsonb_object_agg(${key}::text, ${object_text(members)}) FROM ${from}) ->> ${a}.${q(x.fk)}::text)`;
			})
		);
		return `coalesce(${arms.join(', ')}, 'null')`;
	}
	const x = yield* relation(b, c, rel, r.target, lv);
	const many = c.model.many.get(rel);
	if (many === undefined) return yield* invalid(`'${c.name}' has no relation '${rel}'`);
	const t = b.alias(),
		parent = c.model.key[0] ?? 'id',
		ids = `ARRAY(SELECT ${q(parent)} FROM ${rows})`;
	// the rows of every parent, each with the parent it belongs to: its column, or a pair the join table holds (`$p`)
	const through = many.through;
	const j = b.alias();
	const [joined, link] =
		through === undefined
			? [`${b.from(x.t.model.name)} ${t}`, `${t}.${q(many.column)} = ANY(${ids})`]
			: [
					`(SELECT DISTINCT ${j}.${q(through.from)} AS "$p", ${j}.${q(through.to)} AS "$c" FROM ${b.from(through.table)} ${j} WHERE ${j}.${q(through.from)} = ANY(${ids})) ${j} JOIN ${b.from(x.t.model.name)} ${t} ON ${keyAt(b, x.t, t)} = ${j}."$c"`,
					null
				];
	const owner = through === undefined ? `${t}.${q(many.column)}` : `${j}."$p"`;
	const where = conj(
		link,
		yield* scope(b, x.t, t, lv),
		r.where === undefined ? null : yield* pred(b, x.t, t, r.where, lv)
	);
	const key = keyAt(b, c, a);
	if (r.aggregate !== undefined) {
		const m = yield* measures(b, x.t, t, r.aggregate, lv);
		const from = `${joined}${m.joins} WHERE ${where}`;
		const text = object_text(m.cols.map(([name, sql]): Member => [name, jsonText(sql)]));
		if (m.groups.length === 0)
			return lookup(
				`(SELECT jsonb_object_agg(g.p, g.v) FROM (SELECT ${owner}::text AS p, ${text} AS v FROM ${from} GROUP BY ${owner}) g)`,
				key,
				// no rows of a parent are measured as none: the measures of an empty set, computed once
				`(SELECT ${text} FROM ${b.from(x.t.model.name)} ${t}${m.joins} WHERE false)`
			);
		const g = m.groups.map((k) => k.expr).join(', ');
		const take = r.page?._tag === 'Limit' ? r.page.limit : STORE_LIMITS.page.relationArm;
		return lookup(
			`(SELECT jsonb_object_agg(g.p, g.v) FROM (SELECT r."$p"::text AS p, ${listText('r.v', 'r."$n"')} AS v FROM (SELECT ${owner} AS "$p", ${text} AS v, row_number() OVER (PARTITION BY ${owner} ORDER BY ${g}) AS "$n" FROM ${from} GROUP BY ${owner}, ${g}) r WHERE r."$n" <= ${take} GROUP BY r."$p") g)`,
			key,
			`'[]'`
		);
	}
	const p = r.page;
	if (p._tag === 'Limit' && p.after !== undefined)
		return yield* invalid(`relation arm '${rel}' takes no cursor`);
	const limit = p._tag === 'All' ? STORE_LIMITS.page.relationArm + 1 : p.limit;
	const ord = (yield* order_by(b, x.t, t, r.order ?? [], lv))
		.map((k) => `${k.expr} ${k.dir}`)
		.join(', ');
	// numbered within its parent in its own order (the sort reads the rows' columns, not their text), then kept to its limit
	const numbered = `(SELECT ${t}.*${through === undefined ? '' : `, ${owner} AS "$p"`}, row_number() OVER (PARTITION BY ${owner} ORDER BY ${ord}) AS "$n" FROM ${joined} WHERE ${where}) ${t} WHERE ${t}."$n" <= ${limit}`;
	const by = through === undefined ? `${t}.${q(many.column)}` : `${t}."$p"`;
	const members = yield* items(
		b,
		x.t,
		t,
		r.select,
		lv,
		false,
		rowsOf(b, x.t, r.select, t, numbered)
	);
	return lookup(
		`(SELECT jsonb_object_agg(g.p, g.v) FROM (SELECT ${by}::text AS p, ${listText(object_text(members), ord)} AS v FROM ${numbered} GROUP BY ${by}) g)`,
		key,
		`'[]'`
	);
});

/** Great-circle metres from a `point` column to a point (haversine, mean Earth radius). */
function metres(b: Build, x: string, pt: { lat: number; lng: number }): string {
	const [lat, lng, plat, plng] = [
		`(${x})[1]`,
		`(${x})[0]`,
		b.bind(pt.lat, 'float8'),
		b.bind(pt.lng, 'float8')
	];
	return `(6371008.8 * 2 * asin(sqrt(power(sin(radians(${lat} - ${plat}) / 2), 2) + ${b.once(`cos(radians(${plat}))`)} * cos(radians(${lat})) * power(sin(radians(${lng} - ${plng}) / 2), 2))))`;
}
// ── order and keyset cursors ──
type Key = { expr: string; pg: string; dir: 'asc' | 'desc' };
const UNORDERED = new Set([...UNSORTABLE, 'daterange', 'tstzrange']);
/** Stored types PostgreSQL has no least or greatest of. */
const UNMEASURED = new Set(['bool', 'jsonb']);
/** A sort key that is a row's own column (`a0."name"`), read as it is stored. */
const column = /^a\d+\."(?:[^"]|"")+"$/;
/**
 * The sort keys, then the primary key's columns: a total order, so a keyset cursor is exact. A related key is a lookup of
 * the row it names, or with `joins`, a column of that row joined once to the scan (`joined`).
 */
const order_by = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	o: Order,
	lv: Level,
	first: readonly Key[] = [],
	joins?: Joins
) {
	const keys = yield* Effect.forEach(o, ({ field, dir, near }) =>
		Effect.gen(function* () {
			const own = !field.includes('.');
			const [head = field, ...rest] = field.split('.');
			const inline = own ? undefined : c.model.fields.get(head);
			const leaf = inline?.shape === undefined ? undefined : inline_leaf(inline, rest);
			if (!own && leaf === undefined && lv === 'scoped') yield* readable(b, c, field, lv);
			// a related key is a scalar subselect over the same joins and scopes as a filter; a missing or unseen target is null
			const { expr, f } = own
				? { expr: yield* col(b, c, a, field, lv), f: yield* fieldOf(b, c, field, lv) }
				: leaf !== undefined
					? {
							expr: `((${yield* col(b, c, a, head, lv)} #>> ${json_path(rest)})${leaf.pg === 'text' ? '' : `::${leaf.pg}`})`,
							f: leaf
						}
					: joins === undefined
						? yield* path(b, c, a, field, lv)
						: yield* joined(b, c, a, field, lv, joins);
			// nearest first: the distance is the key, so a cursor pages by it like any number (a row without a point sorts last)
			// ponytail: haversine per row, no KNN index use; order by the GiST `<->` when a large table needs nearest-N fast
			if (near !== undefined) {
				if (f.kind !== 'point') return yield* invalid(`'${field}' is not a point`);
				const k: Key = { expr: metres(b, expr, near), pg: 'float8', dir: 'asc' };
				return k;
			}
			if (f.period_of !== undefined) {
				const k: Key = {
					expr: `lower(${expr})`,
					pg: f.period_of === 'date' ? 'date' : 'timestamptz',
					dir
				};
				return k;
			}
			if (UNORDERED.has(f.kind) || UNORDERED.has(f.pg) || f.many === true)
				return yield* invalid(`'${field}' has no order`);
			const k: Key = { expr, pg: f.pg, dir };
			return k;
		})
	);
	for (const field of c.model.key) b.touch(c.model.name, field);
	const tail: Key[] = c.model.key.map((k) => ({
		expr: `${a}.${q(k)}`,
		pg: c.model.fields.get(k)?.pg ?? 'text',
		dir: 'asc'
	}));
	return [...first, ...keys, ...tail];
});
/** A related sort key (`account.name`): each hop an exposed one-relation into a level the reader reads, and the field
 * exposed there; else `invalid_input`. */
const readable = Effect.fnUntraced(function* (b: Build, c: ExposureInfo, p: string, lv: Level) {
	const bad = (why: string) =>
		Effect.fail(StoreError.of('invalid_input', 'decode', `order_by '${p}': ${why}`));
	const steps = p.split('.');
	let x = c;
	for (const s of steps.slice(0, -1)) {
		const rel = x.model.one.get(s);
		const [target] = rel?.targets ?? [];
		if (rel === undefined || target === undefined || rel.targets.length > 1)
			return yield* bad(`'${x.path}.${s}' is not a relation this caller reads`);
		const t = yield* level(b, x, s, target, lv).pipe(Effect.catch((error) => bad(error.message)));
		if (lv === 'scoped' && b.scope?.rows(t.path, b.queryOf(t.path))?.length === 0)
			return yield* bad(`'${t.path}' is not read by this caller`);
		x = t;
	}
	const last = steps.at(-1) ?? p;
	if (!exposed_field(x, last))
		return yield* bad(`'${x.name}.${last}' is not a field this caller reads`);
});
/** FNV-1a over what picks and orders a query's rows, not its page or the fields it reads: a cursor is bound to those (`bad_cursor` otherwise). */
export function query_hash(ir: unknown): string {
	let h = 0x811c9dc5;
	for (const ch of JSON.stringify(ir)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
	return (h >>> 0).toString(36);
}
const encodePayload = Schema.encodeSync(CursorPayload);
export function encode_cursor(h: string, values: readonly (string | null)[]): string {
	return encodePayload({ h, k: values });
}
const cursorPayload = Schema.decodeUnknownResult(CursorPayload);
/** Decode a cursor payload without throwing, for validating cached paged templates. */
export function decode_cursor_payload(
	cursor: string
): { readonly h: string; readonly k: readonly (string | null)[] } | undefined {
	const decoded = cursorPayload(cursor);
	return Result.isSuccess(decoded) ? decoded.success : undefined;
}
const decodeCursor = (cursor: string, h: string, n: number): Fx<readonly (string | null)[]> => {
	const decoded = cursorPayload(cursor);
	return Result.isSuccess(decoded) && decoded.success.h === h && decoded.success.k.length === n
		? Effect.succeed(decoded.success.k)
		: Effect.fail(
				StoreError.of('bad_cursor', 'decode', 'the cursor does not belong to this query')
			);
};
/** Rows after the cursor position: ASC puts nulls last, DESC first, as Postgres orders by default. */
function seek(b: Build, keys: readonly Key[], values: readonly (string | null)[]): string {
	const branches: string[] = [];
	keys.forEach((k, i) => {
		const v = values[i] ?? null;
		if (k.dir === 'asc' && v === null) return;
		const eq = keys.slice(0, i).map((p, j) => {
			const at = values[j] ?? null;
			return at === null
				? `${p.expr} IS NULL`
				: `${p.expr} = ${b.bind(at, p.pg, { kind: 'cursor', index: j, pg: p.pg })}`;
		});
		const after =
			k.dir === 'asc'
				? `(${k.expr} > ${b.bind(v, k.pg, { kind: 'cursor', index: i, pg: k.pg })} OR ${k.expr} IS NULL)`
				: v === null
					? `${k.expr} IS NOT NULL`
					: `${k.expr} < ${b.bind(v, k.pg, { kind: 'cursor', index: i, pg: k.pg })}`;
		branches.push(`(${[...eq, after].join(' AND ')})`);
	});
	if (branches.length === 0) return 'false';
	// the leading key's own bound, implied by the branches: an index on it starts at the cursor, so a later page reads
	// from where the last one stopped instead of walking every row before it
	const [lead] = keys,
		from = values[0] ?? null;
	const bound =
		lead === undefined
			? null
			: lead.dir === 'asc'
				? from === null
					? `${lead.expr} IS NULL`
					: `(${lead.expr} >= ${b.bind(from, lead.pg, { kind: 'cursor', index: 0, pg: lead.pg })} OR ${lead.expr} IS NULL)`
				: from === null
					? null
					: `${lead.expr} <= ${b.bind(from, lead.pg, { kind: 'cursor', index: 0, pg: lead.pg })}`;
	return `(${bound === null ? '' : `${bound} AND `}(${branches.join(' OR ')}))`;
}

// ── statements ──
/**
 * A compiled read: the statement, how its rows answer (`rows` a page, `one` a row or none, `agg` one aggregate row),
 * its page limit, and the cursor hash and key count a page's `next` is encoded with.
 */
export type Compiled = {
	sql: Sql;
	kind: 'rows' | 'one' | 'agg';
	limit: number | 'all' | null;
	hash: string;
	keys: number;
	/**
	 * The ways the statement can be printed as (`CompileOptions.way`): those a page found through a hop holds, one of
	 * which reads when it runs; and where it holds any other hop's set, `member` (each row tested against the set) and
	 * `walk` (each through the relationship). None for any other statement.
	 */
	ways: readonly Way[];
	/** Compiler-produced proof; opaque root SQL makes it incomplete and unusable for prospective safety. */
	dependencies: {
		readonly models: ReadonlyMap<string, ReadonlySet<string>>;
		/** Of `models`, what decides which rows the statement holds and in what order: its keys, filters, scope, sort and label. */
		readonly rows: ReadonlyMap<string, ReadonlySet<string>>;
		/**
		 * Of `models`, those read by condition: the statement's own unless its rows are named by key, and the related side
		 * of each hop a set holds. Every other is reached by its key or through a relationship, whose index reads it.
		 */
		readonly scanned: ReadonlySet<string>;
		readonly complete: boolean;
	};
};
const start = Effect.fnUntraced(function* (
	base: Catalog,
	model: string,
	options: CompileOptions,
	query = DEFAULT_QUERY
) {
	const cat = yield* catalog_for(base, model, query);
	const c = yield* exposure_of(cat, model);
	const lv: Level = options.scope !== undefined ? 'scoped' : 'raw';
	if (options.scope?.rows(model, query)?.length === 0)
		return yield* forbidden(`no held policy grants reading '${model}' as its '${query}' query`);
	return { c, b: new Build(cat, options, { root: model, query }), lv };
});
const pageLimit = (p: PageIR): number | 'all' => (p._tag === 'All' ? 'all' : p.limit);
/** A probe resolved before compiling: the vector a similarity read orders by, and how many rows it takes. */
export type Probe =
	| {
			readonly field: typeof SEMANTIC;
			readonly vector: readonly number[];
			readonly take: number;
			readonly from?: string | undefined;
			readonly where?: never;
	  }
	| {
			readonly field: string;
			readonly vector: readonly number[];
			readonly where?: Pred | undefined;
			readonly take: number;
			readonly from?: never;
	  };

/** `read`, `get`, `aggregate` or `similar` (with its probe resolved) as one statement. */
export const compile = Effect.fn('Store.compile')(function* (
	cat: Catalog,
	ir: ReadIR,
	options: CompileOptions = {},
	probe?: Probe
) {
	const { c, b, lv } = yield* start(cat, ir.model, options, ir.query);
	const a = b.alias();
	const table = `${b.from(c.model.name)} ${a}`;
	const one = (text: string): Fx<Compiled> =>
		Effect.map(b.sql(text), (sql): Compiled => ({
			sql,
			kind: 'one',
			limit: null,
			hash: '',
			keys: 0,
			ways: [],
			dependencies: b.dependencies()
		}));
	const nearest = (text: string, take: number): Fx<Compiled> =>
		Effect.map(b.sql(text), (sql): Compiled => ({
			sql,
			kind: 'rows',
			limit: take,
			hash: '',
			keys: 0,
			ways: [],
			dependencies: b.dependencies()
		}));
	if (ir.kind === 'get') {
		const id = c.model.fields.get('id');
		if (id === undefined)
			return yield* invalid(`'${c.name}' is keyed by its fields; read it by them`);
		if (id.pg === 'uuid' && !UUID_PATTERN.test(ir.id)) {
			b.unusable();
			return yield* one('SELECT NULL::text AS j WHERE false');
		}
		const key = `${a}."id" = ${b.bind(ir.id, id.pg, { kind: 'get_id', pg: id.pg })}`;
		b.few = fewRows({ named: true, pinned: false });
		const cond = conj(key, yield* scope(b, c, a, lv));
		b.few = false;
		return yield* one(
			yield* printed(b, c, a, ir.select, lv, {
				one: true,
				from: `${table} WHERE ${cond}`,
				order: null,
				limit: null,
				columns: [],
				tail: () => [],
				again: (rows) => `${table} WHERE ${keyIn(b, c, a, rows)}`
			})
		);
	}
	/** The nearest rows by `dist`, each with its `$distance`. */
	const distant = (select: SelectIR | undefined, dist: string, where: string, take: number) =>
		printed(b, c, a, select ?? { fields: null, relations: {} }, lv, {
			one: false,
			from: `${table} WHERE ${where}`,
			order: `${dist}, ${a}."id"`,
			limit: String(take),
			columns: [['$distance', `${dist}::float8`]],
			tail: (x) => [['$distance', jsonText(`to_jsonb(${x}."$distance")`)]],
			again: (rows) => `${table} WHERE ${keyIn(b, c, a, rows)}`
		});
	// a measure and a nearest read every row their filter keeps; a page does unless its rows are named by key
	if (ir.kind !== 'read') b.scanned.add(c.model.name);
	if (ir.kind === 'similar' && probe?.field === SEMANTIC) {
		b.unusable();
		// `search.semantic`'s platform embedding, cosine, probed by an embedded text or by a readable record's own vector
		if (c.model.semantic === undefined)
			return yield* invalid(`'${c.name}' declares no search.semantic`);
		b.touch(c.model.name, EMBEDDING_COLUMN);
		const x = `${a}.${q(EMBEDDING_COLUMN)}`,
			s = b.alias();
		const to =
			probe.from === undefined
				? `${b.bind(`[${probe.vector.join(',')}]`, 'vector')}`
				: `(SELECT ${s}.${q(EMBEDDING_COLUMN)} FROM ${b.from(c.model.name)} ${s} WHERE ${conj(`${s}."id" = ${b.bind(probe.from, 'uuid')}`, yield* scope(b, c, s, lv))})`;
		const dist = `(${x} <=> ${to})`;
		const where = conj(
			yield* scope(b, c, a, lv),
			`${dist} IS NOT NULL`,
			probe.from === undefined ? null : `${a}."id" <> ${b.bind(probe.from, 'uuid')}`,
			ir.where === undefined ? null : yield* pred(b, c, a, ir.where, lv)
		);
		return yield* nearest(yield* distant(ir.select, dist, where, probe.take), probe.take);
	}
	if (ir.kind === 'similar') {
		b.unusable();
		if (probe === undefined) return yield* invalid(`'${ir.index}' was not probed before compiling`);
		const index = c.model.indexes[ir.index];
		if (index === undefined)
			return yield* invalid(`'${c.name}' declares no search index '${ir.index}'`);
		if (probe.vector.length !== index.dim || !probe.vector.every(Number.isFinite))
			return yield* invalid(`the probe is not ${index.dim} finite numbers`);
		if (index.field === undefined) b.touch(c.model.name, index_column(ir.index));
		const x =
			index.field === undefined
				? `${a}.${q(index_column(ir.index))}`
				: yield* col(b, c, a, index.field, lv);
		const dist = `(${x} ${index.metric === 'cosine' ? '<=>' : index.metric === 'ip' ? '<#>' : '<->'} ${b.bind(`[${probe.vector.join(',')}]`, 'vector')})`;
		const where = conj(
			yield* scope(b, c, a, lv),
			`${x} IS NOT NULL`,
			probe.where === undefined ? null : yield* pred(b, c, a, probe.where, lv),
			ir.where === undefined ? null : yield* pred(b, c, a, ir.where, lv)
		);
		return yield* nearest(yield* distant(ir.select, dist, where, probe.take), probe.take);
	}
	if (ir.kind === 'aggregate') return yield* aggregate(b, c, a, ir, lv);
	// A read. What its plan turns on is told from the request and the reader's scope before anything is printed, the plan
	// is chosen from that alone (`choosePage`), and the statement is printed as the plan says.
	const groups = ir.first_per ?? [];
	const groupOrder: Order = groups.map((field) => ({
		field,
		dir: ir.order?.find((key) => key.field === field)?.dir ?? 'asc'
	}));
	const ordering = [
		...groupOrder,
		...(ir.order ?? []).filter(({ field }) => !groups.includes(field))
	];
	const [head] = ordering;
	// a policy's arm compiles raw (its own paths, no exposure), as `scope` compiles it; the read's own `where` as the read
	const arms = lv === 'scoped' ? b.scope?.rows(c.path, b.queryOf(c.path)) : undefined;
	const armHop = arms?.length === 1 ? gatedHop(arms[0]) : undefined,
		whereHop = gatedHop(ir.where);
	/** Whether a set can hold what a hop reaches: an `is`, or a `some` through the child's own column. */
	const held = (hop: Crossing | undefined) =>
		hop === undefined
			? undefined
			: hop.t === 'one' || c.model.many.get(hop.rel)?.through === undefined;
	const plan = choosePage({
		grouped: groups.length > 0,
		byId: c.model.key.length === 1 && c.model.key[0] === 'id',
		pinned: pinned(ir.where),
		// a search no order sorts is ranked; a distance, a related or an inline field is worked out for each row
		computed:
			(ir.search !== undefined && (ir.order?.length ?? 0) === 0) ||
			head?.near !== undefined ||
			(head !== undefined && head.field.includes('.') && !c.model.fields.has(head.field)),
		arm: held(armHop),
		where: held(whereHop)
	});
	b.few = plan.few;
	if (!plan.few) b.scanned.add(c.model.name);
	let search: string | null = null;
	let first: Key[] = [];
	/** The read's own search document when it is built as the read runs: built once a row (`lateral`), and what reads it. */
	let built:
		{ readonly lateral: string; readonly match: string; readonly first: Key[] } | undefined;
	if (ir.search !== undefined) {
		if (c.model.search.length === 0)
			return yield* invalid(`'${c.name}' declares no searchable fields`);
		// the term is folded and tokenized by the document's own functions (native words and CJK runs as prefixes,
		// romanized spellings, pinyin joins, Latin skeletons); a row meeting any lexeme is found, and one holding every
		// native word ranks first, then by how much of the query landed. A term of noise is no tsquery: no rows.
		const hybrid = probe?.field === SEMANTIC;
		if (hybrid && probe !== undefined) {
			b.unusable();
			// `/semantic`: retrieve vector and lexical top-K candidates in bounded CTEs so PostgreSQL uses the
			// pgvector HNSW/IVFFlat index (`ORDER BY <vec_col> <=> $param LIMIT <k>`) and GIN FTS index cleanly,
			// then fuse both rankings by reciprocal rank (k = 60); one page, no cursor.
			if (c.model.semantic === undefined)
				return yield* invalid(`'${c.name}' declares no search.semantic`);
			if (ir.page._tag === 'Limit' && ir.page.after !== undefined)
				return yield* invalid('a /semantic search reads one page');
			b.touch(c.model.name, EMBEDDING_COLUMN);
			const keyCols = c.model.key;
			for (const field of keyCols) b.touch(c.model.name, field);
			const keyList = (alias: string) => keyCols.map((k) => `${alias}.${q(k)}`).join(', ');
			const keyJoin = (left: string, right: string) =>
				keyCols.map((k) => `${left}.${q(k)} = ${right}.${q(k)}`).join(' AND ');
			const keyCoalesce = (left: string, right: string) =>
				keyCols.map((k) => `COALESCE(${left}.${q(k)}, ${right}.${q(k)}) AS ${q(k)}`).join(', ');
			const keyOrder = (alias: string) => keyCols.map((k) => `${alias}.${q(k)} asc`).join(', ');
			const limit = pageLimit(ir.page),
				take = limit === 'all' ? STORE_LIMITS.page.all + 1 : limit,
				rerankPage = probe.take > 0 ? probe.take : 100,
				candidateLimit = Math.min(STORE_LIMITS.page.all + 1, Math.max(rerankPage, take * 4));
			const v = b.alias(),
				vt = b.alias(),
				l = b.alias(),
				ft = b.alias(),
				fr = b.alias(),
				vr = b.alias(),
				f = b.alias();
			const vx = `${v}.${q(EMBEDDING_COLUMN)}`,
				vecParam = b.bind(`[${probe.vector.join(',')}]`, 'vector'),
				vWhere = conj(
					yield* scope(b, c, v, lv),
					ir.where === undefined ? null : yield* pred(b, c, v, ir.where, lv),
					`${vx} IS NOT NULL`
				);
			const cleanText = ir.search.replace(/^\/semantic\s+/, ''),
				lDoc = yield* searchDoc(b, c, l, lv),
				lTerm = b.bind(cleanText, 'text'),
				lAny = b.once(`fus_search_query(${lTerm}, false)`),
				lLinked = yield* searchLinks(b, c, l, cleanText, [], lv),
				lOwn = matches(lDoc, lAny),
				lMatch = lLinked.length === 0 ? lOwn : `(${lOwn} OR ${lLinked.join(' OR ')})`,
				lRank = `(coalesce(${lDoc.doc} @@ ${b.once(`fus_search_query(${lTerm}, true)`)}, false)::int * 2 + coalesce(ts_rank('{1,1,1,1}', ${lDoc.doc}, ${lAny}), 0) + 0.1 / (1 + length(${lDoc.doc})))`,
				lWhere = conj(
					yield* scope(b, c, l, lv),
					ir.where === undefined ? null : yield* pred(b, c, l, ir.where, lv),
					lMatch
				);
			b.cte(
				`SELECT ${keyList(v)}, (${vx} <=> ${vecParam}) AS d FROM ${b.from(c.model.name)} ${v} WHERE ${vWhere} ORDER BY ${vx} <=> ${vecParam} LIMIT ${candidateLimit}`,
				'$vec',
				true
			);
			b.cte(
				`SELECT ${keyList(vt)}, rank() OVER (ORDER BY ${vt}.d) AS r FROM "$vec" ${vt}`,
				'$vec_rank',
				true
			);
			b.cte(
				`SELECT ${keyList(l)}, ${lRank} AS s FROM ${b.from(c.model.name)} ${l} WHERE ${lWhere} ORDER BY ${lRank} DESC, ${keyOrder(l)} LIMIT ${candidateLimit}`,
				'$fts',
				true
			);
			b.cte(
				`SELECT ${keyList(ft)}, rank() OVER (ORDER BY ${ft}.s DESC) AS r FROM "$fts" ${ft}`,
				'$fts_rank',
				true
			);
			b.cte(
				`SELECT ${keyCoalesce(fr, vr)}, (COALESCE(1.0 / (60 + ${fr}.r), 0) + COALESCE(1.0 / (60 + ${vr}.r), 0))::float8 AS score FROM "$fts_rank" ${fr} FULL OUTER JOIN "$vec_rank" ${vr} ON ${keyJoin(fr, vr)}`,
				'$fused',
				true
			);
			const fused = `"$fused" ${f} JOIN ${table} ON ${keyJoin(a, f)}`;
			const body = yield* printed(b, c, a, ir.select, lv, {
				one: false,
				from: fused,
				order: `${f}.score DESC, ${keyOrder(a)}`,
				limit: String(take),
				columns: [],
				tail: () => [],
				again: (rows) => `${fused} WHERE ${keyIn(b, c, a, rows)}`
			});
			const sql = yield* b.sql(counted(body, ir.total === true ? { from: '"$fused"' } : null));
			const compiled: Compiled = {
				sql,
				kind: 'rows',
				limit: 'all',
				hash: '',
				keys: 0,
				ways: [],
				dependencies: b.dependencies()
			};
			return compiled;
		}
		const prevSearch = b.activeSearchSpec;
		const searchSpec: ParamSpec = { kind: 'search' };
		b.activeSearchSpec = searchSpec;
		try {
			const doc = yield* searchDoc(b, c, a, lv),
				term = b.bind(ir.search, 'text', searchSpec);
			// ranked, a row matching any word is found and those matching every word lead; sorted, nothing would lead, so a
			// row matches every word
			const ranks = (ir.order?.length ?? 0) === 0;
			const query = b.once(
				ranks ? `fus_search_query(${term}, false)` : `fus_search_filter(${term})`
			);
			const linked = yield* searchLinks(b, c, a, ir.search, [], lv);
			const match = (d: string, own = matches(doc, query, d)) =>
				linked.length === 0 ? own : `(${own} OR ${linked.join(' OR ')})`;
			const rank = (d: string): Key[] =>
				ranks
					? [
							{
								expr: `((coalesce(${d} @@ ${b.once(`fus_search_query(${term}, true)`)}, false)::int * 2 + coalesce(ts_rank('{1,1,1,1}', ${d}, ${query}), 0) + 0.1 / (1 + length(${d})))::float8)`,
								pg: 'float8',
								dir: 'desc'
							}
						]
					: [];
			search = match(doc.doc);
			first = rank(doc.doc);
			// a document built as the read runs (a label its reader reads scoped, a field it does not read) is built once a
			// row the stored one finds (or a link matches): the match and the rank read the one document
			if (doc.doc !== doc.index) {
				const d = b.alias();
				built = {
					lateral: ` CROSS JOIN LATERAL (SELECT ${doc.doc} AS d OFFSET 0) ${d}`,
					match: conj(
						doc.index === undefined
							? null
							: match(doc.index, `coalesce(${doc.index} @@ ${query}, false)`),
						match(`${d}.d`, `coalesce(${d}.d @@ ${query}, false)`)
					),
					first: rank(`${d}.d`)
				};
			}
		} finally {
			b.activeSearchSpec = prevSearch;
		}
	}
	for (const field of groups) {
		if (lv === 'scoped' && !exposed_field(c, field))
			return yield* invalid(`first_per '${field}' must be readable`);
		// (a period sorts by its start, and two that start together are two)
		if (c.model.fields.get(field)?.period_of !== undefined)
			return yield* invalid(`first_per '${field}' is a period; it groups by one value`);
	}
	// a computed sort key (a search's rank, a distance, a related or inline field) is computed once per row: the order,
	// the cursor and a later page's seek all read it, and each would compute it again. Led by one, a page sorts every row
	// its filter keeps: their ids and keys alone are read once (fenced), a related key joined once to the scan (never
	// looked up a row at a time), and sorted; then the page's own rows are read by id. Else a key a walk reaches is
	// computed for the rows it walks.
	const led = plan.order === 'sort';
	const joins: Joins = new Map();
	const keys = led
		? yield* order_by(b, c, a, ordering, lv, built?.first ?? first, joins)
		: yield* order_by(b, c, a, ordering, lv, first);
	const ranked = b.alias();
	const computed =
		groups.length === 0 ? keys.flatMap((k, i) => (column.test(k.expr) ? [] : [{ k, i }])) : [];
	const lateral =
		computed.length === 0 || led
			? ''
			: ` CROSS JOIN LATERAL (SELECT ${computed.map(({ k, i }) => `${k.expr} AS k${i}`).join(', ')} OFFSET 0) ${ranked}`;
	const sorted = keys.map((k, i) =>
		led
			? { ...k, expr: `${ranked}.${q(`$k${i}`)}` }
			: computed.some((x) => x.i === i)
				? { ...k, expr: `${ranked}.k${i}` }
				: k
	);
	const { page, total: _total, select: _select, ...rest } = ir;
	const h = query_hash(rest);
	const after =
		page._tag === 'Limit' && page.after !== undefined
			? seek(b, sorted, yield* decodeCursor(page.after, h, sorted.length))
			: null;
	const limit = pageLimit(page);
	const take = b.bind(limit === 'all' ? STORE_LIMITS.page.all + 1 : limit + 1, 'int', {
		kind: 'take'
	});
	// a page crossing a hop its filter takes whole reads it from the side its reader's scope keeps narrow (`bounds`),
	// decided before its filter compiles: a walked row is tested against the same set. A page led by a computed key reads
	// every row its filter keeps, from the related side whenever the hop's set is held.
	const gate = plan.gate === undefined ? undefined : plan.gate.of === 'arm' ? armHop : whereHop;
	let set: Hop | undefined;
	if (plan.gate !== undefined && gate !== undefined) {
		const forced =
			b.forced !== undefined && plan.gate.ways.includes(b.forced) ? FORCED[b.forced] : undefined;
		// a forced way reads the set held to the cap, whatever the planner's counts would bound it to
		const bound = b.cte(
			forced === undefined
				? bounds(plan.order, take, c.model.name, gate.target)
				: `SELECT ${CAP.d}::int8 AS d, ${CAP.m}::int8 AS m`,
			'$bound'
		);
		set = yield* hop(b, c, gate, plan.gate.of === 'arm' ? RAW : lv, {
			limit: `(SELECT ${formula_sql(COUNTED, { d: 'd', m: 'm' })} FROM ${bound})`,
			narrow: `(SELECT m FROM ${q(NARROW)})`
		});
		// decided once per statement: every way and count of the read reads the one answer
		const counted = { n: 'h.n', d: 'x.d', m: 'x.m' };
		if (set !== undefined)
			b.cte(
				forced === undefined
					? `SELECT ${within_sql('v', counted)} AS v, ${within_sql('m', counted)} AS m FROM (SELECT count(*) AS n FROM ${set.set}) h, ${bound} x`
					: `SELECT ${String(forced.v)} AS v, ${String(forced.m)} AS m`,
				NARROW
			);
	}
	// the page's filter with its gating hop crossed as one way does (`Build.gate`); `kept` walks it
	const way = (as: Way) =>
		Effect.gen(function* () {
			b.gate = gate === undefined || set === undefined ? undefined : { p: gate, as };
			const kept = [
				yield* scope(b, c, a, lv),
				ir.where === undefined ? null : yield* pred(b, c, a, ir.where, lv)
			];
			b.gate = undefined;
			return kept;
		});
	const kept = yield* way('walk');
	b.few = false;
	const filter = conj(...kept, search);
	const sort = sorted.map((k) => `${k.expr} ${k.dir}`).join(', ');
	// Seek only after choosing each group's first row; seeking inside DISTINCT would resurrect older rows.
	const source =
		groups.length === 0
			? table
			: `(SELECT DISTINCT ON (${keys
					.slice(0, groups.length)
					.map((k) => k.expr)
					.join(', ')}) ${a}.* FROM ${table} WHERE ${filter} ORDER BY ${sort}) ${a}`;
	// the filter as each of the plan's ways crosses the hop: from the related side, or testing each row it walks
	const crossed =
		plan.gate === undefined || set === undefined
			? undefined
			: yield* Effect.forEach(plan.gate.ways, (as) =>
					Effect.map(as === 'walk' ? Effect.succeed(kept) : way(as), (filter) => ({ as, filter }))
				);
	// each way keeps the same rows: one runs (`PAGE_RUNS`), the others' filters are false before they read a row
	const ways = <A>(rows: (when: string, kept: readonly (string | null)[], narrow: boolean) => A) =>
		crossed === undefined
			? null
			: crossed.map(({ as, filter }) =>
					rows(
						`(SELECT ${cond_sql(PAGE_RUNS[as], { v: 'v', m: 'm' })} FROM ${q(NARROW)})`,
						filter,
						as === 'drive'
					)
				);
	// a computed key's rows: every row the filter keeps, its keys computed once (the search document built once a row)
	const scanned = (when: string | null, kept: readonly (string | null)[]) =>
		`SELECT ${a}."id", ${keys.map((k, i) => `${k.expr} AS ${q(`$k${i}`)}`).join(', ')} FROM ${table}${built?.lateral ?? ''}${[...joins.values()].map((j) => ` ${j.sql}`).join('')} WHERE ${conj(when, ...kept, built === undefined ? search : built.match)}`;
	const keyed = led
		? `(SELECT ${ranked}."id", ${keys.map((_, i) => `${ranked}.${q(`$k${i}`)}`).join(', ')} FROM (${(ways(scanned) ?? [scanned(null, kept)]).join(' UNION ALL ')} OFFSET 0) ${ranked} WHERE ${after ?? 'true'} ORDER BY ${sort} LIMIT ${take}) ${ranked} JOIN ${table} ON ${a}."id" = ${ranked}."id"`
		: undefined;
	// the narrow way reads its few rows whole (fenced: no plan walks the order to find them), then orders them
	// a page with layers finds its rows as the set its layers read (their links): once, by whichever way runs
	const linked = links(b, c, ir.select);
	const found = (linked ?? ['id']).map((column) => `${a}.${q(column)}`).join(', ');
	const ids = led
		? null
		: ways((when, kept, narrow) =>
				narrow
					? `(SELECT ${found} FROM (SELECT ${a}.* FROM ${table} WHERE ${conj(when, ...kept, search)} OFFSET 0) ${a}${lateral} WHERE ${after ?? 'true'} ORDER BY ${sort} LIMIT ${take})`
					: `(SELECT ${found} FROM ${table}${lateral} WHERE ${conj(when, ...kept, search, after)} ORDER BY ${sort} LIMIT ${take})`
			);
	const from =
		keyed !== undefined
			? keyed
			: ids !== null
				? `${table}${lateral} WHERE ${a}."id" IN (${linked === undefined ? ids.join(' UNION ALL ') : `SELECT ${ranked}."id" FROM (${ids.join(' UNION ALL ')}) ${ranked}`})`
				: `${source}${lateral} WHERE ${groups.length === 0 ? conj(filter, after) : (after ?? 'true')}`;
	// the cursor aside: a total counts every page
	const counts = ways(
		(when, kept) => `(SELECT count(*) FROM ${table} WHERE ${conj(when, ...kept, search)})`
	);
	// each sort key a column of the page's rows, so a page's cursor (`$k`) reads what its order read
	const keyColumns =
		limit === 'all' ? [] : sorted.map((k, i): readonly [string, string] => [`$s${i}`, k.expr]);
	const body = yield* printed(b, c, a, ir.select, lv, {
		one: false,
		from,
		order: sort,
		limit: take,
		columns: keyColumns,
		tail: (x) =>
			keyColumns.length === 0
				? []
				: [
						[
							'$k',
							`jsonb_build_array(${keyColumns.map(([name]) => `${x}.${q(name)}::text`).join(', ')})::text`
						]
					],
		// read again by key: led by a computed key, with the keys its rows were found by (never computed again)
		again: (rows) =>
			led
				? `${rows} ${ranked} JOIN ${table} ON ${a}."id" = ${ranked}."id"`
				: `${table}${lateral} WHERE ${keyIn(b, c, a, rows)}`,
		found: ids === null ? undefined : ids.join(' UNION ALL '),
		carry: led ? keys.map((_, i) => `${ranked}.${q(`$k${i}`)}`) : undefined
	});
	const sql = yield* b.sql(
		counted(
			budgeted(
				body,
				limit === 'all' ? (options.allBytes ?? STORE_LIMITS.page.allBytes) : STORE_LIMITS.pageBytes
			),
			ir.total !== true
				? null
				: counts === null
					? { from: groups.length === 0 ? `${table} WHERE ${filter}` : `${source} WHERE true` }
					: { sum: counts }
		)
	);
	const compiled: Compiled = {
		sql,
		kind: 'rows',
		limit,
		hash: h,
		keys: keys.length,
		ways: [
			...new Set<Way>([
				...(crossed?.map(({ as }) => as) ?? []),
				...(b.tested ? (['member', 'walk'] as const) : [])
			])
		],
		dependencies: b.dependencies()
	};
	return compiled;
});

/**
 * Concurrent `get`s of one model and select as one statement: every row of the ids the reader reads, found through the
 * key as one set (`id = ANY(…)`, never a lookup an id) and each read once, in no order — its caller finds each by its
 * `id`; an id it did not find is no row — their layers read for all of them at once.
 */
export const compile_gets = Effect.fn('Store.compile_gets')(function* (
	cat: Catalog,
	model: string,
	ids: readonly string[],
	select: SelectIR,
	options: CompileOptions = {},
	query?: string
) {
	const { c, b, lv } = yield* start(cat, model, options, query);
	const a = b.alias();
	const id = c.model.fields.get('id');
	if (id === undefined)
		return yield* invalid(`'${c.name}' is keyed by its fields; read it by them`);
	const list = b.bind(
		ids.map((x) => (id.pg !== 'uuid' || UUID_PATTERN.test(x) ? x : null)),
		`${id.pg}[]`,
		{ kind: 'gets_ids', pg: id.pg }
	);
	b.few = fewRows({ named: true, pinned: false });
	const found = `${b.from(c.model.name)} ${a} WHERE ${conj(`${a}."id" = ANY(${list})`, yield* scope(b, c, a, lv))}`;
	b.few = false;
	const rows = rowsOf(b, c, select, a, found);
	const members = yield* root(b, c, a, select, lv, true, rows);
	return yield* b.sql(
		`SELECT ${object_text(members)} AS j FROM ${rows === undefined ? found : `${b.from(c.model.name)} ${a} WHERE ${keyIn(b, c, a, rows)}`}`
	);
});

const NUM = new Set(
	Object.entries(KIND)
		.filter(([, entry]) => entry.traits.summable)
		.map(([kind]) => kind)
);
/** A field reached by a one-relation path (`'account.region'`), each hop scoped. */
const path: (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: string,
	lv: Level
) => Fx<{ expr: string; f: FieldInfo }> = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: string,
	lv: Level
) {
	const [head = '', ...tail] = p.split('.');
	if (tail.length === 0 || c.model.fields.get(p) !== undefined) {
		const f = yield* fieldOf(b, c, p, lv);
		return { expr: yield* col(b, c, a, p, lv), f };
	}
	const rel = c.model.one.get(head);
	const [target] = rel?.targets ?? [];
	if (rel === undefined || rel.targets.length > 1 || target === undefined)
		return yield* invalid(`'${head}' is not a one-relation of '${c.name}'`);
	const r = yield* relation(b, c, head, target, lv);
	const t = b.alias();
	const inner = yield* path(b, r.t, t, tail.join('.'), lv);
	return {
		expr: `(SELECT ${inner.expr} FROM ${b.from(r.t.model.name)} ${t} WHERE ${conj(yield* r.link(a, t), yield* scope(b, r.t, t, lv))})`,
		f: inner.f
	};
});
/** Each one-relation an aggregate reaches, by its path: joined once to the scan, on the target's key under its scope. */
type Joins = Map<string, { readonly t: ExposureInfo; readonly x: string; readonly sql: string }>;
/** A field an aggregate measures or buckets by, its relation hops (`'account.region'`) joined once rather than looked up per row. */
const joined: (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: string,
	lv: Level,
	joins: Joins,
	prefix?: string
) => Fx<{ expr: string; f: FieldInfo; at: string }> = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	p: string,
	lv: Level,
	joins: Joins,
	prefix = ''
) {
	const [head = '', ...tail] = p.split('.');
	if (tail.length === 0 || c.model.fields.get(p) !== undefined) {
		const f = yield* fieldOf(b, c, p, lv);
		return { expr: yield* col(b, c, a, p, lv), f, at: a };
	}
	const [end = ''] = tail,
		of = c.model.fields.get(head)?.period_of;
	if (of !== undefined && tail.length === 1 && PERIOD_ENDS[of].includes(end)) {
		const x = yield* col(b, c, a, head, lv);
		// (days are kept to the day after the last)
		const last = of === 'date' ? `(upper(${x}) - 1)` : `upper(${x})`;
		return {
			expr: end === PERIOD_ENDS[of][0] ? `lower(${x})` : last,
			f: field_info(p, { kind: of, optional: true }),
			at: a
		};
	}
	const rel = c.model.one.get(head);
	const [target] = rel?.targets ?? [];
	if (rel === undefined || rel.targets.length > 1 || target === undefined)
		return yield* invalid(`'${head}' is not a one-relation of '${c.name}'`);
	const at = prefix === '' ? head : `${prefix}.${head}`;
	let hop = joins.get(at);
	if (hop === undefined) {
		const r = yield* relation(b, c, head, target, lv);
		const x = b.alias();
		// a key is unique: the join keeps every row once, null where the reader sees no target, as a lookup would
		hop = {
			t: r.t,
			x,
			sql: `LEFT JOIN ${b.from(r.t.model.name)} ${x} ON ${conj(yield* r.link(a, x), yield* scope(b, r.t, x, lv))}`
		};
		joins.set(at, hop);
	}
	return yield* joined(b, hop.t, hop.x, tail.join('.'), lv, joins, at);
});
/** What a period's ends are called, its first one first: `term.from`, `slot.end`. */
const PERIOD_ENDS: { readonly [of in 'date' | 'instant']: readonly string[] } = {
	date: ['from', 'to'],
	instant: ['start', 'end']
};
/** An aggregate's columns (name, SQL) over the rows at alias `a`, its bucket keys (`GROUP BY`), and the joins they read. */
const measures = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	ir: Measures,
	lv: Level
) {
	const cols: (readonly [string, string])[] = [];
	const groups: Key[] = [];
	const key: string[] = [];
	const joins: Joins = new Map();
	for (const bucket of ir.by) {
		const { expr, f, at } = yield* joined(b, c, a, bucket.field, lv, joins);
		let g = expr;
		let pg = f.pg;
		if (bucket.unit !== undefined) {
			if (f.many === true || (f.kind !== 'date' && f.kind !== 'instant' && f.kind !== 'period'))
				return yield* invalid(`'${bucket.field}' is not a date, an instant or a period`);
			// (a period falls in the unit it starts in)
			const day = f.kind === 'period' ? `lower(${expr})` : expr;
			g =
				f.pg === 'date' || f.pg === 'daterange'
					? `date_trunc('${bucket.unit}', ${day})::date`
					: `(date_trunc('${bucket.unit}', ${day}, ${b.bind(b.tz, 'text')}) AT TIME ZONE ${b.bind(b.tz, 'text')})::date`;
			pg = 'date';
			// (a list, a period or a stored object is one value: rows of the same one are a group)
		} else if (UNSORTABLE.has(f.kind) && f.pg !== 'jsonb')
			return yield* invalid(`'${bucket.field}' cannot be a bucket`);
		groups.push({ expr: g, pg, dir: 'asc' });
		key.push(
			`${lit(bucket.field)}, ${bucket.unit === undefined ? wire(f, g, at) : `to_jsonb(${g}::text)`}`
		);
	}
	if (key.length > 0) cols.push(['key', `jsonb_build_object(${key.join(', ')})`]);
	if (ir.count === true) cols.push(['count', 'count(*)']);
	for (const fn of ['sum', 'avg', 'min', 'max'] as const) {
		const fields = ir[fn];
		if (fields === undefined || fields.length === 0) continue;
		const pairs = yield* Effect.forEach(fields, (name) =>
			Effect.gen(function* () {
				const asked = yield* joined(b, c, a, name, lv, joins),
					whole =
						asked.f.kind === 'period' && asked.f.many !== true && (fn === 'min' || fn === 'max');
				// (a period is as early as its start)
				const { expr, f, at } = whole
					? yield* joined(
							b,
							c,
							a,
							`${name}.${asked.f.pg === 'daterange' ? 'from' : 'start'}`,
							lv,
							joins
						)
					: asked;
				if ((fn === 'sum' || fn === 'avg') && !NUM.has(f.kind))
					return yield* invalid(`'${name}' is not numeric`);
				if (UNORDERED.has(f.kind) || UNORDERED.has(f.pg) || UNMEASURED.has(f.pg) || f.many === true)
					return yield* invalid(`'${name}' cannot be aggregated`);
				const agg = `${fn}(${expr})`;
				return `${lit(name)}, ${fn === 'sum' || fn === 'avg' ? dec(`${agg}::numeric`) : wire(f, agg, at)}`;
			})
		);
		cols.push([fn, `jsonb_build_object(${pairs.join(', ')})`]);
	}
	if (cols.length === 0) return yield* invalid('an aggregate asks for something');
	return { cols, groups, joins: [...joins.values()].map((j) => ` ${j.sql}`).join('') };
});
const aggregate = Effect.fnUntraced(function* (
	b: Build,
	c: ExposureInfo,
	a: string,
	ir: Extract<ReadIR, { kind: 'aggregate' }>,
	lv: Level
) {
	const { cols, groups, joins } = yield* measures(b, c, a, ir, lv);
	// each measure a column, printed once the group is read
	const printed = (columns: readonly (readonly [string, string])[]) =>
		`SELECT ${object_text(columns.map(([name]): Member => [name, jsonText(`r.${q(name)}`)]))} AS j FROM (SELECT ${columns.map(([name, sql]) => `${sql} AS ${q(name)}`).join(', ')}`;
	const where = conj(
		yield* scope(b, c, a, lv),
		ir.where === undefined ? null : yield* pred(b, c, a, ir.where, lv)
	);
	const page = ir.page;
	if (groups.length === 0 || page === undefined) {
		const sql = yield* b.sql(
			`${printed(cols)} FROM ${b.from(c.model.name)} ${a}${joins} WHERE ${where}) r`
		);
		const compiled: Compiled = {
			sql,
			kind: 'agg',
			limit: null,
			hash: '',
			keys: 0,
			ways: [],
			dependencies: b.dependencies()
		};
		return compiled;
	}
	const { page: _, ...rest } = ir;
	const h = query_hash(rest);
	const having =
		page._tag === 'Limit' && page.after !== undefined
			? ` HAVING ${seek(b, groups, yield* decodeCursor(page.after, h, groups.length))}`
			: '';
	const limit = pageLimit(page);
	const take = limit === 'all' ? STORE_LIMITS.page.all + 1 : limit + 1;
	const cursor: readonly (readonly [string, string])[] =
		limit === 'all'
			? []
			: [['$k', `jsonb_build_array(${groups.map((k) => `${k.expr}::text`).join(', ')})`]];
	const sql = yield* b.sql(
		`${printed([...cols, ...cursor])} FROM ${b.from(c.model.name)} ${a}${joins} WHERE ${where} GROUP BY ${groups.map((g) => g.expr).join(', ')}${having} ORDER BY ${groups.map((g) => g.expr).join(', ')} LIMIT ${b.bind(take, 'int', { kind: 'take' })}) r`
	);
	const compiled: Compiled = {
		sql,
		kind: 'rows',
		limit,
		hash: h,
		keys: groups.length,
		ways: [],
		dependencies: b.dependencies()
	};
	return compiled;
});

/** Re-bind a cached plan template's parameter slots against new IR values and caller authority. Returns `undefined` if SQL structure must be recompiled. */
export const rebind_params = Effect.fnUntraced(function* (
	specs: readonly ParamSpec[],
	input: RebindInput
): Effect.fn.Return<readonly Json[] | undefined, StoreError> {
	const encode = (v: Json): Json => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
	const bindField = (
		raw: Json,
		t: Bound,
		arrayExpr: boolean
	): Fx<{ readonly ok: true; readonly value: Json } | { readonly ok: false }> =>
		Effect.map(fieldParam(raw, t), (bound) =>
			(t.pg.endsWith('[]') && EffectArray.isArray(bound)) !== arrayExpr
				? { ok: false }
				: { ok: true, value: encode(bound) }
		);
	const bindIn = (
		raw: Json,
		t: Bound,
		arrayExpr: boolean
	): Fx<{ readonly ok: true; readonly value: Json } | { readonly ok: false }> =>
		Effect.map(listParam(raw, t), (list) =>
			arrayExpr ? { ok: true, value: encode(list) } : { ok: false }
		);
	const params: Json[] = [];
	for (const spec of specs) {
		switch (spec.kind) {
			case 'fixed':
				params.push(spec.value);
				break;
			case 'get_id': {
				if (input.getId === undefined) return undefined;
				params.push(input.getId);
				break;
			}
			case 'gets_ids': {
				if (input.getsIds === undefined) return undefined;
				const list = input.getsIds.map((x) =>
					spec.pg !== 'uuid' || UUID_PATTERN.test(x) ? x : null
				);
				params.push(JSON.stringify(list));
				break;
			}
			case 'take': {
				if (input.take === undefined) return undefined;
				params.push(input.take);
				break;
			}
			case 'search': {
				if (input.search === undefined) return undefined;
				params.push(input.search);
				break;
			}
			case 'cursor': {
				const value = input.cursor?.[spec.index];
				if (value === undefined || value === null) return undefined;
				params.push(value);
				break;
			}
			case 'var': {
				if (input.resolve === undefined)
					return yield* invalid(`this read resolves no '${spec.operand._tag}' operand`);
				const raw = yield* input.resolve(spec.operand);
				if (spec.transform.mode === 'field') {
					const res = yield* bindField(raw, spec.transform, spec.arrayExpr);
					if (!res.ok) return undefined;
					params.push(res.value);
				} else if (spec.transform.mode === 'in') {
					const res = yield* bindIn(raw, spec.transform, spec.arrayExpr);
					if (!res.ok) return undefined;
					params.push(res.value);
				} else {
					params.push(encode(comparable(raw)));
				}
				break;
			}
			case 'ir': {
				const raw = input.irValues?.[spec.slot];
				if (raw === undefined) return undefined;
				if (spec.transform.mode === 'raw') {
					if (spec.arrayExpr) return undefined;
					params.push(encode(raw));
				} else if (spec.transform.mode === 'has') {
					if (!spec.arrayExpr) return undefined;
					params.push(JSON.stringify([raw]));
				} else if (spec.transform.mode === 'field') {
					const res = yield* bindField(raw, spec.transform, spec.arrayExpr);
					if (!res.ok) return undefined;
					params.push(res.value);
				} else {
					const res = yield* bindIn(raw, spec.transform, spec.arrayExpr);
					if (!res.ok) return undefined;
					params.push(res.value);
				}
				break;
			}
		}
	}
	return params;
});

/** The ids a predicate admits, compiled raw (no scope, no exposure): a grant arm, with its holder's operands. */
export const grant_sql = Effect.fn('Store.grant_sql')(function* (
	cat: Catalog,
	model: string,
	p: Pred,
	options: Omit<CompileOptions, 'scope'> = {}
) {
	const c = yield* exposure_of(cat, model),
		b = new Build(cat, options),
		a = b.alias();
	const normalized = normalizePredicate(p);
	b.few = fewRows({ pinned: pinned(normalized) });
	return yield* b.sql(
		`SELECT ${a}."id" AS id FROM ${b.from(c.model.name)} ${a} WHERE ${yield* pred(b, c, a, normalized, RAW)} ORDER BY ${a}."id"`
	);
});
/** For the live router and tests: a predicate under the reader's scope, as the WHERE of `SELECT id FROM <c>`. */
export const where_sql = Effect.fn('Store.where_sql')(function* (
	cat: Catalog,
	model: string,
	p: Pred,
	options: CompileOptions = {},
	query?: string
) {
	const { c, b, lv } = yield* start(cat, model, options, query);
	const a = b.alias();
	const normalized = normalizePredicate(p);
	b.few = fewRows({ pinned: pinned(normalized), staged: options.sources !== undefined });
	return yield* b.sql(
		`SELECT ${a}."id" AS id FROM ${b.from(c.model.name)} ${a} WHERE ${conj(yield* scope(b, c, a, lv), yield* pred(b, c, a, normalized, lv))} ORDER BY ${a}."id"`
	);
});
