// What server bodies see and the write shapes they call with: rows, `query` (the one read of records; `history`
// reads one record's revisions), the writes (`Writer`), write results, and each body's ctx. Every ctx member answers an Effect with typed failures: bodies are generators that
// `yield*` them. Pages read through the same `query` (`page/page-fuselage.ts`).
import type { Effect } from 'effect';
import type { Cursor } from '@norbital-ai/store';
import type { Actor } from './access/actor.ts';
import type { ApprovalFlow, Verdict } from './access/policy.ts';
import type { ActConflict, ActRefused, ReadFailed, Refusal } from './errors.ts';
import type { ActUnknown } from './errors/act.ts';
import type { Checked, Exact, Given, InputOf, Simplify } from './fields.ts';
import type {
	AuthoredModelName,
	AutomationName,
	Columns,
	ColumnValue,
	DateField,
	ExposureSpecOf,
	FieldName,
	HasSemantic,
	Connected,
	HeavyField,
	IndexInput,
	IndexName,
	InstantField,
	IntegrationName,
	Is,
	LayerColumn,
	LayerField,
	LayerFilled,
	ManyRels,
	ModelName,
	NamesPart,
	OmittableOnInsert,
	LinkedId,
	OneRels,
	OneTarget,
	QueryName,
	OwnedFk,
	OwnedInverse,
	PathModel,
	PolicyName,
	QueriesOf,
	QueryField,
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
import type {
	PolicyBound,
	ReadableModels,
	SharedQueries,
	SharedVerbModels
} from './policy-types.ts';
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
/** The relations a view nests: the one-level layers the root's `default` query declares (`'<C>.<rel>'`). */
type SelectRel<C> = SubLayer<ReadPath<C>, C & string>;
/** Historical evidence retains its schema version and archived wire values. */
export type Revision = typeof import('../protocol/record-contracts.ts').HistoryRevisionSchema.Type;
/** The fields every query `C` declares reads. */
type SharedField<C> = keyof {
	[O in QueryName<C>]: { readonly [F in ReadField<C, O> & string]: true };
}[QueryName<C>];
type LightRow<C> = Omit<Row<C>, HeavyField<C>>;
/**
 * A view's list row: the caller row less its heavy fields. A native view given a model name (`Table`, `Board`, `Map`)
 * reads its viewer's query, `default` when held, else the first named query held, so a field some declared query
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
			? { readonly semantic: string | { readonly record: Given<Id<C & string>> } }
			: never);
// ── aggregates ──
type Unit = 'day' | 'week' | 'month' | 'quarter' | 'year';
/** Whether `Rest` goes from layer `P` of `C` through `one` relations alone. */
type ThroughOne<C, P extends string, Rest> = Rest extends `${infer R}.${infer More}`
	? R extends keyof OneRels<PathModel<C, P>>
		? ThroughOne<C, `${P}.${R}`, More>
		: false
	: Rest extends keyof OneRels<PathModel<C, P>>
		? true
		: false;
/** The links query `O` joins, however deep, as dotted paths from the root (`booking`, `booking.service`). */
type JoinedLink<C, O, P = ReadPath<C, O>> = P extends `${C & string}.${infer Rest}`
	? ThroughOne<C, C & string, Rest> extends true
		? Rest
		: never
	: never;
/** Dotted `rel.field` paths through those links. */
type HopField<C, O, R extends string = JoinedLink<C, O>> = R extends unknown
	? `${R}.${LayerField<C, `${C & string}.${R}`, O> & string}`
	: never;
/** Those paths, and the ends of the root's own periods. */
type HopReadField<C, O> = HopField<C, O> | PeriodEnd<C, ReadField<C, O>>;
/** The ends of the periods among fields `F`, as timers name them: `term.from`, `slot.end`. */
type PeriodEnd<C, F> = Extract<DateField<C> | InstantField<C>, `${F & string}.${string}`>;
/** The numeric ones of those paths. */
type HopNumericField<C, O, R extends string = JoinedLink<C, O>> = R extends unknown
	? `${R}.${NumericColumns<PathModel<C, `${C & string}.${R}`>, LayerField<C, `${C & string}.${R}`, O> & string>}`
	: never;
/** Resolves a root field, a period's end or a `rel.field` column value of layer `P` of `C`. */
type AggColumnValue<C, K, P extends string = C & string> = K extends `${infer R}.${infer F}`
	? R extends keyof OneRels<PathModel<C, P>>
		? AggColumnValue<C, F, `${P}.${R & string}`> | null
		: K extends DateField<C>
			? PlainDate | null
			: K extends InstantField<C>
				? Instant | null
				: never
	: ColumnValue<PathModel<C, P>, K>;
/** What `aggregate` buckets by: a readable field (or `rel.field` through the links the query joins, or a period's end), or a date, instant or period field (by its start) truncated to a calendar unit. */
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
/** Scalar numeric columns, limited to the fields this layer exposes. */
type NumericColumns<C, F extends string> = {
	[P in F & keyof Columns<C>]: Columns<C>[P] extends {
		kind: 'int' | 'number' | 'decimal' | 'money' | 'sum' | 'count';
	}
		? Columns<C>[P] extends { many: true }
			? never
			: P
		: never;
}[F & keyof Columns<C>] &
	string;
/** Readable fields `sum` and `avg` measure (root fields and `rel.field` paths through the links the query joins). */
type NumericField<C, O = 'default'> =
	NumericColumns<C, ReadField<C, O> & string> | HopNumericField<C, O>;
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
type BucketValue<C, B, K> = B extends readonly (infer Item)[]
	? BucketValue<C, Item, K>
	: B extends { readonly [unit: string]: K }
		? PlainDate | Extract<AggColumnValue<C, K>, null>
		: B extends K
			? AggColumnValue<C, K>
			: never;
type AggregateRow<C, F extends string, By = never, N extends string = NumericColumns<C, F>> = ([
	By
] extends [never]
	? { readonly count?: number }
	: {
			readonly key: { readonly [K in BucketField<By> & F]: BucketValue<C, By, K> };
			readonly count: number;
		}) & {
	readonly sum?: { readonly [K in N]?: Decimal | null };
	readonly avg?: { readonly [K in N]?: Decimal | null };
	readonly min?: { readonly [K in F]?: Extreme<AggColumnValue<C, K>> | null };
	readonly max?: { readonly [K in F]?: Extreme<AggColumnValue<C, K>> | null };
};
/** An aggregate's `Row` with the measures `A` asks for, which it always has. */
type Asked<Row, A> = Row & {
	readonly [
		M in keyof A & keyof Row & ('sum' | 'avg' | 'min' | 'max')
	]: A[M] extends readonly (infer F)[]
		? Required<Pick<NonNullable<Row[M]>, F & keyof NonNullable<Row[M]>>>
		: Row[M];
} & (A extends { count: true } ? { readonly count: number } : unknown);
/** The least or greatest of a field's values: of a period, its start. */
type Extreme<V> = V extends DatePeriod ? PlainDate : V extends InstantPeriod ? Instant : V;
/** Where a record's `history` ends: an instant, a revision, or just before an approval request. */
export type HistoryOptions<C = string> = {
	at?: { instant: Given<Instant> } | { revision: number } | { before: RequestId };
	/** The query whose fields each revision shows (`default` when absent); the caller must hold it. */
	name?: QueryName<C>;
};

// ── reads: a model's declared queries, by name, for pages, server bodies and Norbius's scripts ──
// `ctx.query.<model>({ name, … })` reads one query the model declares (`queries` in its `+model.ts`): the name fixes the
// fields and joins of the answer, the call says which rows. JSON only: the same value crosses the page wire and
// `ctx.query` (`protocol/read-request.ts`).
/** What a query shows at path `P` that a read may do without: all but `id`. */
type Omissible<C, P, N> = Exclude<QueryField<C, P, N> & string, 'id'>;
/** What `omit` may name: a field of the query, a relation it joins, or a field of one (`'lines'`, `'lines.notes'`). */
export type OmitPath<C, N = 'default'> = {
	[P in ReadPath<C, N>]: P extends C
		? Omissible<C, P, N>
		: P extends `${C & string}.${infer Relation}`
			? Relation | `${Relation}.${Omissible<C, P, N>}`
			: never;
}[ReadPath<C, N>];
/**
 * A read of model `C`'s query `N`. The name fixes the answer's fields and joins; the rest says which rows, in which order
 * and how many. A `where`, `order_by` or `aggregate` names the query's fields and crosses only the relations it joins.
 */
export type QueryRead<C, N = 'default'> = {
	/** One of the queries the model declares. The caller's policies grant it and filter its rows. */
	name: N;
	where?: Where<C, N>;
	order_by?: OrderBy<C, N>;
	/** 1 to 10,000. Without it, every row, refused past 10,000 (`too_large`). */
	limit?: number;
	/** The previous page's `next`; null asks for the first. */
	after?: Cursor | null;
	/** Words, or a named index. Best match first; with `order_by`, only the rows matching every word. */
	search?: string | IndexSearch<C>;
	/** What this read does without: a field, a joined relation, or a field of one (`'lines'`, `'lines.notes'`). The answer has none of it. */
	// (written out, so a refused name's error lists the names there are, not an alias)
	omit?: readonly { [P in OmitPath<C, N>]: P }[OmitPath<C, N>][];
	/** Totals over the rows it matches, in place of the rows. */
	aggregate?: Omit<Measures<C, N>, 'where'> & {
		// (written out, `& string`, so a refused name's error lists the fields there are, not an alias)
		by?:
			| ((ReadField<C, N> | HopReadField<C, N>) & string)
			| Exclude<Bucket<C, N>, string>
			| readonly (
					((ReadField<C, N> | HopReadField<C, N>) & string) | Exclude<Bucket<C, N>, string>
			  )[];
	};
	/**
	 * An ISO instant: the rows as they stood then (folded from history), of the ids `where` names. In a write callback,
	 * `'write'`: the stored rows overlaid with every row being written with this one (`WriteCtx.query`), without what the
	 * database works out for a row (a number, a roll-up, a computed field). Both answer the model's own fields, a link as its id. `'approved'`: the stored rows and joins without what still waits for
	 * approval, a held row as it stood before its request (none, if the request created it), as a page or an aggregate.
	 * It keeps its `$approval`: only its request changes it.
	 */
	as_of?: Given<Instant> | 'write' | 'approved';
};
/** The general shape a read literal is inferred against (the constraint, not the check); JSON only, so a function is never a `where`. */
export type ReadBase<C> = {
	// `QueryName<C>` spelled out, so a name the model lacks is answered with those it has
	readonly name: keyof QueriesOf<C> & string;
	readonly where?: { readonly [key: string]: unknown };
	readonly order_by?: unknown;
	readonly limit?: number;
	readonly after?: Cursor | null;
	readonly search?: unknown;
	readonly omit?: readonly string[];
	readonly aggregate?: object;
	readonly as_of?: Given<Instant> | 'write' | 'approved';
};
/** Totals answer no rows: what a read asking for them leaves out. */
type TotalsOnly<R> = R extends { readonly aggregate: object }
	? {
			omit?: 'error: an aggregate answers totals, not rows; a page has its total already';
			search?: 'error: an aggregate takes no search';
		}
	: {};
/** A read literal, checked exactly: an unknown query, option, path or field fails to type-check (and is refused at run time). */
export type Read<C, R extends ReadBase<C>> = R &
	NoInfer<Checked<ReadBase<C>, R, Exact<R, QueryRead<C, R['name']> & TotalsOnly<R>>>>;
/** Of `omit`'s paths, those a level below `D` names (`D`: `''` at the root, `'lines.'` below `lines`). */
type OmittedAt<X, D extends string> = X extends `${D}${infer Name}` ? Name : never;
type RowLevel<
	C,
	N,
	X,
	Joined,
	P extends string,
	D extends string,
	T = PathModel<C, P>,
	I = Id<T & string>,
	S extends string = Joined extends true
		? Exclude<SubLayer<ReadPath<C, N>, P>, OmittedAt<X, D>>
		: never
> = Simplify<
	{ readonly id: I } & {
		readonly [
			F in Exclude<QueryField<C, P, N>, S | 'id' | OmittedAt<X, D>> &
				(keyof Columns<T> | keyof OneRels<T>)
		]: ColumnValue<T, F>;
	} & {
		readonly [Q in S]: Q extends keyof OneRels<T>
			? RowLevel<C, N, X, Joined, `${P}.${Q}`, `${D}${Q}.`, OneTarget<T, Q>, LinkedId<T, Q>> | null
			: readonly RowLevel<C, N, X, Joined, `${P}.${Q}`, `${D}${Q}.`>[];
	}
>;
/**
 * A row of model `C`'s query `N`, without the paths `X` omits: `id`, `revision`, the fields the query declares, and each
 * relation it joins under its name in place of the link's id (a linked row or `null`; or the rows that link here).
 * @example
 * type Order = QueryRow<'orders', 'list'>;
 */
export type QueryRow<
	C extends string,
	N = 'default',
	X = never,
	D = IntegrationName
> = N extends unknown ? Connected<C, RowLevel<C, N, X, true, C, ''>, D> & RowState<C> : never;
/** The integrations a read of connections names in its `where`; each there is when it names none. */
type IntegrationsOf<R> = R extends { readonly where: { readonly integration: infer W } }
	? W extends { readonly eq: infer D extends IntegrationName }
		? D
		: W extends { readonly in: readonly (infer D extends IntegrationName)[] }
			? D
			: IntegrationName
	: IntegrationName;
/** A row as it stood at an instant, or as a write leaves it: the query's own fields, no join. */
type FlatRow<C extends string, N, X, D> = N extends unknown
	? Connected<C, RowLevel<C, N, X, false, C, ''>, D> & RowState<C>
	: never;
/** What the database works out for a row, which one still being written has no value of: numbers, roll-ups, computed fields. */
type WorkedOut<C> = Exclude<FieldName<C>, WritableField<C>>;
type Omitted<R> = R extends { readonly omit: readonly (infer X)[] } ? X & string : never;
type RowOfRead<C extends string, R extends ReadBase<C>> = 'as_of' extends keyof R
	? R['as_of'] extends 'approved' | undefined
		? QueryRow<C, R['name'], Omitted<R>, IntegrationsOf<R>>
		: FlatRow<
				C,
				R['name'],
				Omitted<R> | (R['as_of'] extends 'write' ? WorkedOut<C> : never),
				IntegrationsOf<R>
			>
	: QueryRow<C, R['name'], Omitted<R>, IntegrationsOf<R>>;
/**
 * A first page's `total`: every row the read matches (scope, `where`, text search), its `limit` aside. A later page
 * (`after`) has none: it reads the same rows past its cursor, so the first page's count stands.
 */
type PageTotal<R> = 'after' extends keyof R
	? { readonly total?: number }
	: { readonly total: number };
/**
 * What `ctx.query.<C>(read)` answers: its totals, its index or semantic search's nearest rows (each with `$distance`), or
 * its page of rows with their `total` (`PageTotal`).
 */
export type QueryAnswer<C extends string, R extends ReadBase<C>> = R extends {
	readonly aggregate: infer A;
}
	? A extends { by: infer B }
		? Page<Asked<AggRow<C, B, R['name']>, A>>
		: Asked<AggRow<C, never, R['name']>, A>
	: R extends { readonly search: object }
		? Page<RowOfRead<C, R> & { readonly $distance: number }>
		: Page<RowOfRead<C, R>> & PageTotal<R>;

/** One model's reads: `ctx.query.orders({ name: 'list', where: { … }, limit: 20 })`. */
export type ScopedReadBase<C, Q extends string> = Omit<ReadBase<C>, 'name'> & { readonly name: Q };

export interface ModelQuery<C extends string, Q extends QueryName<C> = QueryName<C>> {
	/**
	 * Reads one of the model's declared queries, in one statement. The caller's `where` and the granting policy's
	 * compose, so nothing widens the policy. Without a `limit`, every row, refused past 10,000 (`too_large`) rather than cut.
	 * Reads started together (`Effect.all([ctx.query.orders(…), ctx.query.customers(…)], { concurrency: 'unbounded' })`)
	 * travel as one request and answer from one moment. One answer is at most 4 MiB.
	 */
	<const R extends ScopedReadBase<C, Q>>(read: Read<C, R>): Eff<QueryAnswer<C, R>, ReadFailed>;
}
/** One model's reads where a body may also work through every row in batches. */
export interface ModelBatchQuery<
	C extends string,
	Q extends QueryName<C> = QueryName<C>
> extends ModelQuery<C, Q> {
	<const R extends ScopedReadBase<C, Q>>(read: Read<C, R>): Eff<QueryAnswer<C, R>, ReadFailed>;
	/**
	 * Every row it matches in batches (`id > lastId`, `limit` rows each, default 250, at most 1,000), folding a value kept
	 * in `sys_run.progress`. Answers the final value.
	 */
	<const R extends ScopedReadBase<C, Q>, Acc extends Json, E extends BodyError = never>(
		read: Read<C, R>,
		onBatch: (
			rows: readonly RowOfRead<C, R>[],
			meta: { readonly index: number; readonly last: boolean; readonly acc: Acc }
		) => Effect.fn.Return<Acc, E>,
		options: { readonly initial: Acc }
	): Eff<Acc, ReadFailed | E>;
	/**
	 * Every row it matches in batches (`id > lastId`, `limit` rows each, default 250, at most 1,000), with durable
	 * checkpoints, read guards per batch and a batch-salted idempotency key for each write.
	 */
	<const R extends ScopedReadBase<C, Q>, E extends BodyError = never>(
		read: Read<C, R>,
		onBatch: (
			rows: readonly RowOfRead<C, R>[],
			meta: { readonly index: number; readonly last: boolean }
		) => Effect.fn.Return<void, E>
	): Eff<void, ReadFailed | E>;
}
/** Reads by model and query name: `ctx.query.<model>({ name, where, … })`. */
export interface SnapshotQuery {
	readonly query: { readonly [C in ReadableName]: ModelQuery<C> };
}
/** Reads by model and query name, a batch at a time when a callback is given. */
export interface BatchedQuery {
	readonly query: { readonly [C in ReadableName]: ModelBatchQuery<C> };
}
/** Caller reads narrowed to models and queries readable by every policy in `P` (`P = never` = unrestricted). */
export interface ScopedCallerQuery<P extends PolicyBound = never> {
	readonly query: {
		readonly [C in ReadableModels<P>]: ModelBatchQuery<C, SharedQueries<P, C>>;
	};
	history<C extends string>(
		model: Is<C, ReadableModels<P>>,
		id: NoInfer<Given<Id<C>>>,
		options?: HistoryOptions<C>
	): Eff<readonly Revision[], ReadFailed>;
}
/**
 * Reading records as the caller (automations under their policies, effects as the writer, pages): a declared query of a
 * model, of the rows its granting policies admit. Pages call the same `query` on `fuselage` (`PageFuselage`). An
 * automation reads as its `policies`, a model effect as its writer; a recoverable read failure is `ReadFailed` (a page's
 * read may also fail `TransportFailed`).
 */
export interface CallerQuery extends BatchedQuery {
	/**
	 * A record's revisions, oldest first, up to an instant, a revision or just before an approval request. Every
	 * committed write appends one (who, when, cause, changed fields); pruning keeps the newest 256 per record and folds
	 * the rest into a full-row anchor. Each revision keeps the schema version it was written under and is marked
	 * `valid` when it projects into today's schema. Reading needs the record's current query grant (`history: true`).
	 */
	history<C extends string>(
		model: Is<C, ReadableName>,
		id: NoInfer<Given<Id<C>>>,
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
/** The states among `Cols`: a new row starts at each one's first, and moves from there. */
type StateOf<T, Cols extends string> = {
	[F in Cols & keyof Columns<T>]: Columns<T>[F] extends { kind: 'state' } ? F : never;
}[Cols & keyof Columns<T>];
/** What a new row takes: `Values`, a state only as it starts. */
type NewValues<T, Cols extends string, Opt> = Values<T, Exclude<Cols, StateOf<T, Cols>>, Opt> & {
	readonly [F in StateOf<T, Cols>]?: Columns<T>[F] extends { initial: infer S } ? S : never;
};
type CreateLayer<
	C,
	P extends string,
	T = PathModel<C, P>,
	Cols extends string = LayerColumn<C, 'create', P>
> = NewValues<T, Cols, OptionalOf<T, Cols> | LayerFilled<C, P>> & {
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
> = NewValues<T, Cols, OptionalOf<T, Cols>> & {
	readonly [S in SubLayer<WritePath<C, 'update'>, Q>]?: readonly ChildCreate<C, `${Q}.${S}`>[];
};
type ChildChanges<C, Q extends string, T, S, Child extends string = PathModel<C, Q> & string> = {
	readonly create?: readonly ChildCreate<C, Q>[];
	readonly update?: readonly {
		readonly target: WriteTarget<Child>;
		readonly set: UpdateLayer<C, Q>;
	}[];
	readonly delete?: readonly WriteTarget<Child>[];
} & (S extends OwnedInverse<T>
	? {}
	: {
			readonly link?: readonly WriteTarget<Child>[];
			readonly unlink?: readonly WriteTarget<Child>[];
		});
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
type ProposedChild<C, V extends 'create' | 'update', P extends string, T = PathModel<C, P>> = (
	| StoredRow<T>
	| (Omit<
			V extends 'create' ? CreateLayer<C, P> : ChildCreate<C, P>,
			SubLayer<WritePath<C, V>, P>
	  > & {
			readonly id: Id<T & string>;
	  })
) &
	ProposedChildren<C, V, P>;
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
	| (S extends { create: unknown } ? 'create' | (Keyed<C> extends true ? 'import' : never) : never)
	| (S extends { update: unknown } ? 'update' : never)
	| (S extends { delete: unknown } ? 'delete' : never)
	| (S extends { erase: unknown } ? 'erase' : never);
/** The personal fields model `C`'s `erase` declares: what an anonymise may overwrite. */
type EraseField<C> =
	ExposureSpecOf<C> extends { erase: { fields: readonly (infer F)[] } } ? F & string : never;
/** Every callable: a model's generated write verb. */
export type Callable = {
	[C in ModelName]: `${C}.${Verbs<C>}`;
}[ModelName];
/**
 * What a write takes, by its callable: what `ctx.create.orders(…)` is given is `WriteInput<'orders.create'>`. Always a
 * batch: create takes insert trees, update takes `{ target, set }` entries and delete takes `{ target }`; erase, on a model
 * that declares it, takes one `{ target }` (a row or rows) to remove them, or `{ target, set }` to overwrite their declared
 * personal fields. A created root may carry an `id` its writer minted (`new_id(model)`), so a later write of the same
 * transaction can name the row in a ref.
 * Import takes `{ rows, on_conflict, on_missing?, prune?, dry_run? }`: one atomic write matching rows by the model's key;
 * `dry_run` runs every callback and writes nothing.
 * Fields and child layers come from the model's write exposure, not its named queries or complete storage schema.
 * Optional/defaulted insert fields may be omitted; update patches contain only the fields being changed.
 * An unknown verb resolves to `never`. Regenerate workspace names after changing declarations before inspecting this type.
 * @example
 * type CreateOrders = WriteInput<'orders.create'>;
 * type UpdateOrders = WriteInput<'orders.update'>;
 * @see Callable
 * @see WriteOutput
 */
export type WriteInput<N> = N extends `${infer C}.${infer V}`
	? V extends 'create'
		? readonly (Given<CreateInput<C>> & { readonly id?: Given<Id<C>> })[]
		: V extends 'import'
			? ImportInput<C>
			: V extends 'update'
				? readonly { target: Given<WriteTarget<C>>; set: Given<UpdateInput<C>> }[]
				: V extends 'delete'
					? readonly { target: Given<WriteTarget<C>> }[]
					: V extends 'erase'
						? [EraseField<C>] extends [never]
							? never
							: {
									readonly target: Given<WriteTarget<C>> | readonly Given<WriteTarget<C>>[];
									readonly set?: { readonly [F in EraseField<C>]?: Given<WriteColumnValue<C, F>> };
								}
						: never
	: never;
/**
 * An import's rows and how it meets the stored rows its key matches. A row that updates a stored one needs what an
 * update of it needs: the update grant, its fields and, where it moves a state, the grant's `moves`. Callbacks run in
 * chunks of 1,000 rows, each with its own CPU budget, all inside the import's one transaction: any refusal rolls back the
 * whole file.
 */
export type ImportInput<C> = {
	readonly rows: readonly Given<CreateInput<C>>[];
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
 * The `output` of a committed write, by its callable: create/update/delete/erase answer `null`; import a per-row
 * resolution report. Written ids and revisions are on the receipt's `records`; this type is not the whole receipt and
 * does not imply that approval has completed.
 * @example
 * type ImportResult = WriteOutput<'orders.import'>;
 * @see WriteInput
 * @see Committed
 * @see PendingApproval
 */
export type WriteOutput<N> = N extends `${infer C}.${infer V}`
	? V extends 'import'
		? ImportReport<C>
		: V extends 'create' | 'update' | 'delete' | 'erase'
			? null
			: never
	: never;
/** A selected row carries the revision checked by its write. Versionless system records carry their id. */
export type WriteTarget<C extends string> = { readonly id: Id<C> } & (C extends SystemModelName
	? { readonly revision?: number }
	: { readonly revision: number });
/** Explicit idempotency for one write or transaction. Import conflict policy belongs to its input. */
export type WriteOptions = {
	/**
	 * The same key commits once and answers from that commit. A retried run's write answers from its earlier commit
	 * under its own key (keys do not include the attempt); give one to make a write idempotent across separate runs.
	 */
	readonly key?: string;
};
// ── write results: what a write answers; refusal, conflict and an unconfirmed outcome are typed failures ──
type Stored = AuthoredModelName | SystemModelName;
/** Nested and erased rows retain their actual stored model, whose discriminator determines the id's brand. */
type Written<C extends Stored = Stored> = readonly {
	[M in C]: { readonly model: M; readonly id: Id<M>; readonly revision: number };
}[C][];
/** The rows write `N` makes itself: its model's, and those its write layers nest. */
type WrittenBy<N> = N extends `${infer C}.${infer V}`
	? V extends 'erase'
		? Written
		: Written<(C | PathModel<C, WritePath<C, 'create'> | WritePath<C, 'update'>>) & Stored>
	: never;
/**
 * The write is in the database: `output` is the generated write's result, `records` every row the write made itself (its
 * nested rows and erasures included, cascades and derived rollups not) with its new revision.
 */
export type Committed<O, R = Written> = { kind: 'committed'; output: O; records: R };
/** The write is held for approval: `request_id` names the approval request, `records` the held rows. */
export type PendingApproval<R = Written> = {
	kind: 'pending_approval';
	request_id: RequestId;
	records: R;
};
/**
 * Pages only. The write outlived the 60 s a person waits: the write continues in the background as run `run`; its
 * row reports the outcome. A page follows it with ui's `<RunStatus {ctx} automation="<callable>" {run} />`.
 */
export type Running = { kind: 'running'; run: Id<'sys_run'> };
declare const written: unique symbol;
/**
 * One write, made and not yet sent: run it (`yield*`) and it commits by itself, or give it to `ctx.transaction` to commit with
 * others. It answers its receipt; a refusal, a conflict and an unconfirmed outcome are its typed failures.
 */
export interface Write<out N, out Also = never, out Failed = never> extends Eff<
	Committed<WriteOutput<N>, WrittenBy<N>> | PendingApproval<WrittenBy<N>> | Also,
	ActRefused | ActConflict | ActUnknown | Failed
> {
	readonly [written]: N;
}
/** The writes `V` of every model that declares it, by model. */
type WritesBy<V extends string, Also, Failed, Allowed extends ModelName = ModelName> = {
	readonly [C in Allowed as V extends Verbs<C> ? C : never]: (
		input: WriteInput<`${C}.${V}`>,
		options?: WriteOptions
	) => Write<`${C}.${V}`, Also, Failed>;
};
/** Writes narrowed to verbs and models granted to every policy in `P` (`P = never` = unrestricted). */
export interface ScopedWriter<P extends PolicyBound = never, out Also = never, out Failed = never> {
	readonly create: WritesBy<'create', Also, Failed, SharedVerbModels<P, 'create'>>;
	/** Changes rows as last read: `target` is the row, or its id and revision; `set` only the fields that change. */
	readonly update: WritesBy<'update', Also, Failed, SharedVerbModels<P, 'update'>>;
	readonly delete: WritesBy<'delete', Also, Failed, SharedVerbModels<P, 'delete'>>;
	/** Creates or updates rows by the model's `key` in one write, as `on_conflict` says. */
	readonly import: WritesBy<'import', Also, Failed, SharedVerbModels<P, 'create'>>;
	/** Removes rows with their history, or only their personal fields, as the model's `erase` declares. */
	readonly erase: WritesBy<'erase', Also, Failed, SharedVerbModels<P, 'erase'>>;
	/**
	 * Several writes in one commit: all of them or none, under one approval. Put them in the order they depend on each
	 * other: a later write may name a row an earlier one creates when the create carries an id its writer minted
	 * (`new_id(model)`). One transaction writes a row once; a row written directly that a delete also cascades to is a
	 * conflict. `output` holds each write's own, in order.
	 */
	transaction<const W extends readonly Write<Callable, Also, Failed>[]>(
		writes: W,
		options?: WriteOptions
	): Eff<
		Committed<WriteOutputs<W>> | PendingApproval | Also,
		ActRefused | ActConflict | ActUnknown | Failed
	>;
}
/** What each write of a transaction answers, in the order they were given. */
type WriteOutputs<W> = {
	readonly [I in keyof W]: W[I] extends Write<infer N, unknown, unknown> ? WriteOutput<N> : never;
};
/**
 * Writing records, by verb and model: `ctx.create.orders([…])`, `ctx.update.orders([{ target, set }])`,
 * `ctx.delete.orders([{ target }])`. A model declares its writes (`create`, `update`, `delete`) beside its queries, and its
 * policies grant them.
 *
 * Each write takes a batch and commits it as one SQL statement, all or nothing: the rows, the
 * cascades and `set_null` unlinks their deletes imply, roll-ups, history, the approval hold, queued effects and notices, the
 * sync outbox and the idempotency outcome. Two writes yielded one after another are two commits. Update and delete targets
 * carry the observed revision, checked before commit (`ActConflict` when it moved). Dependent children nest in the parent's
 * write layers.
 *
 * Pages, automations (as their policies), model effects (as the writer), Norbius's scripts and the test kit write alike;
 * write callbacks, verdicts and syncs return theirs instead. A page's write may also answer `Running`.
 * @example
 * yield* ctx.update.orders([{ target: order, set: { notes } }], { key: `notes:${order.id}` });
 * const loan = new_id('loans');
 * yield* ctx.transaction([
 * 	ctx.create.loans([{ id: loan, amount }]),
 * 	ctx.create.loan_repayments(schedule.map((due) => ({ loan, ...due })))
 * ]);
 */
export interface Writer<out Also = never, out Failed = never> {
	readonly create: WritesBy<'create', Also, Failed>;
	/** Changes rows as last read: `target` is the row, or its id and revision; `set` only the fields that change. */
	readonly update: WritesBy<'update', Also, Failed>;
	readonly delete: WritesBy<'delete', Also, Failed>;
	/** Creates or updates rows by the model's `key` in one write, as `on_conflict` says. */
	readonly import: WritesBy<'import', Also, Failed>;
	/** Removes rows with their history, or only their personal fields, as the model's `erase` declares. */
	readonly erase: WritesBy<'erase', Also, Failed>;
	/**
	 * Several writes in one commit: all of them or none, under one approval. Put them in the order they depend on each
	 * other: a later write may name a row an earlier one creates when the create carries an id its writer minted
	 * (`new_id(model)`). One transaction writes a row once; a row written directly that a delete also cascades to is a
	 * conflict. `output` holds each write's own, in order.
	 */
	transaction<const W extends readonly Write<Callable, Also, Failed>[]>(
		writes: W,
		options?: WriteOptions
	): Eff<
		Committed<WriteOutputs<W>> | PendingApproval | Also,
		ActRefused | ActConflict | ActUnknown | Failed
	>;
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
	readonly policies: readonly PolicyName[];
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
 * the `id` is the write's own (the transform reads it, `CreatedRow`).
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
	changed(
		...fields: readonly ((keyof NonNullable<Before> | keyof Set | keyof NonNullable<After>) &
			string)[]
	): boolean;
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
		readonly create?: readonly Given<CreateSet<N>>[];
		readonly update?: readonly {
			readonly target: Given<WriteTarget<N>>;
			readonly set: Given<UpdateSet<N>>;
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
	| (Carried & { readonly length?: never } & (
				{ readonly with: CarriedWrites } | { readonly on_approved: CarriedWrites }
			));
/**
 * What a write callback sees: the clock, the writer's policies, the workspace reads (unmasked; `as_of: 'write'` sees
 * every row being written) and `refuse`. A callback crosses into the host at most 10 times per call (`LIMITS.crossings.write`),
 * whatever the batch size: read for the whole batch at once (`where: { id: { in: ids } }`; reads made together with
 * `Effect.all({ customers: …, prices: … }, { concurrency: 'unbounded' })` are one crossing), never inside a loop over the
 * rows (`fuselage check` refuses a read in a loop). Verdicts, effects and approval
 * callbacks read the same way: once per dependency wave, each request counting toward the limit.
 * It performs no writes itself: the sets it returns, and any rows it carries (`with`, `on_approved`), are written in
 * the writer's one transaction.
 */
export interface WriteCtx<in out M> extends Clock, SnapshotQuery {
	readonly invocation_id: string;
	readonly policies: readonly PolicyName[];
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
	 * Workspace reads (1-arg bounded snapshots only). A root with `as_of: 'write'` reads the stored rows overlaid with
	 * every row written with this one (each write of one `ctx.transaction`): its creates, its updates' after-images,
	 * its deletes gone — what the model will hold once it commits. This callback's own write reads as it stands
	 * when the callback runs; every other key as it was written, before its own callbacks transform its rows or carry
	 * rows of their own, whatever order the keys are planned in.
	 */
	query: SnapshotQuery['query'];
}

// ── the names the page client (`page/page-fuselage.ts`) shares with the `ctx` above ──
/** Non-English languages declared in `src/+workspace.ts` (`languages`). */
type ExtraLanguages =
	NamesPart<'workspace'> extends {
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
	? C extends WordChar
		? Word<P, Rest>
		: never
	: P extends ''
		? never
		: P;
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
export type NoticeMsg = IsMultiLanguage extends true
	? PlainMessageKey | LocalizedMessage
	: string | LocalizedMessage;
/**
 * `ctx.refuse`'s second argument: where (`At`) and, when the message has placeholders, exactly their `values`
 * (then required); a message without placeholders takes none.
 */
export type RefuseAt<K extends MessageKey, At> = [Placeholders<NamesPart<'messages'>[K]>] extends [
	never
]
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
			automations: { [A in AutomationName]: StartInput<A> };
		};
