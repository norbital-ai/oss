// The one predicate language: reads, grants, `check`, ref `where`, triggers and live routing. A read compares
// against values it is given: the time variables (`{ var: 'today' | 'now' }`) are edge spellings materialized before a
// read (a page passes `fuselage.clock(unit)`'s values, server code `ctx.today`).
import type { Literal } from './fields.ts';
import type {
	ModelName,
	Columns,
	ExposureSpecOf,
	IsUnion,
	LayerField,
	LayerRelation,
	ManyRels,
	OneRels,
	OneTarget,
	PathModel,
	ReadField,
	ReadRelation,
	RelTarget,
	RootOf,
	TargetName
} from './names.ts';
import type { Json, Point } from './values.ts';

/** A typed operand literal; which ones a position admits depends on the value's kind. */
export type Operand =
	| { field: string }
	| {
			var:
				| 'actor.id'
				| 'actor.email'
				| 'actor.phone'
				| 'actor.teams'
				| 'actor.team_tree'
				| 'actor.party'
				| 'actor.visitor'
				| 'actor.instance';
	  };
/** Caps: `and`/`or`/`not` and relation nesting together, and each list's items. */
export const WHERE_MAX_DEPTH = 16,
	WHERE_MAX_LIST = 10_000,
	ORDER_MAX_KEYS = 4;
/** A geographic area a `point` filter tests: a polygon, or a bounding box of two corners. */
export type Shape =
	{ readonly polygon: readonly Point[] } | { readonly bbox: readonly [Point, Point] };

type NumKind = 'int' | 'decimal' | 'money' | 'sum' | 'count' | 'number';
/** Kinds that compare with each other through a `{ field }` operand. */
type Family<K> = K extends { kind: NumKind }
	? 'num'
	: K extends { kind: 'text' | 'enum' | 'state' | 'currency' }
		? 'text'
		: K extends { kind: 'seq'; pattern: string }
			? 'text'
			: K extends { kind: 'seq' }
				? 'num'
				: K extends { kind: 'ref'; to: infer T }
					? `id:${T & string}`
					: K extends { kind: infer X extends string }
						? X
						: never;
type SameFamily<M, K> = {
	[P in keyof Columns<M> & string]: Family<Columns<M>[P]> extends Family<K> ? P : never;
}[keyof Columns<M> & string];
// Numeric kinds have two literal types but otherwise identical operators and operands.
type NumericKind<K> = K extends { kind: 'decimal' | 'money' | 'sum' }
	? { kind: 'decimal' }
	: K extends { kind: 'int' | 'number' | 'count' }
		? { kind: 'number' }
		: K;
type Ordered = { kind: NumKind | 'date' | 'instant' | 'time' | 'text' | 'seq' };

type ScalarVar = 'actor.id' | 'actor.email' | 'actor.phone' | 'actor.visitor' | 'actor.instance' | 'actor.party';
type VarRule = {
	'actor.id': 'a ref to sys_user (created_by, updated_by)';
	'actor.email': "a text field with format 'email'";
	'actor.phone': "a text field with format 'phone'";
	'actor.visitor': 'a text field';
	'actor.instance': 'a ref to sys_integration';
	'actor.party': 'a ref field';
};
// A var a position refuses matches an arm whose required `error` no literal carries: the type error names the rule.
type WrongVar<V extends ScalarVar, Rule = never> = V extends ScalarVar
	? { var: V; error: [Rule] extends [never] ? `${V} matches only ${VarRule[V]}` : Rule }
	: never;
// Operands a value position admits, by kind; S = static (check, unique, ref `where`), 'none' = pure value query (no actor vars).
// 'own' = a pure value query whose links also take what the linked model's own read offers.
type PureMode = 'none' | 'own';
type WhereMode = boolean | PureMode;
type WhereLit<K, S extends WhereMode> = Literal<K, S extends PureMode ? 'act' : false>;
type Dyn<K, S extends WhereMode> = S extends PureMode
	? never
	: S extends true
		? WrongVar<ScalarVar, 'a check, unique or ref where takes no actor variable; filter by actor in a policy output or a read'>
		: DynOk<K> | WrongVar<Exclude<ScalarVar, DynOk<K>['var']>>;
type DynOk<K> =
	| (K extends { kind: 'text'; format: 'email' } ? { var: 'actor.email' } : never)
	| (K extends { kind: 'text'; format: 'phone' } ? { var: 'actor.phone' } : never)
	/** The anonymous identity (`__Host-fuselage-visitor`): guest-owned rows on a text field, scoped per browser. */
	| (K extends { kind: 'text' } ? { var: 'actor.visitor' } : never)
	| (K extends { kind: 'ref'; to: 'sys_user' } ? { var: 'actor.id' } : never)
	/** The instance an envoy turn arrived on, or a sync body runs for; null for every other actor. */
	| (K extends { kind: 'ref'; to: 'sys_integration' } ? { var: 'actor.instance' } : never)
	| (K extends { kind: 'ref' } ? { var: 'actor.party' } : never);
type DynList<K, S extends WhereMode> = S extends true | PureMode
	? never
	: K extends { kind: 'ref'; to: 'sys_team' }
		? { var: 'actor.teams' | 'actor.team_tree' }
		: never;
interface ValOf<M, K, S extends WhereMode> {
	readonly value:
		WhereLit<K, S> | Dyn<K, S> | ([M] extends [never] ? never : { field: SameFamily<M, K> });
}
type Val<M, K, S extends WhereMode> = ValOf<M, K, S>['value'];
type ScalarOps<M, K, S extends WhereMode> = {
	eq?: Val<M, K, S>;
	ne?: Val<M, K, S>;
	in?: readonly WhereLit<K, S>[] | DynList<K, S>;
	is_null?: boolean;
} & (K extends Ordered
	? { lt?: Val<M, K, S>; lte?: Val<M, K, S>; gt?: Val<M, K, S>; gte?: Val<M, K, S> }
	: {}) &
	(K extends { kind: 'text' } | { kind: 'seq'; pattern: string } ? { like?: string } : {});
type PeriodLit<K, S extends WhereMode> = WhereLit<K extends { of: 'date' } ? { kind: 'date' } : { kind: 'instant' }, S>;
type End<K, S extends WhereMode> = PeriodLit<K, S> | Dyn<{ kind: K extends { of: 'date' } ? 'date' : 'instant' }, S>;
/** A period argument of `overlaps`/`contained_by`: its ends as literals or parameters. */
type PeriodArg<K, S extends WhereMode> = K extends { of: 'date' }
	? { from: End<K, S>; to: End<K, S> | null }
	: { start: End<K, S>; end: End<K, S> | null };
/** The operators of one column, chosen by its kind. */
export type Ops<M, K, S extends WhereMode = false, Grant = false> = K extends { kind: 'text' | 'enum'; many: true }
	? {
			has?: WhereLit<K, S>;
			eq?: readonly WhereLit<K, S>[];
			ne?: readonly WhereLit<K, S>[];
			is_null?: boolean;
		}
	: K extends { kind: 'period' | 'point' | 'json' | 'file' | 'vector' | 'custom' }
		? K extends { kind: 'period' }
			? {
					contains?: (Grant extends true ? K extends { of: 'date' } ? { var: 'today' } : never : never) | PeriodLit<K, S> | Dyn<{ kind: K extends { of: 'date' } ? 'date' : 'instant' }, S>;
					overlaps?: PeriodArg<K, S>;
					contained_by?: PeriodArg<K, S>;
					starts_within?: PeriodArg<K, S>;
					ends_within?: PeriodArg<K, S>;
					is_null?: boolean;
				}
			: K extends { kind: 'point' }
				? { near?: readonly [Point, number]; within?: Shape; is_null?: boolean }
				: K extends { kind: 'json' }
					? {
							is_null?: boolean;
							contains?: Json;
							eq?: readonly Json[];
							ne?: readonly Json[];
						}
					: K extends { kind: 'file' | 'vector' | 'custom' }
						? { is_null?: boolean } & (K extends { kind: 'file' } ? (S extends 'own' ? { /** The name of the file itself. */ name?: { eq?: string; like?: string; in?: readonly string[] } } : {}) : {})
						: ScalarOps<M, NumericKind<K>, S>
		: ScalarOps<M, NumericKind<K>, S>;

type IdOps<T extends string, S extends WhereMode> = ScalarOps<never, { kind: 'ref'; to: T }, S>;

// X = exposure: a model name (its root layer), a layer path (`'orders.lines'`: that layer's fields), or 'model' for
// an unexposed model-level predicate; O = the root's read output. A hop crosses only a layer X declares in O and lands
// in that layer (`'<X>.<rel>'`).
type Visible<M, X, P, O> = X extends 'model'
	? P
	: P & (X extends M ? ReadField<M, O> : LayerField<RootOf<X>, X, O>);
type Crossable<X, R, O> = X extends 'model' ? R : R & LayerRelation<X, O>;
/** The exposure a hop through `R` lands in: the layer `X` declares at `'<X>.<R>'`, or none for a model predicate. */
type Hop<X, R> = X extends 'model' ? 'model' : `${X & string}.${R & string}`;
type Next<T, X, R, O, S extends WhereMode> = X extends 'model'
	? ModelWhere<T, O>
	: WhereOver<T, Hop<X, R>, O, S>;
/** A joined record's filter by its own model's read, whatever the layer that joins it offers. */
type OwnWhere<T> = T extends ModelName ? WhereOver<T, T, 'default', 'own'> : never;
type RefWhere<M, R, X, O, S extends WhereMode> =
	OneTarget<M, R> extends infer T extends string
		? [T] extends [TargetName]
			? IsUnion<T> extends true
				? { [A in T]?: IdOps<A, S> | { is: Next<A, X, R, O, S> } }
				: never
			: never
		: never;
type OneRelWhere<M, R, X, O, S extends WhereMode> = [RefWhere<M, R, X, O, S>] extends [never]
	? | (R extends Visible<M, X, R, O> ? IdOps<OneTarget<M, R>, S> : never)
		| (R extends Crossable<X, R, O> ? { is: Next<OneTarget<M, R>, X, R, O, S> } : never)
		| (S extends 'own' ? (R extends Visible<M, X, R, O> ? { is: OwnWhere<OneTarget<M, R>> } : never) : never)
	: RefWhere<M, R, X, O, S>;
type CmpOps<V> = { eq?: V; ne?: V; lt?: V; lte?: V; gt?: V; gte?: V };
type Summable = { kind: 'int' | 'decimal' | 'money' };
/** Child fields a child aggregate may name: `sum`/`avg` numeric, `min`/`max` also dates and instants. */
type AggOf<T, X, K, O> = {
	[P in Visible<T, X, keyof Columns<T> & string, O>]: Columns<T>[P] extends K
		? { of: P } & CmpOps<Literal<Columns<T>[P]>>
		: never;
}[Visible<T, X, keyof Columns<T> & string, O>];
type ManyWhere<T, X, R, O, S extends WhereMode> = {
	some?: Next<T, X, R, O, S> | (S extends 'own' ? OwnWhere<T> : never);
	none?: Next<T, X, R, O, S> | (S extends 'own' ? OwnWhere<T> : never);
	every?: Next<T, X, R, O, S> | (S extends 'own' ? OwnWhere<T> : never);
	count?: CmpOps<number>;
	sum?: AggOf<T, Hop<X, R>, Summable, O>;
	avg?: AggOf<T, Hop<X, R>, Summable, O>;
	min?: AggOf<T, Hop<X, R>, Summable | { kind: 'date' | 'instant' }, O>;
	max?: AggOf<T, Hop<X, R>, Summable | { kind: 'date' | 'instant' }, O>;
};

/** Model `M`'s write syncs, by name: each has a state per row. */
type WriteSync<M> = ExposureSpecOf<M> extends { syncs: infer S }
	? {
			[N in keyof S & string]: S[N] extends { with: 'file' }
				? never
				: S[N] extends { write: true }
					? N
					: never;
		}[keyof S & string]
	: never;
/**
 * `$sync`, at a read's root only (never a policy, a layer or a relation): a row's state with one of its model's write
 * syncs, as its `$sync.<sync>.status` answers: the first of `failed`, `pending` and `ok` a connection's latest delivery
 * gives; `is_null: true` before its first change.
 */
type SyncWhere<M, X, S extends WhereMode> = X extends M
	? [WriteSync<M>] extends [never]
		? {}
		: {
				$sync?: {
					[N in WriteSync<M>]?: {
						status: ScalarOps<never, { kind: 'enum'; values: readonly ['failed', 'pending', 'ok'] }, S>;
					};
				};
			}
	: {};

type WhereOver<M, X, O = 'default', S extends WhereMode = false> = {
	[P in Visible<M, X, keyof Columns<M> & string, O>]?:
		| Ops<M, Columns<M>[P], S, X extends 'model' ? (O extends 'read_grant' ? true : false) : false>
		// who made a record is a person, filtered as a link to one is
		| (S extends 'own' ? (P extends 'created_by' | 'updated_by' ? { is: OwnWhere<'sys_user'> } : never) : never);
} & { [R in keyof OneRels<M> & string]?: OneRelWhere<M, R, X, O, S> } & {
	// no `as` filter: it re-evaluated every relation's predicate on each read; a relation a caller cannot use is `never`
	[R in Crossable<X, keyof ManyRels<M> & string, O>]?: ManyWhere<RelTarget<M, R>, X, R, O, S>;
} & {
	// inline, not an alias applied to itself: a type argument at the top level is resolved eagerly
	and?: readonly WhereOver<M, X, O, S>[];
	or?: readonly WhereOver<M, X, O, S>[];
	not?: WhereOver<M, X, O, S>;
} & SyncWhere<M, X, S> & { $search?: string; $similar?: string | { to: string; top?: number } }; // `search.text`: every word, fuzzily; `search.semantic`: the nearest in meaning and every row nearly as near (at most `top`, default 20)

// Conditional on the name: while a call is inferred, its literal is typed against the generic `Where<C>`, and expanding
// that predicate for every nested literal of every call cost ~0.5 ms a read (G1 scale fixture). The `[C] extends
// [infer D]` wrapper keeps the generic form's constraint from being `Where<constraint of C>`: under a template helper's
// `C extends ReadableName` that is every model's predicate at once, 0.3 s a call; `D` still distributes over
// a union of names. The applicability check that follows types the literal against the instantiated `Where<'orders'>`.
// (A mapped index of every model's predicate was slower still.)
/** A read's root predicate over model `C` as output `O`: that output's fields and layers, and its write syncs' `$sync`. */
export type Where<C, O = 'default'> = [C] extends [infer D]
	? D extends ModelName
		? WhereOver<D, D, O>
		: never
	: never;
/** A read's root predicate over model `C` as output `O` using pure wire values without policy `actor.*` variables. */
export type QueryWhere<C, O = 'default', S extends PureMode = 'none'> = [C] extends [infer D]
	? D extends ModelName
		? WhereOver<D, D, O, S>
		: never
	: never;
/** A predicate over layer `P` of `C`'s output `O`: only the fields that layer exposes (the root: `Where<C, O>`). */
export type LayerWhere<C, P, O = 'default'> = [PathModel<C, P>] extends [infer T]
	? T extends TargetName
		? WhereOver<T, P, O>
		: never
	: never;
/** A layer predicate over layer `P` of `C`'s output `O` using pure wire values without policy `actor.*` variables. */
export type QueryLayerWhere<C, P, O = 'default', S extends PureMode = 'none'> = [PathModel<C, P>] extends [infer T]
	? T extends TargetName
		? WhereOver<T, P, O, S> | (S extends 'own' ? OwnWhere<T> : never)
		: never
	: never;
/** A predicate over a model with no exposure filter (an `id` input's picker filter). */
export type ModelWhere<M, O = 'default'> = [M] extends [infer D]
	? D extends TargetName
		? WhereOver<D, 'model', O>
		: never
	: never;
/** An own-row predicate with static operands only (`check`, `unique.where`, `no_overlap.where`, a ref field's `where`).
 * `Fk = false` leaves FK columns out: a ref's `where` filters its target by the target's own fields. */
export type StaticWhere<M, Fk = true> = {
	[P in keyof Columns<M> & string]?: Ops<M, Columns<M>[P], true>;
} & (Fk extends true ? { [R in keyof OneRels<M> & string]?: IdOps<OneTarget<M, R>, true> } : {}) & {
		and?: readonly StaticWhere<M, Fk>[];
		or?: readonly StaticWhere<M, Fk>[];
		not?: StaticWhere<M, Fk>;
	};

type Unsortable =
	{ kind: 'json' | 'file' | 'custom' | 'vector' | 'point' } | { many: true };
/** Fields a read may order by: exposed, ordered kinds (a period by its start), and `id`/`created_at`/`updated_at`; FKs order by id. */
export type Sortable<C, O = 'default'> = C extends ModelName
	? | {
				[P in ReadField<C, O> & keyof Columns<C> & string]: Columns<C>[P] extends Unsortable
					? never
					: P extends 'revision' | 'created_by' | 'updated_by'
						? never
						: P;
		  }[ReadField<C, O> & keyof Columns<C> & string]
		| {
				[R in ReadField<C, O> & keyof OneRels<C> & string]: [OneTarget<C, R>] extends [TargetName]
					? IsUnion<OneTarget<C, R>> extends true
						? never
						: R
					: never;
		  }[ReadField<C, O> & keyof OneRels<C> & string]
	: never;
/** One-relations a sort may cross: crossable, into one model (not an arc). */
type SortHop<C, O> = C extends ModelName
	? {
			[R in ReadRelation<C, O> & keyof OneRels<C> & string]: [OneTarget<C, R>] extends [ModelName]
				? IsUnion<OneTarget<C, R>> extends true
					? never
					: R
				: never;
		}[ReadRelation<C, O> & keyof OneRels<C> & string]
	: never;
type Dir = 'asc' | 'desc';
type Prev = [never, 0, 1];
/** Each key's value at one level: a direction, and through a hop (`D` left) one key of the target's level. */
/** Point fields a read may order by distance from a point, nearest first: `{ location: { near: { lat, lng } } }`. */
type PointField<C, O> = C extends ModelName
	? {
			[P in ReadField<C, O> & keyof Columns<C> & string]: Columns<C>[P] extends { kind: 'point' }
				? P
				: never;
		}[ReadField<C, O> & keyof Columns<C> & string]
	: never;
// a hop lands in the target model's own `default` exposure, as the store's sort compiler reads it
type SortLevel<C, D extends 0 | 1 | 2, O = 'default'> = {
	[K in Sortable<C, O> | PointField<C, O> | ([D] extends [0] ? never : SortHop<C, O>)]:
		| (K extends Sortable<C, O> ? Dir : never)
		| (K extends PointField<C, O> ? { near: Point } : never)
		| ([D] extends [0]
				? never
				: K extends SortHop<C, O>
					? OneKey<SortLevel<OneTarget<C, K>, Prev[D]>>
					: never);
};
/** Exactly one key of `L`. */
type OneKey<L> = {
	[F in keyof L]: { [K in F]: L[F] } & { [K in Exclude<keyof L, F>]?: never };
}[keyof L];
/** A sort key: a field (ascending), `{ field: dir }`, or a related field through at most two one-relations
 * (`{ account: { name: 'asc' } }`); the target field must be `Sortable` on its model. */
export type SortKey<C, O = 'default'> = Sortable<C, O> | OneKey<SortLevel<C, 2, O>>;
/** Up to `ORDER_MAX_KEYS` keys, each once, then `id`; nulls last ascending, first descending. */
export type OrderBy<C, O = 'default'> = SortKey<C, O> | readonly SortKey<C, O>[];
