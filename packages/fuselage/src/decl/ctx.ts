// What server bodies see and the write shapes they call with: rows, `query` (the one read of records; `history`
// reads one record's revisions), `act`, write results, and each body's ctx. Every ctx member answers an Effect with typed failures: bodies are generators that
// `yield*` them. Pages read through the same `query` (`page/page-fuselage.ts`).
import type { Effect } from 'effect';
import type { Cursor } from '@norbital-ai/store';
import type { Actor } from './access/actor.ts';
import type { ApprovalFlow, Verdict } from './access/policy.ts';
import type { ActConflict, ActRefused, ReadFailed, Refusal } from './errors.ts';
import type { ActUnknown } from './errors/act.ts';
import type { Checked, Exact, InputOf, Simplify } from './fields.ts';
import type {
	AuthoredModelName,
	AutomationName,
	Columns,
	ColumnValue,
	DateField,
	ExposureSpecOf,
	HasSemantic,
	HeavyField,
	IndexInput,
	IndexName,
	InstantField,
	Is,
	LayerColumn,
	LayerField,
	LayerFilled,
	ManyRels,
	ModelName,
	NamesPart,
	OmittableOnInsert,
	OneRels,
	OutputName,
	OwnedFk,
	OwnedInverse,
	PathModel,
	ReadableName,
	ReadField,
	ReadPath,
	RootOf,
	Row,
	RowState,
	StoredRow,
	SystemModelName,
	SubLayer,
	WritableField,
	WriteColumnValue,
	WritePath
} from './names.ts';
import type { StartInput } from './runtime/facilities.ts';
import type { LayerWhere, OrderBy, Where } from './where.ts';
import type {
	DatePeriod,
	Decimal,
	IanaZone,
	Id,
	Instant,
	InstantPeriod,
	PlainDate,
	RequestId,
	Json
} from './values.ts';

// ── effects ──
/**
 * What a `ctx` member answers: an Effect succeeding with `A` and failing with its typed failures `E`, `yield*`ed in a
 * generator body. One interface with declared variance keeps the check cost flat (G1 scale fixture).
 */
export interface Eff<out A, out E = never> extends Effect.Effect<A, E> {}
/** A body's failure: every failure is tagged, and a body requires no service. */
export type BodyError = { readonly _tag: string };
/**
 * What a ctx-bearing body returns: a generator (`function*`) whose return is the body's output.
 *
 * Each guest invocation has 3 s cumulative CPU and a 256 MiB heap; CPU admission is released while it waits on host I/O.
 * An ordinary body may cross into host facilities 40 times, a write callback or policy verdict 10, an automation 10,000.
 * Budgets apply per invocation, each 1000-row write chunk included, so business I/O belongs in an automation or remote
 * sync, never a transform. Streamed progress refreshes the 20 s idle deadline of a host I/O answer.
 */
export type BodyReturn<O> = Effect.fn.Return<O, BodyError>;

// ── reads ──
/** An opaque page cursor: pass a page's `next` back as `after` to read on (the store's). */
export type { Cursor };
/** One page of a read: its `rows`, and the `next` cursor, `null` on the last page. */
export type Page<T> = { readonly rows: readonly T[]; readonly next: Cursor | null };
/** The relations a view nests: the root's declared one-level read layers (`'<C>.<rel>'`). */
type SelectRel<C> = SubLayer<ReadPath<C>, C & string>;
/** A model's import key as values; exists only where the model declares `key`. */
export type KeyValues<C> =
	NamesPart<'models'> extends { [P in C & string]: { key: readonly (infer K)[] } }
		? { readonly [P in K & string]: ColumnValue<C, P> }
		: never;
/** Historical evidence retains its schema version and archived wire values. */
export type Revision = typeof import('../protocol/record-contracts.ts').HistoryRevisionSchema.Type;
/** The fields every output `C` declares reads. */
type SharedField<C> = keyof {
	[O in OutputName<C>]: { readonly [F in ReadField<C, O> & string]: true };
}[OutputName<C>];
type LightRow<C> = Omit<Row<C>, HeavyField<C>>;
/**
 * A view's list row: the caller row less its heavy fields. A native view given a model name (`Table`, `Board`, `Map`)
 * reads its viewer's output, `default` when held, else the first named output held, so a field some declared output
 * leaves out is optional.
 */
export type ListRow<C> = Simplify<
	Pick<LightRow<C>, SharedField<C> & keyof LightRow<C>> & Partial<Omit<LightRow<C>, SharedField<C>>>
>;

/**
 * A search over one of `C`'s `search.indexes`, keyed by the index with its probe input (`{ colour: { lab, … } }`), or over
 * `search.semantic`: nearest by meaning to a text, or to a record's own embedding (the record itself left out).
 */
export type IndexSearch<C> =
	| { [I in IndexName<C>]: { readonly [P in I]: InputOf<IndexInput<C, I>> } }[IndexName<C>]
	| (HasSemantic<C> extends true
			? { readonly semantic: string | { readonly record: Id<C & string> } }
			: never);
// ── aggregates ──
type Unit = 'day' | 'week' | 'month' | 'quarter' | 'year';
/** One-hop `one` relation keys declared by output `O` on root `C`. */
type OneLayerRel<C, O> = SubLayer<ReadPath<C, O>, C & string> & keyof OneRels<C> & string;
/** Dotted `rel.field` paths through one-hop `one` relations declared in output `O`, and the ends of its own periods. */
type HopReadField<C, O> = {
	[R in OneLayerRel<C, O>]: `${R}.${LayerField<C, `${C & string}.${R}`, O> & string}`;
}[OneLayerRel<C, O>] | PeriodEnd<C, ReadField<C, O>>;
/** The ends of the periods among fields `F`, as timers name them: `term.from`, `slot.end`. */
type PeriodEnd<C, F> = Extract<DateField<C> | InstantField<C>, `${F & string}.${string}`>;
/** Dotted numeric `rel.field` paths through one-hop `one` relations declared in output `O`. */
type HopNumericField<C, O> = {
	[R in OneLayerRel<C, O>]: `${R}.${NumericColumns<
		PathModel<C, `${C & string}.${R}`>,
		LayerField<C, `${C & string}.${R}`, O> & string
	>}`;
}[OneLayerRel<C, O>];
/** Resolves a root field, a period's end or a one-hop `rel.field` column value on `C`. */
type AggColumnValue<C, K> = K extends `${infer R}.${infer F}`
	? R extends keyof OneRels<C>
		? ColumnValue<PathModel<C, `${C & string}.${R}`>, F> | null
		: K extends DateField<C> ? PlainDate | null
		: K extends InstantField<C> ? Instant | null
		: never
	: ColumnValue<C, K>;
/** What `aggregate` buckets by: a readable field (or one-hop `rel.field`, or a period's end), or a date, instant or period field (by its start) truncated to a calendar unit. */
export type Bucket<C, O = 'default'> =
	| ((ReadField<C, O> | HopReadField<C, O>) & string)
	| { [U in Unit]: { readonly [P in U]: ReadField<C, O> | HopReadField<C, O> } }[Unit];
type BucketOf<B> = B extends string
	? B
	: B extends { readonly [unit: string]: infer F }
		? F
		: never;
/** The fields a `by` buckets on: a bucket's own field, or the field a calendar unit truncates. */
export type BucketField<B> = B extends readonly (infer X)[] ? BucketOf<X> : BucketOf<B>;
/** Scalar numeric columns, limited to the fields this read layer exposes. */
type NumericColumns<C, F extends string> = {
	[P in F & keyof Columns<C>]: Columns<C>[P] extends {
		kind: 'int' | 'number' | 'decimal' | 'money' | 'sum' | 'count';
	}
		? Columns<C>[P] extends { many: true } ? never : P
		: never;
}[F & keyof Columns<C>] &
	string;
/** Readable fields `sum` and `avg` measure (root fields and declared one-hop `rel.field` paths). */
type NumericField<C, O = 'default'> = NumericColumns<C, ReadField<C, O> & string> | HopNumericField<C, O>;
/** What an `aggregate` measures over its scope (`where`): a `count`, sums and averages of numbers, minimums and maximums (of a period, by its start). */
export type Measures<C, O = 'default'> = {
	count?: true;
	sum?: readonly NoInfer<NumericField<C, O> & string>[];
	avg?: readonly NoInfer<NumericField<C, O> & string>[];
	min?: readonly NoInfer<(ReadField<C, O> | HopReadField<C, O>) & string>[];
	max?: readonly NoInfer<(ReadField<C, O> | HopReadField<C, O>) & string>[];
	where?: NoInfer<Where<C, O>>;
};
/**
 * An `aggregate` row: with `by`, the bucket's values under `key` (the bucketed fields of the row) and its row `count`
 * (always); then each measure asked for: `count`, a `sum` or `avg` per numeric field (a `Decimal`, `null` over no rows),
 * a `min` or `max` per field.
 */
export type AggRow<C, By = never, O = 'default'> = AggregateRow<
	C,
	(ReadField<C, O> | HopReadField<C, O>) & string,
	By,
	NumericField<C, O> & string
>;
type BucketValue<C, B, K> = B extends readonly (infer Item)[] ? BucketValue<C, Item, K>
	: B extends { readonly [unit: string]: K } ? PlainDate | Extract<AggColumnValue<C, K>, null>
		: B extends K ? AggColumnValue<C, K> : never;
type AggregateRow<C, F extends string, By = never, N extends string = NumericColumns<C, F>> = ([By] extends [never]
	? { readonly count?: number }
	: { readonly key: { readonly [K in BucketField<By> & F]: BucketValue<C, By, K> }; readonly count: number }) & {
	readonly sum?: { readonly [K in N]?: Decimal | null };
	readonly avg?: { readonly [K in N]?: Decimal | null };
	readonly min?: { readonly [K in F]?: Extreme<AggColumnValue<C, K>> | null };
	readonly max?: { readonly [K in F]?: Extreme<AggColumnValue<C, K>> | null };
};
/** An aggregate's `Row` with the measures `A` asks for, which it always has. */
type Asked<Row, A> = Row & {
	readonly [M in keyof A & keyof Row & ('sum' | 'avg' | 'min' | 'max')]: A[M] extends readonly (infer F)[]
		? Required<Pick<NonNullable<Row[M]>, F & keyof NonNullable<Row[M]>>>
		: Row[M];
} & (A extends { count: true } ? { readonly count: number } : unknown);
/** The least or greatest of a field's values: of a period, its start. */
type Extreme<V> = V extends DatePeriod ? PlainDate : V extends InstantPeriod ? Instant : V;
/** Where a record's `history` ends: an instant, a revision, or just before an approval request. */
export type HistoryOptions<C = string> = {
	at?: { instant: Instant } | { revision: number } | { before: RequestId };
	/** The read output whose fields each revision shows (`default` when absent); the caller must hold it. */
	output?: OutputName<C>;
};

// ── read requests: one layer map for pages, `ctx.query` (server bodies, Norbius's scripts) and policies ──
// A request names models at its root, with one nested node per declared relation. Each model is a root once. A list (a root page or a nested
// many-layer) with no `limit` answers every row, or is refused past 10,000 (the host cap), in the root's default order; only a root pages (`after`, `next`).
// JSON only: the same value crosses the page wire and `ctx.query` (`protocol/read-request.ts`).
type Dir = 'asc' | 'desc';
/** A deeper layer's order: its exposed fields, ascending, or `{ field: dir }`; up to four keys, then `id`. */
export type LayerOrderBy<F extends string> =
	F | { readonly [K in F]?: Dir } | readonly (F | { readonly [K in F]?: Dir })[];
/** What a layer `aggregate` measures over the layer's rows (per parent row on a nested layer), bucketed `by` fields. */
export type LayerAggregate<C, P, O = 'default'> = {
	count?: true;
	sum?: readonly NoInfer<NumericColumns<PathModel<C, P>, LayerField<C, P, O> & string>>[];
	avg?: readonly NoInfer<NumericColumns<PathModel<C, P>, LayerField<C, P, O> & string>>[];
	min?: readonly (LayerField<C, P, O> & string)[];
	max?: readonly (LayerField<C, P, O> & string)[];
	by?: (LayerField<C, P, O> & string) | readonly (LayerField<C, P, O> & string)[];
};
/**
 * A root layer of `C`: the read `output` it answers (`default` when absent), its filter, fields, order and page, a text
 * or index search, an aggregate, and `as_of`. Its `where` names the output's fields, crosses only the layers it declares
 * and tests a row's state with its write syncs (`$sync`).
 */
export type RootRequest<C, O = 'default'> = {
	/** The model's named read output: its fixed fields and layers. The caller's policies grant it and filter its rows. */
	output?: OutputName<C>;
	where?: Where<C, O>;
	// (`& string`: a refused name's error then lists the fields there are, not this alias)
	fields?: readonly (ReadField<C, O> & string)[];
	order_by?: OrderBy<C, O>;
	/** 1 to 10,000. Without it, every row, refused past 10,000 (`too_large`). */
	limit?: number;
	after?: Cursor;
	/** Words, or a named index. Best match first; with `order_by`, only the rows matching every word. */
	search?: string | IndexSearch<C>;
	aggregate?: Omit<Measures<C, O>, 'where'> & {
		// (written out for the same reason)
		by?:
			| ((ReadField<C, O> | HopReadField<C, O>) & string)
			| Exclude<Bucket<C, O>, string>
			| readonly (((ReadField<C, O> | HopReadField<C, O>) & string) | Exclude<Bucket<C, O>, string>)[];
	};
	/**
	 * An ISO instant: the root and its layers as they stood then (folded from history). In a write callback, `'act'`:
	 * the stored rows overlaid with the rows of every key of this act (`WriteCtx.query`). `'approved'`: the stored rows and
	 * layers without what still waits for approval, a held row as it stood before its request (none, if the request
	 * created it), as a page or an aggregate. It keeps its `$approval`: only its request changes it.
	 */
	as_of?: Instant | 'act' | 'approved';
};
/** A deeper layer `P` of `C`'s output `O`: `where` filters that layer's rows (a list) or nulls it (a ref), never removing the root. */
export type LayerRequest<C, P, O = 'default'> = {
	where?: LayerWhere<C, P, O>;
	fields?: readonly (LayerField<C, P, O> & string)[];
	order_by?: LayerOrderBy<LayerField<C, P, O> & string>;
	/** 1 to 10,000 rows per parent row. Without it, every row of each parent, refused past 10,000 (`too_large`). */
	limit?: number;
	search?: string;
	aggregate?: LayerAggregate<C, P, O>;
};
/** The general shape a read request literal is inferred against (the constraint, not the check); JSON only, so a function is never a `where`. */
type ReadNodeBase = {
	readonly output?: string;
	readonly where?: { readonly [key: string]: unknown };
	readonly fields?: readonly string[];
	readonly order_by?: unknown;
	readonly limit?: number;
	readonly after?: Cursor;
	readonly search?: unknown;
	readonly aggregate?: object;
	readonly as_of?: Instant | 'act' | 'approved';
	readonly [relation: string]: unknown;
};
/** The loose shape every read request satisfies: read roots mapped to their options and nested relation layers. */
export type ReadRequestBase = Readonly<Record<string, ReadNodeBase>>;
type ReadOption = 'output' | 'where' | 'fields' | 'order_by' | 'limit' | 'after' | 'search' | 'aggregate' | 'as_of';
/** The output root `C` of request `R` names (`default` when it names none). */
export type OutputOf<R, C> = C extends keyof R
	? R[C] extends { output: infer O extends string }
		? O
		: 'default'
	: 'default';
type RequestChildren<C, P extends string, Node, O> = {
	[Relation in Exclude<keyof Node, ReadOption>]: Relation extends string
		? `${P}.${Relation}` extends ReadPath<C, O>
			? LayerRequest<C, `${P}.${Relation}`, O> & TotalsOnly<Node[Relation]> & RequestChildren<C, `${P}.${Relation}`, Node[Relation], O>
			: `error: '${P}.${Relation}' is not a read layer this output declares`
		: never;
};
/** What a layer that asks for totals leaves out: they answer no rows. */
type TotalsOnly<Node> = Node extends { readonly aggregate: object }
	? {
			fields?: 'error: an aggregate answers totals, not rows, and takes no fields; a page has its total already';
			search?: 'error: an aggregate takes no search';
		}
	: {};
/** Each root and nested relation is checked against its selected output. */
type RequestSpec<R> = {
	[C in keyof R]: C extends ReadableName
		? RootRequest<C, OutputOf<R, C>> & TotalsOnly<R[C]> & RequestChildren<C, C, R[C], OutputOf<R, C>>
		: `error: '${C & string}' is no model that can be read here`;
};
/**
 * A read request literal, checked exactly: an unknown key, path, field or option fails to type-check (and is refused at
 * run time). The same JSON tree serves pages, `ctx.query` and policy verdicts. Each root
 * appears once; relations nest under their parent, never as dotted keys. The caller's `where`, a view's prefilter and
 * the granting policy compose per root (`where` ANDed, `limit` capped), so nothing widens the policy; one answer page is
 * at most 4 MiB. Derive several views of one root from one read on the client. A past state is `as_of` on the root; a
 * revision is `history(…, { at: { revision } })`.
 */
export type ReadRequest<R> = R & NoInfer<Checked<ReadRequestBase, R, Exact<R, RequestSpec<R>>>>;
type At<R, P> = P extends `${infer Head}.${infer Tail}`
	? Head extends keyof R ? At<R[Head], Tail> : {}
	: P extends keyof R ? R[P] : {};
type LayerPick<C, P, R> =
	At<R, P> extends { fields: readonly (infer F)[] }
		? F & string
		: LayerField<C, P, OutputOf<R, RootOf<P>>>;
/** A layer aggregate row; grouped (`by`), each bucket carries its `key` and row `count`. */
export type LayerAggRow<C, P, O, By = never> = AggregateRow<PathModel<C, P>, LayerField<C, P, O> & string, By>;
type SubAnswer<C, Q extends string, R, T, S> = S extends keyof OneRels<T>
	? LayerRow<C, Q, R> | null
	: At<R, Q> extends { aggregate: infer A }
		? A extends { by: infer By }
			? readonly Asked<LayerAggRow<C, Q, OutputOf<R, C>, By>, A>[]
			: Asked<LayerAggRow<C, Q, OutputOf<R, C>>, A>
		: readonly LayerRow<C, Q, R>[];
/**
 * One row of layer `P` of the root's output: `id`, its picked fields (all the output exposes there without `fields`),
 * and each named sub-layer under its relation name in place of the FK (a ref: the row or `null`; a many-relation: its
 * rows).
 */
export type LayerRow<
	C,
	P extends string,
	R,
	T = PathModel<C, P>,
	S extends string = Exclude<keyof At<R, P>, ReadOption> & string
> = Simplify<
	{ readonly id: Id<T & string> } & {
		readonly [
			F in Exclude<LayerPick<C, P, R>, S | 'id'> & (keyof Columns<T> | keyof OneRels<T>)
		]: ColumnValue<T, F>;
	} & { readonly [Q in S]: SubAnswer<C, `${P}.${Q}`, R, T, Q> }
>;
export type RootRow<C extends string, R> = LayerRow<C, C, R> & RowState<C>;
/**
 * A first page's `total`: every row the read matches (scope, `where`, text search), its `limit` aside. A later page
 * (`after`) has none: it reads the same rows past its cursor, so the first page's count stands.
 */
export type PageTotal<N> = 'after' extends keyof N ? { readonly total?: number } : { readonly total: number };
/**
 * A root's answer: its aggregate, its index or semantic search's nearest rows (each with `$distance`), or its page with
 * its `total` (`PageTotal`).
 */
type RootAnswer<C extends string, R> =
	At<R, C> extends { aggregate: infer A }
		? A extends { by: infer B }
			? Page<Asked<AggRow<C, B, OutputOf<R, C>>, A>>
			: Asked<AggRow<C, never, OutputOf<R, C>>, A>
		: At<R, C> extends { search: object }
			? Page<RootRow<C, R> & { readonly $distance: number }>
			: Page<RootRow<C, R>> & PageTotal<At<R, C>>;
/** A read request's answer: per root, a page of layer rows (or its aggregate), typed from its output's named layers. */
export type ReadAnswer<R> = {
	readonly [C in keyof R & string]: RootAnswer<C, R>;
};

/** The single-root row type yielded to a 2-arg batched `ctx.query(req, onBatch)` callback. */
type BatchRowOf<R> = { [C in keyof R & string]: RootRow<C, R> }[keyof R & string];
/** Bounded 1-arg snapshot read (`<= 10,000` rows; un-limited queries matching `> 10,000` rows fail `too_large`). */
export interface SnapshotQuery {
	/**
	 * A read request: a layer map of roots (models with `outputs`) and the layers of the output each names, in one crossing
	 * and ONE statement. Un-limited queries matching more than 10,000 rows fail `too_large` rather than truncating.
	 */
	query<const R extends ReadRequestBase>(request: ReadRequest<R>): Eff<ReadAnswer<R>, ReadFailed>;
}
/** Snapshot 1-arg reads plus 2-arg keyset-batched scan (`ctx.query(req, onBatch, opts?)`). */
export interface BatchedQuery extends SnapshotQuery {
	query<const R extends ReadRequestBase>(request: ReadRequest<R>): Eff<ReadAnswer<R>, ReadFailed>;
	/**
	 * Keyset-batched scan over a single root (`id > lastId`, `limit` default 250 max 1,000) with a durable fold
	 * accumulator persisted in `sys_run.progress`. Returns the final accumulator value.
	 */
	query<const R extends ReadRequestBase, Acc extends Json, E extends BodyError = never>(
		request: ReadRequest<R>,
		onBatch: (
			rows: readonly BatchRowOf<R>[],
			meta: { readonly index: number; readonly last: boolean; readonly acc: Acc }
		) => Effect.fn.Return<Acc, E>,
		options: { readonly initial: Acc }
	): Eff<Acc, ReadFailed | E>;
	/**
	 * Keyset-batched scan over a single root (`id > lastId`, `limit` default 250 max 1,000) with durable checkpointing,
	 * chunk-scoped read guards, and automatic batch-salted idempotency for `ctx.act`.
	 */
	query<const R extends ReadRequestBase, E extends BodyError = never>(
		request: ReadRequest<R>,
		onBatch: (
			rows: readonly BatchRowOf<R>[],
			meta: { readonly index: number; readonly last: boolean }
		) => Effect.fn.Return<void, E>
	): Eff<void, ReadFailed | E>;
}
/**
 * Reading records as the caller (automations under their policies, effects as the writer, pages): each root reads one named
 * output, the rows its granting policies admit. Pages call the same `query` on `fuselage` (`PageFuselage`); every read is one
 * read request (a layer map). An automation reads as its `policies`, a model effect as its writer; a recoverable read
 * failure is `ReadFailed` (a page's read may also fail `TransportFailed`).
 */
export interface CallerQuery extends BatchedQuery {
	/**
	 * A record's revisions, oldest first, up to an instant, a revision or just before an approval request. Every
	 * committed write appends one (who, when, cause, changed fields); pruning keeps the newest 256 per record and folds
	 * the rest into a full-row anchor. Each revision keeps the schema version it was written under and is marked
	 * `valid` when it projects into today's schema. Reading needs the record's current output grant (`history: true`).
	 */
	history<C extends string>(
		model: Is<C, ReadableName>,
		id: NoInfer<Id<C>>,
		options?: HistoryOptions<C>
	): Eff<readonly Revision[], ReadFailed>;
}
/**
 * Reading records as the workspace (remote syncs and file syncs): 1-arg snapshot reads and 2-arg batched scans,
 * answered with every stored row under no grant (or as the member in file syncs).
 */
export type WorkspaceQuery = BatchedQuery;
/**
 * What every server body knows of its moment: who it runs as, the instant, today and the zone (`today_in` another zone).
 * `now` and `today` are fixed for the invocation (a page uses `clock(unit)` instead). Read predicates, grant scopes
 * included, hold literal date and instant values, never clock operators.
 */
export interface Clock {
	readonly actor: Actor;
	now: Instant;
	today: PlainDate;
	tz: IanaZone;
	today_in(zone: IanaZone): PlainDate;
}

// ── writes: trees typed from the model's write layers (every write is a batch of them) ──
type OptionalOf<T, Cols extends string> = {
	[F in Cols]: OmittableOnInsert<T, F> extends true ? F : never;
}[Cols];
/** Required columns required, omittable or `filled` ones optional. */
type Values<T, Cols extends string, Opt> = {
	readonly [F in Exclude<Cols, Opt>]: WriteColumnValue<T, F>;
} & {
	readonly [F in Cols & Opt]?: WriteColumnValue<T, F>;
};
type CreateLayer<
	C,
	P extends string,
	T = PathModel<C, P>,
	Cols extends string = LayerColumn<C, 'create', P>
> = Values<T, Cols, OptionalOf<T, Cols> | LayerFilled<C, P>> & {
	readonly [S in SubLayer<WritePath<C, 'create'>, P>]?: readonly (
		| CreateLayer<C, `${P}.${S}`>
		| (S extends OwnedInverse<T> ? never : WriteTarget<ManyRels<T>[S & keyof ManyRels<T>] & string>)
	)[];
};
/**
 * One created row of `M` as a writer sends it and the policy's `verdict` judges it: the root's `create.fields` (required ones
 * required, `filled` ones optional) and each declared child layer as a list of child rows (or, for a non-owned relation,
 * existing rows to link).
 */
export type CreateInput<M> = CreateLayer<M, M & string>;
type ChildCreate<
	C,
	Q extends string,
	T = PathModel<C, Q>,
	Cols extends string = LayerColumn<C, 'update', Q>
> = Values<T, Cols, OptionalOf<T, Cols>> & {
	readonly [S in SubLayer<WritePath<C, 'update'>, Q>]?: readonly ChildCreate<C, `${Q}.${S}`>[];
};
type ChildChanges<C, Q extends string, T, S, Child extends string = PathModel<C, Q> & string> = {
	readonly create?: readonly ChildCreate<C, Q>[];
	readonly update?: readonly { readonly target: WriteTarget<Child>; readonly set: UpdateLayer<C, Q> }[];
	readonly delete?: readonly WriteTarget<Child>[];
} & (S extends OwnedInverse<T>
	? {}
	: { readonly link?: readonly WriteTarget<Child>[]; readonly unlink?: readonly WriteTarget<Child>[] });
type UpdateLayer<C, P extends string, T = PathModel<C, P>> = {
	readonly [F in LayerColumn<C, 'update', P>]?: WriteColumnValue<T, F>;
} & {
	readonly [S in SubLayer<WritePath<C, 'update'>, P>]?: ChildChanges<C, `${P}.${S}`, T, S>;
};
/**
 * The `set` of one updated row of `M`: the root's `update.fields`, all optional, and per declared child layer the child
 * rows it creates, updates (`{ target, set }`) and deletes (and, for a non-owned relation, links or unlinks), each with
 * that layer's update columns.
 */
export type UpdateInput<M> = UpdateLayer<M, M & string>;
type StoredLayer<
	C,
	V extends 'create' | 'update',
	P extends string,
	T = PathModel<C, P>
> = StoredRow<T> & {
	readonly [S in SubLayer<WritePath<C, V>, P>]: readonly StoredLayer<C, V, `${P}.${S}`>[];
};
/** The stored row of `M` with each child layer its `V` declares, as update verdicts and transforms see it (`before`). */
export type StoredTree<M, V extends 'create' | 'update'> = StoredLayer<M, V, M & string>;
type ProposedChild<C, V extends 'create' | 'update', P extends string, T = PathModel<C, P>> =
	(StoredRow<T> | (Omit<V extends 'create' ? CreateLayer<C, P> : ChildCreate<C, P>, SubLayer<WritePath<C, V>, P>> & {
		readonly id: Id<T & string>;
	})) & ProposedChildren<C, V, P>;
type ProposedChildren<C, V extends 'create' | 'update', P extends string> = {
	readonly [S in SubLayer<WritePath<C, V>, P>]: readonly ProposedChild<C, V, `${P}.${S}`>[];
};
/** A proposed update keeps the stored root; a new child has its input and known id, without invented stored metadata. */
export type ProposedTree<M> = StoredRow<M> & ProposedChildren<M, 'update', M & string>;

export type Keyed<C> =
	NamesPart<'models'> extends {
		[P in C & string]: { key: readonly unknown[] };
	}
		? true
		: false;
// An import matches records by the declared import key.
type Verbs<C, S = ExposureSpecOf<C>> =
	| (S extends { create: unknown }
			? | 'create'
				| (Keyed<C> extends true ? 'import' : never)
			: never)
	| (S extends { update: unknown } ? 'update' : never)
	| (S extends { delete: unknown } ? 'delete' : never)
	| (S extends { erase: unknown } ? 'erase' : never);
/** The personal fields model `C`'s `erase` declares: what an anonymise may overwrite. */
type EraseField<C> = ExposureSpecOf<C> extends { erase: { fields: readonly (infer F)[] } } ? F & string : never;
/** Every callable: a model's generated write verb. */
export type Callable = {
	[C in ModelName]: `${C}.${Verbs<C>}`;
}[ModelName];
/**
 * The input of a generated model write. Always a batch: create takes insert trees, update takes
 * `{ target, set }` entries and delete takes `{ target }`; erase, on a model that declares it, takes one `{ target }` (a row or
 * rows) to remove them, or `{ target, set }` to overwrite their declared personal fields. A created root may carry an `id` its writer minted
 * (`new_id(model)`), so a later act in the same map can name the row in a ref.
 * Import takes `{ rows, on_conflict, on_missing?, prune?, dry_run? }`: one atomic act matching rows by the model's key;
 * `dry_run` runs every callback and writes nothing.
 * Fields and child layers come from the model's write exposure, not its read output or complete storage schema.
 * Optional/defaulted insert fields may be omitted; update patches contain only the fields being changed.
 * An unknown verb resolves to `never`. Regenerate workspace names after changing declarations before inspecting this type.
 * @example
 * type CreateOrders = ActInput<'orders.create'>;
 * type UpdateOrders = ActInput<'orders.update'>;
 * @see Callable
 * @see ActOutput
 */
export type ActInput<N> = N extends `${infer C}.${infer V}`
	? V extends 'create'
		? readonly (CreateInput<C> & { readonly id?: Id<C> })[]
		: V extends 'import'
			? ImportInput<C>
			: V extends 'update'
				? readonly { target: WriteTarget<C>; set: UpdateInput<C> }[]
				: V extends 'delete'
					? readonly { target: WriteTarget<C> }[]
					: V extends 'erase'
						? [EraseField<C>] extends [never]
							? never
							: {
									readonly target: WriteTarget<C> | readonly WriteTarget<C>[];
									readonly set?: { readonly [F in EraseField<C>]?: WriteColumnValue<C, F> };
								}
						: never
	: never;
/**
 * An import's rows and how it meets the stored rows its key matches. Callbacks run in chunks of 1,000 rows, each with
 * its own CPU budget, all inside the import's one transaction: any refusal rolls back the whole file.
 */
export type ImportInput<C> = {
	readonly rows: readonly CreateInput<C>[];
	/** `refuse` refuses a row already on file. */
	readonly on_conflict: 'update' | 'keep' | 'refuse';
	/** A row not on file: `create` (the default) or `skip`, which only updates rows already on file. */
	readonly on_missing?: 'create' | 'skip';
	/** Deletes the caller-readable rows inside this predicate whose key the import does not name. */
	readonly prune?: Where<C>;
	readonly dry_run?: true;
};
/** An import reports every row's resolution. */
export type ImportReport<C> = {
	readonly rows: readonly {
		readonly index: number | null;
		readonly id: Id<C & string> | null;
		readonly action: 'created' | 'updated' | 'kept' | 'skipped' | 'deleted';
	}[];
};
/**
 * The output inside a successful generated write receipt: create/update/delete/erase return `null`;
 * import returns a per-row resolution report. Written ids and revisions are
 * on the receipt's `records`; this type is not the whole receipt and does not imply that approval has completed.
 * @example
 * type ImportResult = ActOutput<'orders.import'>;
 * @see ActInput
 * @see Committed
 * @see PendingApproval
 */
export type ActOutput<N> = N extends `${infer C}.${infer V}`
	? V extends 'import' ? ImportReport<C> : V extends 'create' | 'update' | 'delete' | 'erase' ? null : never
	: never;
/** A selected row carries the revision checked by its write. Versionless system records carry their id. */
export type WriteTarget<C extends string> = { readonly id: Id<C> } & (C extends SystemModelName
	? { readonly revision?: number }
	: { readonly revision: number });
/** Explicit idempotency for one atomic write. Import conflict policy belongs to its input. */
export type ActOptions = {
	/**
	 * The same key commits once and answers from that commit. A retried run's act answers from its earlier commit
	 * under its own key (keys do not include the attempt); give one to make a write idempotent across separate runs.
	 */
	readonly key?: string;
};
export type ActMap = Readonly<Record<string, unknown>>;
export type ActMapInput<A extends ActMap> = A & {
	readonly [N in keyof A]: N extends Callable ? NoInfer<ActInput<N>> : `error: '${N & string}' is no write that can be made here: a write goes under '<model>.<verb>', as 'orders.update'`;
};
export type ActMapOutput<A extends ActMap> = {
	readonly [N in keyof A]: ActOutput<N>;
};
// ── write results: what a write answers; refusal, conflict and an unconfirmed outcome are typed failures ──
type Stored = AuthoredModelName | SystemModelName;
/** Nested and erased rows retain their actual stored model, whose discriminator determines the id's brand. */
type Written = readonly {
	[C in Stored]: { readonly model: C; readonly id: Id<C>; readonly revision: number };
}[Stored][];
/**
 * The write is in the database: `output` is the generated write's result, `records` every row the act wrote itself (its
 * nested rows and erasures included, cascades and derived rollups not) with its new revision.
 */
export type Committed<O> = { kind: 'committed'; output: O; records: Written };
/** The write is held for approval: `request_id` names the approval request, `records` the held rows. */
export type PendingApproval = {
	kind: 'pending_approval';
	request_id: RequestId;
	records: Written;
};
/**
 * Pages only. The act outlived the 60 s a person waits: the write continues in the background as run `run`; its
 * row reports the outcome. A page follows it with ui's `<RunStatus {ctx} automation="<callable>" {run} />`.
 */
export type Running = { kind: 'running'; run: Id<'sys_run'> };
/**
 * One map of generated writes, planned together and committed as one SQL statement whatever the row count, all or
 * nothing: the rows, the cascades and `set_null` unlinks their deletes imply, roll-ups, history, the approval hold,
 * queued effects and notices, the sync outbox and the idempotency outcome. Separate acts are separate commits: put writes
 * that must commit together in one map, in the order they depend on each other; nest dependent children in the parent's
 * write layers. A later entry may name a row an earlier one creates when the create carries an id its writer minted
 * (`new_id(model)`): the map is then planned in order. One map writes a row once. A row written directly that a delete
 * also cascades to is a conflict. Its output is keyed by the same callable names; update and delete targets carry the
 * observed revision, checked before commit (`ActConflict` when it moved).
 *
 * Pages, automations (as their policies), model effects (as the writer) and the test kit call it; write callbacks
 * return sets and carried rows instead, verdicts return a verdict, syncs return rows.
 * @example
 * yield* ctx.act({ 'orders.update': [{ target: order, set: { notes } }] }, { key: `notes:${order.id}` });
 * const loan = new_id('loans');
 * yield* ctx.act({ 'loans.create': [{ id: loan, amount }], 'loan_repayments.create': schedule.map((due) => ({ loan, ...due })) });
 */
export interface Act {
	/** A runtime-indexed map is checked at the native boundary. */
	<const A extends Readonly<Record<string, Json>>>(
		acts: string extends keyof A ? A : never,
		options?: ActOptions
	): Eff<Committed<Readonly<Record<string, Json>>> | PendingApproval, ActRefused | ActConflict | ActUnknown>;
	// (last, as TypeScript explains a refused call by the last overload)
	<const A extends ActMap>(
		acts: ActMapInput<A>,
		options?: ActOptions
	): Eff<Committed<ActMapOutput<A>> | PendingApproval, ActRefused | ActConflict | ActUnknown>;
}

// ── contexts ──
// Contexts are interfaces with declared variance: measuring the variance of a generic alias over a large names index
// cost seconds per body (G1 scale fixture).
// ── policy verdicts: one per write verb, the root's policy only ──
/** Where a refusal points: the offending row's index in the batch and, on create and update, a root field. */
type RefuseWhere<M, V> = V extends 'create' | 'update'
	? { readonly row?: number; readonly field?: LayerColumn<M, V, M> }
	: { readonly row?: number };
/**
 * What a policy's write `verdict` sees: who writes (`actor`, `policies`), the clock, `query` (read requests as the
 * workspace, at most ten per call, whatever the batch size) and the three verdicts. It writes nothing and does no I/O;
 * it returns `allow()` or `approve(flow)`, or stops with `refuse(message_key, at?)`.
 */
export interface PolicyCtx<
	in out M,
	in out V extends 'create' | 'update' | 'delete'
> extends Clock {
	readonly invocation_id: string;
	readonly policies: readonly string[];
	readonly query: SnapshotQuery['query'];
	/** The write executes directly. */
	allow(): Verdict;
	/** Refuses the whole batch; `at` names the row and a root field of it. */
	refuse: Refuse<RefuseWhere<M, V>>;
	/** The batch is held for the declared approval steps and optional superseding teams. */
	approve(flow: ApprovalFlow): Verdict;
}
/** A create verdict receives the same change shape as its model transform. */
export type CreateVerdict<M> = (
	changes: readonly Change<null, CreateInput<M>, CreatedRow<M>>[],
	ctx: PolicyCtx<M, 'create'>
) => BodyReturn<Verdict>;
/** An update verdict receives the stored tree, submitted set and resulting tree. */
export type UpdateVerdict<M> = (
	changes: readonly Change<StoredTree<M, 'update'>, UpdateInput<M>, ProposedTree<M>>[],
	ctx: PolicyCtx<M, 'update'>
) => BodyReturn<Verdict>;
/** A delete verdict receives each removed row with an empty set and null after value. */
export type DeleteVerdict<M> = (
	changes: readonly Change<StoredRow<M>, Readonly<Record<string, never>>, null>[],
	ctx: PolicyCtx<M, 'delete'>
) => BodyReturn<Verdict>;

// ── write callbacks: `create.transform`, `update.transform` ──
// A returned payload is not a fresh literal, so excess keys pass unseen: derived and system columns are named `never`.
type Underived<M, Writable = WritableField<M>> = {
	readonly [P in Exclude<keyof Columns<M>, Writable>]?: never;
};
/** Writable fields the verb's root layer leaves out: a callback derives them (`placed_at`, a total). */
type Unlisted<M, Cols, Fixed = never> = {
	readonly [P in Exclude<WritableField<M>, Cols | Fixed>]?: ColumnValue<M, P>;
};
/**
 * One create set: its create tree (the root columns the writer sent, required ones
 * required, and the declared child layers), any other writable field it derives. Derived and system columns are `never`;
 * the `id` is the act's own (the transform reads it, `CreatedRow`).
 */
export type CreateSet<M> = CreateInput<M> &
	Unlisted<M, LayerColumn<M, 'create', M>> &
	Underived<M, WritableField<M> | 'id'>;
/** A proposed create: writable values, its known id and actual child lists; generated columns wait for the commit. */
export type CreatedRow<M> = Omit<CreateSet<M>, SubLayer<WritePath<M, 'create'>, M & string>> & {
	readonly id: Id<M & string>;
} & ProposedChildren<M, 'create', M & string>;
/**
 * One `set` `update.transform` receives and returns: its update tree (the root columns the writer changed and the child
 * layers' changes) and any other writable field it derives, all optional (never an owned child's parent key).
 */
export type UpdateSet<M> = UpdateInput<M> &
	Unlisted<M, LayerColumn<M, 'update', M>, OwnedFk<M>> &
	Underived<M>;
/** The same row change in every model hook. `changed` compares stored values, including nested values. */
export type Change<Before, Set, After> = {
	/** The stored row (`null` on create). */
	readonly before: Before;
	/** What the writer sent (`{}` on delete). */
	readonly set: Set;
	/** The row as this write leaves it: stored values with `set` applied; a create's carries its future id; `null` on delete. */
	readonly after: After;
	changed(...fields: readonly ((keyof NonNullable<Before> | keyof Set | keyof NonNullable<After>) & string)[]): boolean;
};
/**
 * Rows of other models a write callback carries into its own commit: creates, and updates naming the revision they read
 * (a newer one is a conflict). They are the carrier's own complete logic, written straight to storage: the carrier's
 * grant admits them, and the carried model's policies, verdicts, callbacks and effects never run for them, nor do write
 * triggers or schedules fire. Storage still holds: native constraints, foreign keys, uniqueness, locks and state rules,
 * history and audit, all in the root write's one transaction (rolled back with it). Models never call each other
 * implicitly: rows a person writes through a parent's layer are input, and run their own model's callbacks and effects.
 */
export type CarriedWrites = {
	readonly [N in AuthoredModelName]?: {
		readonly create?: readonly CreateSet<N>[];
		readonly update?: readonly {
			readonly target: WriteTarget<N>;
			readonly set: UpdateSet<N>;
		}[];
	};
};
/**
 * What a write carries: `with`, part of the write (held with it, rolled back with it, like owned children; a held
 * delete's waits for the decision that deletes); and `on_approved`, what follows once it is approved: at once when no
 * approval holds it, else in the approving decision's one commit (the decision asks the callback again,
 * `ctx.approving`), never when it is rejected.
 */
export type Carried = { readonly with?: CarriedWrites; readonly on_approved?: CarriedWrites };
/** What create/update transforms return: their sets in order, optionally with carried writes. */
export type TransformAnswer<R> = readonly R[] | ({ readonly sets: readonly R[] } & Carried);
/** What a delete transform returns: nothing, or what the delete carries. It never returns rows. */
// `length?: never`: an array's own `with` method would otherwise pass for a carried map
export type DeleteAnswer =
	| void
	| (Carried & { readonly length?: never } & ({ readonly with: CarriedWrites } | { readonly on_approved: CarriedWrites }));
/**
 * What a write callback sees: the clock, the writer's policies, the workspace reads (unmasked; `as_of: 'act'` sees
 * the act's rows, every key's) and `refuse`. A callback crosses into the host at most 10 times per call (`LIMITS.crossings.write`),
 * whatever the batch size: read for the whole batch at once (`yield* ctx.query({ customers: …, prices: … })` is one
 * read), never inside a loop over the rows (`fuselage check` refuses a read in a loop). Verdicts, effects and approval
 * callbacks read the same way: once per dependency wave, each request counting toward the limit.
 * It performs no writes itself: the sets it returns, and any rows it carries (`with`, `on_approved`), are written in
 * the writer's one transaction.
 */
export interface WriteCtx<in out M> extends Clock, SnapshotQuery {
	readonly invocation_id: string;
	readonly policies: readonly string[];
	readonly admin: boolean;
	/**
	 * `true` when the decision that approves a held write asks again: the rows are the records as they now stand (an
	 * update's `{ before: row, set: {}, after: row }`), and only the answer's `on_approved` is written, in the
	 * decision's commit. A held delete's rows are still stored: the decision deletes them and writes both `with` and
	 * `on_approved`. A refusal refuses the approval.
	 */
	readonly approving: boolean;
	/** Refuses the whole write; `field` names the field, `row` the offending row's index in the batch received. */
	refuse: Refuse<{ field?: WritableField<M>; row?: number }>;
	/**
	 * Workspace reads (1-arg bounded snapshots only). A root with `as_of: 'act'` reads the stored rows overlaid with
	 * the rows of every key of this act (each `model.verb` of one `ctx.act`): its creates, its updates' after-images,
	 * its deletes gone — what the model will hold once the act commits. This callback's own key reads as it stands
	 * when the callback runs; every other key as it was written, before its own callbacks transform its rows or carry
	 * rows of their own, whatever order the keys are planned in.
	 */
	query: SnapshotQuery['query'];
}

// ── the names the page client (`page/page-fuselage.ts`) shares with the `ctx` above ──
/** Non-English languages declared in `src/+workspace.ts` (`languages`). */
type ExtraLanguages = NamesPart<'workspace'> extends {
	readonly languages: readonly (infer L extends string)[];
}
	? Exclude<L, 'en'>
	: never;
/** `true` when `src/+workspace.ts` declares at least one language beyond `'en'`. */
export type IsMultiLanguage = [ExtraLanguages] extends [never] ? false : true;
/** A key of `src/i18n/+messages.ts`. */
export type MessageKey = keyof NamesPart<'messages'> & string;
/** A catalogue key whose base text has no `{placeholder}` tokens. */
export type PlainMessageKey = {
	[K in MessageKey]: [Placeholders<NamesPart<'messages'>[K]>] extends [never] ? K : never;
}[MessageKey];
/** A static copy slot on a declaration: requires a declared catalogue key in multi-language workspaces, else any string. */
export type StaticMsg = IsMultiLanguage extends true ? PlainMessageKey : string;
declare const localizedMessage: unique symbol;
/** A parameterized catalogue message built with `msg(key, values?)` and resolved per recipient/viewer locale. */
export type LocalizedMessage = {
	readonly key: MessageKey;
	readonly values?: { readonly [name: string]: string | number };
	readonly [localizedMessage]?: true;
};
type Chars<S, Found = never> = S extends `${infer C}${infer Rest}` ? Chars<Rest, Found | C> : Found;
type WordChar = Chars<'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'>;
/** `P` when it is a name: one or more word characters. */
type Word<P, Left = P> = Left extends `${infer C}${infer Rest}`
	? C extends WordChar ? Word<P, Rest> : never
	: P extends '' ? never : P;
/** The names a text's `{name}` tokens hold, as the runtime fills them (`{\w+}`): any other braces are the text's own. */
type Placeholders<S> = S extends `${string}{${infer After}`
	? (After extends `${infer P}}${string}` ? Word<P> : never) | Placeholders<After>
	: never;
/** The `{placeholder}` values of a catalogue message, named by its base (`+messages.ts`) text. */
export type MessageValues<K extends MessageKey> = {
	readonly [P in Placeholders<NamesPart<'messages'>[K]>]: string | number;
};
/** Arguments after `key` for `msg(key, ...args)`: required `values` when the base text has `{placeholders}`, none otherwise. */
export type MsgArgs<K extends MessageKey> = [Placeholders<NamesPart<'messages'>[K]>] extends [never]
	? []
	: [values: MessageValues<K>];
/** A notification message (`ctx.notify`): requires a plain key or `msg(key, values)` in multi-language workspaces. */
export type NoticeMsg = IsMultiLanguage extends true ? PlainMessageKey | LocalizedMessage : string | LocalizedMessage;
/**
 * `ctx.refuse`'s second argument: where (`At`) and, when the message has placeholders, exactly their `values`
 * (then required); a message without placeholders takes none.
 */
export type RefuseAt<K extends MessageKey, At> = [Placeholders<NamesPart<'messages'>[K]>] extends [never]
	? [at?: At]
	: [at: At & { readonly values: MessageValues<K> }];
/**
 * The one refusal every body has: stops it with a catalogue key, `return yield* ctx.refuse(key, at?)`; `At` names
 * where (a row, a field), plus the message's `{placeholder}` `values`.
 */
export type Refuse<At> = {
	// a method's parameters compare both ways: a write's `refuse` (its own fields) passes for a helper taking any body's
	refuse<K extends MessageKey>(message: K, ...at: RefuseAt<K, At>): Eff<never, Refusal>;
}['refuse'];
/** Each model's view types, instantiated once per model and kept. */
type ModelViews = {
	[C in ModelName]: {
		row: ListRow<C>;
		record: Row<C>;
		insert: CreateInput<C>;
		where: Where<C>;
		order_by: OrderBy<C>;
		/** Many-relation layers a view may show as a column (a table's multi-link cell). */
		many: SelectRel<C> & keyof ManyRels<C> & string;
	};
};
// Conditional on `C`, so a ui component's model parameter, generic while its props are inferred, defers the view: as a
// mapped type's template it would instantiate `Where`, `OrderBy` and `CreateInput` over the parameter (HRMS: a quarter
// of its types and a third of its check time).
type ModelView<C> = C extends ModelName ? ModelViews[C] : never;
/** The names ui's views are typed by (`@norbital-ai/ui`'s `Workspace`); none until the workspace exposes a model. */
export type ViewNames = [keyof NamesPart<'exposures'>] extends [never]
	? never
	: {
			models: { [C in ModelName]: ModelView<C> };
			actions: { [N in Callable]: ActInput<N> };
			automations: { [A in AutomationName]: StartInput<A> };
		};
