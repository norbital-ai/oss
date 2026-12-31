// A model declaration: one entity in `src/data/model/<name>/+model.ts`: what it stores (fields, `ref` fields,
// keys, checks, computed fields, search), what callers see and send (`queries`, `create`, `update`, `delete`, an opted-in
// `erase`), and its code
// (write transforms/effects, search indexes), every callback inside the literal; its syncs are their own files. The data part is
// checked against the literal itself; each body is typed from the generated names by the model's `name`, never from the
// literal, so no type reads its own file. Cross-model names (an inverse, a roll-up, a FK in `record_label`) are checked by `Verify`.
// `split_model` turns a literal into the engine's three manifest parts: storage, relationships, exposure; `layer_models`
// resolves each declared layer path (`'orders.lines.product'`) to the model behind it.
import type { CatalogExposure, Expr, KindSpec, SYSTEM_COLUMNS } from '@norbital-ai/store';
import type { Kind } from '@norbital-ai/store/kind';
import type { ConstraintData, ModelData, SyncData } from './model-data.ts';
import { Predicate, Result, Schema } from 'effect';
import { attached, type Body, type GeneratorBody } from './body.ts';
import type {
	BodyReturn,
	CreatedRow,
	ProposedTree,
	StoredTree,
	CreateSet,
	Change,
	TransformAnswer,
	DeleteAnswer,
	UpdateSet,
	WriteCtx,
	PlainMessageKey,
	StaticMsg
} from './ctx.ts';
import type {
	Checked,
	Exact,
	FieldKind,
	InputFields,
	InputOf,
	KeyFor as OfKind,
	Literal,
	ValidField,
	ValidInputs
} from './fields.ts';
import type {
	ColumnName,
	IndexInput,
	IndexName,
	IntegrationName,
	OneRels,
	RelationshipSpec,
	Row,
	StoredRow,
	TargetName,
	TargetsOf
} from './names.ts';
import type { EffectCtx } from './runtime/automation.ts';
import type { EmbeddingModelName } from './runtime/names.ts';
import type { Json, Vector } from './values.ts';
import type { StaticWhere, Where } from './where.ts';

type ComputedField = (
	| {
			readonly kind: 'text' | 'int' | 'decimal' | 'money' | 'bool' | 'date' | 'instant';
			readonly scale?: number;
	  }
	/** One of the words `values` names: the expression answers no other. */
	| { readonly kind: 'enum'; readonly values: readonly string[] }
) & {
	/**
	 * CEL over the row's own fields (`lower(email)`, `'Trial ' + string(trial_no)`), stored as a generated column. Its
	 * functions: `string`, `pad(int, digits)` (zero-padded text, `pad(7, 3)` → `'007'`), `lower`, `upper`, `trim`,
	 * `size`, `round`, `plus_days`, `start_of`, `json_text`, `substring`, `regex_replace`, `coalesce`.
	 */
	readonly computed: string;
};

type AnyNullable<Xs, F, C, Seen> = Xs extends readonly unknown[]
	? true extends NullableOfExpr<Xs[number], F, C, Seen>
		? true
		: false
	: true;
type AllNullable<Xs, F, C, Seen> = Xs extends readonly [infer H, ...infer T]
	? [NullableOfExpr<H, F, C, Seen>] extends [false]
		? false
		: AllNullable<T, F, C, Seen>
	: true;
type ContainsLiteral<Xs, V> = Xs extends readonly [infer H, ...infer T]
	? [H] extends [V]
		? true
		: ContainsLiteral<T, V>
	: false;
type OptionalField<K> = K extends { optional?: infer O } ? (true extends O ? true : false) : false;

/** Whether an expression can produce SQL NULL. Unknown trees and computed cycles remain nullable. */
export type NullableOfExpr<X, F, C = {}, Seen = never> = Expr extends X
	? true
	: X extends string | number | boolean
		? false
		: X extends { field: infer N }
			? N extends keyof C
				? N extends Seen
					? true
					: C[N] extends { expr: infer A }
						? NullableOfExpr<A, F, C, Seen | N>
						: true
				: N extends keyof F
					? OptionalField<F[N]>
					: true
			: NullableOperation<X, F, C, Seen>;

/** Operator keys in nullable_of_expr's order; a structural tree with extra keys takes the first present. */
type Operators = readonly [
	'plus',
	'minus',
	'times',
	'div',
	'round',
	'pad',
	'concat',
	'plus_days',
	'start_of',
	'text',
	'lower',
	'upper',
	'trim',
	'substring',
	'regex_replace',
	'json_text',
	'json_length',
	'eq',
	'ne',
	'gt',
	'gte',
	'lt',
	'lte',
	'and',
	'or',
	'not',
	'when',
	'coalesce'
];
type FirstOperator<X, Ks> = Ks extends readonly [infer H, ...infer T]
	? H extends keyof X
		? H
		: FirstOperator<X, T>
	: never;

type NullableOperation<X, F, C, Seen> = NullableOperator<
	FirstOperator<X, Operators>,
	X,
	F,
	C,
	Seen
>;
type NullableOperator<K, X, F, C, Seen> = [K] extends [never]
	? true
	: K extends keyof X
		? K extends 'concat'
			? false
			: K extends 'json_text'
				? true
				: K extends 'text' | 'lower' | 'upper' | 'trim' | 'json_length' | 'not'
					? NullableOfExpr<X[K], F, C, Seen>
					: K extends 'round' | 'pad' | 'start_of' | 'regex_replace'
						? X[K] extends readonly [infer A, ...unknown[]]
							? NullableOfExpr<A, F, C, Seen>
							: true
						: K extends 'div'
							? X[K] extends readonly [infer A, infer B]
								? B extends number
									? number extends B
										? true
										: 0 extends B
											? true
											: NullableOfExpr<A, F, C, Seen>
									: true
								: true
							: K extends 'and' | 'or'
								? ContainsLiteral<X[K], K extends 'and' ? false : true> extends true
									? false
									: AnyNullable<X[K], F, C, Seen>
								: K extends 'when'
									? X[K] extends readonly [infer Condition, infer A, infer B]
										? [Condition] extends [true]
											? NullableOfExpr<A, F, C, Seen>
											: [Condition] extends [false]
												? NullableOfExpr<B, F, C, Seen>
												: AnyNullable<readonly [A, B], F, C, Seen>
										: true
									: K extends 'coalesce'
										? AllNullable<X[K], F, C, Seen>
										: AnyNullable<X[K], F, C, Seen>
		: true;

/** The same NULL guarantees as NullableOfExpr, over the declared expression used by generated SQL. */
export function nullable_of_expr(
	expr: Expr,
	model: {
		readonly fields: Readonly<Record<string, Pick<KindSpec, 'kind' | 'optional'>>>;
		readonly computed?: { readonly [name: string]: { readonly expr: Expr } };
	}
): boolean {
	const visit = (x: Expr, seen: ReadonlySet<string>): boolean => {
		if (typeof x !== 'object') return false;
		const nullable = (value: Expr) => visit(value, seen);
		if ('field' in x) {
			const computed = model.computed?.[x.field];
			if (computed !== undefined)
				return seen.has(x.field) || visit(computed.expr, new Set([...seen, x.field]));
			const field = model.fields[x.field];
			return field === undefined || field.optional === true;
		}
		if ('plus' in x) return x.plus.some(nullable);
		if ('minus' in x) return x.minus.some(nullable);
		if ('times' in x) return x.times.some(nullable);
		if ('div' in x) return typeof x.div[1] !== 'number' || x.div[1] === 0 || nullable(x.div[0]);
		if ('round' in x) return nullable(x.round[0]);
		if ('pad' in x) return nullable(x.pad[0]);
		if ('concat' in x) return false;
		if ('plus_days' in x) return x.plus_days.some(nullable);
		if ('start_of' in x) return nullable(x.start_of[0]);
		if ('text' in x) return nullable(x.text);
		if ('lower' in x) return nullable(x.lower);
		if ('upper' in x) return nullable(x.upper);
		if ('trim' in x) return nullable(x.trim);
		if ('substring' in x) return x.substring.some(nullable);
		if ('regex_replace' in x) return nullable(x.regex_replace[0]);
		if ('json_text' in x) return true;
		if ('json_length' in x) return nullable(x.json_length);
		if ('eq' in x) return x.eq.some(nullable);
		if ('ne' in x) return x.ne.some(nullable);
		if ('gt' in x) return x.gt.some(nullable);
		if ('gte' in x) return x.gte.some(nullable);
		if ('lt' in x) return x.lt.some(nullable);
		if ('lte' in x) return x.lte.some(nullable);
		if ('and' in x) return !x.and.includes(false) && x.and.some(nullable);
		if ('or' in x) return !x.or.includes(true) && x.or.some(nullable);
		if ('not' in x) return nullable(x.not);
		if ('when' in x)
			return x.when[0] === true
				? nullable(x.when[1])
				: x.when[0] === false
					? nullable(x.when[2])
					: nullable(x.when[1]) || nullable(x.when[2]);
		return x.coalesce.every(nullable);
	};
	return visit(expr, new Set());
}
/** What a computed field reads as: its own kind, `optional` where its expression can answer SQL NULL. */
export function computed_kind(
	{ expr, ...own }: NonNullable<ModelSpec['computed']>[string],
	model: ModelSpec
): Kind {
	const kind =
		own.kind === 'enum'
			? own
			: own.kind === 'decimal'
				? { kind: own.kind, scale: own.scale ?? 0 }
				: PLAIN[own.kind];
	return nullable_of_expr(expr, model) ? { ...kind, optional: true } : kind;
}
const PLAIN = {
	text: { kind: 'text' },
	int: { kind: 'int' },
	money: { kind: 'money' },
	bool: { kind: 'bool' },
	date: { kind: 'date' },
	instant: { kind: 'instant' }
} as const;

// ── storage: positions checked against the literal's own fields ──
type NonBtree =
	| { kind: 'json' | 'file' | 'point' | 'vector' | 'period' | 'custom' | 'sum' | 'count' }
	| { many: true };
type ColRef<F, N, Keys extends keyof F = keyof F> = N extends Keys
	? F[N] extends NonBtree
		? `error: '${N & string}' is not an indexable field`
		: N
	: N;
type ColRefs<F, L> = { readonly [I in keyof L]: ColRef<F, L[I]> };
type SystemColumn = 'id' | 'revision' | 'created_at' | 'created_by' | 'updated_at' | 'updated_by';
// a system table (`table`) carries no engine columns but its key, so those names are its own fields
type ReservedIn<M> = M extends { table: object } ? 'id' : SystemColumn;
type Loose = { readonly [k: string]: unknown };
/** An own-row predicate at the model literal: own fields typed, other names (FKs) left to `Verify`. */
type OwnWhere<F> = { [P in keyof F]?: OwnOps<F, F[P]> } & {
	and?: readonly OwnWhere<F>[];
	or?: readonly OwnWhere<F>[];
	not?: OwnWhere<F>;
} & Loose;
type OwnVal<F, K> = Literal<K> | { field: OfKind<F, { kind: KindGroup<K> }> };
type KindGroup<K> = K extends { kind: 'int' | 'decimal' | 'money' | 'sum' | 'count' }
	? 'int' | 'decimal' | 'money' | 'sum' | 'count'
	: K extends { kind: infer X }
		? X
		: never;
type OwnOps<F, K> = {
	contains?: K extends { kind: 'json' } ? Json : never;
	eq?: OwnVal<F, K>;
	ne?: OwnVal<F, K>;
	in?: readonly Literal<K>[];
	is_null?: boolean;
	lt?: OwnVal<F, K>;
	lte?: OwnVal<F, K>;
	gt?: OwnVal<F, K>;
	gte?: OwnVal<F, K>;
	like?: string;
};
type DeclaredFields<M> = M extends { fields: infer F } ? F : {};
type FieldsIn<M> = {
	[
		P in keyof DeclaredFields<M> as DeclaredFields<M>[P] extends { computed: unknown } ? never : P
	]: DeclaredFields<M>[P];
};
type ComputedIn<M> = {
	[
		P in keyof DeclaredFields<M> as DeclaredFields<M>[P] extends { computed: unknown } ? P : never
	]: DeclaredFields<M>[P] extends { kind: 'enum'; values: infer V }
		? { kind: 'enum'; values: V }
		: DeclaredFields<M>[P] extends { kind: infer K }
			? { kind: K }
			: never;
};
/** The literal's stored fields without its refs: what kinds, defaults and own-row predicates are checked against. */
type OwnFields<F> = {
	[
		P in keyof F as F[P] extends { kind: 'ref'; many: true }
			? P
			: F[P] extends { kind: 'ref' }
				? never
				: P
	]: F[P];
};

// ── ref fields ──
type GrantKey = 'queries' | 'create' | 'update' | 'delete' | 'erase';
// A second inverse of one name on one target is `Verify`'s (`DuplicateInverse`): a pairwise check here cost O(n²).
type InverseSpec<I, T> = I extends GrantKey
	? `error: inverse '${I}' is a grant key`
	: T extends TargetName
		? I extends ColumnName<T>
			? `error: inverse '${I & string}' is already a field of ${T & string}`
			: I extends keyof OneRels<T>
				? `error: inverse '${I & string}' is already a ref of ${T & string}`
				: string
		: string;
type RefBase<T> = {
	kind: 'ref';
	to: TargetName | readonly [TargetName, TargetName, ...TargetName[]];
	optional?: true;
	was?: string;
	// an FK to an instance is pinned to one definition, and then holds that definition's `InstanceId`
	where?: [T] extends ['sys_integration']
		? { integration: { eq: IntegrationName } }
		: [T] extends [TargetName]
			? StaticWhere<T, false>
			: never;
};
type RefFor<R, T = TargetsOf<R>> = R extends { many: true }
	? RefBase<T> & {
			many: true;
			min_items?: number;
			max_items?: number;
			inverse?: never;
			owned?: never;
			on_delete?: never;
			default?: never;
		}
	: RefBase<T> & {
			many?: never;
			min_items?: never;
			max_items?: never;
			inverse?: R extends { inverse: infer I } ? InverseSpec<I, T> : string;
			owned?: true;
			default?: {
				var: [T] extends ['sys_user'] ? 'actor.id' | 'actor.party' : 'actor.party';
			};
			// `owned` implies cascade; `set_null` needs an optional ref
			on_delete?: R extends { owned: true }
				? 'cascade'
				: R extends { optional: true }
					? 'restrict' | 'cascade' | 'set_null'
					: 'restrict' | 'cascade';
		};
type RefFieldBase = {
	kind: 'ref';
	/** The target model, or two or more for an arc (the value is then a `RecordRef`). */
	to: string | readonly string[];
	optional?: true;
	/** Previous stored field name, preserved by a schema rename. */
	was?: string;
	/** Which target rows the ref may name: a static predicate over the target's own fields (`{ integration: { eq } }` for an instance). */
	where?: Readonly<Record<string, Json>>;
};
/**
 * A `ref` field: a foreign key on this model pointing `to` another model (or, as a tuple, to one of several: a polymorphic
 * arc), optionally named back from the target as the many-relation `inverse`. A many-to-many is a model with two refs.
 */
export type RefField =
	| (RefFieldBase & {
			many?: never;
			min_items?: never;
			max_items?: never;
			/** The many-relation on the target that lists this model's rows (`customer.orders`). */
			inverse?: string;
			/**
			 * Composition: the child is written through its parent's write layers and deleted with it; its key never changes.
			 * A child written or read through its parent is judged by the root model's grant alone (its own policy is not
			 * consulted on that path); its transforms and constraints still run, after the parent's, batched per child model.
			 */
			owned?: true;
			/**
			 * What deleting the target does: refuse (`restrict`, default), delete this row (`cascade`), or clear an optional ref
			 * (`set_null`); `owned` always cascades. The database runs it, cascades included: never loop deletes in a callback.
			 * There is no update action.
			 */
			on_delete?: 'restrict' | 'cascade' | 'set_null';
			/** Filled from the writer when omitted: their member id (`sys_user` refs) or their party. */
			default?: { var: 'actor.id' | 'actor.party' };
	  })
	| (RefFieldBase & {
			many: true;
			min_items?: number;
			max_items?: number;
			inverse?: never;
			owned?: never;
			on_delete?: never;
			default?: never;
	  });

// ── exposure: what callers read and send, as layer maps ──
/**
 * Layer maps: a flat object keyed by path in the read or write tree. `'<model>'` is the root layer,
 * `'<model>.<rel>'` a layer under it, one relation (a ref, an inverse many-relation or an owned child) per segment, at most
 * `LAYER_MAX_DEPTH` segments. A layer's parent path is declared too. The literal types the root's own fields; a deeper
 * layer's names are proved by `fuselage check` (`model/layer`), which resolves each path to the model behind it.
 */
export const LAYER_MAX_DEPTH = 5;
type Writable<F> = {
	[P in keyof F]: F[P] extends { kind: 'seq' | 'sum' | 'count' } ? never : P;
}[keyof F] &
	string;
type OwnedRef<F> = OfKind<F, { kind: 'ref'; owned: true }>;
/** The fields an erase may anonymise: stored own values, never a single ref, a counter, a roll-up or a state. */
type Personal<F, Own = OwnFields<F>> = {
	[P in keyof Own]: Own[P] extends { kind: 'seq' | 'sum' | 'count' | 'state' } ? never : P;
}[keyof Own] &
	string;
type Exposed<S, X> = S extends { queries: { default: unknown } }
	? X
	: 'error: a model without queries.default is not exposed: declare it first';
type FieldExclusion<Field extends string = string> = { readonly exclude: readonly Field[] };
type WriteFields<Field extends string = string> = 'all' | readonly Field[] | FieldExclusion<Field>;
/** A write tree: `fields`, then one nested tree per child relation; a root's `Reserved` keys are no relation. */
type ColumnTreeFor<
	L,
	Field extends string,
	Reserved extends string = never,
	RootFields = readonly Field[]
> = { readonly fields: RootFields } & {
	readonly [R in Exclude<keyof L, 'fields' | Reserved>]: ColumnTreeFor<L[R], string>;
};
type CreateFor<S, F> = ColumnTreeFor<
	Part<S, 'create'>,
	Writable<F>,
	'filled' | 'transform' | 'effect',
	WriteFields<Writable<F>>
> & {
	/** Fields the transform fills when the writer omits them, in the same tree. */
	filled?: ColumnTreeFor<Part<Part<S, 'create'>, 'filled'>, Writable<F>>;
	transform?: unknown;
	effect?: unknown;
};
type UpdateFor<S, F> = ColumnTreeFor<
	Part<S, 'update'>,
	Exclude<Writable<F>, OwnedRef<F>>,
	'transform' | 'effect',
	WriteFields<Exclude<Writable<F>, OwnedRef<F>>>
> & {
	transform?: unknown;
	effect?: unknown;
};
type QueryFields<Field extends string = string, Root extends boolean = false> =
	'all' | readonly Field[] | (Root extends true ? FieldExclusion<Field> : never);
/** A query names its fields (or `'all'`), then one nested level per relation it joins. */
type QueryTree =
	| 'all'
	| {
			readonly fields: QueryFields<string, true>;
			readonly [relation: string]: QueryFields<string, true> | QueryTree;
	  };
type QueryFor<L, Field extends string, Root extends boolean = false> = L extends 'all'
	? 'all'
	: { readonly fields: QueryFields<Field, Root> } & {
			readonly [R in Exclude<keyof L, 'fields'>]: QueryFor<L[R], string>;
		};
/** (a row's own columns, `created_at` and the rest, are shown by `'all'`, or where a query lists them) */
type QueriesFor<O, F, C> = {
	readonly [N in keyof O]: QueryFor<
		O[N],
		((keyof F | keyof C) & string) | (typeof SYSTEM_COLUMNS)[number],
		true
	>;
};
type Part<S, K extends string> = S extends { [P in K]: infer V } ? V : {};

type Constraint = (typeof ConstraintData.Type)[string];
type ConstraintFor<Rule, F, All> = Rule extends { unique: infer Columns }
	? {
			unique: ColRefs<F, Columns>;
			where?: Rule extends { import_key: true } ? never : OwnWhere<All>;
			import_key?: true;
			message?: ConstraintMessage;
		}
	: Rule extends { check: unknown }
		? { check: OwnWhere<All>; message?: ConstraintMessage }
		: Rule extends { no_overlap: string; per: infer Columns }
			? {
					no_overlap: OfKind<F, { kind: 'period' }>;
					per: ColRefs<F, Columns>;
					where?: OwnWhere<All>;
					message?: ConstraintMessage;
				}
			: { locked: OwnWhere<All>; except?: readonly string[]; message?: ConstraintMessage };
/** A violated constraint refuses with this catalogue message; it has no placeholders to fill. */
type ConstraintMessage = PlainMessageKey;

// ── search indexes ──
type InputPart<X> = X extends { input: unknown } ? ValidInputs<X['input']> : never;
type Candidates = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16;
type Metric = 'l2' | 'cosine' | 'ip';
type SemanticIndex<Embedding> = { fields: readonly string[]; model: Embedding; dim: number };
type NativeIndex = {
	on: readonly (string | { lower: string })[];
	unique?: true;
	where?: Readonly<Record<string, Json>>;
};
type CustomIndex = {
	description: string;
	/** Vector length, at most 2000. */
	dim: number;
	metric: Metric;
	vector: unknown;
	/** The search mode's probe form; the toolbar renders it, custom field renderers included. */
	input: InputFields;
	probe: unknown;
	rerank?: unknown;
	/** With `rerank`: the requested page is multiplied by this many nearest candidates, then reranked ascending. */
	candidates?: Candidates;
};
type IndexLiteral<Embedding = EmbeddingModelName> =
	NativeIndex | { text: readonly string[] } | { semantic: SemanticIndex<Embedding> } | CustomIndex;
type IndexedColumns<F, On> = {
	[I in keyof On]: On[I] extends { lower: unknown }
		? { lower: OfKind<F, { kind: 'text' }> }
		: ColRef<F, On[I]>;
};
type IndexesFor<F, X, Embedding> = {
	[I in keyof X]: X[I] extends { on: infer On }
		? { on: IndexedColumns<F, On>; unique?: true; where?: OwnWhere<F> }
		: X[I] extends { text: unknown }
			? {
					text: readonly (
						| OfKind<F, { kind: 'text' | 'enum' } | { kind: 'seq'; pattern: string }>
						| OfKind<F, { kind: 'ref' }>
					)[];
				}
			: X[I] extends { semantic: unknown }
				? {
						semantic: {
							fields: readonly OfKind<F, { kind: 'text' | 'file' }>[];
							model: Embedding;
							dim: number;
						};
					}
				: I extends 'semantic'
					? "error: 'semantic' is reserved for semantic search"
					: CustomIndexFor<F, X[I]>;
};
interface CustomIndexFor<F, X> {
	description: StaticMsg;
	dim: number;
	metric: Metric;
	vector: X extends { vector: string } ? OfKind<F, { kind: 'vector' }> : unknown;
	input: InputPart<X>;
	probe: unknown;
	rerank?: unknown;
	candidates?: Candidates;
}

type ModelMetadata = Omit<
	Pick<ModelSpec, 'description' | 'was' | 'icon' | 'record_label'>,
	'description'
> & {
	description: StaticMsg;
};
/** `Embedding`: the embedding classes a semantic index may name, a workspace's those its `ai.embeddings` declares. */
interface ModelFor<
	S,
	Embedding = EmbeddingModelName,
	F = FieldsIn<S>,
	C = ComputedIn<S>,
	Own = OwnFields<F>,
	CK = { [P in keyof C]: { kind: C[P] extends { kind: infer X } ? X : never } },
	All = Own & CK,
	ReservedKeys = ReservedIn<S>
> extends ModelMetadata {
	fields: {
		[P in keyof F]: P extends ReservedKeys
			? `error: '${P & string}' is a system column`
			: F[P] extends { kind: 'ref' }
				? RefFor<F[P]>
				: ValidField<F[P], Own>;
	} & {
		[P in keyof C]: P extends ReservedKeys
			? `error: '${P & string}' is a system column`
			: ComputedField;
	};
	constraints?: {
		[R in keyof Part<S, 'constraints'>]: ConstraintFor<Part<S, 'constraints'>[R], F & CK, All>;
	};
	indexes?: IndexesFor<F & CK, Part<S, 'indexes'>, Embedding>;
	queries?: QueriesFor<Part<S, 'queries'>, F, C>;
	create?: Exposed<S, CreateFor<S, F>>;
	update?: Exposed<S, UpdateFor<S, F>>;
	delete?: Exposed<S, { transform?: unknown; effect?: unknown }>;
	erase?: Exposed<S, { fields: readonly Personal<F>[] }>;
}

// ── bodies: typed from the generated names by the model's name, never from the literal ──
type IndexMetadata = Pick<CustomIndex, 'description' | 'dim' | 'metric' | 'input' | 'candidates'>;
interface IndexBodies<K, Q> extends IndexMetadata {
	/** Pure: the row's vector, `null` to leave it out of the index; or the name of a `vector` field an automation fills. */
	vector?: ((row: StoredRow<K>) => Vector | null) | string;
	/** Pure: the probe vector for a search input, and a `where` applied inside the index scan. */
	probe?: (input: Q) => { vector: Vector; where?: Where<K> };
	/** Pure: an exact score over the candidate page, ascending; `undefined` keeps index order. Runs as the platform: rows are stored, unmasked. */
	rerank?: (input: Q, row: StoredRow<K>) => number | undefined;
}
interface BodiesFor<K> {
	create?: {
		/**
		 * Runs for every row created in this model, by every path, before it is written: a page or Form, the agent, and
		 * a write in an automation; a sync's `read` and a file import; an upsert's creates; and a child created
		 * through its parent's write layers, after the parent's own callback, in the same statement. One call per batch (up
		 * to 1,000 rows), never per row: each row carries the `id` it will have; returns the rows to insert with derived
		 * values filled, or refuses. It may instead return `{ sets, with, on_approved }`, carrying rows of other models in the
		 * same commit (`Carried`). Seed packs (restored data) and derived roll-ups do not run it. It runs in the caller's
		 * transaction with a 3 s CPU budget per invocation and reads as the workspace; it performs no writes or I/O itself,
		 * and what it returns (its sets and carried rows) is written in the caller's one transaction. Read values from
		 * `c.after` (the row as the write leaves it), never `c.set.x ?? c.before.x` (`fuselage check` refuses it).
		 */
		transform?: (
			changes: readonly Change<null, CreateSet<K>, CreatedRow<K>>[],
			ctx: WriteCtx<K>
		) => BodyReturn<TransformAnswer<CreateSet<K>>>;
		/**
		 * Work that follows a committed write: queued by the write's own statement, run after the commit once per batch as
		 * the durable, retried run `<model>.effect.create`. It runs with the writer's authority (the writer's policies, never
		 * a policy of its own); its rows are the root fields of the writer's query (`default` when held, else the first
		 * named query held; a writer with no query of the model sees its rows as stored), with the `created_at`,
		 * `created_by`, `updated_at` and `updated_by` every read carries. A held write's effects wait for final
		 * approval and are discarded on rejection. Writes it makes may queue further effects; one past
		 * `LIMITS.writeDepth` (8) is refused.
		 */
		effect?: (
			changes: readonly Change<null, Partial<Row<K>>, Row<K>>[],
			ctx: EffectCtx<K, 'create'>
		) => BodyReturn<void>;
	};
	update?: {
		/**
		 * Runs for every row updated in this model, by every path, before it is written: a page or Form, the agent, and
		 * a write in an automation; a sync's `read` and a file import; an upsert's updates; a bulk edit; an
		 * approval resubmit (the requester's save) and a per-record restore; a link or unlink of a child (an update of that
		 * child); and a child updated through its parent's write layers, after the parent's own callback. Receives `{ before, set }`
		 * per row (the stored row and the change) and returns the sets to write, in order, or refuses. Seed packs and
		 * derived roll-ups do not run it; nor does an upsert that keeps a matched row (`on_conflict: 'keep'`).
		 */
		transform?: (
			changes: readonly Change<StoredTree<K, 'update'>, UpdateSet<K>, ProposedTree<K>>[],
			ctx: WriteCtx<K>
		) => BodyReturn<TransformAnswer<UpdateSet<K>>>;
		/** As `create.effect`, run as `<model>.effect.update`. */
		effect?: (
			changes: readonly Change<Row<K>, Partial<Row<K>>, Row<K>>[],
			ctx: EffectCtx<K, 'update'>
		) => BodyReturn<void>;
	};
	delete?: {
		/**
		 * Runs for every row deleted in this model, by every path, before it is written: a page, the agent and an automation.
		 * One call per batch: each change carries the stored row (`before`). It returns nothing, or `{ with, on_approved }`:
		 * rows of other models committed in the delete's own statement (`Carried`). It never returns rows; it may refuse.
		 * A delete held for approval commits only its request: it runs at once, so a refusal answers at once, yet its rows
		 * stay (read with `$approval.pending_delete`) and nothing it carries commits. The approving decision asks it again
		 * (`ctx.approving`) and deletes the rows with both `with` and `on_approved` in its one commit; reject and withdraw
		 * leave everything as it stood.
		 */
		transform?: (
			changes: readonly Change<StoredRow<K>, Readonly<Record<string, never>>, null>[],
			ctx: WriteCtx<K>
		) => BodyReturn<DeleteAnswer>;
		/** As `create.effect`, run as `<model>.effect.delete`. */
		effect?: (
			changes: readonly Change<Row<K>, Readonly<Record<string, never>>, null>[],
			ctx: EffectCtx<K, 'delete'>
		) => BodyReturn<void>;
	};
	indexes?: { [I in IndexName<K>]?: IndexBodies<K, InputOf<IndexInput<K, I>>> };
}

// ── the general literal, and the engine's parts ──
/** A query's layer map as the engine holds it: per path, the fields the layer exposes (`'all'`: every field). */
export type QueryLayers = CatalogExposure['queries']['default'];
/** A write layer map as the engine holds it: per path, the columns a writer may send. */
export type LayerColumns = { readonly [path: string]: readonly string[] };
/** A write's column tree: the root's fields followed by one nested tree per child relation. */
export type ColumnTree = {
	readonly fields: readonly string[];
	readonly [relation: string]: readonly string[] | ColumnTree;
};
/** A write verb as the literal holds it: its column tree, with the verb's bodies beside the root's relations. */
type WriteVerb = {
	readonly fields: WriteFields;
	transform?: GeneratorBody;
	effect?: GeneratorBody;
	readonly [relation: string]: WriteFields | ColumnTree | GeneratorBody | undefined;
};
/** Filter `all` by `ex`, refusing any excluded name not in `all`. */
export function exclude_fields(
	all: readonly string[],
	ex: readonly string[],
	label: string
): readonly string[] {
	const bad = ex.find((f) => !all.includes(f));
	if (bad !== undefined) throw new Error(`${label}: unknown field '${bad}'`);
	return all.filter((f) => !ex.includes(f));
}
/**
 * Lower a proved author tree once; engine admission and storage continue to address resolved paths. `reserved` names the
 * root's keys that are no relation (a verb's bodies, a grant's `verdict`). When `all` is supplied, the root's `fields`
 * may be `'all'` or `{ exclude: [...] }`, expanded into canonical column names.
 */
export function column_layers(
	root: string,
	tree: unknown,
	reserved: readonly string[] = [],
	label = 'write tree',
	all?: readonly string[]
): LayerColumns {
	const layers = new Map<string, readonly string[]>();
	// built per call, not at module scope, where it keeps this module and Effect in a guest bundle without bodies
	const columns = Schema.decodeUnknownResult(Schema.Array(Schema.String));
	const visit = (path: string, node: unknown, depth: number) => {
		if (depth > LAYER_MAX_DEPTH || !Predicate.isObject(node) || Array.isArray(node))
			throw new Error(
				`${label} '${path}': expected a layer { fields: [column, …], <relation>?: { … } } at most ${LAYER_MAX_DEPTH} levels deep${reserved.length === 0 ? '' : `; the root also takes ${reserved.join(', ')}`}`
			);
		const nestedVerb =
			depth > 1
				? (['create', 'update', 'delete'] as const).find((verb) => verb in node)
				: undefined;
		if (nestedVerb !== undefined)
			throw new Error(
				`${label} '${path}': child relations take { fields: ['a', 'b'] } directly — never nest '${nestedVerb}' inside a relation`
			);
		const raw = node['fields'];
		let list: readonly string[];
		if (depth === 1 && all !== undefined && raw === 'all') list = [...all];
		else if (
			depth === 1 &&
			all !== undefined &&
			Predicate.isReadonlyObject(raw) &&
			!Array.isArray(raw) &&
			Object.keys(raw).length === 1 &&
			'exclude' in raw
		) {
			const ex = columns(raw['exclude']);
			if (Result.isFailure(ex))
				throw new Error(`${label} '${path}.fields.exclude': ${ex.failure.message}`);
			list = exclude_fields(all, ex.success, `${label} '${path}.fields.exclude'`);
		} else {
			const fields = columns(raw);
			if (Result.isFailure(fields))
				throw new Error(
					`${label} '${path}.fields': lists column names ['a', 'b'] ('all' is a query's): ${fields.failure.message}`
				);
			list = fields.success;
		}
		layers.set(path, list);
		for (const [relation, child] of Object.entries(node)) {
			if (relation === 'fields' || (depth === 1 && reserved.includes(relation))) continue;
			if (relation.includes('.'))
				throw new Error(`${label} '${path}.${relation}': use a nested column tree`);
			visit(`${path}.${relation}`, child, depth + 1);
		}
	};
	visit(root, tree, 1);
	return Object.fromEntries(layers);
}
/** A model literal as `model()` takes it: shared data derives from the native codec, trees and bodies retain their author types. */
export type ModelLiteral = ModelMetadata & {
	/** The stored fields, `ref` fields included. Every row also carries the system columns (see `ModelSpec.fields`). */
	fields: {
		readonly [name: string]: Exclude<FieldKind, { kind: 'ref' }> | RefField | ComputedField;
	};
	/**
	 * Named rules, enforced natively on every write path: `unique` (one may be the `import_key` that enables the `import`
	 * verb), `check`, `no_overlap` of a period `per` key, and `locked`. A `locked` predicate makes a matching row
	 * read-only: update and delete are refused and the record page shows a lock; `except` names fields every matching lock
	 * still lets through. Each takes an optional `message` (a catalogue key without placeholders) a violation refuses with,
	 * naming the field when the rule has one column; changing it needs no migration. Do not repeat these in a transform.
	 * @example
	 * constraints: { placed: { locked: { status: { eq: 'placed' } }, except: ['notes'] } }
	 */
	constraints?: Readonly<Record<string, Constraint>>;
	/**
	 * Named indexes: physical (`{ on }`), text (`{ text }`, fields matched beside `record_label`), `{ semantic }` and custom
	 * vector indexes (pure `vector`, `probe`, optional `rerank`; the engine computes the vector on every committed write,
	 * keeps it in a hidden HNSW column, and `null` leaves a row out; a vector that needs I/O is an ordinary `vector` field
	 * an automation fills, named as `vector: '<field>'`). Search one with `ctx.query.<model>({ name, search: { <index>: input } })`;
	 * rows carry `$distance` and the query and grants still apply. Each also appears as a toolbar search mode.
	 */
	indexes?: Readonly<Record<string, IndexLiteral>>;
	/**
	 * The model's read API: `default` and any others, by name. Each lists `fields` (or `'all'`) and nests one tree per
	 * relation it joins. Every reader (a page, a server body, an assistant's script) names one: `ctx.query.<model>({ name })`.
	 * A policy grants queries and filters their rows, never their fields, and a grant covers the queries that show no more
	 * than the one it names. The record page, forms and kit tables read `default`. A model without queries still stores
	 * rows and may be joined by another model's query.
	 */
	queries?: { readonly default: QueryTree; readonly [name: string]: QueryTree };
	/**
	 * The generated `create`: a write tree like a query's (`fields`, then one nested tree per child relation) beside
	 * `filled` (the fields its `transform` fills when omitted, in the same tree), `transform` and `effect`; a relation
	 * cannot be named after one of those. A layer below the root is a many-relation (the child rows) and never lists the
	 * key to its parent; a non-owned child may also be an existing `{ id, revision }`, which links it: a row its writer
	 * reads, that has no parent yet (or that the writer may itself update, when it moves from another).
	 * @example
	 * create: { fields: ['customer', 'notes'], lines: { fields: ['product', 'qty'] } }
	 */
	create?: WriteVerb & { filled?: ColumnTree };
	/** The generated `update`: the fields a writer changes in the same tree (child layers take `create`, `update`, `delete`, `link`, `unlink`), beside `transform` and `effect`. */
	update?: WriteVerb;
	/** The generated delete, its `transform` and its optional post-commit effect. */
	delete?: { transform?: GeneratorBody; effect?: GeneratorBody };
	/**
	 * Opts the model into erasure, for records holding personal data a law may require erasing (a customer under PDPA or
	 * GDPR); a model without it is only created, updated, deleted and archived. `fields` are the personal ones an
	 * anonymise may overwrite. The generated `<model>.erase` takes `{ target }` to remove the records with every revision of
	 * their history, or `{ target, set }` to overwrite some of `fields` and purge their earlier values from history; either
	 * way the approval requests holding the records and the notices linking them go too. An erase runs no transform,
	 * verdict or effect and is never routed to approval; a `locked` record is only anonymised. An administrator may erase,
	 * and so may a holder of a policy's `erase: {}` grant on the rows that policy reads.
	 * @example
	 * erase: { fields: ['name', 'phone', 'email', 'address'] }
	 */
	erase?: { readonly fields: readonly string[] };
};

/**
 * One custom search index as the engine keeps it: a hidden vector column (`dim`, `metric`) with an HNSW index, filled by
 * the guest's `vector` on every committed write, or read from the `vector` field `field`; `input` is the probe's form,
 * `candidates` the page multiple `rerank` (when `rerank`) re-scores.
 */
export type SearchIndexSpec = NonNullable<
	NonNullable<typeof ModelData.Type.search>['indexes']
>[string];
/** A model's storage as the engine's `models` part holds it: no refs (they are `relationships`), no bodies. */
export type ModelSpec = typeof ModelData.Type;
export type SyncEntry = typeof SyncData.Type;
/**
 * A model's exposure as the engine's `exposures` part holds it: its queries (each root key is the model), the
 * `create`/`update` column layers, `delete`, an opted-in `erase` and syncs; `true` marks a body the model declares (`transform`,
 * an `effect` verb), which runs in the guest. Each path's model is `layer_models`'.
 */
export type ExposureSpec = CatalogExposure & {
	create?: {
		columns: LayerColumns;
		filled?: LayerColumns;
		transform?: true;
		effect?: true;
	};
	update?: { columns: LayerColumns; transform?: true; effect?: true };
	delete?: { transform?: true; effect?: true };
	/** The personal fields an erase may anonymise; absent: the model has no `erase`. */
	erase?: { fields: readonly string[] };
	syncs?: { readonly [sync: string]: SyncEntry };
};

/** The bodies of one model as the guest calls them by path (`model.<model>.bodies.…`). */
type ModelBodies = {
	readonly create?: Body;
	readonly update?: Body;
	readonly delete?: Body;
	readonly effect: { readonly create?: Body; readonly update?: Body; readonly delete?: Body };
	readonly indexes: {
		readonly [index: string]: {
			readonly vector?: Body;
			readonly probe?: Body;
			readonly rerank?: Body;
		};
	};
};
/** What `model()` returns: its name, the literal, and the bodies the guest calls. */
export type Model<K extends string, S> = {
	readonly name: K;
	readonly spec: S;
	readonly bodies: ModelBodies;
};

const isBody = (x: unknown): x is Body => typeof x === 'function';
/** A ctx-bearing body (its ctx the second argument) through the guest edge. */
const guest = <A extends readonly unknown[], O>(body: GeneratorBody<A, O> | undefined) =>
	body === undefined ? undefined : attached(body, 1);

/** The verbs a model `effect` declares, in their run names' order (`<model>.effect.<verb>`). */
export const EFFECT_VERBS = ['create', 'update', 'delete'] as const;
function bodiesOf(
	m: Pick<ModelLiteral, 'create' | 'update' | 'delete'> & {
		indexes?: Readonly<Record<string, IndexLiteral<string>>>;
	}
): ModelBodies {
	const create = guest(m.create?.transform),
		update = guest(m.update?.transform),
		del = guest(m.delete?.transform);
	return {
		...(create === undefined ? {} : { create }),
		...(update === undefined ? {} : { update }),
		...(del === undefined ? {} : { delete: del }),
		effect: Object.fromEntries(
			EFFECT_VERBS.flatMap((verb) => {
				const body = guest(m[verb]?.effect);
				return body === undefined ? [] : [[verb, body]];
			})
		),
		// pure: stored as authored, called without a ctx
		indexes: Object.fromEntries(
			Object.entries(m.indexes ?? {}).flatMap(([name, x]) =>
				'vector' in x
					? [
							[
								name,
								{
									...(isBody(x.vector) ? { vector: x.vector } : {}),
									...(isBody(x.probe) ? { probe: x.probe } : {}),
									...(isBody(x.rerank) ? { rerank: x.rerank } : {})
								}
							]
						]
					: []
			)
		)
	};
}

/**
 * `src/data/model/<name>/+model.ts`: one entity. Its storage (`fields`, `ref` fields that relate it to other models, keys,
 * constraints, computed fields (a CEL string over its own fields) and indexes), its exposure (`queries`; `create`, `update`
 * and `delete` with their field trees, transforms and effects); each sync is its own `+<sync>.sync.ts` beside it. Every callback sits on what triggers it, inside the literal, and is
 * typed by the model's name. Until the next sync a body does not see a field just added.
 * Model folders may nest under other models or grouping folders; the leaf folder names the model, unique across the
 * workspace, and must equal `name`; its `+representation.svelte` (receiving `RecordView<'<name>'>`) sits beside it.
 * Declaring an exposure makes the operation available; policies still decide which callers and rows may use it.
 * The writes are the guarded `create`, `update`, `delete` and, with an `import_key` constraint, `import`; a model holding
 * personal data a law may require erasing opts into `erase`. A model has no
 * named queries or actions (a computed answer is a read request plus a pure `src/lib` helper; a business operation is
 * an automation, and a page's request/response to server code is a `call` automation). Raw SQL is privileged: native constraints and history apply, policies and callbacks do not.
 * Native surfaces derive from this one declaration: `Table` and `Form` render the permitted columns and defaults, a
 * declared file sync adds Import/Export/Template to the toolbar, record history is automatic, effects follow committed
 * writes, and a policy verdict returning `ctx.approve` holds the write for its flow. Pages and agents
 * must not wire those again.
 * @returns Declaration metadata and attached callback bodies. Calling model does not read or write records.
 * @example
 * import { model } from '@norbital-ai/fuselage';
 * export default model('orders', {
 * 	description: 'Customer orders.',
 * 	record_label: 'record.number',
 * 	fields: {
 * 		number: { kind: 'seq', pattern: 'SO-{yyyy}-{0000}' },
 * 		customer: { kind: 'ref', to: 'customers', inverse: 'orders' },
 * 		notes: { kind: 'text', optional: true }
 * 	},
 * 	queries: { default: { fields: 'all', customer: { fields: ['name'] } } },
 * 	create: {
 * 		fields: ['customer', 'notes'],
 * 		transform: function* (changes, ctx) {
 * 			const customers = yield* ctx.query.customers({ name: 'default', where: { id: { in: changes.map((c) => c.after.customer) } } });
 * 			const blocked = new Set(customers.rows.filter((c) => c.blocked).map((c) => c.id));
 * 			const row = changes.findIndex((c) => blocked.has(c.after.customer));
 * 			if (row >= 0) return yield* ctx.refuse('errors.customer_blocked', { row, field: 'customer' });
 * 			return changes.map((c) => c.set);
 * 		}
 * 	}
 * });
 * @param name The model's name: its leaf folder.
 * @param spec Storage, read queries, guarded write layers and their callbacks.
 */
/* @__NO_SIDE_EFFECTS__ */
export function model<const K extends string, const S extends ModelLiteral>(
	name: K,
	spec: ModelLiteralInput<K, S>
): Model<K, S> {
	return { name, spec, bodies: bodiesOf(spec) };
}

/** A model literal with its model-specific checks and callback context. */
export type ModelLiteralInput<K, S extends ModelLiteral> = S &
	NoInfer<Checked<ModelLiteral, S, Exact<S, ModelFor<S>>>> &
	NoInfer<BodiesFor<K>>;

type SystemTable = NonNullable<ModelSpec['table']>;
type SystemModelLiteral = Omit<ModelLiteral, 'indexes'> & {
	indexes?: Readonly<Record<string, IndexLiteral<'default'>>>;
	table: SystemTable;
};
/** A built-in model's semantic index embeds with the class every host maps, `default`; it adds no need of the workspace. */
interface SystemModelDeclaration<K extends string> {
	<const S extends SystemModelLiteral>(
		spec: S &
			NoInfer<
				Checked<
					SystemModelLiteral,
					S,
					Exact<
						S,
						ModelFor<S, 'default'> & {
							table: {
								primary:
									| Exclude<SystemTable['primary'], { field: string }>
									| { field: keyof OwnFields<FieldsIn<S>> & string };
								identity?: OfKind<OwnFields<FieldsIn<S>>, { kind: 'int' }>;
							};
						}
					>
				>
			> &
			NoInfer<BodiesFor<K>>
	): Model<K, S>;
}
/** Built-in physical tables only; deliberately absent from the public declaration entry. */
/* @__NO_SIDE_EFFECTS__ */
export function bind_system_model<const K extends string>(name: K): SystemModelDeclaration<K> {
	return /* @__NO_SIDE_EFFECTS__ */ (spec) => ({ name, spec, bodies: bodiesOf(spec) });
}

/** The engine's three manifest parts of one model literal (`project_manifest` and the names generator both read it). */
export type ModelParts = {
	readonly model: ModelSpec;
	/** Each ref field, keyed `'<model>.<field>'`. */
	readonly relationships: { readonly [key: string]: RelationshipSpec };
	/** The exposure; absent when the model declares no `queries.default`. */
	readonly exposure?: ExposureSpec;
};
/**
 * The model behind each path `root`'s exposure declares (the root itself included), and what is wrong with the others:
 * a path that does not start at the root, is deeper than `LAYER_MAX_DEPTH`, lacks its parent in the same map, crosses an
 * arc (a ref to several models) or names no relation; a write layer must be a many-relation (its rows' parent is the
 * layer above). `relationships` holds every ref field (`'<model>.<field>'`), the built-in layer's included.
 */
export function layer_models(
	root: string,
	c: ExposureSpec,
	relationships: { readonly [key: string]: RelationshipSpec }
): { readonly models: { readonly [path: string]: string }; readonly errors: readonly string[] } {
	const models: { [path: string]: string } = { [root]: root },
		errors: string[] = [];
	const step = (from: string, rel: string): { model: string; many: boolean } | string => {
		const one = relationships[`${from}.${rel}`];
		if (one !== undefined)
			return typeof one.to === 'string'
				? { model: one.to, many: false }
				: `'${rel}' is an arc (a ref to several models) and cannot be a layer`;
		const back = Object.entries(relationships).find(
			([, r]) =>
				r.inverse === rel && (typeof r.to === 'string' ? r.to === from : r.to.includes(from))
		);
		return back === undefined
			? `'${rel}' is no relation of ${from}`
			: { model: back[0].slice(0, back[0].indexOf('.')), many: true };
	};
	const maps: readonly (readonly [
		string,
		{ readonly [path: string]: unknown } | undefined,
		boolean
	])[] = [
		...Object.entries(c.queries).map(
			([name, layers]) => [`queries.${name}`, layers, false] as const
		),
		['create', c.create?.columns, true],
		['create.filled', c.create?.filled, true],
		['update', c.update?.columns, true]
	];
	for (const [where, map, write] of maps) {
		if (map === undefined) continue;
		if (!Object.hasOwn(map, root) && where !== 'create.filled')
			errors.push(`${where}: declare the root layer '${root}'`);
		// shortest first: a parent resolves before its children
		for (const path of Object.keys(map).sort((a, b) => a.split('.').length - b.split('.').length)) {
			const segments = path.split('.');
			if (segments[0] !== root) {
				errors.push(`${where}: '${path}' does not start at '${root}'`);
				continue;
			}
			if (segments.length > LAYER_MAX_DEPTH) {
				errors.push(`${where}: '${path}' is deeper than ${LAYER_MAX_DEPTH} levels`);
				continue;
			}
			if (segments.length === 1) continue;
			const parent = segments.slice(0, -1).join('.');
			const above = models[parent];
			if ((!Object.hasOwn(map, parent) && where !== 'create.filled') || above === undefined) {
				errors.push(`${where}: '${path}' needs its parent layer '${parent}'`);
				continue;
			}
			const next = step(above, path.slice(path.lastIndexOf('.') + 1));
			if (typeof next === 'string') errors.push(`${where}: ${path}: ${next}`);
			else if (write && !next.many)
				errors.push(
					`${where}: '${path}' is a ref; a write layer is a many-relation (its child rows)`
				);
			else if (models[path] !== undefined && models[path] !== next.model)
				errors.push(`${where}: '${path}' resolves to ${next.model}, elsewhere to ${models[path]}`);
			else models[path] = next.model;
		}
	}
	return { models, errors };
}
