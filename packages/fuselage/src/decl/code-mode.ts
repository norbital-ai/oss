// Code Mode SDK types: derived directly from `@norbital-ai/fuselage`'s real workspace types (`Row`, `QueryWhere`,
// `OrderBy`, `ReadRequest`, `ReadAnswer`, `CreateInput`, `UpdateInput`, `ImportInput`, `ActInput`, `WireStartInput`,
// `StartOutput`) and narrowed to an actor's `CodeModeScope`. Zero `any`, zero `unknown`.
import type { AuditEvent, AuditQuery, ConvertTarget, GeoHit, LogMaker, PaperSize } from '@norbital-ai/host-api';
import type { ApprovalDecided, ApprovalView } from '../protocol/approval-view.ts';
import type {
	AggRow,
	Bucket,
	BucketField,
	ImportReport,
	IndexSearch,
	LayerAggregate,
	LayerAggRow,
	LayerOrderBy,
	Measures,
	PageTotal,
	Revision
} from './ctx.ts';
import type { Checked, Exact, Simplify } from './fields.ts';
import type {
	AutomationName,
	Columns,
	ColumnValue,
	IsUnion,
	LayerColumn,
	LayerField,
	LayerFilled,
	ManyRels,
	ModelName,
	OmittableOnInsert,
	OneRels,
	OneTarget,
	OutputName,
	OwnedInverse,
	PathModel,
	ReadableName,
	ReadField,
	ReadPath,
	RootOf,
	RowState,
	SubLayer,
	SystemModelName,
	WireWriteColumnValue,
	WritePath
} from './names.ts';
import type { StartOutput, WireStartInput } from './runtime/facilities.ts';
import type { AutomationSpecOf } from './runtime/names.ts';
import type {
	DatePeriod,
	Id,
	Instant,
	InstantPeriod,
	Json,
	PlainDate,
	PlainTime,
	Point,
	WireCursor,
	WireFileObject,
	WireId,
	ZoneValue
} from './values.ts';
import type { OrderBy, QueryLayerWhere, QueryWhere } from './where.ts';

// ── actor scope: pure literal names generated from `Authority` ──

/** The ledger roots a Code Mode `tools.read` request may query when granted to the actor. */
export type CodeModeLedgerName = '$runs' | '$approvals' | '$logs' | '$audit';

/**
 * The writable columns allowed for one write callable: `'all'` admits the model's full declared exposure, `true`
 * admits a columnless verb (`delete`), or a path map narrows each write layer to the actor's granted columns.
 */
export type CodeModeWriteGrant = true | 'all' | { readonly [path: string]: string };

/**
 * The actor's permitted Code Mode surface: pure literal names of readable outputs, writable callables/columns,
 * automations, file syncs, ledgers, settings scope and native script tools. All field, filter, write and return shapes
 * are derived from `Names` and `@norbital-ai/fuselage`'s real declarations.
 */
export type CodeModeScope = {
	readonly reads: { readonly [model: string]: string };
	readonly acts: { readonly [callable: string]: CodeModeWriteGrant };
	readonly automations: string;
	readonly syncs: {
		readonly [model: string]: {
			readonly [sync: string]: 'import' | 'template' | 'export';
		};
	};
	readonly ledgers: CodeModeLedgerName;
	readonly settings: 'none' | 'own' | 'workspace';
	readonly tools: string;
};

// ── wire helpers ──

/** A JSON tree that allows optional keys (`undefined`), used as a concrete constraint without `unknown`. */
export type CodeModeJsonNode =
	| null
	| boolean
	| number
	| string
	| readonly CodeModeJsonNode[]
	| { readonly [key: string]: CodeModeJsonNode | undefined };

/** A target record in Code Mode writes (`update`, `delete`, non-owned child link/unlink). */
export type CodeModeWriteTarget<C extends string> = { readonly id: WireId<C> } & (C extends SystemModelName
	? { readonly revision?: number }
	: { readonly revision: number });

// ── ledgers (`$runs`, `$approvals`, `$logs`, `$audit`) ──

/** A text a ledger takes, its own words first: another word finds what it means, or nothing. */
type LedgerWord<W extends string> = W | (string & {});
/** What a ledger's field is asked: the value itself, or a comparison as a model's field takes it. */
type LedgerFilter<V> =
	| V
	| {
			readonly eq?: V;
			readonly ne?: V;
			readonly in?: readonly V[];
			readonly not_in?: readonly V[];
			readonly like?: string;
			readonly gt?: V;
			readonly gte?: V;
			readonly lt?: V;
			readonly lte?: V;
			readonly is_null?: boolean;
	  };
type LedgerWhere = { readonly [field: string]: LedgerFilter<Json> | readonly LedgerWhere[] };
/** What every ledger takes beside its own filters, as a model's read does: tested on its rows, newest first. */
type LedgerAsked = {
	readonly where?: LedgerWhere;
	readonly search?: string;
	readonly text?: string;
	readonly since?: string;
	readonly until?: string;
	/** How many rows, in all or for each group. */
	readonly aggregate?: LedgerTotals;
	readonly order_by?: Json;
	readonly fields?: readonly string[];
	readonly limit?: number;
	readonly after?: string | null;
};
type LedgerTotals = {
	readonly count?: true;
	readonly min?: readonly string[];
	readonly max?: readonly string[];
	readonly by?: LedgerBucket | readonly LedgerBucket[];
};
type LedgerBucket = string | { readonly [U in 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year']?: string };
type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';

/** Request filters for the `$runs` ledger in `tools.read`. */
export type RunsLedgerRequest = LedgerAsked & {
	readonly id?: LedgerFilter<string>;
	readonly automation?: LedgerFilter<string>;
	readonly status?: LedgerFilter<LedgerWord<RunStatus>>;
	readonly cause?: LedgerFilter<string>;
};

/** One row returned by the `$runs` ledger. */
export type RunLedgerRow = {
	readonly id: string;
	readonly automation: string;
	readonly status: RunStatus;
	readonly cause: string;
	readonly due: string;
	readonly alive_at: string | null;
	readonly finished: string | null;
	readonly attempt_count: number;
	readonly error: Json | null;
	readonly progress: Json;
	/** These four of the one run asked for by `id`. */
	readonly input?: Json;
	readonly result?: Json;
	readonly attempts?: readonly Json[];
	readonly logs?: string | readonly Json[];
};

/** Request filters for the `$approvals` ledger in `tools.read`. */
export type ApprovalsLedgerRequest = LedgerAsked & {
	readonly model?: LedgerFilter<string>;
	readonly ids?: readonly string[];
	readonly all?: boolean;
	readonly status?: LedgerFilter<LedgerWord<ApprovalView['status']>>;
};

/** One row returned by the `$approvals` ledger. */
export interface ApprovalLedgerRow extends ApprovalView {}

/** Request filters for the `$logs` ledger in `tools.read`. */
export type LogsLedgerRequest = LedgerAsked & {
	/** This severity or worse. */
	readonly level?: LedgerFilter<'info' | 'warn' | 'error'>;
	readonly event?: LedgerFilter<string>;
	/** Who or what made the line. */
	readonly by?: LedgerFilter<LogMaker>;
	/** The person behind it: who acted, whom the assistant served, who started the run, whose own account it is (a `sys_user` id). */
	readonly person?: LedgerFilter<string>;
	readonly automation?: LedgerFilter<string>;
	/** A `sys_envoy` id. */
	readonly envoy?: LedgerFilter<string>;
	/** One connection's lines, by its `sys_integration` id or its name: what it read, sent and failed at, and who changed it. */
	readonly connection?: LedgerFilter<string>;
	readonly run?: LedgerFilter<string>;
	readonly conversation?: LedgerFilter<string>;
};

/** One row returned by the `$logs` ledger. */
export type LogLedgerRow = {
	readonly id: string;
	readonly at: string;
	readonly level: 'info' | 'warn' | 'error';
	readonly event: string;
	/** Who or what made the line, and the person, automation, envoy and connection behind it, as they are asked for. */
	readonly by: LogMaker | null;
	readonly person: string | null;
	readonly automation: string | null;
	readonly envoy: string | null;
	readonly connection: string | null;
	readonly run: string | null;
	readonly conversation: string | null;
	readonly invocation: string | null;
	readonly attributes: { readonly [key: string]: Json };
};

/** Request filters for the `$audit` ledger in `tools.read`. */
export type AuditLedgerRequest = LedgerAsked & {
	readonly [K in keyof Omit<AuditQuery, 'actor_kind' | 'invocation' | 'order' | 'after' | 'limit'>]?: LedgerFilter<Exclude<AuditQuery[K], undefined>>;
} & { readonly id?: LedgerFilter<string> };

/** One row returned by the `$audit` ledger: `model` and `record` are what it was done to. */
export type AuditLedgerRow = Pick<
	AuditEvent,
	'id' | 'operation_id' | 'at' | 'category' | 'action' | 'status' | 'actor' | 'run' | 'approval' | 'transaction' | 'invocation'
> & {
	readonly model: string | null;
	readonly record: string | null;
	readonly revision: number | null;
	/** Of the one event asked for by `id`. */
	readonly payload?: Json;
};

/** Request shape for each Code Mode ledger root. */
export type CodeModeLedgerRequestMap = {
	readonly $runs: RunsLedgerRequest;
	readonly $approvals: ApprovalsLedgerRequest;
	readonly $logs: LogsLedgerRequest;
	readonly $audit: AuditLedgerRequest;
};

/** Answer shape for each Code Mode ledger root. */
export type CodeModeLedgerAnswerMap = {
	readonly $runs: { readonly rows: readonly RunLedgerRow[]; readonly total: number; readonly next: string | null };
	readonly $approvals: { readonly rows: readonly ApprovalLedgerRow[]; readonly total: number; readonly next: null };
	readonly $logs: { readonly rows: readonly LogLedgerRow[]; readonly next: string | null };
	readonly $audit: { readonly rows: readonly AuditLedgerRow[]; readonly next: string | null };
};

/** What a read `Node` of ledger `L` answers: its rows, or its totals. */
type LedgerAnswer<L extends CodeModeLedgerName, Node> = Node extends { readonly aggregate: infer A extends object }
	? A extends { readonly by: unknown }
		? { readonly rows: (LedgerTotal & { readonly key: { readonly [name: string]: Json } })[]; readonly next: null }
		: LedgerTotal
	: CodeModeLedgerAnswerMap[L];
type LedgerTotal = {
	readonly count: number;
	readonly min?: { readonly [name: string]: Json };
	readonly max?: { readonly [name: string]: Json };
};

// ── scoped reads (`tools.read`) ──

/** A revision returned on a root row when `history: true` is passed to `tools.read`. */
export type CodeModeHistoryRevision = Omit<Revision, 'actor'> & {
	readonly by: string | null;
};

type CodeModeReadOption =
	| 'output'
	| 'where'
	| 'fields'
	| 'order_by'
	| 'limit'
	| 'after'
	| 'search'
	| 'aggregate'
	| 'as_of'
	| 'history'
	| 'approvals';

type NoRowsInAggregate = 'error: aggregate answers totals in place of rows: leave this out, and sort or slice the answer in the script';

/** Why a name is not a field: an object, since a list of literals holding one wrong literal would be `never` throughout. */
type NotAField<Why extends string> = { readonly refused: Why };

/**
 * The model `T` of a joined record (or of a root read in a named output) as its own read answers this actor: `tools.read`
 * takes from there what the layer it is joined by does not offer, by the row's id.
 */
type OwnRead<Scope extends CodeModeScope, T> = T extends keyof Scope['reads'] & ReadableName
	? { readonly model: T; readonly output: ResolvedOutput<Scope, {}, T> }
	: never;
type OwnFields<Scope extends CodeModeScope, T> =
	OwnRead<Scope, T> extends { readonly model: infer M; readonly output: infer O } ? ReadField<M, O> : never;
/** Whether `T`'s own read joins `Relation`. */
type OwnJoin<Scope extends CodeModeScope, T, Relation extends string> =
	OwnRead<Scope, T> extends { readonly model: infer M extends string; readonly output: infer O }
		? `${M}.${Relation}` extends ReadPath<M, O>
			? true
			: false
		: false;

/** The model a link `Relation` of `T` names, where this actor may read it: joined, though no layer declares it. */
type OwnLink<Scope extends CodeModeScope, T, Relation extends string> = Relation extends OwnFields<Scope, T>
	? Extract<LinkTarget<T, Relation>, keyof Scope['reads'] & ReadableName>
	: never;
/** The model a link names; who made a record and who last changed it are links to a person, which no model declares. */
type LinkTarget<T, F extends string> = F extends 'created_by' | 'updated_by' ? 'sys_user' : OneTarget<T, F>;
/** The links of `M` that lead to `T` alone. */
type LinksTo<M, T> = {
	[F in keyof OneRels<M> & string]: [OneTarget<M, F>] extends [never] ? never : [OneTarget<M, F>] extends [T] ? F : never;
}[keyof OneRels<M> & string];
/**
 * The model whose rows link back to `T` under `Relation`: the other side of a link, by the name that link gives it or,
 * where it has one link to `T`, by the linking model's own; joined, though no layer declares it.
 */
type OwnChild<Scope extends CodeModeScope, T, Relation extends string> = (
	Relation extends keyof ManyRels<T>
		? ManyRels<T>[Relation]
		: IsUnion<LinksTo<Relation, T>> extends true ? never : Relation
) extends infer M extends keyof Scope['reads'] & ReadableName
	? LinksTo<M, T> & OwnFields<Scope, M> extends never ? never : M
	: never;
/** A read of the rows of `M` that link to each row above. */
type CodeModeChildRequest<Scope extends CodeModeScope, M, Node, O = OwnRead<Scope, M>['output']> = Omit<
	CodeModeRootRequest<Scope, M, O, never, Node, OwnFields<Scope, M>, 'own'>,
	'output' | 'after' | 'as_of' | 'history' | 'approvals'
> &
	FilteredByChildren<Scope, M, O, Node> &
	CodeModeRequestChildren<Scope, M, M & string, Node, O>;
/**
 * The filters `Where` holds of a read's rows by the rows that link to them, where no layer lists those:
 * `{ deliveries: { none: {} } }`. Each name the script writes is looked up on its own.
 */
type ChildFilters<Scope extends CodeModeScope, C, O, Where> = {
	readonly [K in KeyIn<Where> as K extends 'and' | 'or' | 'not' ? K : [FilterChild<Scope, C, O, K>] extends [never] ? never : K]?: K extends 'and' | 'or'
		? readonly ChildFilters<Scope, C, O, ItemIn<HeldAt<Where, K>>>[]
		: K extends 'not'
			? ChildFilters<Scope, C, O, HeldAt<Where, K>>
			: ChildFilter<Scope, FilterChild<Scope, C, O, K>, HeldAt<Where, K>>;
};
type KeyIn<W> = W extends unknown ? keyof W & string : never;
type HeldAt<W, K extends string> = W extends { readonly [P in K]: infer V } ? V : never;
type ItemIn<L> = L extends readonly (infer One)[] ? One : never;
/** The model whose rows link to `C` under `K`, where output `O` has neither a field nor a layer of that name. */
type FilterChild<Scope extends CodeModeScope, C, O, K extends string> = `${C & string}.${K}` extends ReadPath<C, O>
	? never
	: K extends ReadField<C, O>
		? never
		: OwnChild<Scope, C, K>;
type ChildFilter<Scope extends CodeModeScope, M, Held> = {
	readonly [Q in 'some' | 'none' | 'every']?: QueryWhere<M, OwnRead<Scope, M>['output'], 'own'> &
		ChildFilters<Scope, M, OwnRead<Scope, M>['output'], HeldAt<Held, Q>>;
} & { readonly count?: { readonly [Op in 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte']?: number } };
/** `ChildFilters` of the filter a read `Node` holds. */
type FilteredByChildren<Scope extends CodeModeScope, C, O, Node> = Node extends { readonly where: infer Where }
	? { readonly where?: ChildFilters<Scope, C, O, Where> }
	: unknown;
/** A read of `M` for the record a link names: which of its fields, and what it joins in turn. */
type CodeModeLinkRequest<Scope extends CodeModeScope, M, Node> = {
	readonly fields?: FieldList<M, M & string, OwnRead<Scope, M>['output'], OwnFields<Scope, M>, Node>;
	readonly where?: LinkOnly;
	readonly order_by?: LinkOnly;
	readonly limit?: LinkOnly;
	readonly search?: LinkOnly;
	readonly aggregate?: LinkOnly;
} & CodeModeRequestChildren<Scope, M, M & string, Node, OwnRead<Scope, M>['output']>;
type LinkOnly = "error: this link takes fields and the joins below it: filter by its id, or read its own model";

/** A layer's field list at `P`, each name checked on its own so a wrong one is the one named. */
type FieldList<C, P extends string, O, F, Node> = Node extends { readonly fields: infer L extends readonly string[] }
	? string extends L[number]
		? readonly F[]
		: {
				readonly [I in keyof L]: L[I] extends F
					? L[I]
					: `${P}.${L[I]}` extends ReadPath<C, O>
						? NotAField<`error: '${L[I]}' is a relation of ${P}, not a field: nest it beside fields, ${L[I]}: { fields: […] }`>
						: NotAField<`error: '${L[I]}' is no field of ${P}${O extends 'default' ? '' : ` (output '${O & string}')`} you may read`>;
			}
	: readonly F[];

/** What a total is grouped by at `C`, each name checked on its own so a wrong one is the one named. */
type BucketList<C, O, Aggregate, Scope extends CodeModeScope> = Aggregate extends { readonly by: infer By }
	? By extends readonly unknown[]
		? { readonly [I in keyof By]: BucketNamed<C, O, By[I], Scope> }
		: BucketNamed<C, O, By, Scope>
	: Bucket<C, O> | readonly Bucket<C, O>[];
type BucketNamed<C, O, B, Scope extends CodeModeScope> = B extends Bucket<C, O>
	? B
	: B extends string
		? string extends B
			? Bucket<C, O>
			: [LinkedValue<Scope, C, B>] extends [never]
				? NotAField<`error: '${B}' is no field of ${C & string} you may group by: by takes its own fields or '<link>.<field>'`>
				: B
		: Bucket<C, O>;
/** What a record that rows of `C` link holds under `<link>.<field>`, or a link further, where this actor may read it. */
type LinkedValue<Scope extends CodeModeScope, C, K> = K extends `${infer Link}.${infer Below}`
	? [LinkTarget<C, Link>] extends [keyof Scope['reads'] & ReadableName]
		? Below extends `${string}.${string}`
			? LinkedValue<Scope, LinkTarget<C, Link>, Below>
			: Below extends OwnFields<Scope, LinkTarget<C, Link>>
				? ColumnValue<LinkTarget<C, Link>, Below> | null
				: never
		: never
	: never;
/** A row of totals, with the values of the records it is grouped through. */
type GroupedRow<Scope extends CodeModeScope, C, By, O> = AggRow<C, By, O> & {
	readonly key: { readonly [K in Exclude<BucketField<By>, ReadField<C, O>> & `${string}.${string}` as [LinkedValue<Scope, C, K>] extends [never] ? never : K]: LinkedValue<Scope, C, K> };
};

/** `Reach`: whether a filter through a link takes what the link's layer offers (`'none'`), or its own model's read too (`'own'`). */
type CodeModeRootRequest<Scope extends CodeModeScope, C, O, AllowedOutputs extends string, Node = {}, Own = never, Reach extends 'none' | 'own' = 'none'> = Node extends {
	readonly aggregate: CodeModeJsonNode;
}
	? {
			readonly output?: AllowedOutputs;
			readonly where?: QueryWhere<C, O, Reach>;
			readonly aggregate: Omit<Measures<C, O>, 'where'> & {
				readonly by?: BucketList<C, O, Node['aggregate'], Scope>;
			};
			readonly fields?: NoRowsInAggregate;
			readonly search?: NoRowsInAggregate;
			readonly order_by?: NoRowsInAggregate;
			readonly limit?: number;
			readonly after?: WireCursor | null;
			readonly as_of?: string;
			readonly history?: NoRowsInAggregate;
			readonly approvals?: NoRowsInAggregate;
	  }
	: {
			readonly output?: AllowedOutputs;
			readonly where?: QueryWhere<C, O, Reach>;
			readonly fields?: FieldList<C, C & string, O, ReadField<C, O> | Own, Node>;
			readonly order_by?: OrderBy<C, O>;
			readonly limit?: number;
			readonly after?: WireCursor | null;
			readonly search?: string | IndexSearch<C>;
			readonly aggregate?: never;
			readonly as_of?: string;
			readonly history?: boolean;
			readonly approvals?: boolean;
	  };

type CodeModeLayerRequest<C, P, O, Node = {}, Own = never, Reach extends 'none' | 'own' = 'none'> = Node extends {
	readonly aggregate: CodeModeJsonNode;
}
	? {
			readonly where?: QueryLayerWhere<C, P, O, Reach>;
			readonly aggregate: LayerAggregate<C, P, O>;
			readonly fields?: NoRowsInAggregate;
			readonly search?: NoRowsInAggregate;
			readonly order_by?: NoRowsInAggregate;
			readonly limit?: number;
	  }
	: {
			readonly where?: QueryLayerWhere<C, P, O, Reach>;
			readonly fields?: FieldList<C, P & string, O, LayerField<C, P, O> | Own, Node>;
			readonly order_by?: LayerOrderBy<(LayerField<C, P, O> | Own) & string>;
			readonly limit?: number;
			readonly search?: string;
			readonly aggregate?: never;
	  };

/** The keys of `aggregate`, often written beside it. */
type MeasureKey = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'by';

type CodeModeRequestChildren<Scope extends CodeModeScope, C, P extends string, Node, O> = {
	readonly [Relation in Exclude<keyof Node, CodeModeReadOption>]:
		| (Relation extends string ? CodeModeRelation<Scope, C, P, Relation, Exclude<Node[Relation], undefined>, O> : never)
		| LeftOut<Node, Relation>;
};
type CodeModeRelation<Scope extends CodeModeScope, C, P extends string, Relation extends string, Node, O> =
	`${P}.${Relation}` extends ReadPath<C, O>
		? CodeModeJoin<Scope, C, `${P}.${Relation}`, Node, O>
		: OwnJoin<Scope, PathModel<C, P>, Relation> extends true
			? CodeModeJoin<
					Scope,
					PathModel<C, P>,
					`${PathModel<C, P> & string}.${Relation}`,
					Node,
					OwnRead<Scope, PathModel<C, P>>['output']
				>
			: [OwnLink<Scope, PathModel<C, P>, Relation>] extends [never]
				? [OwnChild<Scope, PathModel<C, P>, Relation>] extends [never]
					? CodeModeNoRelation<P, Relation>
					: CodeModeChildRequest<Scope, OwnChild<Scope, PathModel<C, P>, Relation>, Node>
				: CodeModeLinkRequest<Scope, OwnLink<Scope, PathModel<C, P>, Relation>, Node>;
type CodeModeNoRelation<P extends string, Relation extends string> = Relation extends MeasureKey
	? `error: '${Relation}' goes inside aggregate: { count: true, sum: ['<field>'], by: ['<field>'] }`
	: `error: '${Relation}' is no relation of ${P} and no read option (fields, where, order_by, limit, search, aggregate: { count, sum, avg, min, max, by })`;

type CodeModeJoin<Scope extends CodeModeScope, C, P extends string, Node, O> = CodeModeLayerRequest<
	C,
	P,
	O,
	Node,
	OwnFields<Scope, PathModel<C, P>>,
	'own'
> &
	CodeModeRequestChildren<Scope, C, P, Node, O>;

/** The arms of a call's input `I` that take the names `K` fixes, `{ automation: 'close_month' }`, with those names set. */
export type CodeModeInputFor<I, K> = I extends object ? (K extends Pick<I, keyof I & keyof K> ? I & K : never) : never;

/** What an input `I` takes under the keys `Path`, a list's items by their own keys; `never` for a key it does not take. */
export type CodeModeAt<I, Path extends readonly string[]> = Path extends readonly [
	infer Key extends string,
	...infer Rest extends readonly string[]
]
	? CodeModeAt<CodeModeUnder<I, Key>, Rest>
	: NonNullable<I>;
type CodeModeUnder<I, Key extends string> = I extends readonly (infer Item)[]
	? CodeModeUnder<Item, Key>
	: I extends { readonly [K in Key]?: infer Held }
		? Key extends keyof I
			? Held
			: never
		: never;

/**
 * What a `tools.read` request takes at `P`, a model, a ledger or a relation path below a model, all options at once
 * beside the relations it joins: the types a request is checked by.
 */
export type CodeModeReadNode<Scope extends CodeModeScope, P extends string> = P extends CodeModeLedgerName
	? CodeModeLedgerRequestMap[P]
	: RootOf<P> extends infer C extends keyof Scope['reads'] & ReadableName
		? ResolvedOutput<Scope, {}, C> extends infer O
			? (P extends C
					? Omit<CodeModeRootRequest<Scope, C, O, AllowedOutputOf<Scope, C>>, 'aggregate'> & {
							readonly aggregate?: CodeModeRootRequest<Scope, C, O, never, { readonly aggregate: null }>['aggregate'];
						}
					: Omit<CodeModeLayerRequest<C, P, O, {}, OwnFields<Scope, PathModel<C, P>>>, 'aggregate'> & { readonly aggregate?: LayerAggregate<C, P, O> })
			: never
		: never;

/**
 * `CodeModeReadNode` as `describe_workspace` shows it: an order and a grouping take the fields listed under `fields`, which
 * the compiler would spell out again for each.
 */
export type CodeModeReadShown<Scope extends CodeModeScope, P extends string> = P extends CodeModeLedgerName
	? CodeModeReadNode<Scope, P>
	: CodeModeReadNode<Scope, P> extends infer Node
		? [Node] extends [never]
			? never
			: Omit<Node, 'order_by' | 'aggregate'> & {
				readonly order_by?: "a field, { <field>: 'asc' | 'desc' }, { <link>: { <its field>: 'desc' } }, or a list of these";
				readonly aggregate?: {
					readonly count?: true;
					readonly sum?: readonly Summed<Node>[];
					readonly avg?: readonly Summed<Node>[];
					readonly min?: 'a list of fields, <link>.<its field> or <period>.<its end>';
					readonly max?: 'a list of fields, <link>.<its field> or <period>.<its end>';
					readonly by?: 'a field, <link>.<its field>, { day | week | month | quarter | year: <date field> }, or a list of these';
				};
			}
		: never;

/** The model's own numbers a read node sums; those of a link are `<link>.<its field>`. */
type Summed<Node> = Node extends { readonly aggregate?: infer A }
	? NonNullable<A> extends { readonly sum?: readonly (infer F)[] }
		? Exclude<F, `${string}.${string}` | 'revision'>
		: never
	: never;

type AllowedOutputOf<Scope extends CodeModeScope, C> = C extends keyof Scope['reads']
	? Scope['reads'][C] & OutputName<C>
	: never;

type ResolvedOutput<Scope extends CodeModeScope, R, C> = C extends keyof R
	? R[C] extends { readonly output: infer O extends string }
		? O
		: 'default' extends AllowedOutputOf<Scope, C>
			? 'default'
			: AllowedOutputOf<Scope, C>
	: 'default' extends AllowedOutputOf<Scope, C>
		? 'default'
		: AllowedOutputOf<Scope, C>;

type CodeModeRootSpec<Scope extends CodeModeScope, C extends keyof Scope['reads'] & ReadableName, R extends { readonly [P in C]: unknown }> =
	CodeModeRootRequest<Scope, C, ResolvedOutput<Scope, R, C>, AllowedOutputOf<Scope, C>, R[C], OwnFields<Scope, C>, 'own'> &
		FilteredByChildren<Scope, C, ResolvedOutput<Scope, R, C>, R[C]> &
		CodeModeRequestChildren<Scope, C, C, R[C], ResolvedOutput<Scope, R, C>>;

/** A read under a name of its own, `late: { model: 'orders', … }`, as a request of that model alone. */
type NamedRead<Node, M extends string> = { readonly [P in M]: Omit<Node, 'model'> };

/** A request's reads as they are where the script asks them: one it may leave out is `late: due ? { … } : undefined`. */
type Given<R> = { readonly [K in keyof R]-?: Exclude<R[K], undefined> };
/** `undefined` for a read or a join that may be left out, and in its answer then. */
type LeftOut<R, K> = K extends keyof R ? Extract<R[K], undefined> : never;
type CodeModeRequestSpec<Scope extends CodeModeScope, R> = {
	readonly [K in keyof R]: CodeModeReadSpec<Scope, K, Given<R>> | LeftOut<R, K>;
};
/** The ledger a read of it is named for: `$runs`, or `$runs2` beside it. */
type LedgerOf<K> = K extends CodeModeLedgerName
	? K
	: K extends `${CodeModeLedgerName}${number}`
		? { [L in CodeModeLedgerName]: K extends `${L}${number}` ? L : never }[CodeModeLedgerName]
		: never;
/** The model a read's own name says but for its number: `orders` of `order`, `order` of `orders`. */
type NearModel<Scope extends CodeModeScope, K extends string> = `${K}s` extends keyof Scope['reads'] ? `${K}s` : K extends `${infer One}s` ? (One extends keyof Scope['reads'] ? One : '<model>') : '<model>';
type CodeModeReadSpec<Scope extends CodeModeScope, K extends keyof R, R> = [LedgerOf<K>] extends [Scope['ledgers'] & LedgerOf<K>]
	? [LedgerOf<K>] extends [never]
		? CodeModeModelSpec<Scope, K, R>
		: CodeModeLedgerRequestMap[LedgerOf<K>]
	: CodeModeModelSpec<Scope, K, R>;
type CodeModeModelSpec<Scope extends CodeModeScope, K extends keyof R, R> =
	R[K] extends { readonly ledger: infer L extends string }
		? L extends Scope['ledgers']
			? { readonly ledger: L } & CodeModeLedgerRequestMap[L]
			: `error: '${L}' is no ledger you may read`
		: R[K] extends { readonly model: infer M extends string }
			? M extends keyof Scope['reads'] & ReadableName
				? { readonly model: M } & CodeModeRootSpec<Scope, M, NamedRead<R[K], M>>
				: M extends `sys_${string}`
					? `error: '${M}' is a table of the platform no read opens, by this name or another`
					: `error: '${M}' is no model you may read`
			: K extends keyof Scope['reads'] & ReadableName
				? CodeModeRootSpec<Scope, K, R>
				: K extends `sys_${string}`
					? `error: '${K}' is a table of the platform no read opens, by this name or another`
					: `error: '${K & string}' is no model or ledger you may read. A read under a name of your own says its model: ${K & string}: { model: '${NearModel<Scope, K & string>}', … }`;

/** The concrete constraint for a Code Mode `tools.read` request map (uses `CodeModeJsonNode`, never `unknown`). */
export type CodeModeReadBase = { readonly [root: string]: CodeModeJsonNode | undefined };

/**
 * A scoped Code Mode `tools.read` request map, checked strictly against the actor's allowed models, outputs,
 * declared layers, `QueryWhere`, `OrderBy`, aggregates and ledgers.
 */
export type CodeModeReadRequest<Scope extends CodeModeScope, R> = R &
	NoInfer<Checked<CodeModeReadBase, R, Exact<R, CodeModeRequestSpec<Scope, R>>>>;

type AtPath<R, P> = P extends `${infer Head}.${infer Tail}`
	? Head extends keyof R
		? AtPath<Exclude<R[Head], undefined>, Tail>
		: {}
	: P extends keyof R
		? Exclude<R[P], undefined>
		: {};

type CodeModeLayerPick<Scope extends CodeModeScope, C, P, R> = AtPath<R, P> extends {
	readonly fields: readonly (infer F)[];
}
	? F & string
	: LayerField<C, P, ResolvedOutput<Scope, R, RootOf<P>>>;

/** The measures of an aggregate that name fields. */
type FieldMeasure = 'sum' | 'avg' | 'min' | 'max';

/** An aggregate row (`Row`) as its request `A` asked for it: each measure it names, by its fields, and no other. */
type MeasuredRow<A, Row> = Simplify<
	{ readonly [M in keyof Row & 'key']: { readonly [K in keyof Row[M]]: Plain<Row[M][K]> } } & {
		readonly [M in keyof Row & 'count' as A extends { readonly by: unknown } | { readonly count: true } ? M : never]: number;
	} & {
		readonly [M in keyof Row & keyof A & FieldMeasure]: A[M] extends readonly (infer F extends string)[]
			? { readonly [K in F & keyof NonNullable<Row[M]>]: M extends 'sum' | 'avg' ? Amount | null : Plain<Exclude<NonNullable<Row[M]>[K], undefined>> }
			: never;
	}
>;

type CodeModeSubAnswer<Scope extends CodeModeScope, C, Q extends string, R, T, S> = S extends keyof OneRels<T>
	? CodeModeLayerRow<Scope, C, Q, R> | null
	: AtPath<R, Q> extends { readonly aggregate: infer A extends object }
		? A extends { readonly by: infer By }
			? MeasuredRow<A, LayerAggRow<C, Q, ResolvedOutput<Scope, R, C>, By>>[]
			: MeasuredRow<A, LayerAggRow<C, Q, ResolvedOutput<Scope, R, C>>>
		: CodeModeLayerRow<Scope, C, Q, R>[];

/** A row's value as a script holds it: ids, dates and instants are plain strings, as they cross the wire. */
type Plain<V> = V extends Id<string> | PlainDate | Instant | PlainTime | ZoneValue
	? string
	: V extends readonly (infer I)[]
		? readonly Plain<I>[]
		: V extends DatePeriod
			? { readonly from: string; readonly to: string | null }
			: V extends InstantPeriod
				? { readonly start: string; readonly end: string | null }
				: V;

/** An amount as a script holds it: exact decimal text, a type of its own because arithmetic (but for `+`) takes it as it is. */
type Amount = `${number}`;
/** Field `F` of a row, as a script holds it. */
type PlainColumn<T, F> = F extends keyof Columns<T>
	? Columns<T>[F] extends { readonly kind: 'decimal' | 'money' | 'sum'; readonly many?: false }
		? Amount | Extract<ColumnValue<T, F>, null>
		: Plain<ColumnValue<T, F>>
	: Plain<ColumnValue<T, F>>;

type CodeModeLayerRow<
	in out Scope extends CodeModeScope,
	in out C,
	in out P extends string,
	in out R,
	in out T = PathModel<C, P>,
	in out S extends string = Exclude<keyof AtPath<R, P>, CodeModeReadOption> & string
> = {
	readonly [F in 'id' | S | (CodeModeLayerPick<Scope, C, P, R> & (keyof Columns<T> | keyof OneRels<T>))]: F extends S
		? | (`${P}.${F}` extends ReadPath<C, ResolvedOutput<Scope, R, C>>
					? CodeModeSubAnswer<Scope, C, `${P}.${F}`, R, T, F>
					: OwnJoin<Scope, T, F> extends true
						? CodeModeSubAnswer<Scope, T, `${T & string}.${F}`, OwnAsk<T, AtPath<R, P>>, T, F>
						: [OwnLink<Scope, T, F>] extends [never]
							? CodeModeChildRows<Scope, OwnChild<Scope, T, F>, AtPath<R, `${P}.${F}`>>
							: CodeModeLinkRow<Scope, OwnLink<Scope, T, F>, AtPath<R, `${P}.${F}`>>)
				| LeftOut<AtPath<R, P>, F>
		: F extends 'id'
			? string
			: PlainColumn<T, F>;
};
type CodeModeLinkRow<Scope extends CodeModeScope, M, Node> =
	| CodeModeLayerRow<Scope, M, M & string, OwnAsk<M, Node>>
	| null;
/** The rows of `M` that link to a row above, or their totals. */
type CodeModeChildRows<Scope extends CodeModeScope, M, Node> = Node extends { readonly aggregate: infer A extends object }
	? A extends { readonly by: infer By }
		? MeasuredRow<A, AggRow<M, By, OwnRead<Scope, M>['output']>>[]
		: MeasuredRow<A, AggRow<M, never, OwnRead<Scope, M>['output']>>
	: CodeModeLayerRow<Scope, M, M & string, OwnAsk<M, Node>>[];
/** What a joined record is asked, as a read of its own model asks it. */
type OwnAsk<T, Node> = { readonly [M in T & string]: Omit<Node, 'output'> };

type CodeModeRootExtras<Node> = (Node extends { readonly history: true }
	? { readonly $history: readonly CodeModeHistoryRevision[] }
	: {}) &
	(Node extends { readonly approvals: true }
		? { readonly $approvals: readonly ApprovalLedgerRow[] }
		: {});

type CodeModeRootRow<Scope extends CodeModeScope, C extends string, R> = Simplify<
	CodeModeLayerRow<Scope, C, C, R> & RowState<C> & CodeModeRootExtras<AtPath<R, C>>
>;

/** A page as a script holds it: its rows are the script's own, to sort where they stand. */
type Page<T> = { readonly rows: T[]; readonly next: string | null };
type CodeModeRootAnswer<Scope extends CodeModeScope, C extends string, R> = AtPath<R, C> extends {
	readonly aggregate: infer A extends object;
}
	? A extends { readonly by: infer B }
		? Page<MeasuredRow<A, GroupedRow<Scope, C, B, ResolvedOutput<Scope, R, C>>>>
		: MeasuredRow<A, AggRow<C, never, ResolvedOutput<Scope, R, C>>>
	: AtPath<R, C> extends { readonly search: object }
		? Page<CodeModeRootRow<Scope, C, R> & { readonly $distance: number }>
		: Page<CodeModeRootRow<Scope, C, R>> & PageTotal<AtPath<R, C>>;

/**
 * The strongly-typed answer returned by Code Mode `tools.read({ request })`, per requested root or ledger. A request the
 * checker cannot see (a helper's untyped parameter) answers as untyped as it was asked.
 */
export type CodeModeReadAnswer<Scope extends CodeModeScope, R> = 0 extends 1 & R ? R : ReadAnswers<Scope, R>;
// `in out`: two answers are told apart by what was asked. Without it one mistake in a `Promise.all` has the compiler work
// out how every model's rows vary with the scope, which takes it half a minute.
type ReadAnswers<in out Scope extends CodeModeScope, in out R> = {
	readonly [K in keyof R & string]: CodeModeAnswerOf<Scope, K, Given<R>> | LeftOut<R, K>;
};
type CodeModeAnswerOf<Scope extends CodeModeScope, K extends keyof R & string, R> = [LedgerOf<K>] extends [never]
	? CodeModeOwnAnswer<Scope, K, R>
	: LedgerAnswer<LedgerOf<K>, R[K]>;
type CodeModeOwnAnswer<Scope extends CodeModeScope, K extends keyof R & string, R> = R[K] extends { readonly ledger: infer L extends CodeModeLedgerName }
		? LedgerAnswer<L, R[K]>
		: R[K] extends { readonly model: infer M extends string }
			? CodeModeRootAnswer<Scope, M, NamedRead<R[K], M>>
			: CodeModeRootAnswer<Scope, K, R>;

// ── scoped writes (`tools.act`) ──

type AllowedColumnsAt<Grant extends CodeModeWriteGrant, P extends string, Declared extends string> = Grant extends 'all'
	? Declared
	: Grant extends { readonly [path: string]: string }
		? P extends keyof Grant
			? Declared & Grant[P]
			: never
		: never;

type AllowedSubLayers<Grant extends CodeModeWriteGrant, P extends string, Sub extends string> = Grant extends 'all'
	? Sub
	: Grant extends { readonly [path: string]: string }
		? { [S in Sub]: `${P}.${S}` extends keyof Grant ? S : never }[Sub]
		: never;

type OptionalWireOf<T, Cols extends string> = {
	[F in Cols]: OmittableOnInsert<T, F> extends true ? F : never;
}[Cols];

/** The values of the columns `Cols` of `T`; `Own`, the model whose row is written, for the row itself and not one below it. */
type WireValues<T, Cols extends string, Opt, Own = never> = {
	readonly [F in Exclude<Cols, Opt>]: WireWriteColumnValue<T, F> | AnyOf<Own, F>;
} & {
	readonly [F in Cols & Opt]?: WireWriteColumnValue<T, F> | AnyOf<Own, F>;
};
/** A link to one of several models by its id alone: `tools.act` finds which of them has it. */
type AnyOf<T, F> = F extends keyof OneRels<T> ? (IsUnion<OneTarget<T, F>> extends true ? string : never) : never;

type CodeModeCreateLayer<
	C,
	P extends string,
	Grant extends CodeModeWriteGrant,
	T = PathModel<C, P>,
	Cols extends string = AllowedColumnsAt<Grant, P, LayerColumn<C, 'create', P>>
> = WireValues<T, Cols, OptionalWireOf<T, Cols> | LayerFilled<C, P>, P extends C ? C : never> & {
	readonly [S in AllowedSubLayers<Grant, P, SubLayer<WritePath<C, 'create'>, P>>]?: readonly (
		| CodeModeCreateLayer<C, `${P}.${S}`, Grant>
		| (S extends OwnedInverse<T> ? never : CodeModeWriteTarget<ManyRels<T>[S & keyof ManyRels<T>] & string>)
	)[];
};

type CodeModeChildCreate<
	C,
	Q extends string,
	Grant extends CodeModeWriteGrant,
	T = PathModel<C, Q>,
	Cols extends string = AllowedColumnsAt<Grant, Q, LayerColumn<C, 'update', Q>>
> = WireValues<T, Cols, OptionalWireOf<T, Cols>> & {
	readonly [S in AllowedSubLayers<Grant, Q, SubLayer<WritePath<C, 'update'>, Q>>]?: readonly CodeModeChildCreate<
		C,
		`${Q}.${S}`,
		Grant
	>[];
};

type CodeModeChildChanges<
	C,
	Q extends string,
	Grant extends CodeModeWriteGrant,
	T,
	S,
	Child extends string = PathModel<C, Q> & string
> = {
	readonly create?: readonly CodeModeChildCreate<C, Q, Grant>[];
	readonly update?: readonly {
		readonly target: CodeModeWriteTarget<Child>;
		readonly set: CodeModeUpdateLayer<C, Q, Grant>;
	}[];
	readonly delete?: readonly CodeModeWriteTarget<Child>[];
} & (S extends OwnedInverse<T>
	? {}
	: {
			readonly link?: readonly CodeModeWriteTarget<Child>[];
			readonly unlink?: readonly CodeModeWriteTarget<Child>[];
		});

type CodeModeUpdateLayer<
	C,
	P extends string,
	Grant extends CodeModeWriteGrant,
	T = PathModel<C, P>,
	Cols extends string = AllowedColumnsAt<Grant, P, LayerColumn<C, 'update', P>>,
	Subs extends string = AllowedSubLayers<Grant, P, SubLayer<WritePath<C, 'update'>, P>>
> = {
	readonly [K in Cols | Subs]?: K extends Cols
		? WireWriteColumnValue<T, K>
		: K extends Subs
			? CodeModeChildChanges<C, `${P}.${K}`, Grant, T, K>
			: never;
};

/** Wire import payload for `<model>.import` in Code Mode `tools.act`. */
export type CodeModeImportInput<C, Grant extends CodeModeWriteGrant = 'all'> = {
	readonly rows: readonly CodeModeCreateLayer<C, C & string, Grant>[];
	readonly on_conflict: 'update' | 'keep' | 'refuse';
	readonly on_missing?: 'create' | 'skip';
	readonly prune?: QueryWhere<C>;
	readonly dry_run?: true;
};

/** The state a new row starts in, where its write takes none: said, it changes nothing. */
type StartingState<C, Taken, F = Columns<C>> = {
	readonly [K in keyof F as F[K] extends { readonly kind: 'state' } ? Exclude<K, Taken> : never]?: F[K] extends { readonly initial: infer First } ? First : never;
};

/** Wire input for one generated write callable (`'<model>.create' | '.update' | '.delete' | '.import'`) under `Grant`. */
export type CodeModeActInput<N, Grant extends CodeModeWriteGrant = 'all'> = N extends `${infer C}.${infer V}`
	? V extends 'create'
		? readonly (CodeModeCreateLayer<C, C, Grant> & { readonly id?: WireId<C> } & StartingState<C, keyof CodeModeCreateLayer<C, C, Grant>>)[]
		: V extends 'import'
			? CodeModeImportInput<C, Grant>
			: V extends 'update'
				? readonly {
						readonly target: CodeModeWriteTarget<C>;
						readonly set: {
							readonly [K in
								| AllowedColumnsAt<Grant, C, LayerColumn<C, 'update', C>>
								| AllowedSubLayers<Grant, C, SubLayer<WritePath<C, 'update'>, C>>]?: K extends AllowedColumnsAt<
								Grant,
								C,
								LayerColumn<C, 'update', C>
							>
								? WireWriteColumnValue<C, K> | AnyOf<C, K>
								: K extends AllowedSubLayers<Grant, C, SubLayer<WritePath<C, 'update'>, C>>
									? {
											readonly create?: readonly CodeModeChildCreate<C, `${C}.${K}`, Grant>[];
											readonly update?: readonly {
												readonly target: CodeModeWriteTarget<PathModel<C, `${C}.${K}`> & string>;
												readonly set: CodeModeUpdateLayer<C, `${C}.${K}`, Grant>;
											}[];
											readonly delete?: readonly CodeModeWriteTarget<PathModel<C, `${C}.${K}`> & string>[];
										} & (K extends OwnedInverse<C>
											? {}
											: {
													readonly link?: readonly CodeModeWriteTarget<PathModel<C, `${C}.${K}`> & string>[];
													readonly unlink?: readonly CodeModeWriteTarget<PathModel<C, `${C}.${K}`> & string>[];
												})
									: never;
						};
					}[]
				: V extends 'delete'
					? readonly { readonly target: CodeModeWriteTarget<C> }[]
					: never
	: never;

/** The scoped `acts` map accepted by `tools.act({ acts })`. */
export type CodeModeActs<Scope extends CodeModeScope> = {
	readonly [N in keyof Scope['acts'] & string]?: CodeModeActInput<N, Scope['acts'][N]>;
};

/** Input accepted by Code Mode `tools.act`: either an atomic `acts` map or an `input_file` id. */
export type CodeModeActRequest<Scope extends CodeModeScope> =
	| { readonly acts: CodeModeActs<Scope>; readonly key?: string; readonly input_file?: never }
	| { readonly input_file: WireId<'sys_file'>; readonly key?: string; readonly acts?: never };

/** A record reference returned in a `tools.act` receipt. */
export type CodeModeWrittenRecord = {
	readonly model: ModelName | string;
	readonly id: string;
	readonly revision: number;
};

/** A resolved foreign-key link summary returned by `tools.act`. */
export type CodeModeFieldLink = {
	readonly model: string;
	readonly row: string;
	readonly field: string;
	readonly targetModel: string | readonly string[];
	readonly value: string;
	/** What the record it points to is called. */
	readonly name?: string;
	readonly decision: 'LINK' | 'CREATE' | 'UPDATE';
};

/** Discriminated outcome returned by Code Mode `tools.act`. */
export type CodeModeActResult =
	| {
			readonly kind: 'committed';
			readonly output: { readonly [callable: string]: null | ImportReport<string> | Json };
			readonly records: readonly CodeModeWrittenRecord[];
			readonly unchanged?: readonly { readonly model: string; readonly id: string }[];
			readonly fieldMap?: readonly CodeModeFieldLink[];
			readonly stored?: {
				readonly [model: string]: {
					readonly rows: readonly { readonly id: string; readonly [field: string]: Json }[];
				};
			};
			readonly runs?: readonly { readonly run: string; readonly automation: string }[];
			readonly note?: string;
			readonly read_back_error?: string;
			readonly runs_lookup_error?: string;
	  }
	| {
			readonly kind: 'pending_approval';
			readonly request_id: string;
			readonly records: readonly CodeModeWrittenRecord[];
			/** Only a committed write stores rows, so that a script reads `stored` of either answer. */
			readonly output?: undefined;
			readonly stored?: undefined;
	  };

// ── scoped automations (`tools.run`) & file syncs (`tools.sync`) ──

/** Outcome of starting a background automation or file sync job. */
export type CodeModeStartOutcome =
	| { readonly kind: 'committed'; readonly records: readonly CodeModeWrittenRecord[] }
	| {
			readonly kind: 'pending_approval';
			readonly request_id: string;
			readonly records: readonly CodeModeWrittenRecord[];
	  };

/** Answer returned when `tools.run` (non-call automation) or `tools.sync` enqueues a background job. */
export type CodeModeStarted = {
	readonly job: string;
	readonly run: Id<'sys_run'>;
	readonly outcome: CodeModeStartOutcome;
	readonly note: string;
};

type HasRequiredKeys<T> = {
	[K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T] extends never
	? false
	: true;

type RunArm<A extends AutomationName> = keyof WireStartInput<A> extends never
	?
			| {
					readonly automation: A;
					readonly input?: { readonly [k: string]: never };
					readonly input_file?: never;
					readonly key?: string;
			  }
			| {
					readonly automation: A;
					readonly input_file: WireId<'sys_file'>;
					readonly input?: never;
					readonly key?: string;
			  }
	: HasRequiredKeys<WireStartInput<A>> extends true
	?
			| {
					readonly automation: A;
					readonly input: WireStartInput<A>;
					readonly input_file?: never;
					readonly key?: string;
			  }
			| {
					readonly automation: A;
					readonly input_file: WireId<'sys_file'>;
					readonly input?: never;
					readonly key?: string;
			  }
	:
			| {
					readonly automation: A;
					readonly input?: WireStartInput<A>;
					readonly input_file?: never;
					readonly key?: string;
			  }
			| {
					readonly automation: A;
					readonly input_file: WireId<'sys_file'>;
					readonly input?: never;
					readonly key?: string;
			  };

/** Discriminated input union for `tools.run` across the actor's permitted automations. */
export type CodeModeRunInput<Scope extends CodeModeScope> =
	Scope['automations'] extends infer A extends AutomationName ? (A extends AutomationName ? RunArm<A> : never) : never;

/** Return type of `tools.run` for automation `A`: direct `StartOutput<A>` for `mode: 'call'`, else `CodeModeStarted`. */
export type CodeModeRunResult<A> = A extends AutomationName
	? AutomationSpecOf<A> extends { readonly mode: 'call' }
		? StartOutput<A>
		: CodeModeStarted
	: CodeModeStarted;

/** Discriminated input union for `tools.sync` across the actor's permitted file syncs. */
export type CodeModeSyncInput<Scope extends CodeModeScope> = {
	[M in keyof Scope['syncs'] & string]: {
		[S in keyof Scope['syncs'][M] & string]: {
			readonly model: M;
			readonly sync: S;
			readonly input:
				| ('import' extends Scope['syncs'][M][S]
						? {
								readonly mode: 'import';
								readonly file: WireId<'sys_file'>;
								readonly context?: { readonly [key: string]: Json };
						  }
						: never)
				| ('template' extends Scope['syncs'][M][S]
						? {
								readonly mode: 'template';
								readonly to?: string;
								readonly context?: { readonly [key: string]: Json };
						  }
						: never)
				| ('export' extends Scope['syncs'][M][S]
						? {
								readonly mode: 'export';
								readonly to?: string;
								readonly where?: QueryWhere<M>;
								readonly context?: { readonly [key: string]: Json };
						  }
						: never);
			readonly key?: string;
		};
	}[keyof Scope['syncs'][M] & string];
}[keyof Scope['syncs'] & string];

// ── native script tools (`decide`, `settings`, `read_file`, `convert`, `ffmpeg`, `download`, `history`, `memory`, `read_messages`, `geocode`) ──

/** Input for `tools.decide`. */
export type CodeModeDecideInput = {
	readonly request_id: string;
	readonly revision: number;
	readonly decision: 'approve' | 'reject' | 'request_changes' | 'withdraw';
	readonly reason?: string;
};

/** Result of `tools.decide`. */
export type CodeModeDecideResult = { readonly kind: 'decided' } & ApprovalDecided;

/** Input for personal notification preferences via `tools.settings`. */
export type CodeModeNotificationSettingsOp = {
	readonly op: 'notifications';
	readonly input: {
		readonly channel?: 'email' | 'sms';
		readonly approvals?: boolean;
		readonly alerts?: boolean;
	};
};

/** Input for administrator workspace settings via `tools.settings`. */
export type CodeModeAdminSettingsOp =
	| {
			readonly op: 'inviteMany';
			readonly input: {
				readonly invitations: readonly {
					readonly email?: string;
					readonly phone?: string;
					readonly team?: WireId<'sys_team'> | null;
					readonly external?: boolean;
				}[];
			};
	  }
	| {
			readonly op: 'revokeInvitation' | 'resendInvitation';
			readonly input: { readonly id: string };
	  }
	| {
			readonly op: 'setSignup';
			readonly input: { readonly open: boolean };
	  }
	| {
			readonly op: 'set_agent';
			readonly input: {
				readonly system1?: string;
				readonly system2?: string;
				readonly strong?: string;
				readonly models?: readonly string[];
				readonly system?: { readonly automations?: boolean };
			};
	  }
	| {
			readonly op: 'set_retention';
			readonly input: {
				readonly every_days?: number;
				readonly hour?: number;
				readonly notifications_days?: number;
				readonly runs_days?: number;
			};
	  }
	| {
			readonly op: 'set_access';
			readonly input: {
				readonly invitation_days?: number;
				readonly session_days?: number;
			};
	  };

/** Input for `tools.settings`, narrowed to the actor's settings scope (`'own'` or `'workspace'`). */
export type CodeModeSettingsInput<Level extends 'none' | 'own' | 'workspace'> = Level extends 'workspace'
	? CodeModeNotificationSettingsOp | CodeModeAdminSettingsOp
	: Level extends 'own'
		? CodeModeNotificationSettingsOp
		: never;

/** Result of `tools.settings`. */
export type CodeModeSettingsResult =
	| { readonly channel: 'email' | 'sms'; readonly approvals: boolean; readonly alerts: boolean }
	| {
			readonly kind: 'committed';
			readonly records?: readonly { readonly model: 'sys_invitation'; readonly id: string }[];
			readonly output: Json;
	  };

/** Stored file metadata returned by `tools.convert`, `tools.ffmpeg` and `tools.download`. */
export type CodeModeFileRef = {
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly mime: string;
	readonly size: number;
};

/** One file version entry returned by `tools.read_file({ name })`. */
export type CodeModeFileVersion = {
	readonly id: Id<'sys_file'>;
	readonly size: number;
	readonly sha256: string;
	readonly created_at: string;
};

/** Input for reading a stored file, archive entry, PDF/image or reference by id via `tools.read_file`. */
export type CodeModeReadFileById = {
	readonly id: WireId<'sys_file'>;
	readonly path?: string;
	readonly offset?: number;
	readonly limit?: number;
	readonly text?: string;
	readonly image?: number;
	readonly page?: number;
	readonly password?: string;
};

/** Result of reading a file by id via `tools.read_file`. */
export type CodeModeReadFileAnswer =
	| string
	| {
			readonly attached?: string;
			readonly image?: string;
			readonly reading?: string;
			readonly job?: string;
			readonly note?: string;
			readonly id?: string;
			readonly name?: string;
			readonly mime?: string;
			readonly size?: number;
			readonly text?: string;
			readonly pages?: number;
			readonly page?: number;
			readonly lines?: readonly string[];
			readonly about?: readonly string[];
			readonly sheets?: readonly {
				readonly name: string;
				readonly rows: number;
				readonly columns: readonly string[];
				readonly sample?: readonly Json[];
			}[];
			readonly entries?: readonly string[];
	  };

/** Input for `tools.convert`: markdown to any target, or a stored Office file to PDF. `page` and `landscape` are a PDF's. */
export type CodeModeConvertInput =
	| {
			readonly name: string;
			readonly markdown: string;
			readonly id?: never;
			readonly to: 'pdf';
			readonly page?: PaperSize;
			readonly landscape?: boolean;
	  }
	| {
			readonly name: string;
			readonly markdown: string;
			readonly id?: never;
			readonly to: Exclude<ConvertTarget, 'pdf'>;
	  }
	| {
			readonly id: WireId<'sys_file'>;
			readonly markdown?: never;
			readonly to: 'pdf';
			/** Default the file's own name, as a PDF. */
			readonly name?: string;
	  };

/** Input for `tools.ffmpeg`: its command line's arguments, a file's id after each `-i`. */
export type CodeModeFfmpegInput = {
	readonly args: readonly string[];
	/** Also keeps the pictures it writes as the person's files. */
	readonly save?: boolean;
};

/** Result of `tools.ffmpeg`. */
export type CodeModeFfmpegResult = {
	/** What it saved: sound and video, and pictures where `save` asked for them. */
	readonly files: readonly CodeModeFileRef[];
	/** The pictures now in view. */
	readonly shown?: string;
	/** What ffmpeg said of its inputs, where it wrote nothing. */
	readonly log?: string;
};

/** Result of `tools.history`. */
export type CodeModeHistoryResult = {
	readonly hits: readonly {
		readonly conversation: string;
		readonly seq: number;
		readonly role: 'user' | 'assistant';
		readonly author: string | null;
		readonly text: string | null;
		readonly at: string;
	}[];
};

/** Whose note `tools.memory` names: the person's alone, or the workspace's (administrators change it). */
export type CodeModeMemoryTitle = { readonly scope: 'personal' | 'workspace'; readonly title: string };

/** A range of dates (`YYYY-MM-DD`, the whole day in the workspace's zone) or instants, both ends included. */
export type CodeModeMemoryRange = { readonly from?: string; readonly to?: string };
/** Input of a `tools.memory` lookup: a question by words and meaning, and when the notes were saved or last changed. */
export type CodeModeMemoryLookup = {
	readonly search?: string;
	readonly created?: CodeModeMemoryRange;
	readonly updated?: CodeModeMemoryRange;
};
/**
 * Answer of a `tools.memory` lookup: the notes found, best first and current ones before those no longer in use (with
 * their `status` and what superseded them); with a question and nothing found, the titles there are.
 */
export type CodeModeMemoryHits = {
	readonly notes: readonly (CodeModeMemoryTitle & {
		readonly text: string;
		readonly at: string;
		readonly created: string;
		readonly status?: 'superseded' | 'obsolete';
		readonly superseded_by?: string;
	})[];
	readonly titles?: readonly string[];
};

/** Input for `tools.read_messages`. */
export type CodeModeReadMessagesInput = {
	readonly conversation?: string;
	readonly integration?: string;
	readonly sender?: string;
	readonly query?: string;
	readonly before?: number;
	readonly limit?: number;
};

/** One message entry returned by `tools.read_messages`. */
export type CodeModeMessageItem = {
	readonly id: string;
	readonly seq: number | null;
	readonly conversation?: string | null;
	readonly integration?: string | null;
	readonly direction?: string | null;
	readonly from: string | null;
	readonly sender: string | null;
	readonly message: string | null;
	readonly subject?: string;
	readonly status: string | null;
	readonly sent: string | null;
	readonly created: string | null;
	readonly text: string | null;
	readonly files: readonly WireFileObject[];
	readonly addressed: boolean;
};

/** Result of `tools.read_messages`. */
export type CodeModeMessagesResult = {
	readonly messages: readonly CodeModeMessageItem[];
};

/** Input for `tools.geocode`. */
export type CodeModeGeocodeInput =
	| { readonly query: string; readonly reverse?: never }
	| { readonly reverse: { readonly lat: number; readonly lng: number }; readonly query?: never };

/** Result entry of `tools.geocode`. */
export type CodeModeGeocodeHit = {
	readonly label: GeoHit['label'];
	readonly address?: GeoHit['address'];
	readonly location: Point;
};

// ── http & script `input` ──

/** HTTP request shape for `http(...)` inside a `run_js` script when HTTP access is granted. */
export type CodeModeHttpRequest = {
	readonly url: string;
	readonly method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	readonly headers?: { readonly [name: string]: string };
	readonly body?: string;
};

/** HTTP response shape returned by `http(...)` inside a `run_js` script. */
export type CodeModeHttpResponse = {
	readonly status: number;
	readonly headers: { readonly [name: string]: string };
	readonly text: string;
};

/** One conversation attachment entry in `input.files` inside a `run_js` script. */
export type CodeModeInputFile = {
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly type: string;
	readonly size: number;
	readonly bytes: Uint8Array;
};

/** The `input` object passed to a `run_js` script. */
export type CodeModeScriptInput<HasFiles extends boolean = true> = HasFiles extends true
	? Omit<{ readonly [key: string]: Json }, 'files'> & {
			readonly files: readonly CodeModeInputFile[];
	  }
	: {
			readonly [key: string]: Json;
	  };

// ── unified `CodeModeTools<Scope, Extra>` ──

type NativeCodeModeTools<Scope extends CodeModeScope> = {
	readonly read: <const R extends CodeModeReadBase>(input: {
		readonly request: CodeModeReadRequest<Scope, R>;
	}) => Promise<CodeModeReadAnswer<Scope, R>>;
	readonly act: (input: CodeModeActRequest<Scope>) => Promise<CodeModeActResult>;
	readonly run: <const A extends Scope['automations'] & AutomationName>(
		input: RunArm<A>
	) => Promise<CodeModeRunResult<A>>;
	readonly sync: (input: CodeModeSyncInput<Scope>) => Promise<CodeModeStarted>;
	readonly decide: (input: CodeModeDecideInput) => Promise<CodeModeDecideResult>;
	readonly settings: (
		input: CodeModeSettingsInput<Scope['settings']>
	) => Promise<CodeModeSettingsResult>;
	readonly read_file: {
		(input: { readonly name: string }): Promise<{ readonly versions: readonly CodeModeFileVersion[] }>;
		(input: CodeModeReadFileById): Promise<CodeModeReadFileAnswer>;
	};
	readonly read_output: (input: { readonly call: string }) => Promise<string>;
	readonly convert: (
		input: CodeModeConvertInput
	) => Promise<{ readonly files: readonly CodeModeFileRef[] }>;
	readonly ffmpeg: (input: CodeModeFfmpegInput) => Promise<CodeModeFfmpegResult>;
	readonly download: (input: { readonly url: string }) => Promise<{
		readonly saved: string;
		readonly mime: string;
		readonly bytes: number;
		readonly file: CodeModeFileRef;
	}>;
	readonly history: (input: {
		readonly query: string;
		readonly scope?: 'this' | 'mine';
		readonly limit?: number;
	}) => Promise<CodeModeHistoryResult>;
	readonly memory: {
		(input: CodeModeMemoryLookup): Promise<CodeModeMemoryHits>;
		(input: {
			readonly save: readonly (CodeModeMemoryTitle & { readonly text: string })[];
		}): Promise<{ readonly saved: number }>;
		(input: { readonly forget: readonly CodeModeMemoryTitle[] }): Promise<{ readonly forgotten: number }>;
	};
	readonly read_messages: (input?: CodeModeReadMessagesInput) => Promise<CodeModeMessagesResult>;
	readonly geocode: (input: CodeModeGeocodeInput) => Promise<readonly CodeModeGeocodeHit[]>;
};

/**
 * The complete, strongly-typed Code Mode `tools` SDK available inside `run_js` and inspectable before coding via
 * `workspace_lang` / `describe_workspace`. Built directly on `@norbital-ai/fuselage`'s real workspace types and
 * narrowed to the actor's `Scope`.
 */
export type CodeModeTools<
	Scope extends CodeModeScope,
	Extra extends { readonly [name: string]: (...args: never[]) => Promise<Json> } = {}
> = Pick<NativeCodeModeTools<Scope>, Scope['tools'] & keyof NativeCodeModeTools<Scope>> & Extra;
