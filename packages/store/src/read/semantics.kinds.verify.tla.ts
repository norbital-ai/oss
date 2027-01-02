// Direct-import formal verification of production `semantics.kernel.ts` `judge` on the conditions that read one value
// their own way: text by letters or digits, an age, a list, a document, a place, a reference of one of several kinds, an
// address without case, two columns of different number types. Proves each answers as written here, and that what
// memory cannot read is refused with its reason, never answered.
// Bounds: the tables below, read a row at a time.
import { judge, type JudgedField, type JudgeEnv, type StoredRow } from './semantics.kernel.ts';
import type { Arg, Cmp, Pred } from '../ir.ts';
import type { Json } from '../values-pure.ts';

type Row = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
/** A condition, and what it answers of `FILLED`; of a row of nulls it is false unless the third says otherwise. */
type Case = readonly [condition: Pred, answer: boolean, ofNulls?: boolean];

let at: Row = 0;

export function read(next: Row) {
	at = next;
}

const model = (key: string, ...fields: readonly Omit<JudgedField, 'column'>[]) => ({
	key: [key],
	fields: new Map(fields.map((field) => [field.name, { ...field, column: `c_${field.name}` }]))
});
const wide = (count: number) =>
	model('f1', ...Array.from({ length: count }, (_, i) => ({ name: `f${i + 1}`, pg: 'text' })));
const MODELS: JudgeEnv['models'] = new Map([
	[
		't',
		model(
			'id',
			{ name: 'name', pg: 'text' },
			{ name: 'mail', pg: 'text', email: true },
			{ name: 'tags', pg: 'text[]' },
			{ name: 'doc', pg: 'jsonb' },
			{ name: 'list', pg: 'jsonb' },
			{ name: 'seen', pg: 'timestamptz' },
			{ name: 'sent', pg: 'timestamptz' },
			{ name: 'spot', pg: 'point' },
			{ name: 'exact', pg: 'numeric' },
			{ name: 'rough', pg: 'float8' },
			{ name: 'about', pg: 'uuid', arms: ['order', 'ticket'] }
		)
	],
	['order', model('id', { name: 'id', pg: 'text' })],
	['ticket', model('no', { name: 'no', pg: 'int8' })],
	['bare', model('id')],
	['wide_30', wide(30)],
	['wide_31', wide(31)]
]);
const sign = (a: number | string, b: number | string) => (a < b ? -1 : a > b ? 1 : 0);
/** Values order by their column type alone: text by its letters, `int8` and `float8` as numbers, no other type at all. */
const ENV: JudgeEnv = {
	models: MODELS,
	stored: {
		// (an instant is read from its cell: the engine's own reading of the field drops what is finer than a millisecond)
		field: ({ pg, column }, row) => (pg === 'timestamptz' ? '0' : row[column]),
		order: ({ pg }, left, right) =>
			pg === 'text' && typeof left === 'string' && typeof right === 'string'
				? sign(left, right)
				: pg === 'float8' || pg === 'int8'
					? sign(Number(left), Number(right))
					: undefined,
		range: () => undefined,
		instant: (value) => (typeof value === 'string' && value !== '' ? BigInt(value) : undefined),
		equal: (left, right) => JSON.stringify(left) === JSON.stringify(right)
	},
	operand: ({ text }) =>
		text === 'actor.names' ? ['x', 'Ab 1-2'] : text === 'actor.name' ? 'Ab 1-2' : null,
	now: '100000000000',
	invalid: (message) => new Error(message)
};
const FILLED: StoredRow = {
	c_name: 'Ab 1-2',
	c_mail: 'A@x.sg',
	c_tags: ['x', 'y'],
	c_doc: { k: [1, { deep: true }], n: null },
	c_list: [1, 'x'],
	c_seen: '90000000000',
	c_sent: '89999999999',
	c_spot: { lat: 60, lng: 0 },
	c_exact: '0.10',
	c_rough: 0.1,
	c_about: { model: 'order', id: 'o1' }
};
const NULLS: StoredRow = Object.fromEntries(Object.keys(FILLED).map((column) => [column, null]));

const lit = (value: Json): Arg => ({ _tag: 'Lit', value });
const beside = (field: string): Arg => ({ _tag: 'Field', field });
const cmp = (field: string, op: Cmp, arg: Arg): Pred => ({ t: 'cmp', field, op, arg });
const like = (pattern: string, field = 'name'): Pred => ({ t: 'like', field, pattern });
const text = (mode: 'folded' | 'digits', value: string): Pred => ({
	t: 'text',
	field: 'name',
	mode,
	value
});
const age = (field: string, seconds: number): Pred => ({ t: 'age', field, seconds });
const has = (arg: Json): Pred => ({ t: 'has', field: 'tags', arg });
const json = (field: string, contains: Json): Pred => ({ t: 'json', field, contains });
const among = (field: string, args: Extract<Pred, { t: 'in' }>['args'], negated = false): Pred => ({
	t: 'in',
	field,
	negated,
	args
});
const near = (lat: number, lng: number, metres: number): Pred => ({
	t: 'geo',
	field: 'spot',
	near: [{ lat, lng }, metres]
});
const bbox = (a: readonly [number, number], b: readonly [number, number]): Pred => ({
	t: 'geo',
	field: 'spot',
	within: {
		bbox: [
			{ lat: a[0], lng: a[1] },
			{ lat: b[0], lng: b[1] }
		]
	}
});
const polygon = (...corners: readonly (readonly [number, number])[]): Pred => ({
	t: 'geo',
	field: 'spot',
	within: { polygon: corners.map(([lat, lng]) => ({ lat, lng })) }
});

const answers = (table: readonly Case[]): boolean => {
	const one = table[at];
	if (one === undefined) return true;
	const [condition, answer, ofNulls = false] = one;
	return (
		judge(ENV, 't', condition, FILLED) === answer && judge(ENV, 't', condition, NULLS) === ofNulls
	);
};

const TEXTS: readonly Case[] = [
	[like('ab%'), true],
	[like('b%'), false],
	[text('folded', 'aB 1-2'), true],
	[text('folded', 'ab 12'), false],
	[text('digits', '(1) 2'), true],
	[text('digits', '21'), false],
	// neither reads a value that is no text
	[like('%', 'tags'), false],
	// an address compares without its case, by equality and in a list; another text does not
	[cmp('mail', 'eq', lit('a@X.sg')), true],
	[cmp('mail', 'ne', lit('a@X.sg')), false, true],
	[among('mail', ['b@x.sg', 'a@x.SG']), true],
	[cmp('name', 'eq', lit('ab 1-2')), false],
	[among('name', ['ab 1-2']), false]
];
/** Text is matched by pattern, by its letters whatever their case, or by its digits alone. */
export function textIsReadTheWayItIsAsked() {
	return answers(TEXTS);
}

const LISTS: readonly Case[] = [
	[has('x'), true],
	[has('z'), false],
	[cmp('tags', 'eq', lit(['x', 'y'])), true],
	[cmp('tags', 'eq', lit(['y', 'x'])), false],
	[cmp('tags', 'ne', lit(['x', 'y'])), false, true],
	[cmp('tags', 'ne', lit(['y', 'x'])), true, true],
	[cmp('doc', 'eq', lit({ k: [1, { deep: true }], n: null })), true],
	[cmp('doc', 'ne', lit({ k: [1] })), true, true],
	[json('doc', { k: [{ deep: true }] }), true],
	// a list alone holds a bare value
	[json('list', 'x'), true],
	// (a caller's own list, one value standing for a list of it, and no value for an empty one)
	[among('name', { _tag: 'Var', text: 'actor.names' }), true],
	[among('name', { _tag: 'Var', text: 'actor.names' }, true), false, true],
	[among('name', { _tag: 'Var', text: 'actor.name' }), true],
	[among('name', { _tag: 'Var', text: 'actor.nothing' }), false],
	[among('name', { _tag: 'Var', text: 'actor.nothing' }, true), true, true],
	[among('name', []), false]
];
/** A list or a document is equal as a whole and holds by its parts; a membership reads each of its values. */
export function aListIsReadWholeOrByItsParts() {
	return answers(LISTS);
}

// the row's place is 60°N 0°E, the mean Earth radius 6 371 008.8 m: a degree of latitude is 111 195.08 m anywhere, one
// of longitude there half of it on the circle and 55 597.01 m straight across
const PLACES: readonly Case[] = [
	[near(60, 0, 0), true],
	[near(61, 0, 111_195), false],
	[near(61, 0, 111_196), true],
	[near(60, 1, 55_597), false],
	[near(60, 1, 55_598), true],
	[near(0, 0, 6_671_704), false],
	[near(0, 0, 6_671_705), true],
	[near(0, 40, 7_503_331), false],
	[near(0, 40, 7_503_332), true],
	[bbox([59, -1], [61, 1]), true],
	[bbox([61, 1], [59, -1]), true],
	[bbox([60, 0], [60, 0]), true],
	[bbox([61, -1], [62, 1]), false],
	[bbox([58, -1], [59, 1]), false],
	[bbox([59, 1], [61, 2]), false],
	[bbox([59, -2], [61, -1]), false]
];
const AREAS: readonly Case[] = [
	[polygon([59, -1], [59, 1], [61, 1], [61, -1]), true],
	[polygon([61, -1], [61, 1], [59, 1], [59, -1]), true],
	[polygon([59, -1], [59, 1], [62, 0]), true],
	[polygon([59, 1], [59, 3], [61, 3], [61, 1]), false],
	[polygon([59, -3], [59, -1], [61, -1], [61, -3]), false],
	[polygon([61, -1], [61, 1], [63, 1], [63, -1]), false],
	// a U with the place between its arms, then one with the place in its left arm
	[polygon([57, -3], [57, 3], [63, 3], [63, 1], [58, 1], [58, -1], [63, -1], [63, -3]), false],
	[polygon([57, -1], [57, 5], [63, 5], [63, 3], [58, 3], [58, 1], [63, 1], [63, -1]), true],
	// a slanted edge passes one side of it, then the other
	[polygon([58, -1], [62, 2], [62, 4], [58, 4]), false],
	[polygon([58, -2], [62, 1], [62, 4], [58, 4]), true],
	// a corner level with the place: on both sides of it, then beside it, pointing at it, under it and over it
	[polygon([60, -1], [61, 0], [60, 1], [59, 0]), true],
	[polygon([60, 1], [61, 2], [59, 2]), false],
	[polygon([60, 1], [61, 2], [61, 0]), false],
	[polygon([60, 1], [59, 0], [59, 2]), false]
];
/** A place is near by its distance over the ground, in a box by its corners, edges included, in an area by its outline. */
export function aPlaceIsWhereItIs() {
	return answers(PLACES) && answers(AREAS);
}

const VALUES: readonly Case[] = [
	[json('doc', { k: [2] }), false],
	[json('doc', { z: 1 }), false],
	// at 100 s: seen at 90, so older than nine seconds and not than ten; sent a nanosecond before that, so older than ten
	[age('seen', 9), true],
	[age('seen', 10), false],
	[age('sent', 10), true],
	[age('sent', 11), false],
	// a reference of several kinds has an id under the kind it is, and none under another
	[cmp('about.order', 'eq', lit('o1')), true],
	[cmp('about.order', 'eq', lit('o2')), false],
	[{ t: 'null', field: 'about.order', is: false }, true],
	[{ t: 'null', field: 'about.ticket', is: true }, true, true],
	[cmp('about.ticket', 'ne', lit(7)), true, true],
	// a decimal beside a float compares as a float
	[cmp('exact', 'eq', beside('rough')), true],
	[cmp('exact', 'lt', beside('rough')), false],
	[cmp('name', 'eq', beside('name')), true],
	[cmp('name', 'ne', beside('mail')), true],
	// null beside null is no difference, and a name the model does not hold as a field is read as a column
	[{ t: 'null', field: 'c_name', is: false }, true]
];
/** A document is held by what it says, an age is strict, a reference is its own kind's, two columns share one type. */
export function aValueIsReadByItsOwnKind() {
	return answers(VALUES);
}

const named = (count: number): string =>
	Array.from({ length: count }, (_, i) => `f${i + 1}`).join(', ');
const FIELDS = 'name, mail, tags, doc, list, seen, sent, spot, exact, rough, about';
type Refused = readonly [
	condition: Pred,
	reason: string,
	row?: StoredRow,
	model?: string,
	now?: string
];
const REFUSED: readonly Refused[] = [
	[cmp('nothing', 'eq', lit(1)), `unknown field 'nothing' on 't' (fields: ${FIELDS})`],
	[
		cmp('about.customer', 'eq', lit(1)),
		`unknown field 'about.customer' on 't' (fields: ${FIELDS})`
	],
	[cmp('name.order', 'eq', lit(1)), `unknown field 'name.order' on 't' (fields: ${FIELDS})`],
	[cmp('x', 'eq', lit(1)), "unknown field 'x' on 'bare'", FILLED, 'bare'],
	[
		cmp('x', 'eq', lit(1)),
		`unknown field 'x' on 'wide_30' (fields: ${named(30)})`,
		FILLED,
		'wide_30'
	],
	[
		cmp('x', 'eq', lit(1)),
		`unknown field 'x' on 'wide_31' (fields: ${named(30)}, … +1)`,
		FILLED,
		'wide_31'
	],
	[cmp('exact', 'eq', lit('1')), 'cannot compare a numeric value in memory'],
	[has('x'), 'a list predicate needs an array', { c_tags: 'x' }],
	[near(0, 0, 1), 'a geo predicate needs a point', { c_spot: 'here' }],
	[near(0, 0, 1), 'a geo predicate needs a point', { c_spot: { lat: 1, lng: 'x' } }],
	[near(0, 0, 1), 'a geo predicate needs a point', { c_spot: { lat: 'x', lng: 1 } }],
	[polygon(), 'a polygon needs vertices'],
	[age('seen', 1), 'an age predicate needs a valid invocation instant', FILLED, 't', ''],
	[
		{ t: 'period', field: 'seen', op: 'contains', arg: lit('1') },
		'a period needs valid stored bounds'
	],
	[among('name', { _tag: 'Field', field: 'name' }), 'a field operand has no value of its own']
];
/** What memory cannot read is refused, and the refusal says what was wrong. */
export function whatCannotBeReadIsRefusedWithItsReason() {
	const one = REFUSED[at];
	if (one === undefined) return true;
	const [condition, reason, row = FILLED, name = 't', now = ENV.now] = one;
	try {
		judge({ ...ENV, now }, name, condition, row);
		return false;
	} catch (error) {
		return error instanceof Error && error.message === reason;
	}
}
