// Direct-import formal verification of production `pred-dnf.kernel.ts` `predicatesDisjoint` where literals do not decide.
// Proves a part that literals do not decide (a caller variable, a relationship, `like`, `$search`, a negated range) never
// makes a pair disjoint, and takes nothing from the part beside it; and that a condition no value meets stays one,
// whatever more is asked of it.
// Bounds: every row of a number (null, and each side of 0, 1 and 2) and a text (null, a, b); each such predicate against
// every predicate of literals in the table below.
import {
	constraintContradicts,
	mergeConj,
	mergeConstraint,
	predicatesDisjoint,
	type FieldConstraint
} from './pred-dnf.kernel.ts';

type Open =
	| 's_is_the_caller'
	| 's_is_a_variable_short'
	| 'n_over_another_field'
	| 's_in_a_variable'
	| 's_like'
	| 'search'
	| 'related'
	| 'not_over_1'
	| 'not_both'
	| 'not_in_and_over_1'
	| 'not_1_and_over_1'
	| 'not_null_and_over_1'
	| 's_a_or_unread'
	| 'a_null_in_a_list'
	| 'no_operator_of_the_language'
	| 'no_predicate';

let open: Open = 'related';

export function takeOpen(next: Open) {
	open = next;
}

type Where = Readonly<Record<string, unknown>>;
type N = number | null;
/** A predicate as a policy writes it, and the rows it holds of, as a set: one bit a row. */
type Case = readonly [where: Where, rows: number];

const TEXTS = [null, 'a', 'b'] as const;
type S = (typeof TEXTS)[number];
const NUMBERS = [null, -1, 0, 0.5, 1, 1.5, 2, 3] as const;
const of = (where: Where, holds: (n: N, s: S) => boolean): Case => {
	let rows = 0;
	NUMBERS.forEach((n, i) => {
		TEXTS.forEach((s, j) => {
			if (holds(n, s)) rows += 2 ** (i * TEXTS.length + j);
		});
	});
	return [where, rows];
};

/** Predicates of literals only. `ne`, a negated literal and a negated list hold of a null, as `IS DISTINCT FROM` does. */
const DECIDED = {
	everything: of({}, () => true),
	n_is_0: of({ n: { eq: 0 } }, (n) => n === 0),
	n_is_1_short: of({ n: 1 }, (n) => n === 1),
	n_is_2: of({ n: { eq: 2 } }, (n) => n === 2),
	n_not_1: of({ n: { ne: 1 } }, (n) => n !== 1),
	n_negated_1: of({ not: { n: { eq: 1 } } }, (n) => n !== 1),
	n_negated_1_short: of({ not: { n: 1 } }, (n) => n !== 1),
	n_negated_not_1: of({ not: { n: { ne: 1 } } }, (n) => n === 1),
	n_in_0_1: of({ n: { in: [0, 1] } }, (n) => n === 0 || n === 1),
	n_in_1_2: of({ n: { in: [1, 2] } }, (n) => n === 1 || n === 2),
	n_in_2: of({ n: { in: [2] } }, (n) => n === 2),
	n_in_1_2_short: of({ n: [1, 2] }, (n) => n === 1 || n === 2),
	n_not_in_1: of({ not: { n: { in: [1] } } }, (n) => n !== 1),
	n_negated_in_1_2: of({ not: { n: { in: [1, 2] } } }, (n) => n !== 1 && n !== 2),
	n_negated_in_1_2_short: of({ not: { n: [1, 2] } }, (n) => n !== 1 && n !== 2),
	n_over_1: of({ n: { gt: 1 } }, (n) => n !== null && n > 1),
	n_over_2: of({ n: { gt: 2 } }, (n) => n !== null && n > 2),
	n_from_1: of({ n: { gte: 1 } }, (n) => n !== null && n >= 1),
	n_from_2: of({ n: { gte: 2 } }, (n) => n !== null && n >= 2),
	n_under_1: of({ n: { lt: 1 } }, (n) => n !== null && n < 1),
	n_under_2: of({ n: { lt: 2 } }, (n) => n !== null && n < 2),
	n_to_1: of({ n: { lte: 1 } }, (n) => n !== null && n <= 1),
	n_to_0: of({ n: { lte: 0 } }, (n) => n !== null && n <= 0),
	n_from_1_under_2: of({ n: { gte: 1, lt: 2 } }, (n) => n !== null && n >= 1 && n < 2),
	n_null: of({ n: { is_null: true } }, (n) => n === null),
	n_null_short: of({ n: null }, (n) => n === null),
	n_not_null: of({ n: { is_null: false } }, (n) => n !== null),
	n_negated_null: of({ not: { n: { is_null: true } } }, (n) => n !== null),
	n_negated_null_short: of({ not: { n: null } }, (n) => n !== null),
	n_negated_not_null: of({ not: { n: { is_null: false } } }, (n) => n === null),
	s_is_a: of({ s: { eq: 'a' } }, (_, s) => s === 'a'),
	s_is_b_short: of({ s: 'b' }, (_, s) => s === 'b'),
	s_not_a: of({ s: { ne: 'a' } }, (_, s) => s !== 'a'),
	s_in_a_b: of({ s: { in: ['a', 'b'] } }, (_, s) => s !== null),
	n_is_1_and_s_is_a: of({ n: 1, s: 'a' }, (n, s) => n === 1 && s === 'a'),
	and_n_is_1_s_not_a: of(
		{ and: [{ n: { eq: 1 } }, { s: { ne: 'a' } }] },
		(n, s) => n === 1 && s !== 'a'
	),
	or_n_is_0_s_is_a: of({ or: [{ n: 0 }, { s: 'a' }] }, (n, s) => n === 0 || s === 'a'),
	or_in_or: of(
		{ or: [{ or: [{ n: 0 }, { n: 1 }] }, { n: { gt: 2 } }] },
		(n) => n === 0 || n === 1 || n === 3
	),
	s_is_a_beside_or: of(
		{ s: 'a', or: [{ n: 0 }, { n: 1 }] },
		(n, s) => s === 'a' && (n === 0 || n === 1)
	),
	or_beside_s_is_b: of(
		{ or: [{ n: 1 }, { n: 2 }], s: 'b' },
		(n, s) => s === 'b' && (n === 1 || n === 2)
	),
	or_with_a_dead_arm: of({ or: [{ n: { gt: 2, lt: 1 } }, { n: 2 }] }, (n) => n === 2),
	or_with_an_empty_or: of({ or: [{ or: [] }, { n: 2 }] }, (n) => n === 2),
	no_row_two_values: of({ and: [{ n: 0 }, { n: 1 }] }, () => false),
	no_row_outside_its_list: of({ n: { eq: 0, in: [1, 2] } }, () => false),
	no_row_in_an_empty_list: of({ n: { in: [] } }, () => false),
	no_row_over_under: of({ n: { gt: 2, lt: 1 } }, () => false),
	no_row_in_an_empty_or: of({ or: [] }, () => false),
	no_row_in_an_empty_or_after_s_is_a: of({ s: 'a', or: [] }, () => false),
	no_row_in_an_empty_or_before_s_is_a: of({ or: [], s: 'a' }, () => false),
	no_row_in_an_or_of_dead_arms: of({ s: 'a', or: [{ n: { gt: 2, lt: 1 } }] }, () => false)
} satisfies Readonly<Record<string, Case>>;
/**
 * Predicates with a part literals do not decide, each with the rows it may hold of: whoever the caller is, whatever rows
 * are related, whatever text is searched.
 */
const OPEN: { readonly [O in Open]: Case } = {
	s_is_the_caller: of({ s: { eq: { var: 'actor.id' } } }, (_, s) => s !== null),
	s_is_a_variable_short: of({ s: { var: 'actor.id' } }, (_, s) => s !== null),
	n_over_another_field: of({ n: { gt: { field: 'm' } } }, (n) => n !== null),
	s_in_a_variable: of({ s: { in: { var: 'actor.teams' } } }, (_, s) => s !== null),
	s_like: of({ s: { like: '%' } }, (_, s) => s !== null),
	search: of({ $search: 'a' }, () => true),
	related: of({ lines: { some: { n: 1, eq: 1 } } }, () => true),
	not_over_1: of({ not: { n: { gt: 1 } } }, (n) => n === null || n <= 1),
	not_both: of({ not: { n: { eq: 1 }, s: { eq: 'a' } } }, (n, s) => n !== 1 || s !== 'a'),
	not_in_and_over_1: of({ not: { n: { in: [1, 2], gt: 1 } } }, (n) => n !== 2),
	not_1_and_over_1: of({ not: { n: { eq: 1, gt: 1 } } }, () => true),
	not_null_and_over_1: of({ not: { n: { is_null: true, gt: 1 } } }, () => true),
	s_a_or_unread: of({ or: [{ s: 'a' }, { lines: { some: {} } }] }, () => true),
	a_null_in_a_list: of({ n: { in: [1, null] } }, (n) => n === 1),
	// (a name the language refuses says nothing of the row: another check names it)
	no_operator_of_the_language: of({ n: { neq: 1, not_in: [1] } }, () => true),
	no_predicate: of({ and: [null, 'a', [{ n: 1 }]] }, () => true)
};
/** (a function: as a constant worked out from another it makes the checker take a third longer) */
const allDecided = (): readonly Case[] => Object.values(DECIDED);
const meet = (a: Case, b: Case): boolean => (a[1] & b[1]) !== 0;

/** The kernel's answer, or that it threw: a predicate it does not read must not stop the check. */
const answer = (a: Where, b: Where): 'disjoint' | 'may meet' | 'threw' => {
	try {
		return predicatesDisjoint(a, b) ? 'disjoint' : 'may meet';
	} catch {
		return 'threw';
	}
};
/** What literals do not decide is never a reason to call a pair disjoint while a row may be in both. */
export function anOpenPartNeverHidesASharedRow() {
	const one = OPEN[open];
	return (
		// (one row may match two searches)
		answer(one[0], { $search: 'b' }) === 'may meet' &&
		allDecided().every((other) => !meet(one, other) || answer(one[0], other[0]) === 'may meet')
	);
}

/** Beside an open part, the literals are still read, whichever of the two is written first. */
export function theLiteralsBesideAnOpenPartAreStillRead() {
	const [unread] = OPEN[open];
	return (
		answer({ and: [{ m: 1 }, unread] }, { m: 2 }) === 'disjoint' &&
		answer({ and: [unread, { m: 1 }] }, { m: 2 }) === 'disjoint' &&
		answer({ and: [unread, { m: 1 }] }, { m: 1 }) === 'may meet'
	);
}

/** A flag and a null: the two other kinds of literal a field is compared with. */
const PAIRS: readonly (readonly [Where, Where, disjoint: boolean])[] = [
	[{ done: true }, { done: { eq: false } }, true],
	[{ done: true }, { done: { in: [true, false] } }, false],
	[{ done: { eq: false } }, { done: false }, false],
	[{ done: true }, { done: 'true' }, true],
	[{ done: { is_null: true } }, { done: false }, true]
];
/** Conditions on one field that no value meets, each for its own reason, then some that a value does. */
const IMPOSSIBLE: readonly FieldConstraint[] = [
	mergeConstraint({ isNull: true }, { isNull: false }),
	mergeConstraint({ isNull: false }, { isNull: true }),
	{ isNull: true, eq: ['1'] },
	{ isNull: true, inSet: ['1'] },
	{ isNull: true, gt: [1] },
	{ isNull: true, gte: [1] },
	{ isNull: true, lt: [1] },
	{ isNull: true, lte: [1] },
	{ eq: ['1', '2'] },
	{ inSet: [] }
];
const POSSIBLE: readonly FieldConstraint[] = [
	{},
	{ isNull: true, neq: ['1'], notInSet: ['2'] },
	{ isNull: false },
	{ eq: ['1'], neq: ['2'], inSet: ['1', '2'], gte: [1], lte: [1] }
];

/** What no value meets, no value meets once more is asked of it, and no branch holds it. */
export function anImpossibleConditionStaysOne() {
	if (open !== 'related') return true;
	const on = (c: FieldConstraint) => new Map([['n', c]]);
	return (
		PAIRS.every(([a, b, answer]) => predicatesDisjoint(a, b) === answer) &&
		POSSIBLE.every((c) => !constraintContradicts(c) && mergeConj(on(c), new Map()) !== null) &&
		IMPOSSIBLE.every(
			(c) =>
				constraintContradicts(c) &&
				mergeConj(on(c), new Map()) === null &&
				mergeConj(new Map(), on(c)) === null &&
				POSSIBLE.every(
					(more) =>
						constraintContradicts(mergeConstraint(c, more)) &&
						constraintContradicts(mergeConstraint(more, c))
				)
		)
	);
}
