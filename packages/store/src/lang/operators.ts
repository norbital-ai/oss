// Canonical filter operators, English labels, and per-kind operator admission shared by store, fuselage and ui.

/** Every canonical filter operator recognised by the filter grammar and builder. */
export const FILTER_OPS = [
	'eq',
	'ne',
	'lt',
	'lte',
	'gt',
	'gte',
	'in',
	'not_in',
	'like',
	'is_null',
	'not_null',
	'has',
	'has_any',
	'has_all',
	'is_empty',
	'not_empty',
	'during',
	'contains',
	'overlaps',
	'contained_by',
	'starts_within',
	'ends_within',
	'near',
	'search',
	'similar'
] as const;

/** A canonical filter operator name. */
export type FilterOp = (typeof FILTER_OPS)[number];

/** Ordered scalar comparison operators in display order. */
export const FILTER_CMP_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const;

/** A scalar comparison operator name. */
export type FilterCmpOp = (typeof FILTER_CMP_OPS)[number];

/** Equality and list-membership filter operators. */
export const FILTER_EQUALITY_OPS = ['eq', 'ne', 'in', 'not_in'] as const;

/** Null-presence filter operators offered for optional/nullable fields. */
export const FILTER_NULL_OPS = ['is_null', 'not_null'] as const;

/** List-membership and emptiness operators offered for many-valued fields. */
export const FILTER_MANY_OPS = ['has', 'has_any', 'has_all', 'is_empty', 'not_empty'] as const;

/** Default English labels for every canonical filter operator. */
export const FILTER_OP_LABELS: { readonly [op in FilterOp]: string } = {
	eq: 'is',
	ne: 'is not',
	lt: 'less than',
	lte: 'at most',
	gt: 'more than',
	gte: 'at least',
	in: 'is any of',
	not_in: 'is none of',
	like: 'contains',
	is_null: 'is empty',
	not_null: 'is not empty',
	has: 'has',
	has_any: 'has any of',
	has_all: 'has all of',
	is_empty: 'is empty',
	not_empty: 'is not empty',
	during: 'is within',
	contains: 'contains',
	overlaps: 'overlaps',
	contained_by: 'is within',
	starts_within: 'starts within',
	ends_within: 'ends within',
	near: 'is within',
	search: 'matches',
	similar: 'is about'
};

/** Date, instant, and period English label overrides for temporal comparisons and containment. */
export const FILTER_DATE_OP_LABELS: { readonly [op in FilterOp]?: string } = {
	gt: 'after',
	gte: 'on or after',
	lt: 'before',
	lte: 'on or before',
	contains: 'in force on'
};

const NUMBER_OPS: readonly FilterOp[] = [...FILTER_CMP_OPS, 'in', 'not_in'];
const TEXT_OPS: readonly FilterOp[] = ['like', ...FILTER_EQUALITY_OPS];
const PERIOD_OPS: readonly FilterOp[] = [
	'contains',
	'overlaps',
	'contained_by',
	'starts_within',
	'ends_within'
];
const JSON_OPS: readonly FilterOp[] = ['contains'];
const BOOL_OPS: readonly FilterOp[] = ['eq'];
const NO_OPS: readonly FilterOp[] = [];

/** Canonical scalar filter operators per field kind (excluding catalogue-driven `during` spans and `near` radii). */
export const FILTER_OPS_BY_KIND: Readonly<Record<string, readonly FilterOp[]>> = {
	enum: FILTER_EQUALITY_OPS,
	state: FILTER_EQUALITY_OPS,
	id: FILTER_EQUALITY_OPS,
	currency: FILTER_EQUALITY_OPS,
	ref: FILTER_EQUALITY_OPS,
	seq: FILTER_EQUALITY_OPS,
	bool: BOOL_OPS,
	text: TEXT_OPS,
	int: NUMBER_OPS,
	decimal: NUMBER_OPS,
	money: NUMBER_OPS,
	number: NUMBER_OPS,
	count: NUMBER_OPS,
	sum: NUMBER_OPS,
	date: FILTER_CMP_OPS,
	instant: FILTER_CMP_OPS,
	time: FILTER_CMP_OPS,
	period: PERIOD_OPS,
	json: JSON_OPS,
	object: JSON_OPS,
	record: JSON_OPS,
	union: JSON_OPS,
	point: NO_OPS,
	file: NO_OPS,
	vector: NO_OPS,
	custom: NO_OPS
};

/** Options controlling operator expansion in `filter_ops_for_kind`. */
export type FilterOpsOptions = {
	/** Field holds a list of values (`many: true`). */
	readonly many?: boolean;
	/** Field is nullable/optional and admits `is_null` / `not_null`. */
	readonly nullable?: boolean;
	/** Prepend `during` on `date` and `instant` kinds when calendar spans are offered. */
	readonly include_during?: boolean;
};

/** Returns the canonical English label for `op`, applying temporal wording for `date`, `instant`, and `period` kinds. */
export const filter_op_label = (op: FilterOp, kind?: string): string =>
	(kind === 'date' || kind === 'instant' || kind === 'period'
		? FILTER_DATE_OP_LABELS[op]
		: undefined) ?? FILTER_OP_LABELS[op];

/** Returns the canonical filter operator list for `kind` with optional list, nullability, and date-span expansion. */
export function filter_ops_for_kind(
	kind: string,
	options?: FilterOpsOptions
): readonly FilterOp[] {
	if (options?.many === true) return FILTER_MANY_OPS;
	const own = FILTER_OPS_BY_KIND[kind] ?? NO_OPS;
	const withDuring =
		options?.include_during === true && (kind === 'date' || kind === 'instant')
			? (['during', ...own] as const)
			: own;
	return options?.nullable === true ? [...withDuring, ...FILTER_NULL_OPS] : withDuring;
}
