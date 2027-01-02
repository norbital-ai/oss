// Direct-import formal verification of production `predicate.kernel.ts` on which operators a field takes.
// Proves the whole table, written here from the where language's own types (`Ops`, `decl/where.ts`): each kind of field
// takes the operators listed and no other, an order of a kind that has none is called that and nothing else is, and a
// filter's aggregate takes the kinds listed.
// Bounds: every kind of field a catalog holds, single, as a native list, or as a document list with and without a
// declared shape; each operator the language has, and two it has not.
import {
	admitAggregateWhere,
	admitFieldOperator,
	type FieldOperatorTarget
} from './predicate.kernel.ts';

type Field =
	| 'text'
	| 'int'
	| 'number'
	| 'decimal'
	| 'money'
	| 'sum'
	| 'count'
	| 'date'
	| 'time'
	| 'instant'
	| 'bool'
	| 'currency'
	| 'enum'
	| 'state'
	| 'id'
	| 'id_int8'
	| 'period'
	| 'period_date'
	| 'period_instant'
	| 'point'
	| 'file'
	| 'vector'
	| 'custom'
	| 'ref'
	| 'json'
	| 'object'
	| 'record'
	| 'union'
	| 'object_shaped'
	| 'text_list'
	| 'enum_list'
	| 'document_list'
	| 'document_list_shaped';

let field: Field = 'text';

export function ask(next: Field) {
	field = next;
}

const EQUAL = ['eq', 'ne', 'in', 'is_null'];
const ORDER = ['lt', 'lte', 'gt', 'gte'];
const TEXT = ['like', 'folded', 'digits'];
const SPAN = ['contains', 'overlaps', 'contained_by', 'starts_within', 'ends_within'];
const EVERY_OPERATOR: readonly string[] = [
	...EQUAL,
	...ORDER,
	...TEXT,
	...SPAN,
	'older_than',
	'from',
	'to',
	'start',
	'end',
	'near',
	'within',
	'has',
	'not_in',
	''
];
const AMOUNT = [...EQUAL, ...ORDER];

const column = (kind: string, pg: string): FieldOperatorTarget => ({
	kind,
	pg,
	many: false,
	hasShape: false
});
/** Each field: its catalog entry, then the operators it takes. */
const FIELDS: { readonly [F in Field]: readonly [FieldOperatorTarget, readonly string[]] } = {
	text: [column('text', 'text'), [...AMOUNT, ...TEXT]],
	int: [column('int', 'int4'), AMOUNT],
	number: [column('number', 'float8'), AMOUNT],
	decimal: [column('decimal', 'numeric'), AMOUNT],
	money: [column('money', 'numeric'), AMOUNT],
	sum: [column('sum', 'numeric'), AMOUNT],
	count: [column('count', 'int8'), AMOUNT],
	date: [column('date', 'date'), AMOUNT],
	time: [column('time', 'time'), AMOUNT],
	instant: [column('instant', 'timestamptz'), [...AMOUNT, 'older_than']],
	bool: [column('bool', 'bool'), EQUAL],
	currency: [column('currency', 'text'), EQUAL],
	enum: [column('enum', 'text'), EQUAL],
	state: [column('state', 'text'), EQUAL],
	id: [column('id', 'uuid'), EQUAL],
	id_int8: [column('id', 'int8'), AMOUNT],
	period: [column('period', 'tstzrange'), [...SPAN, 'start', 'end', 'is_null']],
	period_date: [
		{ ...column('period', 'daterange'), periodOf: 'date' },
		[...SPAN, 'from', 'to', 'is_null']
	],
	period_instant: [
		{ ...column('period', 'tstzrange'), periodOf: 'instant' },
		[...SPAN, 'start', 'end', 'is_null']
	],
	point: [column('point', 'point'), ['near', 'within', 'is_null']],
	file: [column('file', 'jsonb'), ['is_null']],
	vector: [column('vector', 'vector'), ['is_null']],
	custom: [column('custom', 'jsonb'), ['is_null']],
	ref: [column('ref', 'uuid'), ['is_null']],
	json: [column('json', 'jsonb'), ['contains', 'eq', 'ne', 'is_null']],
	object: [column('object', 'jsonb'), ['contains', 'eq', 'ne', 'is_null']],
	record: [column('record', 'jsonb'), ['contains', 'eq', 'ne', 'is_null']],
	union: [column('union', 'jsonb'), ['contains', 'eq', 'ne', 'is_null']],
	// (a declared shape reads the name itself: a field of the object, or an operator of its kind)
	object_shaped: [{ ...column('object', 'jsonb'), hasShape: true }, EVERY_OPERATOR],
	text_list: [{ ...column('text', 'text[]'), many: true }, ['has', 'eq', 'ne', 'is_null']],
	enum_list: [{ ...column('enum', 'text[]'), many: true }, ['has', 'eq', 'ne', 'is_null']],
	document_list: [{ ...column('date', 'jsonb'), many: true }, ['has', 'eq', 'ne']],
	document_list_shaped: [{ ...column('date', 'jsonb'), many: true, hasShape: true }, EVERY_OPERATOR]
};
/** The fields that compare for equality alone: asked for an order, they answer that they have none. */
const WITHOUT_ORDER: readonly Field[] = ['bool', 'currency', 'enum', 'state', 'id'];
const AMOUNTS: readonly Field[] = ['int', 'number', 'decimal', 'money', 'sum', 'count'];

/** A field takes its own operators and refuses every other, and says which refusal it is. */
export function aFieldTakesItsOwnOperatorsAndNoOther() {
	const [target, takes] = FIELDS[field];
	return EVERY_OPERATOR.every(
		(op) =>
			admitFieldOperator(target, op) ===
			(takes.includes(op)
				? 'ok'
				: WITHOUT_ORDER.includes(field) && ORDER.includes(op)
					? 'not_ordered'
					: 'unsupported')
	);
}

/** An amount feeds every aggregate of a filter, a day or an instant its least and its greatest, and nothing else any. */
export function anAggregateTakesAmountsAndTheEndsOfTime() {
	const [{ kind, many }] = FIELDS[field];
	if (many) return true;
	const amount = AMOUNTS.includes(field);
	const ends = amount || field === 'date' || field === 'instant';
	return (
		admitAggregateWhere(kind, 'sum') === amount &&
		admitAggregateWhere(kind, 'avg') === amount &&
		admitAggregateWhere(kind, 'min') === ends &&
		admitAggregateWhere(kind, 'max') === ends
	);
}
